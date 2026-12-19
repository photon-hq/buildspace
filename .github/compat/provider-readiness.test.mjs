import assert from "node:assert/strict";
import { test } from "node:test";
import { providerReadiness } from "./checks/provider-readiness.mjs";
import { symbolsOf } from "./proto.mjs";
import { image, usageOf } from "./proto.test.mjs";

const MODULE = "buf.build/photon-hq/catalog";
const CATALOG = "photon-hq/catalog";
const [OLD, NEW] = ["1".repeat(40), "2".repeat(40)];

/** A check context: catalog deployed in `environment`, running `commits` (the first declared). */
function context({ commits = [OLD], previousUnknown = false, environment = "staging", extra = {} } = {}) {
  return {
    repository: "photon-hq/storefront", commit: "f".repeat(40), environments: [environment], apps: ["storefront-service"],
    deployments: { [environment]: {
      "catalog-service": { repository: CATALOG, ref: commits[0] },
      "storefront-service": { repository: "photon-hq/storefront", ref: "e".repeat(40) },
      ...extra,
    } },
    runningCommits: async (_environment, app) => app.startsWith("catalog") ? { commits, previousUnknown } : { commits: ["9".repeat(40)] },
  };
}

const provider = async (_ctx, _environment, module) => module === MODULE ? { repository: CATALOG, apps: ["catalog-service"] }
  : module === "buf.build/photon-hq/auth" ? { unknown: "declared by photon-hq/auth, photon-hq/auth-v2" } : { none: true };
const check = (usage, protos, overrides = {}) => providerReadiness({
  loadUsage: () => usage,
  providers: provider,
  protoAt: async (_ctx, _repository, sha) => protos[sha] ?? {},
  // What storefront runs cannot be read, so every result is the candidate's.
  usageOf: async () => { throw new Error("not cached"); },
  ...overrides,
});

test("a caller that ships a new RPC before its provider runs it fails, and passes once the provider does", async () => {
  // The shape of a real incident: the caller's SDK has the RPC, the provider's running commit does not yet.
  const usage = usageOf({ rpcs: ["Get", "Lookup"] });
  usage.uses.rpcs[1].sites = [{ file: "apps/service/src/catalog-client.ts", line: 105 }];
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ rpcs: ["Get"] })) }, [NEW]: { [MODULE]: symbolsOf(image({ rpcs: ["Get", "Lookup"] })) } };

  const failing = await check(usage, protos).evaluate(context({ commits: [OLD], environment: "production" }));
  assert.deepEqual(failing.findings.map(({ kind, symbol, location, sha }) => ({ kind, symbol, location, sha })), [{
    kind: "rpc-missing", symbol: "/photon.catalog.v1.CatalogService/Lookup", location: "apps/service/src/catalog-client.ts:105", sha: OLD,
  }]);
  assert.deepEqual(failing.unmet, [{ type: "provider-has", environment: "production", module: MODULE, symbol: "/photon.catalog.v1.CatalogService/Lookup" }]);
  const { problem, action } = check().guidance["rpc-missing"](failing.findings[0]);
  assert.match(problem, /production runs photon-hq\/catalog \(catalog-service\) at `1111111`/);
  assert.match(action, /Release photon-hq\/catalog with it to production first/);

  const passing = await check(usage, protos).evaluate(context({ commits: [NEW], environment: "production" }));
  assert.deepEqual(passing.findings, []);
  assert.deepEqual(passing.inconclusive, []);
});

test("only what the change adds to the commit the environment runs is reported", async () => {
  const gap = { gap: "module-unresolved", package: "@acme/hub", sites: [{ file: "src/hub.ts", line: 2 }] };
  const candidate = { ...usageOf({ rpcs: ["Get", "Lookup"] }), gaps: [gap] };
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ rpcs: ["Get"] })) } };
  const asked = [];
  const run = (running, ctx = context()) => check(candidate, protos, { usageOf: async (_ctx, repository, sha) => { asked.push(`${repository}@${sha[0]}`); return running(); } }).evaluate(ctx);
  const shape = (result) => [result.findings.map((finding) => finding.kind), result.inconclusive.map((finding) => finding.kind), (result.existing ?? []).map((finding) => finding.kind), result.unmet.length];

  // What storefront runs already uses the RPC the provider lacks, and has the same gap.
  assert.deepEqual(shape(await run(() => candidate)), [[], [], ["rpc-missing", "usage-gap"], 0]);
  assert.deepEqual(asked, ["photon-hq/storefront@9"]);
  // It used only what the provider has: the missing RPC and the gap are the change's.
  assert.deepEqual(shape(await run(() => usageOf({ rpcs: ["Get"] }))), [["rpc-missing"], ["usage-gap"], [], 1]);
  // The same gap in another file is a new one.
  assert.deepEqual(shape(await run(() => ({ ...candidate, gaps: [{ ...gap, sites: [{ file: "src/other.ts", line: 2 }] }] }))), [[], ["usage-gap"], ["rpc-missing"], 0]);
  // A running commit that cannot be read, or is unknown, proves nothing was there.
  assert.deepEqual(shape(await run(() => { throw new Error("not cached"); })), [["rpc-missing"], ["usage-gap"], [], 1]);
  const unknown = { ...context(), runningCommits: async (_environment, app) => app.startsWith("catalog") ? { commits: [OLD] } : { commits: ["9".repeat(40)], previousUnknown: true } };
  assert.deepEqual(shape(await run(() => candidate, unknown)), [["rpc-missing"], ["usage-gap"], [], 1]);
});

