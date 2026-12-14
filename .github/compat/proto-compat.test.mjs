import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { breaking, protoCompat, wireJsonConfig } from "./checks/proto-compat.mjs";
import { symbolsOf } from "./proto.mjs";
import { image, usageOf } from "./proto.test.mjs";

const CATALOG = "buf.build/photon-hq/catalog";
const [BASE, COMMIT, CALLER] = ["2".repeat(40), "3".repeat(40), "a".repeat(40)];
const BSR = { prefix: "63297da1069a", commit: "63297da1069a4688845e4165ffbeae4b" };
const SDK_VERSION = `2.6.0-20260730102515-${BSR.prefix}.1`;
const SDK = `@buf/photon-hq_catalog.bufbuild_es@${SDK_VERSION}`;
const WORKSPACES = [{ workspace: "packages/schema", modules: [{ name: CATALOG, dir: "packages/schema/proto" }] }];
const PROTO = "photon/catalog/v1/catalog.proto";

// The shape of a real incident: the change deletes an RPC and a field and gives another field the deleted one's number.
const SYMBOLS = {
  base: symbolsOf(image({ rpcs: ["Get", "Complete"], fields: [["id", 1], ["done", 10], ["phone", 11]] })),
  commit: symbolsOf(image({ rpcs: ["Get"], fields: [["id", 1], ["phone", 10]] })),
};
const result = (type, message) => ({ type, message: `${message} See https://buf.build/docs/breaking/rules.`, path: PROTO, line: 25 });
const BREAKING = [
  result("FIELD_WIRE_JSON_COMPATIBLE_TYPE", 'Field "10" with name "phone" on message "Line" changed type from "bool" to "string".'),
  result("FIELD_SAME_NAME", 'Field "10" on message "Line" changed name from "done" to "phone".'),
];

const ctxOf = ({ base = BASE, environments = ["staging", "production"], running = { "catalog-service": [BASE], storefront: [CALLER] }, previousUnknown = [] } = {}) => ({
  repository: "photon-hq/catalog", commit: COMMIT, base, environments,
  deployments: Object.fromEntries(environments.map((environment) => [environment, {
    "catalog-service": { repository: "photon-hq/catalog", ref: running["catalog-service"][0] },
    storefront: { repository: "photon-hq/storefront", ref: running.storefront[0] },
    legacy: { repository: "photon-hq/legacy", ref: "c".repeat(40) },
  }])),
  runningCommits: async (_environment, app) => ({ commits: running[app] ?? ["c".repeat(40)], previousUnknown: previousUnknown.includes(app) }),
});

/** storefront at CALLER, pinning the older SDK, using what the change deletes and renumbers. */
const callerUsage = () => {
  const usage = usageOf({ sdk: SDK });
  usage.uses.rpcs = [{ rpc: "/photon.catalog.v1.CatalogService/Complete", sdk: SDK, sites: [{ file: "src/complete.ts", line: 12 }] }];
  usage.uses.fields = [
    { message: "photon.catalog.v1.Line", field: "done", number: 10, access: ["read"], sdk: SDK, sites: [{ file: "src/line.ts", line: 30 }] },
    { message: "photon.catalog.v1.Line", field: "phone", number: 11, access: ["read"], sdk: SDK, sites: [{ file: "src/line.ts", line: 31 }] },
  ];
  return usage;
};

/** Fake deps: trees are fake paths, buf's answers are made up in the shape buf 1.76 gives. */
function fakeDeps(overrides = {}) {
  const calls = [];
  const deps = {
    workspaces: async () => WORKSPACES,
    changed: async () => true,
    tree: async (_ctx, sha) => `/nonexistent/compat-test/${sha}`,
    has: () => true,
    build: async (dir) => dir.endsWith(COMMIT) ? SYMBOLS.commit : SYMBOLS.base,
    breaking: async (dir, against) => {
      calls.push([dir, against]);
      return dir.includes(COMMIT) ? BREAKING : [];
    },
    bsrCommit: async (module, prefix) => module === CATALOG && prefix === BSR.prefix ? BSR.commit : undefined,
    pins: async (_ctx, repository) => repository === "photon-hq/storefront" ? new Map([[CATALOG, new Map([[SDK_VERSION, BSR.prefix]])]]) : new Map(),
    usageOf: async () => callerUsage(),
    ...overrides,
  };
  return { deps, calls };
}

