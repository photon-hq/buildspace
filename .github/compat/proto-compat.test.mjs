import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { breaking, protoCompat, wireJsonConfig } from "./checks/proto-compat.mjs";
import { usageOf } from "./proto.test.mjs";

const ACCOUNT = "buf.build/photon-hq/account";
const fixture = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/proto-compat/account-17a4c21c.json.gz", import.meta.url))));
const [PARENT, COMMIT, AUTH] = ["2".repeat(40), "17a4c21c6c7af0be35f35b50b8e5f6ee3ca49276", "a".repeat(40)];
const SDK_VERSION = `2.6.0-20260730102515-${fixture.bsr.prefix}.1`;
const SDK = `@buf/photon-hq_account.bufbuild_es@${SDK_VERSION}`;
const WORKSPACES = [{ workspace: "packages/schema", modules: [{ name: ACCOUNT, dir: "packages/schema/proto" }] }];

const ctxOf = ({ base = PARENT, environments = ["staging", "production"], running = { "account-service": [PARENT], auth: [AUTH] }, previousUnknown = [] } = {}) => ({
  repository: "photon-hq/account", commit: COMMIT, base, environments,
  deployments: Object.fromEntries(environments.map((environment) => [environment, {
    "account-service": { repository: "photon-hq/account", ref: running["account-service"][0] },
    auth: { repository: "photon-hq/auth", ref: running.auth[0] },
    lago: { repository: "photon-hq/lago", ref: "c".repeat(40) },
  }])),
  runningCommits: async (_environment, app) => ({ commits: running[app] ?? ["c".repeat(40)], previousUnknown: previousUnknown.includes(app) }),
});

/** auth at AUTH, pinning the July account SDK, using what 17a4c21c deleted and renumbered. */
const authUsage = () => {
  const usage = usageOf({ sdk: SDK });
  usage.uses.rpcs = [{ rpc: "/photon.account.v1.AccountService/CompleteOnboarding", sdk: SDK, sites: [{ file: "src/onboarding.ts", line: 12 }] }];
  usage.uses.fields = [
    { message: "photon.account.v1.Account", field: "onboarded", number: 10, access: ["read"], sdk: SDK, sites: [{ file: "src/account.ts", line: 30 }] },
    { message: "photon.account.v1.Account", field: "phone_number", number: 11, access: ["read"], sdk: SDK, sites: [{ file: "src/account.ts", line: 31 }] },
  ];
  return usage;
};

/** The replay's deps: trees are fake paths, buf's answers come from the fixture, recorded with buf 1.76. */
function replayDeps(overrides = {}) {
  const calls = [];
  const deps = {
    workspaces: async () => WORKSPACES,
    changed: async () => true,
    tree: async (_ctx, sha) => `/nonexistent/compat-test/${sha}`,
    build: async (dir) => dir.endsWith(COMMIT) ? fixture.symbols.commit : fixture.symbols.parent,
    breaking: async (dir, against) => {
      calls.push([dir, against]);
      const fromCommit = dir.includes(COMMIT);
      if (against.startsWith(ACCOUNT)) return fromCommit ? fixture.breaking.vsBsr : fixture.breaking.parentVsBsr;
      return fromCommit ? fixture.breaking.vsParent : [];
    },
    bsrCommit: async (module, prefix) => module === ACCOUNT && prefix === fixture.bsr.prefix ? fixture.bsr.commit : undefined,
    pins: async (_ctx, repository) => repository === "photon-hq/auth" ? new Map([[ACCOUNT, new Map([[SDK_VERSION, fixture.bsr.prefix]])]]) : new Map(),
    usageOf: async () => authUsage(),
    ...overrides,
  };
  return { deps, calls };
}

