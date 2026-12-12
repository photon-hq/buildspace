// Public routes (ENG-5854): a route the candidate's BFF serves must reach it
// through the target environment's Traefik, and when Traefik forwards it to
// the authorizer, authorizer's policy.yaml at the commits that environment
// runs must admit it. Otherwise the request is a 404 or a 403 at the edge.
//
// Routes are read from the candidate's source (public-routes/routes.mjs).
// An app counts as public when at least one of its routes reaches one of
// this repository's apps through Traefik; an app none of whose routes do is
// internal and not checked, except that a pull request's new routes in it are
// reported, in case they are its first public ones.
//
// The authorizer's `subjects` are not read: a route its policy admits only
// for some subjects still answers 403 to the others, and passes here.
import { checkoutManifest, mapLimit, renderEnvironment } from "../manifest.mjs";
import { ROOTS } from "../running.mjs";
import { admits, edge, entrances, guarded, pick, policyRoutes, samples } from "../public-routes/gateway.mjs";

export const AUTHORIZER = "authorizer";
const POLICY_PATH = "policy.yaml";
const short = (sha) => (sha ?? "").slice(0, 7);

/** A commit's source files (the candidate's by default): Map<path, text>. */
async function candidateSources(ctx, commit = ctx.commit) {
  // Loaded when used: it needs TypeScript, which only this check's job installs.
  const { isSource } = await import("../public-routes/routes.mjs");
  const paths = (await ctx.git("ls-tree", "-r", "--name-only", commit)).split("\n").filter(isSource);
  const texts = await mapLimit(paths, 16, (path) => ctx.git("show", `${commit}:${path}`));
  return new Map(paths.map((path, i) => [path, texts[i]]));
}

/**
 * Where one route's requests go in an environment: { reached: [{ entrance, rule, path }] } on
 * this app, else { elsewhere: { app, ingress, host } } or { undecided: { ingress, host } } or {}.
 */
export function trace(gateway, doors, appName, route) {
  const method = route.method === "ALL" ? "GET" : route.method;
  const reached = [];
  let elsewhere;
  let undecided;
  const paths = samples(route.path, gateway.prefixes);
  for (const entrance of doors) {
    for (const path of paths) {
      const result = pick(gateway, { host: entrance.host, method, path: entrance.prefix + path });
      if (result.rule?.app === appName) { reached.push({ entrance, rule: result.rule, path }); break; }
      if (result.rule) elsewhere ??= { app: result.rule.app ?? "?", ingress: result.rule.ingress, host: entrance.host };
      if (result.undecided) undecided ??= { ingress: result.undecided.ingress, host: entrance.host };
    }
  }
  return reached.length ? { reached } : { elsewhere, undecided };
}

/** authorizer's routes at every commit an environment may run: { versions: [{ sha, routes }] } or { error }. */
async function authorizerPolicy(ctx, environment) {
  const deployment = ctx.deployments[environment]?.[AUTHORIZER];
  if (!deployment) return { error: `${AUTHORIZER} is not deployed in ${environment}` };
  try {
    const { commits, previousUnknown } = await ctx.runningCommits(environment, AUTHORIZER);
    if (previousUnknown) return { error: `a commit ${environment} may still run before \`${short(commits[0])}\` could not be read` };
    const versions = [];
    for (const sha of commits) {
      const text = await ctx.readFile(deployment.repository, sha, POLICY_PATH);
      if (!text) return { error: `no ${POLICY_PATH} at \`${short(sha)}\`` };
      versions.push({ sha, routes: policyRoutes(text) });
    }
    return { versions };
  } catch (error) {
    return { error: error.message.split("\n")[0] };
  }
}

