import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { providerReadiness } from "./checks/provider-readiness.mjs";
import { symbolsOf } from "./proto.mjs";
import { image, usageOf } from "./proto.test.mjs";

const MODULE = "buf.build/photon-hq/platforms";
const PLATFORMS = "photon-hq/platforms";
const [OLD, NEW] = ["1".repeat(40), "2".repeat(40)];
const fixture = (name) => JSON.parse(gunzipSync(readFileSync(new URL(`./fixtures/${name}.json.gz`, import.meta.url))));

/** A check context: platforms deployed in `environment`, running `commits` (the first declared). */
function context({ commits = [OLD], previousUnknown = false, environment = "staging", extra = {} } = {}) {
  return {
    repository: "photon-hq/imessage-service", commit: "f".repeat(40), environments: [environment],
    deployments: { [environment]: {
      "platforms-service": { repository: PLATFORMS, ref: commits[0] },
      "imessage-service": { repository: "photon-hq/imessage-service", ref: "e".repeat(40) },
      ...extra,
    } },
    runningCommits: async (_environment, app) => app.startsWith("platforms") ? { commits, previousUnknown } : { commits: ["9".repeat(40)] },
  };
}

const provider = async (_ctx, _environment, module) => module === MODULE ? { repository: PLATFORMS, apps: ["platforms-service"] }
  : module === "buf.build/photon-hq/auth" ? { unknown: "declared by photon-hq/auth, photon-hq/auth-v2" } : { none: true };
const check = (usage, protos, overrides = {}) => providerReadiness({
  loadUsage: () => usage,
  providers: provider,
  protoAt: async (_ctx, _repository, sha) => protos[sha] ?? {},
  ...overrides,
});

test("replay ENG-3650: imessage-service calls GetImessageLineContactProfile before platforms serves it, and passes after", async () => {
  // imessage-service@b5f4d23's usage list (the call allowlist's replay of application-manifest#9215),
  // and platforms' module built with buf just before and at the commit that added the RPC.
  const { usage } = fixture("call-allowlist/9215-imessage-platforms");
  const protos = fixture("provider-readiness/platforms-eng-3650");
  const [before, after] = ["7e49213bc5bc68ac239ef01451d6f44f93f2a9c1", "0a250a6ca6bb74cbe9b3e3fd09c68674cf33a6c4"];

  const failing = await check(usage, protos).evaluate(context({ commits: [before], environment: "production" }));
  assert.deepEqual(failing.findings.map(({ kind, symbol, location, sha }) => ({ kind, symbol, location, sha })), [{
    kind: "rpc-missing", symbol: "/photon.platforms.v1.PlatformService/GetImessageLineContactProfile",
    location: "apps/service/src/platforms-client.ts:105", sha: before,
  }]);
  assert.deepEqual(failing.unmet, [{ type: "provider-has", environment: "production", module: MODULE, symbol: "/photon.platforms.v1.PlatformService/GetImessageLineContactProfile" }]);
  const { problem, action } = check().guidance["rpc-missing"](failing.findings[0]);
  assert.match(problem, /production runs photon-hq\/platforms \(platforms-service\) at `7e49213`/);
  assert.match(action, /Release photon-hq\/platforms with it to production first/);

  const passing = await check(usage, protos).evaluate(context({ commits: [after], environment: "production" }));
  assert.deepEqual(passing.findings, []);
  assert.deepEqual(passing.inconclusive, []);
});

test("a symbol one possibly running commit lacks is one finding, named by that commit; others pass", async () => {
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ rpcs: ["Get"] })) }, [NEW]: { [MODULE]: symbolsOf(image({ rpcs: ["Get", "Put"] })) } };
  const usage = usageOf({ rpcs: ["Get", "Put"] });
  const result = await check(usage, protos).evaluate(context({ commits: [NEW, OLD] }));
  assert.deepEqual(result.findings.map(({ kind, symbol, sha }) => [kind, symbol, sha]), [["rpc-missing", "/photon.platforms.v1.PlatformService/Put", OLD]]);
});

test("the SDK's unused additions are not reported; renumbered fields and enum values are", async () => {
  const protos = { [OLD]: { [MODULE]: symbolsOf(image({ fields: [["id", 1], ["name", 3]], values: [["COLOR_UNSPECIFIED", 0], ["COLOR_RED", 2]] })) } };
  const usage = usageOf({ rpcs: ["Get"], messages: ["Line"], fields: [["Line", "id", 1], ["Line", "name", 2]], enums: [["COLOR_RED", 1]] });
  const result = await check(usage, protos).evaluate(context());
  assert.deepEqual(result.findings.map(({ kind, symbol, number, now }) => [kind, symbol, number, now]), [
    ["field-renumbered", "photon.platforms.v1.Line.name", 2, 3],
    ["enum-value-renumbered", "photon.platforms.v1.Color.COLOR_RED", 1, 2],
  ]);
  assert.match(check().guidance["field-renumbered"](result.findings[0]).problem, /as number 2 .* where it is number 3/);
});

