// Call allowlist (ENG-5853): every RPC the code calls must be allowed by the
// callee's AuthorizationPolicy in the target environment, through the
// Service its URL variable names, and that Service must exist.
//
// On a service repository it checks the candidate commit's usage list (the
// `usage` job's artifact) against application-manifest's main. On an
// application-manifest pull request it checks the other way: what every
// running commit calls, before and after the change; only calls the change
// breaks are reported.
import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { ENVIRONMENTS } from "../../package-consumers/consumers.mjs";
import { parseYaml } from "../../blocks/check-production-dependencies/lockfiles.mjs";
import { dirsFor, runsIn } from "../code.mjs";
import { CONFIG_PATH } from "../config.mjs";
import { imageName } from "../config-check/images.mjs";
import { checkoutManifest, renderEnvironment, workloads } from "../manifest.mjs";
import { authorize, meshIndex, resolveUrl, serviceFacts } from "../policy.mjs";
import { ROOTS } from "../running.mjs";

const short = (sha) => (sha ?? "").slice(0, 7);
const at = (site) => site ? `${site.file}:${site.line}` : undefined;
const serviceOf = (rpc) => rpc.split("/")[1];

/** Whether a workload with `role` runs code in `file`: its role's paths, or code no role claims. */
export function runs(file, role, roles = {}) {
  const claimed = Object.entries(roles).filter(([, entry]) => entry.paths.some((glob) => matchesGlob(file, glob)));
  return !claimed.length || (Boolean(role) && claimed.some(([name]) => name === role));
}

/**
 * Which files a workload runs: by its role when the config maps roles, else
 * by the code its images build (code.mjs). `known` is false when neither
 * tells, and every file then counts.
 */
export function workloadCode(workload, usage, appConfig = {}) {
  if (Object.keys(appConfig.roles ?? {}).length) {
    const role = appConfig.workloads?.[workload.name]?.role;
    return { known: true, runs: (file) => runs(file, role, appConfig.roles) };
  }
  const found = workload.containers.map((container) => dirsFor(usage.code, imageName(container.image))).filter(Boolean);
  if (!found.length) return { known: false, runs: () => true };
  const dirs = found.flat();
  return { known: true, runs: (file) => runsIn(usage.code, dirs, file) };
}

/** The RPCs a workload's code calls, by proto service: Map<service, Map<rpc, sites>>. */
function callsOf(usage, runsFile) {
  const calls = new Map();
  for (const { rpc, sites } of usage.uses?.rpcs ?? []) {
    const mine = sites.filter((site) => runsFile(site.file));
    if (!mine.length) continue;
    const service = serviceOf(rpc);
    if (!calls.has(service)) calls.set(service, new Map());
    calls.get(service).set(rpc, mine);
  }
  return calls;
}

/** The URLs a workload's client for `service` may use: [{ variable?, holds, site }], or { untraced }. */
function targetsOf(usage, service, workload) {
  const bindings = (usage.bindings ?? []).filter((binding) => binding.service === service);
  if (!bindings.length) return { untraced: true };
  const targets = [];
  const seen = new Set();
  for (const binding of bindings) {
    const variable = binding.origin?.env;
    if (!variable) continue;
    for (const container of workload.containers) {
      // Not set here, but a source of unknown keys may set it.
      const holds = Object.hasOwn(container.env, variable) ? container.env[variable]
        : container.unknownEnvFrom?.length ? { unknown: true, from: container.unknownEnvFrom.join("`, `") } : undefined;
      const id = `${variable}=${JSON.stringify(holds)}`;
      if (!holds || seen.has(id)) continue;
      seen.add(id);
      targets.push({ variable, holds, site: binding.sites?.[0] });
    }
  }
  // A literal is the URL only when no variable in front of it is set.
  if (!targets.length) {
    for (const binding of bindings) {
      if (binding.origin?.literal !== undefined) targets.push({ holds: { value: binding.origin.literal }, site: binding.sites?.[0] });
      else if (binding.origin?.pattern !== undefined) targets.push({ holds: { pattern: binding.origin.pattern }, site: binding.sites?.[0] });
    }
  }
  // A client whose URL comes from no variable, literal or pattern the analysis knows.
  if (!bindings.some((binding) => binding.origin?.env || binding.origin?.literal !== undefined || binding.origin?.pattern !== undefined)) return { untraced: true };
  return { targets };
}