test("replay account 17a4c21c: the renumbered Account fields break the wire, and CompleteOnboarding and `onboarded` are still used by auth", async () => {
  const { deps, calls } = replayDeps();
  const check = protoCompat(deps);
  const result = await check.evaluate(ctxOf());
  const wire = result.findings.filter((finding) => finding.kind === "wire-breaking");
  assert.deepEqual([...new Set(wire.map((finding) => finding.type))].sort(), [
    "FIELD_NO_DELETE_UNLESS_NAME_RESERVED", "FIELD_NO_DELETE_UNLESS_NUMBER_RESERVED", "FIELD_SAME_JSON_NAME", "FIELD_SAME_NAME", "FIELD_WIRE_JSON_COMPATIBLE_TYPE",
  ]);
  const typeChange = wire.find((finding) => finding.message.includes('changed type from "bool" to "string"'));
  assert.equal(typeChange.location, "packages/schema/proto/photon/account/v1/account.proto:25");
  assert.deepEqual(typeChange.against, ["staging account-service@2222222", "production account-service@2222222", "the SDK 2.6.0-20260730102515-63297da1069a.1 that auth pins"]);
  assert.match(check.guidance["wire-breaking"](typeChange).problem, /changed type from "bool" to "string"\. \(FIELD_WIRE_JSON_COMPATIBLE_TYPE\), against staging/);
  // The pinned SDK is compared by its full BSR commit.
  assert.ok(calls.some(([, against]) => against === `${ACCOUNT}:${fixture.bsr.commit}`));

  const used = result.findings.filter((finding) => finding.kind === "still-used");
  assert.deepEqual(used.map(({ key, symbol, location, callerLocation }) => ({ key, symbol, location, callerLocation })), [
    { key: "staging/auth//photon.account.v1.AccountService/CompleteOnboarding", symbol: "/photon.account.v1.AccountService/CompleteOnboarding", location: "packages/schema/proto/photon/account/v1/account.proto", callerLocation: "src/onboarding.ts:12" },
    { key: "staging/auth/photon.account.v1.Account.onboarded", symbol: "photon.account.v1.Account.onboarded", location: "packages/schema/proto/photon/account/v1/account.proto", callerLocation: "src/account.ts:30" },
    { key: "production/auth//photon.account.v1.AccountService/CompleteOnboarding", symbol: "/photon.account.v1.AccountService/CompleteOnboarding", location: "packages/schema/proto/photon/account/v1/account.proto", callerLocation: "src/onboarding.ts:12" },
    { key: "production/auth/photon.account.v1.Account.onboarded", symbol: "photon.account.v1.Account.onboarded", location: "packages/schema/proto/photon/account/v1/account.proto", callerLocation: "src/account.ts:30" },
  ]);
  const { problem, action } = check.guidance["still-used"](used[0]);
  assert.match(problem, /deletes rpc `\/photon.account.v1.AccountService\/CompleteOnboarding`; staging runs auth at `aaaaaaa`, which uses it \(photon-hq\/auth src\/onboarding.ts:12\)/);
  assert.match(action, /Keep it until auth stops using it/);
  assert.deepEqual(result.inconclusive, []);
  assert.deepEqual(result.unmet[0], { type: "not-used", environment: "staging", module: ACCOUNT, symbol: "/photon.account.v1.AccountService/CompleteOnboarding" });
});

test("on a pull request, what the base already breaks is left out", async () => {
  const { deps } = replayDeps({ breaking: async () => [{ type: "FIELD_SAME_TYPE", message: "old", path: "a.proto", line: 1 }] });
  const result = await protoCompat(deps).evaluate(ctxOf());
  assert.deepEqual(result.findings.filter((finding) => finding.kind === "wire-breaking"), []);
});

test("a change that leaves the modules alone is not checked", async () => {
  const fail = async () => assert.fail("not read");
  const result = await protoCompat({ workspaces: async () => WORKSPACES, changed: async () => false, tree: fail, pins: fail }).evaluate(ctxOf());
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [] });
  assert.deepEqual(await protoCompat({ workspaces: async () => [] }).evaluate(ctxOf()), { findings: [], inconclusive: [], unmet: [] });
});

test("a promotion has no base: deletions are measured against what runs, and every breaking result counts", async () => {
  const { deps } = replayDeps();
  const result = await protoCompat(deps).evaluate(ctxOf({ base: undefined, environments: ["production"] }));
  assert.deepEqual(result.findings.filter((finding) => finding.kind === "still-used").map((finding) => finding.symbol),
    ["/photon.account.v1.AccountService/CompleteOnboarding", "photon.account.v1.Account.onboarded"]);
  assert.equal(result.findings.filter((finding) => finding.kind === "wire-breaking").length, 8);
});