/** The findings for one environment's edge, given the candidate's apps of routes. */
export function evaluateEnvironment({ environment, apps, gateway, policy, extracted }) {
  const findings = [];
  const inconclusive = [];
  const publicApps = new Set();
  let needsPolicy = false;
  for (const app of apps) {
    const doors = entrances(gateway, app);
    if (!doors.length) {
      // Rules send to the app but name no host this reading can sample: say so rather than treat it as internal.
      const rule = gateway.rules.find((entry) => entry.app === app);
      if (rule) inconclusive.push({ kind: "entrance-unknown", key: `${environment}/${app}`, app, environment, ingress: rule.ingress });
      continue;
    }
    for (const source of extracted.apps) {
      const traced = source.routes.map((route) => ({ route, ...trace(gateway, doors, app, route) }));
      if (!traced.some((entry) => entry.reached)) continue;
      publicApps.add(source.location);
      for (const { route, reached, elsewhere, undecided } of traced) {
        const where = { app, environment, method: route.method, path: route.path, location: route.location, key: `${environment}/${app}/${route.method} ${route.path}` };
        if (!reached) {
          if (undecided) inconclusive.push({ kind: "rule-undecided", ...where, ingress: undecided.ingress, host: undecided.host });
          else findings.push(elsewhere ? { kind: "routed-elsewhere", ...where, to: elsewhere } : { kind: "not-routed", ...where });
          continue;
        }
        const hosts = [...new Set(reached.filter((entry) => guarded(entry.rule)).map((entry) => entry.entrance.host))];
        if (!hosts.length) continue;
        needsPolicy = true;
        if (!policy.versions) continue;
        const method = route.method === "ALL" ? "GET" : route.method;
        const requests = reached.filter((entry) => guarded(entry.rule))
          .map((entry) => ({ method, path: entry.rule.guardBeforeStrip ? entry.entrance.prefix + entry.path : entry.path }));
        const denied = policy.versions.filter((version) => requests.some((request) => !admits(version.routes, request))).map((version) => version.sha);
        if (denied.length) findings.push({ kind: "not-authorized", ...where, hosts, shas: denied });
      }
    }
  }
  if (needsPolicy && policy.error) inconclusive.push({ kind: "policy-unavailable", key: `${environment}/${AUTHORIZER}`, environment, reason: policy.error });
  return { findings, inconclusive, publicApps };
}

/** Findings of the same key are one: the same route declared by two apps (a type-only copy) reports once. */
const unique = (list) => [...new Map(list.map((finding) => [finding.key, finding])).values()];

const DEFAULTS = {
  sources: candidateSources,
  extract: async (files) => (await import("../public-routes/routes.mjs")).extractRoutes(files),
  checkout: (ctx, ref) => checkoutManifest(ctx, ref),
  render: (dir, environment) => renderEnvironment(dir, environment),
};

/** The check, with what it reads replaceable for tests. */
export function publicRoutes(overrides = {}) {
  const deps = { ...DEFAULTS, ...overrides };
  return {
    id: "public-routes",
    title: "Public routes",
    mode: "hint",
    applies: (repo) => !repo.manifest && repo.apps.length > 0,
    async evaluate(ctx) {
      const extracted = await deps.extract(await deps.sources(ctx));
      if (!extracted.apps.some((app) => app.routes.length) && !extracted.unresolved.length) return { findings: [] };
      const findings = [];
      const inconclusive = [];
      const unmet = [];
      const publicApps = new Set();
      const dir = await deps.checkout(ctx, "main");
      for (const environment of ctx.environments) {
        const rendered = await deps.render(dir, environment);
        const apps = ctx.apps.filter((app) => ctx.deployments[environment]?.[app]);
        for (const app of apps) {
          const objects = rendered.get(app);
          if (!Array.isArray(objects))
            inconclusive.push({ kind: "app-unrendered", key: `${environment}/${app}`, app, environment, reason: objects?.error ?? "not in application-manifest" });
        }
        const result = evaluateEnvironment({ environment, apps, gateway: edge(rendered), policy: await authorizerPolicy(ctx, environment), extracted });
        findings.push(...result.findings);
        inconclusive.push(...result.inconclusive);
        for (const app of result.publicApps) publicApps.add(app);
        for (const finding of result.findings)
          unmet.push(finding.kind === "not-authorized"
            ? { type: "authorized", environment, method: finding.method, path: finding.path }
            : { type: "routed", environment, app: finding.app, method: finding.method, path: finding.path });
      }
      // A route this change adds to an app no environment routes to: internal, or public before its IngressRoute lands.
      if (ctx.base) {
        const before = new Set((await deps.extract(await deps.sources(ctx, ctx.base))).apps.flatMap((app) => app.routes.map(signature)));
        for (const app of extracted.apps) {
          const added = publicApps.has(app.location) ? [] : app.routes.map(signature).filter((route) => !before.has(route));
          if (added.length) inconclusive.push({ kind: "app-unrouted", key: `unrouted/${app.location}`, location: app.location, routes: added });
        }
      }
      // What the reading could not follow, in a public app or in no known app at all; an internal app's is not this check's.
      for (const issue of extracted.unresolved)
        if (!issue.app || publicApps.has(issue.app)) inconclusive.push({ kind: "route-unresolved", key: issue.location, location: issue.location, reason: issue.reason });
      return { findings: unique(findings), inconclusive: unique(inconclusive), unmet: [...new Map(unmet.map((entry) => [JSON.stringify(entry), entry])).values()] };
    },
    guidance: GUIDANCE,
  };
}

