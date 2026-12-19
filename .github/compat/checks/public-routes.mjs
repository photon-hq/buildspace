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
// A repository that deploys several apps maps its code to them by the code
// each app's images build (code.mjs), or by the paths of each app's `roles`
// in .github/compat.yaml where it sets them; a Hono app neither covers is
// undecided, never matched to an app by where its routes happen to land.
//
// The authorizer's `subjects` are not read: a route its policy admits only
// for some subjects still answers 403 to the others, and passes here.
import { matchesGlob } from "node:path";
import { codeMap, dirsFor, reached, runsIn } from "../code.mjs";
import { CONFIG_PATH } from "../config.mjs";
import { imageName } from "../config-check/images.mjs";
import { checkoutManifest, mapLimit, renderEnvironment, workloads } from "../manifest.mjs";
import { ROOTS } from "../running.mjs";
import { admits, authorizerPath, edge, entrances, guarded, pick, policyRoutes, samples } from "../public-routes/gateway.mjs";

export const AUTHORIZER = "authorizer";
const POLICY_PATH = "policy.yaml";
const short = (sha) => (sha ?? "").slice(0, 7);

/** A commit's source files (the candidate's by default): Map<path, text>. */
async function candidateSources(ctx, commit = ctx.commit) {
  // Loaded when used: it needs TypeScript, which only this check's job installs.
  const { isSource } = await import("../public-routes/routes.mjs");
  const paths = (await ctx.git("ls-tree", "-r", "--name-only", "-z", commit)).split("\0").filter(isSource);
  const texts = await mapLimit(paths, 16, (path) => ctx.git("show", `${commit}:${path}`));
  return new Map(paths.map((path, i) => [path, texts[i]]));
}

/**
 * Where one route's requests go in an environment: { reached: [{ entrance, rule, path }] } on
 * this app, else { elsewhere: { app, ingress, host } } or { undecided: { ingress, host } } or {}, with
 * `truncated` when not every ID shape the route accepts was tried.
 */
export function trace(gateway, doors, appName, route) {
  const method = route.method === "ALL" ? "GET" : route.method;
  const reached = [];
  let elsewhere;
  let undecided;
  const paths = samples(route.path, gateway.prefixes);
  for (const entrance of doors) {
    let found;
    for (const path of paths) {
      const result = pick(gateway, { host: entrance.host, method, path: entrance.prefix + path });
      if (result.rule?.app === appName) {
        // The app sees the route's path only when the winning rule strips this entrance's prefix.
        if (entrance.prefix && !result.rule.strip.includes(entrance.prefix)) { undecided ??= { ingress: result.rule.ingress, host: entrance.host, guarded: guarded(result.rule) }; continue; }
        if (!found || (guarded(result.rule) && !guarded(found.rule))) reached.push((found = { entrance, rule: result.rule, path }));
        // An unguarded match keeps looking: another ID shape may reach a guarded rule the authorizer must admit.
        if (guarded(result.rule)) break;
        continue;
      }
      if (result.rule) elsewhere ??= { app: result.rule.app ?? "?", ingress: result.rule.ingress, host: entrance.host };
      if (result.undecided) undecided ??= { ingress: result.undecided.ingress, host: entrance.host, guarded: guarded(result.undecided) };
    }
  }
  // Reached, an undecided guarded rule still matters: the authorizer may answer there.
  return reached.length ? { reached, undecided: undecided?.guarded ? undecided : undefined, truncated: paths.truncated }
    : { elsewhere, undecided, truncated: paths.truncated };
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
      const routes = policyRoutes(text);
      const bad = routes.find((route) => typeof route.path !== "string" || !(route.methods === "any" || (Array.isArray(route.methods) && route.methods.every((method) => typeof method === "string"))));
      if (bad) return { error: `${POLICY_PATH} at \`${short(sha)}\` has a route (${bad.name ?? "unnamed"}) without a path or methods this check reads` };
      versions.push({ sha, routes });
    }
    return { versions };
  } catch (error) {
    return { error: error.message.split("\n")[0] };
  }
}

/** The file of a source location (`path:line`). */
const fileOf = (location) => location.replace(/:\d+$/, "");

/**
 * Which of the repository's apps run a Hono app's source: its only app, else those whose
 * `roles` paths in the config cover its file, else (no role claims it) those running an
 * image whose code (code.mjs) covers it; maybe none.
 */
export function servedBy(apps, config, location, { code, imagesOf = () => [] } = {}) {
  if (apps.length < 2) return apps;
  const file = fileOf(location);
  const claimed = apps.filter((app) => Object.values(config?.apps?.[app]?.roles ?? {}).some((role) => role.paths.some((glob) => matchesGlob(file, glob))));
  if (claimed.length) return claimed;
  return apps.filter((app) => imagesOf(app).some((image) => runsIn(code, dirsFor(code, image) ?? [], file)));
}