test("a provider app whose running commits cannot be listed is undecided; its declared commit is still checked", async () => {
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ rpcs: ["Get"] })) } };
  const ctx = { ...context(), runningCommits: async () => { throw new Error("manifest unreadable"); } };
  const result = await check(usageOf({ rpcs: ["Get", "Put"] }), protos).evaluate(ctx);
  assert.deepEqual(result.findings.map(({ kind, sha }) => [kind, sha]), [["rpc-missing", OLD]]);
  assert.deepEqual(result.inconclusive.map(({ kind, app, reason }) => [kind, app, reason]), [["running-unknown", "catalog-service", "manifest unreadable"]]);
  assert.match(check().guidance["running-unknown"](result.inconclusive[0]).problem, /could not be read \(manifest unreadable\); only the declared `1111111` was checked/);
});

test("a symbol one possibly running commit lacks is one finding, named by that commit; others pass", async () => {
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ rpcs: ["Get"] })) }, [NEW]: { [MODULE]: symbolsOf(image({ rpcs: ["Get", "Put"] })) } };
  const usage = usageOf({ rpcs: ["Get", "Put"] });
  const result = await check(usage, protos).evaluate(context({ commits: [NEW, OLD] }));
  assert.deepEqual(result.findings.map(({ kind, symbol, sha }) => [kind, symbol, sha]), [["rpc-missing", "/photon.catalog.v1.CatalogService/Put", OLD]]);
});

test("the SDK's unused additions are not reported; renumbered fields and enum values are", async () => {
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ fields: [["id", 1], ["name", 3]], values: [["COLOR_UNSPECIFIED", 0], ["COLOR_RED", 2]] })) } };
  const usage = usageOf({ rpcs: ["Get"], messages: ["Line"], fields: [["Line", "id", 1], ["Line", "name", 2]], enums: [["COLOR_RED", 1]] });
  const result = await check(usage, protos).evaluate(context());
  assert.deepEqual(result.findings.map(({ kind, symbol, number, now }) => [kind, symbol, number, now]), [
    ["field-renumbered", "photon.catalog.v1.Line.name", 2, 3],
    ["enum-value-renumbered", "photon.catalog.v1.Color.COLOR_RED", 1, 2],
  ]);
  assert.match(check().guidance["field-renumbered"](result.findings[0]).problem, /as number 2; .* where it is number 3/);
});

test("a use through a wrapper names the wrapper", async () => {
  const usage = usageOf({ rpcs: ["Put"] });
  usage.uses.rpcs[0].sites = [{ file: "src/send.ts", line: 9, via: "@photon-hq/catalog-client@0.5.0#send" }];
  const [finding] = (await check(usage, { [OLD]: { [MODULE]: symbolsOf(image()) } }).evaluate(context())).findings;
  assert.equal(finding.via, "@photon-hq/catalog-client@0.5.0#send");
  assert.match(check().guidance["rpc-missing"](finding).problem, /through `@photon-hq\/catalog-client@0.5.0`/);
});