test("a symbol never in the reference is not this change's deletion", async () => {
  const usage = usageOf({ rpcs: ["Put"], sdk: SDK });
  usage.uses.rpcs[0].rpc = "/photon.account.v1.AccountService/NeverExisted";
  const { deps } = replayDeps({ usageOf: async () => usage });
  const result = await protoCompat(deps).evaluate(ctxOf({ environments: ["staging"] }));
  assert.deepEqual(result.findings.filter((finding) => finding.kind === "still-used"), []);
});

test("undecided: unresolved SDK commit, no lockfile, unreadable caller, no usage list, unknown earlier commits, a module or comparison that fails", async () => {
  const { deps } = replayDeps({
    bsrCommit: async () => undefined,
    pins: async (_ctx, repository) => {
      if (repository === "photon-hq/lago") return { missing: true };
      if (repository === "photon-hq/auth") return new Map([[ACCOUNT, new Map([[SDK_VERSION, fixture.bsr.prefix]])]]);
      throw new Error("404");
    },
    usageOf: async () => { throw new Error("analysis failed"); },
    breaking: async () => { throw Object.assign(new Error("x"), { stderr: "Failure: cannot resolve deps\n" }); },
  });
  const ctx = ctxOf({ environments: ["staging"], previousUnknown: ["auth", "account-service"] });
  ctx.deployments.staging.other = { repository: "photon-hq/other", ref: "d".repeat(40) };
  const result = await protoCompat(deps).evaluate(ctx);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map((finding) => finding.kind).sort(), [
    "breaking-failed", "caller-unreadable", "lockfile-missing", "running-unknown", "running-unknown", "sdk-commit-unresolved", "usage-unavailable",
  ]);
  for (const finding of result.inconclusive) assert.ok(protoCompat().guidance[finding.kind](finding).problem, finding.kind);

  const broken = await protoCompat(replayDeps({ build: async () => { throw new Error("syntax error"); } }).deps).evaluate(ctxOf({ environments: ["staging"] }));
  assert.ok(broken.inconclusive.some((finding) => finding.kind === "proto-unreadable" && finding.reason === "syntax error"));
  assert.equal(broken.findings.length, 0);
});

test("WIRE_JSON replaces the repository's breaking rules, everything else kept", () => {
  assert.deepEqual(JSON.parse(wireJsonConfig("version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/x\nbreaking:\n  use: [FILE]\n  except: [FIELD_NO_DELETE]\n")),
    { version: "v2", modules: [{ path: "proto", name: "buf.build/photon-hq/x" }], breaking: { use: ["WIRE_JSON"] } });
});

test("applies to a repository with a buf.yaml, not to application-manifest", () => {
  assert.equal(protoCompat().applies({ paths: ["packages/schema/buf.yaml"] }), true);
  assert.equal(protoCompat().applies({ paths: ["node_modules/x/buf.yaml", "src/a.ts"] }), false);
  assert.equal(protoCompat().applies({ paths: ["buf.yaml"], manifest: {} }), false);
});

let hasBuf = true;
try {
  execFileSync(process.env.COMPAT_BUF ?? "buf", ["--version"], { stdio: "ignore" });
} catch {
  hasBuf = false;
}

test("real buf: a renumbered field breaks WIRE_JSON, a deleted message does not (hence the deletion rule)", { skip: !hasBuf && "buf is not installed" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "proto-compat-"));
  const write = async (name, proto) => {
    await mkdir(join(root, name, "proto/acme/v1"), { recursive: true });
    await writeFile(join(root, name, "buf.yaml"), "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/acme\nbreaking:\n  use: [FILE]\n");
    await writeFile(join(root, name, "proto/acme/v1/acme.proto"), `syntax = "proto3";\npackage acme.v1;\n${proto}\n`);
  };
  try {
    await write("before", "message A { string id = 1; }\nmessage Gone {}");
    await write("renumbered", "message A { string id = 2; }\nmessage Gone {}");
    await write("deleted", "message A { string id = 1; }");
    const renumbered = await breaking(join(root, "renumbered"), join(root, "before"));
    assert.ok(renumbered.some((result) => result.type === "FIELD_NO_DELETE_UNLESS_NUMBER_RESERVED" && result.path === "proto/acme/v1/acme.proto"));
    assert.deepEqual(await breaking(join(root, "deleted"), join(root, "before")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