/**
 * The findings for one app's workloads in one environment, given what its
 * commit calls. Each finding's `key` identifies the call, so a reverse check
 * can tell which ones a change introduced.
 */
export function evaluateApp({ index, baseline, environment, app, workloads: list, usage, appConfig = {} }) {
  const findings = new Map();
  const inconclusive = new Map();
  const add = (map, finding) => { if (!map.has(finding.key)) map.set(finding.key, finding); };
  // A denial is certain unless another workload is allowed the same call (Service, port and RPC) from every site denied:
  // workloads of one image that split its code at run time (by role) differ only there.
  const siteKey = (site) => `${site.file}:${site.line}`;
  const allowed = new Map();
  const denied = [];
  // A repository that builds several images, none of which this workload is known to run: which calls are its is unknown.
  const images = usage.code?.count ?? 0;
  for (const workload of list) {
    const principal = `cluster.local/ns/${workload.namespace}/sa/${workload.serviceAccount}`;
    const code = workloadCode(workload, usage, appConfig);
    const unattributed = !code.known && images > 1;
    const base = { app, environment, workload: workload.name, principal };
    for (const [service, rpcs] of callsOf(usage, code.runs)) {
      const { untraced, targets } = targetsOf(usage, service, workload);
      if (untraced) {
        const [rpc, sites] = rpcs.entries().next().value;
        add(inconclusive, { kind: "url-untraced", key: `${environment}/${app}/${service}`, ...base, service, rpc, location: at(sites[0]) });
        continue;
      }
      for (const { variable, holds, site } of targets) {
        const where = { ...base, variable, location: at(site) };
        if (holds.value === undefined) {
          add(inconclusive, { kind: "url-unreadable", key: `${environment}/${app}/${workload.name}/${variable ?? holds.pattern}`, ...where, holds });
          continue;
        }
        const resolved = resolveUrl(index, holds.value, workload.namespace, baseline);
        if (resolved.external) continue;
        if (resolved.missing) {
          const namespace = resolved.key?.split("/")[0];
          // A callee whose app did not render may well have the Service.
          const unseen = index.failed.length && namespace && !index.namespaces.has(namespace);
          add(unseen ? inconclusive : findings, {
            kind: unseen ? "callee-unrendered" : "url-no-service",
            key: `${environment}/${app}/${workload.name}/${variable ?? holds.value}`, ...where, service: resolved.key, url: holds.value, reason: resolved.missing, failed: index.failed,
          });
          continue;
        }
        for (const [rpc, sites] of rpcs) {
          const call = `${resolved.key}:${resolved.port.port}${rpc}`;
          const result = authorize(index, resolved, { principal, path: rpc });
          if (result.decision === "allow") {
            // A workload whose code is unknown is credited with no site: it may run none of them.
            if (unattributed) continue;
            if (!allowed.has(call)) allowed.set(call, []);
            allowed.get(call).push({ workload: workload.name, sites: new Set(sites.map(siteKey)) });
            continue;
          }
          const finding = {
            ...base, variable, service: resolved.key, rpc, hop: result.hop, policy: result.policy, allows: result.allows,
            reason: result.reason, location: at(sites[0]), sites: sites.length,
            key: `${environment}/${principal}->${resolved.key}${rpc}`,
          };
          // The key stays the denial's, so a change that tells the code apart compares with it.
          if (result.decision === "deny") denied.push({ finding, unattributed, sites, call });
          else add(inconclusive, { kind: "policy-undecided", ...finding });
        }
      }
    }
  }
  for (const { finding, unattributed, sites, call } of denied) {
    const allowedFor = (allowed.get(call) ?? [])
      .find((other) => other.workload !== finding.workload && sites.every((site) => other.sites.has(siteKey(site))))?.workload;
    if (unattributed) add(inconclusive, { ...finding, kind: "code-unattributed" });
    else if (allowedFor) add(inconclusive, { ...finding, kind: "allowed-elsewhere", allowedFor });
    else add(findings, { kind: "not-allowed", ...finding });
  }
  return { findings: [...findings.values()], inconclusive: [...inconclusive.values()] };
}