test("undecided: unknown provider, earlier commits unknown, a proto that does not build, an ambiguous field, no usage list", async () => {
  const usage = usageOf({ rpcs: ["Get"], fields: [["Line", "email", 4, { ambiguous: true }]] });
  usage.uses.rpcs.push({ rpc: "/photon.auth.v1.AuthService/Check", sdk: "@buf/photon-hq_auth.bufbuild_es@2.0.0-20260101000000-aaaaaaaaaaaa.1", sites: [] });
  const protos = { [OLD]: { [MODULE]: symbolsOf(image()) }, [NEW]: { [MODULE]: { error: "a.proto:1:1: syntax error" } } };
  const result = await check(usage, protos).evaluate(context({ commits: [OLD, NEW], previousUnknown: true }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map(({ kind, key }) => [kind, key]), [
    ["provider-unknown", "staging/buf.build/photon-hq/auth"],
    ["running-unknown", "staging/catalog-service"],
    ["field-ambiguous", "staging/buf.build/photon-hq/catalog/photon.catalog.v1.Line.email"],
    ["proto-unreadable", `staging/buf.build/photon-hq/catalog@${NEW}`],
  ]);
  for (const finding of result.inconclusive) assert.ok(check().guidance[finding.kind](finding).problem);
  assert.deepEqual(await check(undefined, {}).evaluate(context()), { inconclusive: [{ kind: "usage-unavailable", repository: "photon-hq/storefront", sha: "f".repeat(40) }] });
});

test("a module the repository publishes itself ships with the code and is not checked", async () => {
  const result = await check(usageOf({ rpcs: ["Put"] }), {}, { providers: async () => ({ repository: "photon-hq/storefront", apps: ["storefront-service"] }) }).evaluate(context());
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [] });
});

test("Restate: a handler the running definition lacks fails; one it has passes; unseen or env-named services are undecided", async () => {
  const usage = usageOf();
  usage.uses.restate = [
    { service: "notify", handler: "send", kind: "object", sites: [{ file: "src/r.ts", line: 1 }] },
    { service: "notify", handler: "react", kind: "object", sites: [{ file: "src/r.ts", line: 2 }] },
    { service: "billing", handler: "charge", kind: "service", sites: [{ file: "src/r.ts", line: 3 }] },
    { service: null, serviceEnv: "WORKER_SERVICE", handler: "run", kind: "workflow", sites: [{ file: "src/r.ts", line: 4 }] },
    { service: "notify", handler: null, kind: "generic", sites: [] },
    // A service this commit defines itself ships with the call.
    { service: "outbox", handler: "flush", kind: "object", sites: [{ file: "src/r.ts", line: 5 }] },
    { service: "outbox", handler: null, kind: "generic", sites: [] },
  ];
  usage.provides = { ...usage.provides, restate: [{ service: "outbox", kind: "object", handlers: ["flush"] }] };
  const lists = { [`photon-hq/notify@${"9".repeat(40)}`]: { provides: { restate: [{ service: "notify", kind: "object", handlers: ["send"] }] } } };
  const result = await check(usage, {}, {
    usageOf: async (_ctx, repository, sha) => {
      if (repository === CATALOG) throw new Error("cannot analyze");
      return lists[`${repository}@${sha}`] ?? { provides: { restate: [] } };
    },
  }).evaluate(context({ extra: { "notify-worker": { repository: "photon-hq/notify", ref: "9".repeat(40) } } }));
  assert.deepEqual(result.findings.map(({ kind, service, handler, app, location }) => [kind, service, handler, app, location]),
    [["restate-handler-missing", "notify", "react", "notify-worker", "src/r.ts:2"]]);
  assert.deepEqual(result.inconclusive.map(({ kind, key, unavailable }) => [kind, key, unavailable]), [
    // `send` is served, but catalog's list was not read.
    ["restate-unread", "staging/restate/notify/send", [`catalog-service@${OLD.slice(0, 7)}`]],
    ["restate-service-unseen", "staging/restate/billing/charge", [`catalog-service@${OLD.slice(0, 7)}`]],
    ["restate-service-from-env", "staging/restate/WORKER_SERVICE/run", undefined],
    // A generic call whose handler name the analysis cannot read.
    ["restate-handler-unread", "staging/restate/notify/?/", undefined],
  ]);
  assert.match(check().guidance["restate-handler-missing"](result.findings[0]).problem, /serves notify without it \(`send`\)/);
});

