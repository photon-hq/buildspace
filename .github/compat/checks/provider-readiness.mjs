// Provider readiness (ENG-5026): every RPC, message, field and enum value the
// code uses from another service's proto module must exist, with the same
// number, in the proto of every commit that service may run in the target
// environment; every Restate handler it calls must be served there.
//
// The code compiled against its SDK, so what the SDK has and the provider
// lacks, intersected with what the code uses, is what the usage list (the
// `usage` job's artifact) has and the provider's proto lacks. A module the
// repository publishes itself ships with the code and is not checked.
//
// Only what the change adds is reported: the usage list of each commit the
// environment runs of this repository is checked the same way, and a result
// every one of them shows too is counted, not listed (see call-allowlist.mjs).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mapLimit } from "../manifest.mjs";
import { moduleOf, missing, protoAt, providers, siteOf } from "../proto.mjs";
import { inAll, runningUsage } from "../running.mjs";

const short = (sha) => (sha ?? "").slice(0, 7);

/** Gaps that hide uses from this check: not the ones about client URLs. */
const usageGaps = (usage) => (usage.gaps ?? []).filter((gap) => !gap.gap.startsWith("binding-"));

/** The candidate commit's usage list, as the `usage` job left it. */
function collectedUsage(dir = join(process.env.OUT ?? ".", "collect")) {
  const path = join(dir, "usage.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** The modules a usage list uses SDKs of. */
function modulesUsed(usage) {
  const modules = new Set();
  for (const list of [usage.uses?.rpcs, usage.uses?.messages, usage.uses?.fields, usage.uses?.enums])
    for (const entry of list ?? []) {
      const module = moduleOf(entry.sdk)?.module;
      if (module) modules.add(module);
    }
  return [...modules].sort();
}

/** Builds and analyses at once: each is a fetch plus `buf build` or a TypeScript analysis. */
const PARALLEL = 4;

/**
 * Every commit an app may run in `environment`: { commits, unknown? }. A failed lookup
 * checks the declared commit and marks the history unknown, as `previousUnknown` does.
 */
async function runningCommitsOf(ctx, environment, app) {
  try {
    const running = await ctx.runningCommits(environment, app);
    return { commits: running.commits, ...(running.previousUnknown && { unknown: `commits before ${short(running.commits[0])}` }) };
  } catch (error) {
    const ref = ctx.deployments[environment]?.[app]?.ref;
    return { commits: ref ? [ref] : [], unknown: "running commits unknown", reason: error.message.split("\n")[0] };
  }
}

/** Every commit the apps of a repository may run in `environment`: [{ sha, apps }], and the apps whose history is unknown. */
async function runningOf(ctx, environment, apps) {
  const commits = new Map();
  const unknown = [];
  for (const app of apps) {
    const running = await runningCommitsOf(ctx, environment, app);
    if (running.unknown) unknown.push({ app, sha: running.commits[0], ...(running.reason && { reason: running.reason }) });
    for (const sha of running.commits) commits.set(sha, [...(commits.get(sha) ?? []), app]);
  }
  return { commits: [...commits].map(([sha, list]) => ({ sha, apps: list })), unknown };
}

async function protoFindings(ctx, deps, usage, environment, out) {
  for (const module of modulesUsed(usage)) {
    const provider = await deps.providers(ctx, environment, module);
    if (provider.none || provider.repository === ctx.repository) continue;
    const base = { module, environment };
    if (provider.unknown) {
      out.inconclusive.push({ kind: "provider-unknown", key: `${environment}/${module}`, ...base, reason: provider.unknown });
      continue;
    }
    const { repository, apps } = provider;
    const { commits, unknown } = await runningOf(ctx, environment, apps);
    for (const { app, sha, reason } of unknown)
      out.inconclusive.push({ kind: "running-unknown", key: `${environment}/${app}`, ...base, app, sha, reason });
    const built = await mapLimit(commits, PARALLEL, ({ sha }) =>
      Promise.resolve().then(() => deps.protoAt(ctx, repository, sha)).then((modules) => modules[module], (error) => ({ error: error.message.split("\n")[0] })));
    for (const [i, { sha, apps: running }] of commits.entries()) {
      const symbols = built[i];
      if (!symbols || symbols.error) {
        out.inconclusive.push({ kind: "proto-unreadable", key: `${environment}/${module}@${sha}`, ...base, repository, sha, reason: symbols?.error ?? "the commit does not declare the module" });
        continue;
      }
      for (const gap of missing(usage, symbols, module)) {
        const finding = {
          kind: `${gap.kind}-${gap.now === undefined ? "missing" : "renumbered"}`, key: `${environment}/${module}/${gap.symbol}`, ...base,
          symbol: gap.symbol, sdk: gap.entry.sdk, number: gap.entry.number, now: gap.now, repository, apps: running, sha, sites: gap.entry.sites?.length ?? 0, ...siteOf(gap.entry),
        };
        if (gap.ambiguous) out.inconclusive.push({ ...finding, kind: "field-ambiguous", reason: finding.kind });
        else {
          out.findings.push(finding);
          out.unmet.push({ type: "provider-has", environment, module, symbol: gap.symbol, ...(gap.now !== undefined && { number: gap.entry.number }) });
        }
      }
    }
  }
}

// A namespaced name (`*-orders`) and a literal one (`orders`) are different services at runtime.
const sameService = (a, b) => a.service === b.service && !a.namespaced === !b.namespaced;

/**
 * Restate: each handler called must be served by every running commit that defines its service,
 * and by this commit when it defines the service itself (the two ship together, as a proto module
 * the repository provides does, so its own running commits are not read).
 */
async function restateFindings(ctx, deps, usage, environment, out) {
  const calls = usage.uses?.restate ?? [];
  if (!calls.length) return;
  // ponytail: reads every running app's usage list, PARALLEL at a time; fast only once Produce has cached them in S3.
  const definitions = [];
  const unavailable = [];
  const lists = [];
  for (const [app, deployment] of Object.entries(ctx.deployments[environment] ?? {})) {
    if (deployment.repository === ctx.repository) continue;
    // History not known is a list not read: it may hold the commit that lacks the handler.
    const running = await runningCommitsOf(ctx, environment, app);
    if (running.unknown) unavailable.push(`${app} (${running.unknown})`);
    for (const sha of running.commits) lists.push({ app, sha, repository: deployment.repository });
  }
  const read = await mapLimit(lists, PARALLEL, ({ repository, sha }) => deps.usageOf(ctx, repository, sha).catch(() => undefined));
  for (const [i, { app, sha, repository }] of lists.entries()) {
    if (!read[i]) unavailable.push(`${app}@${short(sha)}`);
    for (const definition of read[i]?.provides?.restate ?? []) definitions.push({ ...definition, app, sha, repository });
  }
  for (const call of calls) {
    const where = { environment, service: call.service, handler: call.handler, ...siteOf(call) };
    if (call.service === null) {
      out.inconclusive.push({ kind: "restate-service-from-env", key: `${environment}/restate/${call.serviceEnv}/${call.handler}`, ...where, variable: call.serviceEnv });
      continue;
    }
    const own = (usage.provides?.restate ?? []).filter((definition) => sameService(definition, call));
    const serving = definitions.filter((definition) => sameService(definition, call));
    // A generic call whose method the analysis cannot read names no handler to look for.
    if (call.handler === null) {
      if (own.length && !serving.length) continue;
      out.inconclusive.push({ kind: "restate-handler-unread", key: `${environment}/restate/${call.namespaced ? "*-" : ""}${call.service}/?/${where.location ?? ""}`, ...where });
      continue;
    }
    const key = `${environment}/restate/${call.namespaced ? "*-" : ""}${call.service}/${call.handler}`;
    const undefinedHere = own.find((definition) => !definition.handlers?.includes(call.handler));
    if (undefinedHere) out.findings.push({ kind: "restate-handler-undefined", key: `${key}#own`, ...where, handlers: undefinedHere.handlers });
    if (!serving.length) {
      if (own.length) continue;
      out.inconclusive.push({ kind: "restate-service-unseen", key, ...where, unavailable });
      continue;
    }
    const lacking = serving.find((definition) => !definition.handlers?.includes(call.handler));
    if (lacking) {
      out.findings.push({ kind: "restate-handler-missing", key, ...where, app: lacking.app, sha: lacking.sha, repository: lacking.repository, handlers: lacking.handlers, ...(unavailable.length && { unavailable }) });
      out.unmet.push({ type: "provider-has", environment, restate: call.service, handler: call.handler });
    } else if (unavailable.length && !own.length) out.inconclusive.push({ kind: "restate-unread", key, ...where, unavailable });
  }
}

/** One per key, the first: several running commits lacking a symbol are one finding. */
const firstByKey = (list) => {
  const seen = new Set();
  return list.filter((entry) => entry.key === undefined || (!seen.has(entry.key) && seen.add(entry.key)));
};

/** Everything one usage list shows, in every environment the run checks. */
async function resultsOf(ctx, deps, usage) {
  const out = { findings: [], inconclusive: [], unmet: [] };
  for (const gap of usageGaps(usage)) out.inconclusive.push({ ...gap, kind: "usage-gap", key: `${gap.gap}/${gap.package ?? gap.service ?? gap.module ?? ""}`, location: siteOf(gap).location });
  for (const environment of ctx.environments) {
    await protoFindings(ctx, deps, usage, environment, out);
    await restateFindings(ctx, deps, usage, environment, out);
  }
  return { findings: firstByKey(out.findings), inconclusive: firstByKey(out.inconclusive), unmet: firstByKey(out.unmet.map((entry) => ({ ...entry, key: JSON.stringify(entry) }))).map(({ key: _, ...entry }) => entry) };
}

// For comparing two commits a gap is also its file: another file with the same gap is a new one.
const place = (entry) => entry.kind === "usage-gap" ? `gap:${entry.key}@${entry.sites?.[0]?.file ?? ""}` : `${entry.kind}:${entry.key}`;
const seen = (results) => new Set([...results.findings, ...results.inconclusive].map(place).concat(results.unmet.map((entry) => `unmet:${JSON.stringify(entry)}`)));

const DEFAULTS = {
  loadUsage: () => collectedUsage(),
  providers,
  protoAt: (ctx, repository, sha) => protoAt(ctx, repository, sha),
  // Loaded when used: the analysis needs TypeScript, which only the jobs that analyze install.
  usageOf: async (ctx, repository, sha) => (await import("../usage.mjs")).usageOf(ctx, repository, sha),
};

/** The check, with what it reads replaceable for tests. */
export function providerReadiness(overrides = {}) {
  const deps = { ...DEFAULTS, ...overrides };
  return {
    id: "provider-readiness",
    title: "Provider readiness",
    mode: "hint",
    applies: (repo) => !repo.manifest && repo.apps.length > 0,
    async evaluate(ctx) {
      const usage = deps.loadUsage(ctx);
      if (!usage) return { inconclusive: [{ kind: "usage-unavailable", repository: ctx.repository, sha: ctx.commit }] };
      const now = await resultsOf(ctx, deps, usage);
      // What each commit the environments run of this repository shows, against the same providers.
      const befores = [];
      for (const environment of ctx.environments)
        for (const app of ctx.apps.filter((name) => ctx.deployments[environment]?.[name])) {
          const lists = await runningUsage(ctx, deps.usageOf, environment, app);
          befores.push(inAll(await Promise.all((lists ?? []).map(async (list) => seen(await resultsOf(ctx, deps, list))))));
        }
      const before = inAll(befores);
      const fresh = (list) => list.filter((entry) => !before.has(place(entry)));
      const existing = [...now.findings, ...now.inconclusive].filter((entry) => before.has(place(entry)));
      return { findings: fresh(now.findings), inconclusive: fresh(now.inconclusive), unmet: now.unmet.filter((entry) => !before.has(`unmet:${JSON.stringify(entry)}`)), ...(existing.length && { existing }) };
    },
    guidance: GUIDANCE,
  };
}

const via = (finding) => finding.via ? ` through \`${finding.via.split("#")[0]}\`` : "";
const runs = (finding) => `${finding.environment} runs ${finding.repository} (${(finding.apps ?? []).join(", ")}) at \`${short(finding.sha)}\``;
const lacks = (what) => (finding) => ({
  problem: `The code uses ${what} \`${finding.symbol}\`${via(finding)} from \`${finding.sdk}\`; ${runs(finding)}, whose ${finding.module} does not have it`,
  action: `Release ${finding.repository} with it to ${finding.environment} first, or stop using it here`,
});
const renumbered = (what) => (finding) => ({
  problem: `The code uses ${what} \`${finding.symbol}\`${via(finding)} as number ${finding.number} (\`${finding.sdk}\`); ${runs(finding)}, where it is number ${finding.now}, so the two sides read each other's data wrong`,
  action: `Upgrade the SDK to the version ${finding.environment} runs, or have ${finding.repository} restore the number`,
});

const GUIDANCE = {
  "rpc-missing": lacks("RPC"),
  "message-missing": lacks("message"),
  "field-missing": lacks("field"),
  "enum-value-missing": lacks("enum value"),
  "field-renumbered": renumbered("field"),
  "enum-value-renumbered": renumbered("enum value"),
  "field-ambiguous": (finding) => ({
    problem: `The code uses \`${finding.symbol}\`${via(finding)}, which ${runs(finding)} ${finding.reason === "field-missing" ? "does not have" : `numbers ${finding.now}`}; the analysis could not tell which message's field it is`,
    action: "Check by hand, or exempt this finding",
  }),
  "restate-handler-missing": (finding) => ({
    problem: `The code calls Restate \`${finding.service}/${finding.handler}\`${via(finding)}; ${finding.environment} runs ${finding.app} at \`${short(finding.sha)}\`, which serves ${finding.service} without it (${(finding.handlers ?? []).map((name) => `\`${name}\``).join(", ") || "no handlers"})`,
    action: `Release ${finding.app} with the handler to ${finding.environment} first`,
  }),
  "restate-handler-undefined": (finding) => ({
    problem: `The code calls Restate \`${finding.service}/${finding.handler}\`${via(finding)}, and this commit defines ${finding.service} without it (${(finding.handlers ?? []).map((name) => `\`${name}\``).join(", ") || "no handlers"})`,
    action: "Define the handler, or call one the service has",
  }),
  "restate-service-unseen": (finding) => ({
    problem: `No app running in ${finding.environment} is seen to define Restate service \`${finding.service}\`, which the code calls${finding.unavailable?.length ? `; usage lists not read: ${finding.unavailable.join(", ")}` : ""}`,
    action: "Check that the service is deployed there, or re-run if usage lists were not read",
    group: {
      key: `restate-service-unseen ${finding.environment} ${(finding.unavailable ?? []).join(",")}`,
      summary: `No app running in ${finding.environment} is seen to define these Restate services, which the code calls${finding.unavailable?.length ? ` (usage lists not read: ${finding.unavailable.join(", ")})` : ""}`,
      item: finding.key?.split("/")[2] ?? finding.service,
      action: "Check that they are deployed there, or re-run if usage lists were not read",
    },
  }),
  "restate-unread": (finding) => ({
    problem: `Every running app seen to define Restate service \`${finding.service}\` serves \`${finding.handler}\`, which the code calls; usage lists not read: ${(finding.unavailable ?? []).join(", ")}`,
    action: "Re-run once they can be read, or check by hand that those commits serve the handler",
  }),
  "restate-handler-unread": (finding) => ({
    problem: `The code calls Restate service \`${finding.service}\`${via(finding)} with a handler name the analysis cannot read, so the check cannot tell whether ${finding.environment} serves it`,
    action: "Check by hand that the running service has the handler, or name it with a literal",
  }),
  "restate-service-from-env": (finding) => ({
    problem: `The code calls Restate handler \`${finding.handler}\` of a service named by \`${finding.variable}\`, which the check does not resolve`,
    action: "Check by hand that the service it names has the handler",
  }),
  "provider-unknown": (finding) => ({
    problem: `Cannot tell which service publishes ${finding.module} in ${finding.environment}: ${finding.reason}`,
    action: "Check that the module's repository is deployed there and the Compat App can read it",
  }),
  "proto-unreadable": (finding) => ({
    problem: `Cannot read ${finding.module} at ${finding.repository}@\`${short(finding.sha)}\`: ${finding.reason}`,
    action: "Re-run; if it persists, check that `buf build` works at that commit",
  }),
  "running-unknown": (finding) => ({
    problem: finding.reason
      ? `Which commits ${finding.environment} runs ${finding.app} at could not be read (${finding.reason}); only the declared \`${short(finding.sha)}\` was checked`
      : `${finding.environment} may still run ${finding.app} at a commit before \`${short(finding.sha)}\` that could not be read`,
    action: "Re-run; if it persists, check that the Compat App can read application-manifest",
  }),
  "usage-unavailable": (finding) => ({
    problem: `No usage list for ${finding.repository}@\`${short(finding.sha)}\``,
    action: "Open the usage job's log; re-run if it was a network error",
  }),
  "usage-gap": (finding) => ({
    problem: `The usage list cannot see some uses: ${finding.gap}${finding.package ? ` in \`${finding.package}\`` : ""}`,
    group: { key: `usage-gap ${finding.gap} ${finding.package ?? ""}`, summary: `The usage list cannot see some uses: ${finding.gap}${finding.package ? ` in \`${finding.package}\`` : ""}` },
    action: finding.gap === "manifest-missing" ? "Release the wrapper again with Buildspace so it ships dist/proto-usage.json, and upgrade to it" : "See .github/compat/proto-usage for what the gap means",
  }),
};

export default providerReadiness();