/** The findings for one environment's edge, given the candidate's apps of routes and the deployed apps that run each. */
export function evaluateEnvironment({ environment, apps, gateway, policy, extracted, serves = () => true }) {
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
    // A rule of the app's that names no Host: a route that reaches none of the sampled entrances may still reach it there.
    const hostless = gateway.rules.find((entry) => entry.app === app && (!entry.test.hosts.length || entry.test.unsampled));
    for (const source of extracted.apps) {
      if (!serves(app, source)) continue;
      const traced = source.routes.map((route) => ({ route, ...trace(gateway, doors, app, route) }));
      if (!traced.some((entry) => entry.reached)) {
        // Not proven public, but a rule of the app's may match, or untried ID shapes may: say so, without findings.
        for (const { route, undecided, truncated } of traced) {
          const where = { app, environment, method: route.method, path: route.path, location: route.location, key: `${environment}/${app}/${route.method} ${route.path}` };
          if (undecided) inconclusive.push({ kind: "rule-undecided", ...where, ingress: undecided.ingress, host: undecided.host });
          else if (truncated) inconclusive.push({ kind: "samples-incomplete", ...where });
        }
        continue;
      }
      publicApps.add(source.location);
      for (const { route, reached, elsewhere, undecided, truncated } of traced) {
        const where = { app, environment, method: route.method, path: route.path, location: route.location, key: `${environment}/${app}/${route.method} ${route.path}` };
        if (!reached) {
          if (undecided) inconclusive.push({ kind: "rule-undecided", ...where, ingress: undecided.ingress, host: undecided.host });
          else if (hostless) inconclusive.push({ kind: "entrance-unknown", ...where, ingress: hostless.ingress });
          else if (truncated) inconclusive.push({ kind: "samples-incomplete", ...where });
          else findings.push(elsewhere ? { kind: "routed-elsewhere", ...where, to: elsewhere } : { kind: "not-routed", ...where });
          continue;
        }
        const hosts = [...new Set(reached.filter((entry) => guarded(entry.rule)).map((entry) => entry.entrance.host))];
        // Only unguarded matches among the samples tried: an untried ID shape may still reach a guarded rule.
        if (!hosts.length && truncated) inconclusive.push({ kind: "samples-incomplete", ...where });
        if (undecided) inconclusive.push({ kind: "rule-undecided", ...where, ingress: undecided.ingress, host: undecided.host });
        if (!hosts.length) continue;
        needsPolicy = true;
        if (!policy.versions) continue;
        const method = route.method === "ALL" ? "GET" : route.method;
        const requests = reached.filter((entry) => guarded(entry.rule))
          .map((entry) => ({ method, path: authorizerPath(entry.rule, entry.entrance.prefix + entry.path) }));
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
  code: (ctx) => codeMap({
    list: async () => (await ctx.git("ls-tree", "-r", "--name-only", "-z", ctx.commit)).split("\0").filter(Boolean),
    read: (path) => ctx.git("show", `${ctx.commit}:${path}`).catch(() => undefined),
  }),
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
      const code = await deps.code(ctx).catch(() => undefined);
      // A Hono app in code no image builds (an archive, a fixture) serves nothing.
      const all = await deps.extract(await deps.sources(ctx));
      const extracted = { ...all, apps: all.apps.filter((app) => reached(code, fileOf(app.location))), unresolved: all.unresolved.filter((issue) => !issue.location || reached(code, fileOf(issue.location))) };
      if (!extracted.apps.some((app) => app.routes.length) && !extracted.unresolved.length) return { findings: [] };
      const findings = [];
      const inconclusive = [];
      const unmet = [];
      const publicApps = new Set();
      const unmapped = new Set();
      const dir = await deps.checkout(ctx, "main");
      for (const environment of ctx.environments) {
        const rendered = await deps.render(dir, environment);
        const apps = ctx.apps.filter((app) => ctx.deployments[environment]?.[app]);
        for (const app of apps) {
          const objects = rendered.get(app);
          if (!Array.isArray(objects))
            inconclusive.push({ kind: "app-unrendered", key: `${environment}/${app}`, app, environment, reason: objects?.error ?? "not in application-manifest" });
        }
        // Several apps: each Hono app is checked against the apps the config maps it to; one it maps to none is undecided.
        // Owners among all the repository's apps, then those this environment runs: an app absent here owns nothing here.
        const imagesOf = (app) => Array.isArray(rendered.get(app)) ? workloads(rendered.get(app)).flatMap((workload) => workload.containers.map((container) => imageName(container.image))) : [];
        const owners = new Map(extracted.apps.filter((source) => source.routes.length).map((source) => [source.location, servedBy(ctx.apps, ctx.config, source.location, { code, imagesOf })]));
        // An app with no roles, none of whose images the code map knows, may serve it as well.
        const unknown = ctx.apps.filter((app) => !Object.keys(ctx.config?.apps?.[app]?.roles ?? {}).length
          && imagesOf(app).length && imagesOf(app).every((image) => dirsFor(code, image) === undefined));
        for (const [location, served] of owners)
          if (ctx.apps.length > 1 && !unmapped.has(location) && (!served.length || unknown.some((app) => !served.includes(app)))) {
            unmapped.add(location);
            inconclusive.push({ kind: "app-unmapped", key: `unmapped/${location}`, environment, location, apps: ctx.apps });
          }
        const serves = (app, source) => (owners.get(source.location)?.includes(app) ?? false) && apps.includes(app);
        const result = evaluateEnvironment({ environment, apps, gateway: edge(rendered), policy: await authorizerPolicy(ctx, environment), extracted, serves });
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
        // Per app, by its file: a line shift is not a new route, and another app's route is not this one's.
        const file = (app) => fileOf(app.location);
        const before = new Set((await deps.extract(await deps.sources(ctx, ctx.base))).apps.flatMap((app) => app.routes.map((route) => `${file(app)} ${signature(route)}`)));
        for (const app of extracted.apps) {
          const added = publicApps.has(app.location) || unmapped.has(app.location) ? [] : app.routes.map(signature).filter((route) => !before.has(`${file(app)} ${route}`));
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
  "not-authorized": (finding) => {
    const at = (finding.shas ?? []).map((sha) => `\`${short(sha)}\``).join(", ");
    return {
      problem: `${finding.environment}'s authorizer (${at}) has no route for ${request(finding)}, so it answers 403`,
      action: `Add it to authorizer's ${POLICY_PATH} and release it to ${finding.environment} first`,
      // The routes say where to look; hosts and files are in the result.
      group: {
        key: `not-authorized ${finding.environment} ${(finding.shas ?? []).join(",")}`,
        summary: `${finding.environment}'s authorizer (${at}) has no route for these, so they answer 403`,
        item: signature(finding),
        action: `Add them to authorizer's ${POLICY_PATH} and release it to ${finding.environment} first`,
        places: false,
      },
    };
  },
  "rule-undecided": (finding) => ({
    problem: `Whether ${finding.environment} Traefik sends ${request(finding)} to ${finding.app} depends on a header, query or client matcher of IngressRoute \`${finding.ingress}\` on ${finding.host}`,
    action: "Check the route by hand",
  }),
  "entrance-unknown": (finding) => ({
    problem: `${finding.environment} Traefik sends requests to ${finding.app} through IngressRoute \`${finding.ingress}\`, whose rule names no \`Host\` to try ${finding.method ? request(finding) : "its routes"} on`,
    action: "Check the app's routes by hand",
  }),
  "samples-incomplete": (finding) => ({
    problem: `Not every ID shape ${request(finding)} accepts was tried in ${finding.environment}, and the samples tried do not settle whether it reaches ${finding.app}, or through the authorizer`,
    action: "Check the route by hand",
  }),
  "app-unmapped": (finding) => ({
    problem: `This repository deploys ${(finding.apps ?? []).join(", ")} in ${finding.environment}, and neither the code their images build nor \`roles\` paths in ${CONFIG_PATH} cover this Hono app, so which one serves its routes is unknown`,
    group: {
      key: `app-unmapped ${finding.environment} ${(finding.apps ?? []).join(",")}`,
      summary: `This repository deploys ${(finding.apps ?? []).join(", ")} in ${finding.environment}, and neither the code their images build nor \`roles\` paths in ${CONFIG_PATH} cover these Hono apps, so which app serves their routes is unknown`,
    },
    action: `Add its directory to \`apps.<app>.roles.<role>.paths\` of the app that runs it in ${CONFIG_PATH}, and give that app's workloads the role (\`apps.<app>.workloads.<deployment>.role\`), which the call allowlist reads too`,
  }),
  "app-unrouted": (finding) => ({
    problem: `This change adds ${(finding.routes ?? []).map((route) => `\`${route}\``).join(", ")} to an app no environment's Traefik routes to`,
    action: "If the app is meant to be public, route it in application-manifest first; an internal app needs nothing, as this shows only on the pull request that adds the route",
  }),
  "route-unresolved": (finding) => ({
    problem: `Cannot tell which route this registers: ${finding.reason}`,
    action: "Register routes on a router this repository creates, with constant paths, or check them by hand",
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