test("Restate: a service this commit defines is checked against its own handlers, and against other repositories that define it", async () => {
  const usage = usageOf();
  usage.uses.restate = [
    { service: "outbox", handler: "flush", kind: "object", sites: [{ file: "src/o.ts", line: 1 }] },
    { service: "outbox", handler: "flsuh", kind: "object", sites: [{ file: "src/o.ts", line: 2 }] },
    // A namespaced name is another service: this commit's literal `outbox` does not serve it.
    { service: "outbox", namespaced: true, handler: "flush", kind: "object", sites: [{ file: "src/o.ts", line: 3 }] },
    // Defined here and by another running repository, which lacks the handler.
    { service: "notify", handler: "react", kind: "object", sites: [{ file: "src/o.ts", line: 4 }] },
  ];
  usage.provides = { ...usage.provides, restate: [
    { service: "outbox", kind: "object", handlers: ["flush"] },
    { service: "notify", kind: "object", handlers: ["send", "react"] },
  ] };
  const lists = { [`photon-hq/notify@${"9".repeat(40)}`]: { provides: { restate: [{ service: "notify", kind: "object", handlers: ["send"] }] } } };
  const result = await check(usage, {}, {
    usageOf: async (_ctx, repository, sha) => lists[`${repository}@${sha}`] ?? { provides: { restate: [] } },
  }).evaluate(context({ extra: { "notify-worker": { repository: "photon-hq/notify", ref: "9".repeat(40) } } }));
  assert.deepEqual(result.findings.map(({ kind, service, handler, location }) => [kind, service, handler, location]), [
    ["restate-handler-undefined", "outbox", "flsuh", "src/o.ts:2"],
    ["restate-handler-missing", "notify", "react", "src/o.ts:4"],
  ]);
  assert.deepEqual(result.inconclusive.map(({ kind, key }) => [kind, key]), [["restate-service-unseen", "staging/restate/*-outbox/flush"]]);
  assert.match(check().guidance["restate-handler-undefined"](result.findings[0]).problem, /this commit defines outbox without it \(`flush`\)/);
});

test("Restate: namespaced names match only namespaced definitions; unread lists or unknown history leave a passing call undecided", async () => {
  const usage = usageOf();
  usage.uses.restate = [
    { service: "orders", handler: "place", kind: "service", namespaced: true, sites: [{ file: "src/r.ts", line: 1 }] },
    { service: "orders", handler: "cancel", kind: "service", sites: [{ file: "src/r.ts", line: 2 }] },
  ];
  const worker = { "orders-worker": { repository: "photon-hq/orders", ref: "9".repeat(40) } };
  const run = (runningCommits, usageOf) => check(usage, {}, { usageOf }).evaluate({ ...context({ extra: worker }), runningCommits });
  const lists = async (repository) => repository === CATALOG ? { provides: { restate: [] } }
    : { provides: { restate: [{ service: "orders", kind: "service", handlers: ["place"] }] } };
  const known = async () => ({ commits: ["9".repeat(40)] });

  // The literal definition serves `orders`, not `<namespace>-orders`; it lacks `cancel`.
  const literal = await run(known, lists);
  assert.deepEqual(literal.findings.map(({ kind, key }) => [kind, key]), [["restate-handler-missing", "staging/restate/orders/cancel"]]);
  assert.deepEqual(literal.inconclusive.map(({ kind, key }) => [kind, key]), [["restate-service-unseen", "staging/restate/*-orders/place"]]);

  usage.uses.restate = [usage.uses.restate[0]];
  const namespaced = async () => ({ provides: { restate: [{ service: "orders", kind: "service", namespaced: true, handlers: ["place"] }] } });
  assert.deepEqual(await run(known, namespaced), { findings: [], inconclusive: [], unmet: [] });
  const unread = await run(known, async (_ctx, repository) => { if (repository === CATALOG) throw new Error("x"); return namespaced(); });
  assert.deepEqual(unread.inconclusive.map(({ kind, unavailable }) => [kind, unavailable]), [["restate-unread", [`catalog-service@${"9".repeat(7)}`]]]);
  const history = await run(async () => ({ commits: ["9".repeat(40)], previousUnknown: true }), namespaced);
  assert.deepEqual(history.inconclusive.map(({ kind, unavailable }) => [kind, unavailable]), [["restate-unread", ["catalog-service (commits before 9999999)", "orders-worker (commits before 9999999)"]]]);
  const failed = await run(async () => { throw new Error("no history"); }, namespaced);
  assert.deepEqual(failed.inconclusive.map(({ kind, unavailable }) => [kind, unavailable]), [["restate-unread", ["catalog-service (running commits unknown)", "orders-worker (running commits unknown)"]]]);
  assert.match(check().guidance["restate-unread"](failed.inconclusive[0]).problem, /usage lists not read: catalog-service \(running commits unknown\)/);
});

test("applies to a service repository, not to application-manifest", () => {
  assert.equal(check().applies({ apps: ["storefront-service"] }), true);
  assert.equal(check().applies({ apps: [] }), false);
  assert.equal(check().applies({ apps: ["x"], manifest: { base: "a", head: "b" } }), false);
});

test("a usage gap stays a usage gap, whatever kind of Restate call it is about", async () => {
  const usage = usageOf();
  usage.gaps = [{ gap: "restate-service-unresolved", kind: "workflow", handler: "run", service: null, sites: [{ file: "src/q.ts", line: 9 }] }];
  const result = await check(usage, {}).evaluate(context());
  assert.deepEqual(result.inconclusive.map(({ kind, gap, location }) => [kind, gap, location]), [["usage-gap", "restate-service-unresolved", "src/q.ts:9"]]);
});