/** The commit a retained Restate revision runs, when its version label is one (not a release like v1.51.0). */
export const revisionCommit = (workload) => /^[0-9a-f]{40}$/.test(workload.version ?? "") ? workload.version : undefined;

/**
 * A retained Restate revision runs an older commit than the deployment-ref:
 * the operator's (app.kubernetes.io/version, the commit) or one pinned by hand
 * (photon.codes/callback-revision or photon.codes/restate-revision, an image only).
 */
export const retained = (workload) => Boolean(revisionCommit(workload)
  || workload.labels?.["photon.codes/callback-revision"] || workload.labels?.["photon.codes/restate-revision"]);

/** Gaps in a usage list that leave calls unknown. Restate's are not this check's. */
const usageGaps = (usage) => (usage.gaps ?? []).filter((gap) => !gap.gap.startsWith("restate-"));

/** The candidate commit's usage list, as the `usage` job left it. */
function collectedUsage(dir = join(process.env.OUT ?? ".", "collect")) {
  const path = join(dir, "usage.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

async function forward(ctx, deps) {
  const findings = [];
  const inconclusive = [];
  const unmet = [];
  const usage = deps.loadUsage(ctx);
  if (!usage) return { inconclusive: [{ kind: "usage-unavailable", repository: ctx.repository, sha: ctx.commit }] };
  for (const gap of usageGaps(usage)) inconclusive.push({ ...gap, kind: "usage-gap", key: `${gap.gap}/${gap.package ?? gap.service ?? ""}`, location: at(gap.sites?.[0]) });
  const dir = await deps.checkout(ctx, "main");
  for (const environment of ctx.environments) {
    const rendered = await deps.render(dir, environment);
    const index = meshIndex(rendered);
    for (const app of ctx.apps) {
      if (!ctx.deployments[environment]?.[app]) continue;
      const objects = rendered.get(app);
      if (!Array.isArray(objects)) {
        inconclusive.push({ kind: "app-unrendered", key: `${environment}/${app}`, app, environment, reason: objects?.error ?? "not in application-manifest" });
        continue;
      }
      // Retained Restate revisions run older commits, not this one.
      const result = evaluateApp({ index, environment, app, workloads: workloads(objects).filter((workload) => !retained(workload)), usage, appConfig: ctx.config.apps?.[app] });
      findings.push(...result.findings);
      inconclusive.push(...result.inconclusive);
      for (const finding of result.findings)
        if (finding.kind === "not-allowed") unmet.push({ type: "allowed", environment, principal: finding.principal, service: finding.service, rpc: finding.rpc });
    }
  }
  return { findings, inconclusive, unmet };
}

/** The objects that decide an app's calls in one environment; equal before and after means unaffected. */
function appFacts(index, objects) {
  const list = workloads(objects);
  const keys = new Set();
  for (const workload of list) for (const container of workload.containers)
    for (const holds of Object.values(container.env)) {
      if (holds.value === undefined || !/^[a-z]+:\/\//.test(holds.value)) continue;
      const resolved = resolveUrl(index, holds.value, workload.namespace);
      if (resolved.key) keys.add(resolved.key);
    }
  return { list, keys };
}

async function reverse(ctx, deps) {
  const findings = [];
  const inconclusive = [];
  const unmet = [];
  const { base, head } = ctx.manifest;
  const [before, after] = [await deps.checkout(ctx, base), await deps.checkout(ctx, head)];
  const changed = (await ctx.git("diff", "--name-only", base, head)).split("\n").filter(Boolean);
  for (const [environment] of ENVIRONMENTS) {
    const [renderedBefore, renderedAfter] = [await deps.render(before, environment), await deps.render(after, environment)];
    const [indexBefore, indexAfter] = [meshIndex(renderedBefore), meshIndex(renderedAfter)];
    for (const [app, objects] of renderedAfter) {
      const deployment = ctx.deployments[environment]?.[app];
      const old = renderedBefore.get(app);
      if (!deployment) continue;
      // After the change it does not build: what it calls cannot be checked. One that did not build before either is not this change's.
      if (!Array.isArray(objects)) {
        if (!old?.error) inconclusive.push({ kind: "app-unrendered", key: `${environment}/${app}`, app, environment, reason: objects?.error ?? "not in application-manifest" });
        continue;
      }
      if (!Array.isArray(old)) continue;
      const factsBefore = appFacts(indexBefore, old);
      const factsAfter = appFacts(indexAfter, objects);
      const keys = [...new Set([...factsBefore.keys, ...factsAfter.keys])].sort();
      const fingerprint = (index, facts) => JSON.stringify([facts.list.map(({ name, namespace, serviceAccount, version, labels, containers }) =>
        [name, namespace, serviceAccount, version, labels, containers.map((container) => [container.env, container.unknownEnvFrom,
          // A revision pinned by hand is its image: a new one is other code.
          !revisionCommit({ version }) && retained({ labels }) ? container.image : undefined])]), keys.map((key) => serviceFacts(index, key))]);
      if (fingerprint(indexBefore, factsBefore) === fingerprint(indexAfter, factsAfter)) continue;
      // Code the analysis cannot read is never fetched: what it calls stays undecided.
      if (ctx.config.unanalyzed?.includes(deployment.repository)) {
        inconclusive.push({ kind: "usage-gap", key: `${deployment.repository}@${deployment.ref}/not-typescript/`, gap: "not-typescript", app, environment, sha: deployment.ref, location: undefined });
        continue;
      }
      // Every commit that may run: the declared ones, and retained Restate revisions.
      const running = await ctx.runningCommits(environment, app);
      if (running.previousUnknown)
        inconclusive.push({ kind: "running-unknown", key: `${environment}/${app}`, app, environment, sha: running.commits[0] });
      const commits = [...running.commits.map((sha) => ({ sha })),
        ...factsAfter.list.filter(revisionCommit).map((workload) => ({ sha: revisionCommit(workload), revision: workload.name }))];
      // A revision pinned by hand names no commit, so what it calls is unknown.
      for (const workload of factsAfter.list.filter((entry) => !revisionCommit(entry) && retained(entry)))
        inconclusive.push({ kind: "revision-unknown", key: `${environment}/${app}/${workload.name}`, app, environment, revision: workload.name });
      for (const { sha, revision } of commits) {
        let usage;
        try {
          usage = await deps.usageOf(ctx, deployment.repository, sha);
        } catch (error) {
          inconclusive.push({ kind: "usage-unavailable", key: `${deployment.repository}@${sha}`, repository: deployment.repository, sha, app, environment, reason: error.message.split("\n")[0] });
          continue;
        }
        // The caller's roles, as that commit declares them; its exemptions are for its own pull requests.
        const appConfig = await ctx.readFile(deployment.repository, sha, CONFIG_PATH)
          .then((text) => parseYaml(text ?? "")?.apps?.[app] ?? {}, () => ({}));
        for (const gap of usageGaps(usage))
          inconclusive.push({ ...gap, kind: "usage-gap", key: `${deployment.repository}@${sha}/${gap.gap}/${gap.package ?? gap.service ?? ""}`, app, environment, sha, location: undefined });
        const pick = (list) => list.filter((workload) => revision ? workload.name === revision : !retained(workload));
        const was = evaluateApp({ index: indexBefore, environment, app, workloads: pick(factsBefore.list), usage, appConfig });
        const now = evaluateApp({ index: indexAfter, baseline: indexBefore, environment, app, workloads: pick(factsAfter.list), usage, appConfig });
        const known = new Set([...was.findings, ...was.inconclusive].map((finding) => finding.key));
        // Keep the old denial in known, but never replay a sibling's obsolete allowance.
        const undecided = new Map(was.inconclusive
          .filter((finding) => finding.kind !== "allowed-elsewhere")
          .map((finding) => [finding.key, finding]));
        // A workload whose own allowance the change removes is broken, whichever sibling is still allowed.
        const failing = [...now.findings, ...now.inconclusive.filter((finding) => finding.kind === "allowed-elsewhere").map((finding) => ({ ...finding, kind: "not-allowed" }))];
        for (const finding of failing) {
          // Undecided before, failing after: whether the change broke it is undecided too.
          if (undecided.has(finding.key) && !was.findings.some((before) => before.key === finding.key)) {
            inconclusive.push({ ...undecided.get(finding.key), key: `${finding.key}@${sha}`, sha, location: undefined });
            continue;
          }
          if (known.has(finding.key)) continue;
          const namespace = (finding.service ?? finding.url ?? "").split(/[/.]/)[0];
          const location = changed.find((path) => namespace && path.split("/").includes(namespace)) ?? changed[0];
          findings.push({ ...finding, kind: finding.kind === "not-allowed" ? "still-called" : "url-broken", key: `${finding.key}@${sha}`, sha, revision, repository: deployment.repository, callerLocation: finding.location, location });
          if (finding.kind === "not-allowed") unmet.push({ type: "not-called", environment, service: app, rpc: finding.rpc });
        }
        for (const finding of now.inconclusive) if (finding.kind !== "allowed-elsewhere" && !known.has(finding.key)) inconclusive.push({ ...finding, sha, location: undefined });
      }
    }
  }
  return { findings, inconclusive, unmet };
}

const DEFAULTS = {
  loadUsage: () => collectedUsage(),
  checkout: (ctx, ref) => checkoutManifest(ctx, ref),
  render: (dir, environment) => renderEnvironment(dir, environment),
  // Loaded when used: the analysis needs TypeScript, which only the check job installs.
  usageOf: async (ctx, repository, sha) => (await import("../usage.mjs")).usageOf(ctx, repository, sha),
};

/** The check, with what it reads replaceable for tests. */
export function callAllowlist(overrides = {}) {
  const deps = { ...DEFAULTS, ...overrides };
  return {
    id: "call-allowlist",
    title: "Call allowlist",
    mode: "hint",
    applies: (repo) => Boolean(repo.manifest) || repo.apps.length > 0,
    evaluate(ctx) {
      // Rendered once per run.
      const renders = new Map();
      const render = (dir, environment) => {
        const key = `${dir}\0${environment}`;
        if (!renders.has(key)) renders.set(key, deps.render(dir, environment));
        return renders.get(key);
      };
      return (ctx.manifest ? reverse : forward)(ctx, { ...deps, render });
    },
    guidance: GUIDANCE,
  };
}

const policyFile = (finding) => `${ROOTS[finding.environment]}/${finding.service?.split("/")[0]}/`;
const named = (finding) => finding.allows?.length ? ` (\`${finding.allows.join("`, `")}\`)` : "";

/** The proto service and method of a gRPC path (`/pkg.Service/Method`). */
const rpcParts = (rpc) => {
  const [, service = "", method = ""] = String(rpc ?? "").split("/");
  return { service, method };
};

const GUIDANCE = {
  "not-allowed": (finding) => ({
    problem: `${finding.environment} ${finding.service} does not allow ${finding.app}'s \`${finding.workload}\` (\`${finding.principal}\`) to call \`${finding.rpc}\`${finding.policy ? `: denied by \`${finding.policy}\`` : ""}`,
    action: `Merge an application-manifest pull request first that adds \`${finding.rpc}\` for this principal to the policy for Service \`${finding.service}\`${named(finding)} under ${policyFile(finding)}; if another role runs this code, map roles in ${CONFIG_PATH}`,
    group: {
      key: `not-allowed ${finding.environment} ${finding.app} ${finding.workload} ${finding.principal} ${finding.service} ${rpcParts(finding.rpc).service} ${finding.policy ?? ""}`,
      summary: `${finding.environment} \`${finding.service}\` does not allow ${finding.app}'s \`${finding.workload}\` to call these RPCs of \`${rpcParts(finding.rpc).service}\`${finding.policy ? `, denied by \`${finding.policy}\`` : ""}`,
      item: rpcParts(finding.rpc).method,
      action: `Merge an application-manifest pull request first that adds them for \`${finding.principal}\` to the policy for Service \`${finding.service}\`${named(finding)} under ${policyFile(finding)}; if another role runs this code, map roles in ${CONFIG_PATH}`,
    },
  }),
  "url-no-service": (finding) => ({
    problem: `${finding.variable ? `\`${finding.variable}\`` : "The URL in the code"} of ${finding.environment} \`${finding.workload}\` is \`${finding.url}\`: ${finding.reason}`,
    action: finding.variable ? `Point \`${finding.variable}\` at the callee's Service in application-manifest, or create that Service first`
      : `Create that Service first, or set the client's URL variable in application-manifest`,
  }),
  "still-called": (finding) => ({
    problem: `${finding.environment} runs ${finding.app} at \`${short(finding.sha)}\`${finding.revision ? ` (Restate revision \`${finding.revision}\`)` : ""}, which calls \`${finding.rpc}\` (${finding.repository} ${finding.callerLocation ?? ""}); after this change ${finding.service} no longer allows \`${finding.principal}\``,
    action: `Keep the path until ${finding.app} stops calling it and that version runs in ${finding.environment}`,
  }),
  "url-broken": (finding) => ({
    problem: `After this change \`${finding.variable}\` of ${finding.environment} \`${finding.workload}\` (${finding.app} at \`${short(finding.sha)}\`) is \`${finding.url}\`: ${finding.reason}`,
    action: `Keep the Service, or point \`${finding.variable}\` at the new one in the same change`,
  }),
  "url-untraced": (finding) => ({
    problem: `Cannot tell which URL ${finding.app}'s client for \`${finding.service}\` uses (it calls \`${finding.rpc}\`)`,
    action: "Build the client's baseUrl from an env var (e.g. process.env.X_SERVICE_URL) so the check can follow it",
  }),
  "url-unreadable": (finding) => ({
    problem: `\`${finding.variable ?? finding.holds?.pattern}\` of ${finding.environment} \`${finding.workload}\` is not a plain value in the manifest (${finding.holds?.secret ? `from Secret \`${finding.holds.from}\`` : finding.holds?.pattern ? "a computed URL" : finding.holds?.from ? `may come from \`${finding.holds.from}\`, whose keys are unknown` : "unknown"})`,
    action: "Set service URLs as plain env values in application-manifest",
  }),
  "callee-unrendered": (finding) => ({
    problem: `\`${finding.variable}\` names ${(finding.reason ?? "").replace(/^no Service /, "")}, and ${(finding.failed ?? []).join(", ")} did not render in ${finding.environment}`,
    action: "Fix the kustomize build of those apps, or exempt this finding",
  }),
  "code-unattributed": (finding) => ({
    problem: `${finding.environment} ${finding.service} does not allow ${finding.app}'s \`${finding.workload}\` to call \`${finding.rpc}\`, and which of the repository's images that workload runs is unknown, so whether it makes this call is too`,
    action: `Publish the image through buildspace's publish-image.yml, name its Dockerfile in \`apps.<app>.images\`, or map roles in ${CONFIG_PATH}`,
    group: {
      key: `code-unattributed ${finding.environment} ${finding.app} ${finding.workload} ${finding.service} ${rpcParts(finding.rpc).service}`,
      summary: `${finding.environment} \`${finding.service}\` does not allow ${finding.app}'s \`${finding.workload}\` to call these RPCs of \`${rpcParts(finding.rpc).service}\`, and which of the repository's images that workload runs is unknown`,
      item: rpcParts(finding.rpc).method,
    },
  }),
  "allowed-elsewhere": (finding) => ({
    problem: `${finding.environment} ${finding.service} does not allow ${finding.app}'s \`${finding.workload}\` to call \`${finding.rpc}\`, but \`${finding.allowedFor}\` may make that call from the same code, so it depends on which of them runs it`,
    action: `If \`${finding.workload}\` runs this code, allow the call for \`${finding.principal}\` in application-manifest first; if not, map roles in ${CONFIG_PATH}`,
    group: {
      key: `allowed-elsewhere ${finding.environment} ${finding.app} ${finding.workload} ${finding.allowedFor} ${finding.service} ${rpcParts(finding.rpc).service}`,
      summary: `${finding.environment} \`${finding.service}\` does not allow ${finding.app}'s \`${finding.workload}\` to call these RPCs of \`${rpcParts(finding.rpc).service}\`, which \`${finding.allowedFor}\` may call from the same code`,
      item: rpcParts(finding.rpc).method,
    },
  }),
  "policy-undecided": (finding) => ({
    problem: `Whether ${finding.service} lets \`${finding.principal}\` call \`${finding.rpc}\` depends on what the manifest cannot tell${finding.policy ? ` (\`${finding.policy}\`)` : ""}${finding.reason ? `: ${finding.reason}` : ""}`,
    action: "Check the policy by hand; ipBlocks, JWT and `when` conditions are not evaluated",
  }),
  "usage-unavailable": (finding) => ({
    problem: `No usage list for ${finding.repository}@\`${short(finding.sha)}\`${finding.reason ? `: ${finding.reason}` : ""}`,
    action: "Open the usage job's log (or this job's, for a running commit); re-run if it was a network error",
  }),
  "usage-gap": (finding) => ({
    problem: `The usage list cannot see some calls: ${finding.gap}${finding.package ? ` in \`${finding.package}\`` : ""}${finding.sha ? ` (${finding.app} at \`${short(finding.sha)}\`)` : ""}`,
    group: {
      key: `usage-gap ${finding.gap} ${finding.package ?? ""}`,
      summary: `The usage list cannot see some calls: ${finding.gap}${finding.package ? ` in \`${finding.package}\`` : ""}`,
      // A running commit's gap has no location here: name whose it is.
      item: finding.sha ? `${finding.app} at ${short(finding.sha)}` : undefined,
    },
    action: finding.gap === "manifest-missing" ? "Release the wrapper again with Buildspace so it ships dist/proto-usage.json, and upgrade to it" : "See .github/compat/proto-usage for what the gap means",
  }),
  "revision-unknown": (finding) => ({
    problem: `${finding.environment} ${finding.app} keeps \`${finding.revision}\`, pinned by image digest, whose commit and so whose calls are unknown`,
    action: "Check by hand that it does not call what this change removes, or remove the revision once Restate no longer needs it",
  }),
  "app-unrendered": (finding) => ({
    problem: `${finding.environment} ${finding.app} did not render: ${finding.reason}`,
    action: "Fix its kustomize build in application-manifest",
  }),
  "running-unknown": (finding) => ({
    problem: `${finding.environment} may still run ${finding.app} at a commit before \`${short(finding.sha)}\` that could not be read`,
    action: "Re-run; if it persists, check that the Compat App can read application-manifest",
  }),
};

export default callAllowlist();