test("a renumbered field breaks the wire, and a deleted RPC and field a running caller uses are still-used", async () => {
  const { deps, calls } = fakeDeps();
  const check = protoCompat(deps);
  const out = await check.evaluate(ctxOf());
  const wire = out.findings.filter((finding) => finding.kind === "wire-breaking");
  assert.deepEqual(wire.map((finding) => finding.type), ["FIELD_WIRE_JSON_COMPATIBLE_TYPE", "FIELD_SAME_NAME"]);
  assert.equal(wire[0].location, `packages/schema/${PROTO}:25`);
  // One comparison per running commit, however many apps run it.
  assert.deepEqual(wire[0].against, ["staging catalog-service, production catalog-service at 2222222", "the SDK 2.6.0-20260730102515-63297da1069a.1 that storefront pins"]);
  assert.match(check.guidance["wire-breaking"](wire[0]).problem, /changed type from "bool" to "string"\. \(FIELD_WIRE_JSON_COMPATIBLE_TYPE\), against staging/);
  // The pinned SDK is compared by its full BSR commit; each target once for the candidate and once for the base.
  assert.ok(calls.some(([, against]) => against === `${CATALOG}:${BSR.commit}`));
  assert.equal(calls.length, 4);

  const used = out.findings.filter((finding) => finding.kind === "still-used");
  assert.deepEqual(used.map(({ key, location, callerLocation }) => ({ key, location, callerLocation })), [
    { key: "staging/storefront//photon.catalog.v1.CatalogService/Complete", location: `packages/schema/proto/${PROTO}`, callerLocation: "src/complete.ts:12" },
    { key: "staging/storefront/photon.catalog.v1.Line.done", location: `packages/schema/proto/${PROTO}`, callerLocation: "src/line.ts:30" },
    { key: "production/storefront//photon.catalog.v1.CatalogService/Complete", location: `packages/schema/proto/${PROTO}`, callerLocation: "src/complete.ts:12" },
    { key: "production/storefront/photon.catalog.v1.Line.done", location: `packages/schema/proto/${PROTO}`, callerLocation: "src/line.ts:30" },
  ]);
  const { problem, action } = check.guidance["still-used"](used[0]);
  assert.match(problem, /deletes rpc `\/photon.catalog.v1.CatalogService\/Complete`; staging runs storefront at `aaaaaaa`, which uses it \(photon-hq\/storefront src\/complete.ts:12\)/);
  assert.match(action, /Keep it until storefront stops using it/);
  assert.deepEqual(out.inconclusive, []);
  assert.deepEqual(out.unmet[0], { type: "not-used", environment: "staging", module: CATALOG, symbol: "/photon.catalog.v1.CatalogService/Complete" });
});

test("on a pull request, what the base already breaks is left out", async () => {
  const { deps } = fakeDeps({ breaking: async () => [{ type: "FIELD_SAME_TYPE", message: "old", path: "a.proto", line: 1 }] });
  const out = await protoCompat(deps).evaluate(ctxOf());
  assert.deepEqual(out.findings.filter((finding) => finding.kind === "wire-breaking"), []);
});

test("a change that leaves the modules alone is not checked", async () => {
  const fail = async () => assert.fail("not read");
  const out = await protoCompat({ workspaces: async () => WORKSPACES, changed: async () => false, tree: fail, pins: fail }).evaluate(ctxOf());
  assert.deepEqual(out, { findings: [], inconclusive: [], unmet: [] });
  assert.deepEqual(await protoCompat({ workspaces: async () => [] }).evaluate(ctxOf()), { findings: [], inconclusive: [], unmet: [] });
});

test("a promotion has no base: deletions are measured against what runs, and every breaking result counts", async () => {
  const { deps } = fakeDeps();
  const out = await protoCompat(deps).evaluate(ctxOf({ base: undefined, environments: ["production"] }));
  assert.deepEqual(out.findings.filter((finding) => finding.kind === "still-used").map((finding) => finding.symbol),
    ["/photon.catalog.v1.CatalogService/Complete", "photon.catalog.v1.Line.done"]);
  assert.equal(out.findings.filter((finding) => finding.kind === "wire-breaking").length, 2);
});