const signature = (route) => `${route.method} ${route.path}`;
const request = (finding) => `\`${finding.method} ${finding.path}\``;

const GUIDANCE = {
  "not-routed": (finding) => ({
    problem: `${finding.environment} Traefik sends no ${request(finding)} request to ${finding.app}`,
    action: `Merge an application-manifest pull request first that routes it in an IngressRoute under ${ROOTS[finding.environment]}/${finding.app}/ (and its browser entrance, if the Dashboard calls it)`,
  }),
  "routed-elsewhere": (finding) => ({
    problem: `${finding.environment} Traefik sends ${request(finding)} on ${finding.to?.host} to ${finding.to?.app} (IngressRoute \`${finding.to?.ingress}\`), not ${finding.app}`,
    action: `Route it to ${finding.app} in application-manifest with a priority above \`${finding.to?.ingress}\``,
  }),
  "not-authorized": (finding) => ({
    problem: `${finding.environment} Traefik forwards ${request(finding)} (${(finding.hosts ?? []).join(", ")}) to the authorizer, whose ${POLICY_PATH} at \`${(finding.shas ?? []).map(short).join("`, `")}\` admits no route for it, so it answers 403`,
    action: `Add the route to authorizer's ${POLICY_PATH}, with \`subjects\` that cover its callers (this check reads only methods and paths), and release authorizer to ${finding.environment} first`,
  }),
  "rule-undecided": (finding) => ({
    problem: `Whether ${finding.environment} Traefik sends ${request(finding)} to ${finding.app} depends on a header, query or client matcher of IngressRoute \`${finding.ingress}\` on ${finding.host}`,
    action: "Check the route by hand, or exempt this finding",
  }),
  "entrance-unknown": (finding) => ({
    problem: `${finding.environment} Traefik sends requests to ${finding.app} (IngressRoute \`${finding.ingress}\`), but no rule names a \`Host\` to try them on`,
    action: "Check the app's routes by hand, or exempt this entry",
  }),
  "app-unrouted": (finding) => ({
    problem: `This change adds ${(finding.routes ?? []).map((route) => `\`${route}\``).join(", ")} to an app no environment's Traefik routes to`,
    action: "If the app is meant to be public, route it in application-manifest first; if it is internal, exempt this entry",
  }),
  "route-unresolved": (finding) => ({
    problem: `Cannot tell which route this registers: ${finding.reason}`,
    action: "Register routes on a router this repository creates, with constant paths, or exempt this entry",
  }),
  "policy-unavailable": (finding) => ({
    problem: `Cannot read the authorizer's ${POLICY_PATH} that ${finding.environment} runs: ${finding.reason}`,
    action: "Re-run; if it persists, check that the Compat App can read application-manifest and the authorizer's repository",
  }),
  "app-unrendered": (finding) => ({
    problem: `${finding.environment} ${finding.app} did not render: ${finding.reason}`,
    action: "Fix its kustomize build in application-manifest",
  }),
};

export default publicRoutes();