test("a use through a wrapper names the wrapper", async () => {
  const usage = usageOf({ rpcs: ["Put"] });
  usage.uses.rpcs[0].sites = [{ file: "src/send.ts", line: 9, via: "@photon-hq/imessage-platform-plugin@0.5.0#send" }];
  const [finding] = (await check(usage, { [OLD]: { [MODULE]: symbolsOf(image()) } }).evaluate(context())).findings;
  assert.equal(finding.via, "@photon-hq/imessage-platform-plugin@0.5.0#send");
  assert.match(check().guidance["rpc-missing"](finding).problem, /through `@photon-hq\/imessage-platform-plugin@0.5.0`/);
});

test("undecided: unknown provider, earlier commits unknown, a proto that does not build, an ambiguous field, no usage list", async () => {
  const usage = usageOf({ rpcs: ["Get"], fields: [["Line", "email", 4, { ambiguous: true }]] });
  usage.uses.rpcs.push({ rpc: "/photon.auth.v1.AuthService/Check", sdk: "@buf/photon-hq_auth.bufbuild_es@2.0.0-20260101000000-aaaaaaaaaaaa.1", sites: [] });
  const protos = { [OLD]: { [MODULE]: symbolsOf(image()) }, [NEW]: { [MODULE]: { error: "a.proto:1:1: syntax error" } } };
  const result = await check(usage, protos).evaluate(context({ commits: [OLD, NEW], previousUnknown: true }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map(({ kind, key }) => [kind, key]), [
    ["provider-unknown", "staging/buf.build/photon-hq/auth"],
    ["running-unknown", "staging/platforms-service"],
    ["field-ambiguous", "staging/buf.build/photon-hq/platforms/photon.platforms.v1.Line.email"],
    ["proto-unreadable", `staging/buf.build/photon-hq/platforms@${NEW}`],
  ]);
  for (const finding of result.inconclusive) assert.ok(check().guidance[finding.kind](finding).problem);
  assert.deepEqual(await check(undefined, {}).evaluate(context()), { inconclusive: [{ kind: "usage-unavailable", repository: "photon-hq/imessage-service", sha: "f".repeat(40) }] });
});

test("a module the repository publishes itself ships with the code and is not checked", async () => {
  const result = await check(usageOf({ rpcs: ["Put"] }), {}, { providers: async () => ({ repository: "photon-hq/imessage-service", apps: ["imessage-service"] }) }).evaluate(context());
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [] });
});

test("Restate: a handler the running definition lacks fails; one it has passes; unseen or env-named services are undecided", async () => {
  const usage = usageOf();
  usage.uses.restate = [
    { service: "imessage", handler: "send", kind: "object", sites: [{ file: "src/r.ts", line: 1 }] },
    { service: "imessage", handler: "react", kind: "object", sites: [{ file: "src/r.ts", line: 2 }] },
    { service: "billing", handler: "charge", kind: "service", sites: [{ file: "src/r.ts", line: 3 }] },
    { service: null, serviceEnv: "WORKER_SERVICE", handler: "run", kind: "workflow", sites: [{ file: "src/r.ts", line: 4 }] },
    { service: "imessage", handler: null, kind: "generic", sites: [] },
  ];
  const lists = { [`photon-hq/imessage-worker@${"9".repeat(40)}`]: { provides: { restate: [{ service: "imessage", kind: "object", handlers: ["send"] }] } } };
  const result = await check(usage, {}, {
    usageOf: async (_ctx, repository, sha) => {
      if (repository === PLATFORMS) throw new Error("cannot analyze");
      return lists[`${repository}@${sha}`] ?? { provides: { restate: [] } };
    },
  }).evaluate(context({ extra: { "imessage-worker": { repository: "photon-hq/imessage-worker", ref: "9".repeat(40) } } }));
  assert.deepEqual(result.findings.map(({ kind, service, handler, app, location }) => [kind, service, handler, app, location]),
    [["restate-handler-missing", "imessage", "react", "imessage-worker", "src/r.ts:2"]]);
  assert.deepEqual(result.inconclusive.map(({ kind, key, unavailable }) => [kind, key, unavailable]), [
    ["restate-service-unseen", "staging/restate/billing/charge", [`platforms-service@${OLD.slice(0, 7)}`]],
    ["restate-service-from-env", "staging/restate/WORKER_SERVICE/run", undefined],
  ]);
  assert.match(check().guidance["restate-handler-missing"](result.findings[0]).problem, /serves imessage without it \(`send`\)/);
});

test("applies to a service repository, not to application-manifest", () => {
  assert.equal(check().applies({ apps: ["imessage-service"] }), true);
  assert.equal(check().applies({ apps: [] }), false);
  assert.equal(check().applies({ apps: ["x"], manifest: { base: "a", head: "b" } }), false);
});