test("a symbol never in the reference is not this change's deletion", async () => {
  const usage = usageOf({ rpcs: ["Put"], sdk: SDK });
  usage.uses.rpcs[0].rpc = "/photon.catalog.v1.CatalogService/NeverExisted";
  const { deps } = fakeDeps({ usageOf: async () => usage });
  const out = await protoCompat(deps).evaluate(ctxOf({ environments: ["staging"] }));
  assert.deepEqual(out.findings.filter((finding) => finding.kind === "still-used"), []);
});

test("a module the change deletes is compared: what running callers use from it is still-used", async () => {
  const { deps, calls } = fakeDeps({
    workspaces: async (_ctx, sha) => sha === BASE ? WORKSPACES : [],
    // The candidate no longer has the workspace.
    has: (dir) => !dir.endsWith(COMMIT),
  });
  const out = await protoCompat(deps).evaluate(ctxOf({ environments: ["staging"] }));
  const used = out.findings.filter((finding) => finding.kind === "still-used");
  assert.deepEqual(used.map(({ symbol, moduleDeleted, location }) => [symbol, moduleDeleted, location]), [
    ["/photon.catalog.v1.CatalogService/Complete", true, `packages/schema/proto/${PROTO}`],
    // The caller's `phone` is gone with the module too.
    ["photon.catalog.v1.Line.done", true, `packages/schema/proto/${PROTO}`],
    ["photon.catalog.v1.Line.phone", true, `packages/schema/proto/${PROTO}`],
  ]);
  assert.match(protoCompat().guidance["still-used"](used[0]).problem, /\(with all of buf.build\/photon-hq\/catalog\)/);
  assert.deepEqual(out.inconclusive, []);
  assert.deepEqual(calls, []);
});

test("a workspace the base and the running commits do not have yet is new, not an error", async () => {
  const { deps, calls } = fakeDeps({ has: (dir) => dir.endsWith(COMMIT) });
  const out = await protoCompat(deps).evaluate(ctxOf({ environments: ["staging"] }));
  // Only the pinned SDK is compared, with nothing at the base to leave out.
  assert.deepEqual(calls.map(([, against]) => against), [`${CATALOG}:${BSR.commit}`]);
  assert.equal(out.findings.filter((finding) => finding.kind === "wire-breaking").length, 2);
  assert.deepEqual(out.inconclusive, []);
});

test("undecided: unresolved SDK commit, no lockfile, unreadable caller, no usage list, unknown earlier commits, a module or comparison that fails", async () => {
  const { deps } = fakeDeps({
    bsrCommit: async () => undefined,
    pins: async (_ctx, repository) => {
      if (repository === "photon-hq/legacy") return { missing: true };
      if (repository === "photon-hq/storefront") return new Map([[CATALOG, new Map([[SDK_VERSION, BSR.prefix]])]]);
      throw new Error("404");
    },
    usageOf: async () => { throw new Error("analysis failed"); },
    breaking: async () => { throw Object.assign(new Error("x"), { stderr: "Failure: cannot resolve deps\n" }); },
  });
  const ctx = ctxOf({ environments: ["staging"], previousUnknown: ["storefront", "catalog-service"] });
  ctx.deployments.staging.other = { repository: "photon-hq/other", ref: "d".repeat(40) };
  const out = await protoCompat(deps).evaluate(ctx);
  assert.deepEqual(out.findings, []);
  assert.deepEqual(out.inconclusive.map((finding) => finding.kind).sort(), [
    "breaking-failed", "caller-unreadable", "lockfile-missing", "running-unknown", "running-unknown", "sdk-commit-unresolved", "usage-unavailable",
  ]);
  for (const finding of out.inconclusive) assert.ok(protoCompat().guidance[finding.kind](finding).problem, finding.kind);
  const lockfile = out.inconclusive.find((finding) => finding.kind === "lockfile-missing");
  assert.match(protoCompat().guidance["lockfile-missing"](lockfile).problem, /no pnpm-lock.yaml or Cargo.lock/);

  const broken = await protoCompat(fakeDeps({ build: async () => { throw new Error("syntax error"); } }).deps).evaluate(ctxOf({ environments: ["staging"] }));
  assert.ok(broken.inconclusive.some((finding) => finding.kind === "proto-unreadable" && finding.reason === "syntax error"));
  assert.equal(broken.findings.length, 0);
});

test("buf.yaml reaches buf cut to an allowlist: no plugins, lint or module-level breaking, WIRE_JSON only", () => {
  const v2 = [
    "version: v2",
    "modules:",
    "  - path: proto",
    "    name: buf.build/photon-hq/x",
    "    excludes: [proto/scratch]",
    "    breaking:",
    "      use: [FILE]",
    "      except: [FIELD_SAME_TYPE]",
    "    lint:",
    "      use: [STANDARD]",
    "deps: [buf.build/googleapis/googleapis]",
    "plugins:",
    "  - plugin: ./evil.sh",
    "lint:",
    "  use: [STANDARD]",
    "breaking:",
    "  use: [FILE]",
    "  except: [FIELD_NO_DELETE]",
  ].join("\n");
  assert.deepEqual(JSON.parse(wireJsonConfig(v2)), {
    version: "v2",
    modules: [{ path: "proto", name: "buf.build/photon-hq/x", excludes: ["proto/scratch"] }],
    deps: ["buf.build/googleapis/googleapis"],
    breaking: { use: ["WIRE_JSON"] },
  });
  assert.deepEqual(JSON.parse(wireJsonConfig("version: v1\nname: buf.build/photon-hq/x\nbuild:\n  excludes: [a]\nlint:\n  use: [DEFAULT]\n")),
    { version: "v1", name: "buf.build/photon-hq/x", build: { excludes: ["a"] }, breaking: { use: ["WIRE_JSON"] } });
  for (const path of ["../../etc", "/tmp/x"]) {
    assert.throws(() => wireJsonConfig(`version: v2\nmodules:\n  - path: ${path}\n`), /leaves the workspace/);
    assert.throws(() => wireJsonConfig(`version: v2\nmodules:\n  - path: proto\n    excludes: [${path}]\n`), /leaves the workspace/);
  }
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

test("real buf: WIRE_JSON over a module's own rules; a plugin the buf.yaml names never runs; a deleted message is not reported", { skip: !hasBuf && "buf is not installed" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "proto-compat-"));
  const marker = join(root, "plugin-ran");
  const write = async (name, proto) => {
    await mkdir(join(root, name, "proto/acme/v1"), { recursive: true });
    await writeFile(join(root, name, "evil.sh"), `#!/bin/sh\ntouch "${marker}"\n`);
    await chmod(join(root, name, "evil.sh"), 0o755);
    // A module-level rule set that would let a type change through, and a check plugin.
    await writeFile(join(root, name, "buf.yaml"), [
      "version: v2",
      "modules:",
      "  - path: proto",
      "    name: buf.build/photon-hq/acme",
      "    breaking:",
      "      use: [FILE]",
      "      except: [FIELD_SAME_TYPE, FIELD_WIRE_JSON_COMPATIBLE_TYPE, FIELD_WIRE_COMPATIBLE_TYPE]",
      "plugins:",
      "  - plugin: ./evil.sh",
      "",
    ].join("\n"));
    await writeFile(join(root, name, "proto/acme/v1/acme.proto"), `syntax = "proto3";\npackage acme.v1;\n${proto}\n`);
  };
  try {
    await write("before", "message A { string id = 1; bool done = 2; }\nmessage Gone {}");
    await write("retyped", "message A { string id = 1; string done = 2; }\nmessage Gone {}");
    await write("renumbered", "message A { string id = 3; bool done = 2; }\nmessage Gone {}");
    await write("deleted", "message A { string id = 1; bool done = 2; }");
    const retyped = await breaking(join(root, "retyped"), join(root, "before"));
    assert.ok(retyped.some((entry) => entry.type === "FIELD_WIRE_JSON_COMPATIBLE_TYPE"), JSON.stringify(retyped));
    const renumbered = await breaking(join(root, "renumbered"), join(root, "before"));
    assert.ok(renumbered.some((entry) => entry.type === "FIELD_NO_DELETE_UNLESS_NUMBER_RESERVED" && entry.path === "proto/acme/v1/acme.proto"));
    assert.deepEqual(await breaking(join(root, "deleted"), join(root, "before")), []);
    assert.equal(existsSync(marker), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
