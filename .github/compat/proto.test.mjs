import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bufToken, buildModules, declares, fileOf, missing, moduleOf, modulesAt, parseBufYaml, providers, siteOf, symbolsOf } from "./proto.mjs";

const SDK = "@buf/photon-hq_catalog.bufbuild_es@2.16.0-20261106131916-9faddee7c0fd.1";

/** A buf image as `buf build -o -#format=json` writes it. */
export const image = ({ rpcs = ["Get"], fields = [["id", 1], ["name", 2]], values = [["COLOR_UNSPECIFIED", 0], ["COLOR_RED", 1]] } = {}) => ({
  file: [{
    name: "photon/catalog/v1/catalog.proto",
    package: "photon.catalog.v1",
    messageType: [{
      name: "Line",
      field: fields.map(([name, number]) => ({ name, number, type: "TYPE_STRING", jsonName: name })),
      nestedType: [{ name: "Owner", field: [{ name: "org", number: 1 }] }],
      enumType: [{ name: "Kind", value: [{ name: "KIND_UNSPECIFIED", number: 0 }] }],
    }],
    enumType: [{ name: "Color", value: values.map(([name, number]) => ({ name, number })) }],
    service: [{ name: "CatalogService", method: rpcs.map((name) => ({ name, inputType: ".photon.catalog.v1.Line", outputType: ".photon.catalog.v1.Line" })) }],
  }],
});

export const usageOf = ({ rpcs = [], fields = [], enums = [], messages = [], sdk = SDK } = {}) => ({
  uses: {
    rpcs: rpcs.map((rpc) => ({ rpc: `/photon.catalog.v1.CatalogService/${rpc}`, sdk, sites: [{ file: "src/a.ts", line: 3 }] })),
    messages: messages.map((message) => ({ message: `photon.catalog.v1.${message}`, sdk, sites: [{ file: "src/a.ts", line: 4 }] })),
    fields: fields.map(([message, field, number, extra = {}]) => ({ message: `photon.catalog.v1.${message}`, field, number, access: ["read"], sdk, sites: [{ file: "src/b.ts", line: 5 }], ...extra })),
    enums: enums.map(([value, number]) => ({ enum: "photon.catalog.v1.Color", value, number, sdk, sites: [{ file: "src/c.ts", line: 6 }] })),
    restate: [],
  },
  provides: { rpcs: [], restate: [] }, bindings: [], gaps: [],
});

test("an SDK names its module and BSR commit; generated code in the repository names none", () => {
  assert.deepEqual(moduleOf(SDK), { module: "buf.build/photon-hq/catalog", version: "2.16.0-20261106131916-9faddee7c0fd.1", commit: "9faddee7c0fd" });
  assert.equal(moduleOf("@buf/photon-hq_ten-dlc.bufbuild_es@2.10.1-20251119095225-0a0a1f2b3c4d.1").module, "buf.build/photon-hq/ten-dlc");
  assert.equal(moduleOf("local:src/gen/a_pb.ts"), undefined);
  assert.equal(moduleOf("@buf/bufbuild_protovalidate.bufbuild_es@2.0.0-1"), undefined);
});

test("buf.yaml v1 and v2 declare named photon-hq modules; unnamed or foreign ones are not", () => {
  assert.deepEqual(parseBufYaml("version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/catalog\n  - path: scratch\n", "packages/schema/buf.yaml"),
    [{ name: "buf.build/photon-hq/catalog", workspace: "packages/schema", dir: "packages/schema/proto" }]);
  assert.deepEqual(parseBufYaml("version: v1\nname: buf.build/photon-hq/auth\n", "proto/buf.yaml"),
    [{ name: "buf.build/photon-hq/auth", workspace: "proto", dir: "proto" }]);
  assert.deepEqual(parseBufYaml("version: v1\nname: buf.build/acme/x\n", "buf.yaml"), []);
});

test("buf.yaml: a module path that is absolute or leaves the workspace is refused", () => {
  for (const path of ["/etc", "..", "../../x", "proto/../../x"])
    assert.throws(() => parseBufYaml(`version: v2\nmodules:\n  - path: ${path}\n    name: buf.build/photon-hq/catalog\n`, "schema/buf.yaml"), /leaves the workspace/);
});

test("symbolsOf reads services, nested messages and enums with their numbers", () => {
  const symbols = symbolsOf(image());
  assert.deepEqual(Object.keys(symbols.rpcs), ["/photon.catalog.v1.CatalogService/Get"]);
  assert.deepEqual(symbols.messages["photon.catalog.v1.Line"].fields, { id: 1, name: 2 });
  assert.deepEqual(symbols.messages["photon.catalog.v1.Line.Owner"].fields, { org: 1 });
  assert.deepEqual(symbols.enums["photon.catalog.v1.Line.Kind"].values, { KIND_UNSPECIFIED: 0 });
  assert.deepEqual(symbols.enums["photon.catalog.v1.Color"].values, { COLOR_UNSPECIFIED: 0, COLOR_RED: 1 });
  assert.equal(symbols.rpcs["/photon.catalog.v1.CatalogService/Get"], "photon/catalog/v1/catalog.proto");
});

test("missing: what the code uses and the proto lacks, or numbers differently", () => {
  const symbols = symbolsOf(image());
  const usage = usageOf({
    rpcs: ["Get", "Put"], messages: ["Line", "Gone"],
    // Gone's own fields are not reported again: the message is.
    fields: [["Line", "id", 1], ["Line", "name", 3], ["Line", "email", 4], ["Line", "id", 9, { ambiguous: true }], ["Gone", "x", 1]],
    enums: [["COLOR_RED", 1], ["COLOR_BLUE", 2], ["COLOR_UNSPECIFIED", 5]],
  });
  assert.deepEqual(missing(usage, symbols, "buf.build/photon-hq/catalog").map(({ kind, symbol, now, ambiguous }) => ({ kind, symbol, now, ambiguous })), [
    { kind: "rpc", symbol: "/photon.catalog.v1.CatalogService/Put", now: undefined, ambiguous: undefined },
    { kind: "message", symbol: "photon.catalog.v1.Gone", now: undefined, ambiguous: undefined },
    { kind: "field", symbol: "photon.catalog.v1.Line.name", now: 2, ambiguous: undefined },
    { kind: "field", symbol: "photon.catalog.v1.Line.email", now: undefined, ambiguous: undefined },
    { kind: "field", symbol: "photon.catalog.v1.Line.id", now: 1, ambiguous: true },
    { kind: "enum-value", symbol: "photon.catalog.v1.Color.COLOR_BLUE", now: undefined, ambiguous: undefined },
    { kind: "enum-value", symbol: "photon.catalog.v1.Color.COLOR_UNSPECIFIED", now: 0, ambiguous: undefined },
  ]);
  // Another module's entries, and generated code in the repository, are not this module's.
  assert.deepEqual(missing(usageOf({ rpcs: ["Put"], sdk: "local:src/gen.ts" }), symbols, "buf.build/photon-hq/catalog"), []);
  assert.deepEqual(missing(usage, symbols, "buf.build/photon-hq/auth"), []);
});

test("declares and fileOf answer for one usage entry", () => {
  const symbols = symbolsOf(image());
  const [rpc] = usageOf({ rpcs: ["Get"] }).uses.rpcs;
  const [field] = usageOf({ fields: [["Line", "email", 4]] }).uses.fields;
  const [value] = usageOf({ enums: [["COLOR_RED", 1]] }).uses.enums;
  assert.equal(declares(symbols, { kind: "rpc", entry: rpc }), true);
  assert.equal(declares(symbols, { kind: "field", entry: field }), false);
  assert.equal(declares(symbols, { kind: "enum-value", entry: value }), true);
  for (const [kind, entry] of [["rpc", rpc], ["field", field], ["enum-value", value]])
    assert.equal(fileOf(symbols, { kind, entry }), "photon/catalog/v1/catalog.proto");
});

test("siteOf names the first use and the wrapper it goes through", () => {
  assert.deepEqual(siteOf({ sites: [{ file: "a.ts", line: 2, via: "@photon-hq/plugin@0.5.0#send" }] }), { location: "a.ts:2", via: "@photon-hq/plugin@0.5.0#send" });
  assert.deepEqual(siteOf({}), {});
});

test("BUF_TOKEN reaches buf for buf.build only", () => {
  assert.deepEqual(bufToken("t0k"), { BUF_TOKEN: "t0k@buf.build" });
  assert.deepEqual(bufToken("a@buf.build,b@other"), { BUF_TOKEN: "a@buf.build,b@other" });
  assert.deepEqual(bufToken(""), {});
});

test("buildModules builds each named module of a checkout, and records one that fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "proto-"));
  try {
    await mkdir(join(dir, "packages/schema"), { recursive: true });
    await mkdir(join(dir, "node_modules/x"), { recursive: true });
    await writeFile(join(dir, "packages/schema/buf.yaml"), "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/catalog\n  - path: broken\n    name: buf.build/photon-hq/broken\n");
    await writeFile(join(dir, "node_modules/x/buf.yaml"), "version: v1\nname: buf.build/photon-hq/vendored\n");
    const calls = [];
    const run = async (args) => {
      calls.push(args);
      if (args[1] === "packages/schema/broken") throw Object.assign(new Error("failed"), { stderr: "broken/a.proto:1:1: syntax error\n" });
      return JSON.stringify(image());
    };
    const built = await buildModules(dir, run);
    assert.deepEqual(Object.keys(built).sort(), ["buf.build/photon-hq/broken", "buf.build/photon-hq/catalog"]);
    assert.deepEqual(built["buf.build/photon-hq/broken"], { error: "broken/a.proto:1:1: syntax error" });
    assert.deepEqual(calls[0], ["build", "packages/schema/proto", "--exclude-imports", "-o", "-#format=json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("providers: every commit a repository's apps declare is read; the repository declares what any of them does", async () => {
  const yaml = "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/catalog\n";
  const ctx = {
    deployments: { staging: {
      // The service still declares a commit without the module; the worker one with it.
      "catalog-service": { repository: "photon-hq/catalog", ref: "a".repeat(40) },
      "catalog-worker": { repository: "photon-hq/catalog", ref: "d".repeat(40) },
    } },
    listFiles: async (_repository, sha) => sha === "d".repeat(40) ? ["buf.yaml"] : ["package.json"],
    readFile: async () => yaml,
  };
  assert.deepEqual(await providers(ctx, "staging", "buf.build/photon-hq/catalog"), { repository: "photon-hq/catalog", apps: ["catalog-service", "catalog-worker"] });
  // One of its commits unreadable: the module may be there too.
  const partly = { ...ctx, listFiles: async (_repository, sha) => { if (sha === "a".repeat(40)) throw new Error("cannot read"); return ["buf.yaml"]; } };
  assert.deepEqual(await providers(partly, "staging", "buf.build/photon-hq/catalog"), { unknown: "declared by photon-hq/catalog; unreadable: photon-hq/catalog" });
});

const hasBuf = (() => {
  try {
    execFileSync(process.env.COMPAT_BUF ?? "buf", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test("buildModules with the real buf reads its image JSON", { skip: !hasBuf && "buf is not on PATH" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "proto-"));
  try {
    await mkdir(join(dir, "schema/proto/acme/v1"), { recursive: true });
    await writeFile(join(dir, "schema/buf.yaml"), "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/catalog\n");
    await writeFile(join(dir, "schema/proto/acme/v1/a.proto"), 'syntax = "proto3";\npackage acme.v1;\nmessage Item { string id = 1; message Part { int32 n = 2; } }\nenum Kind { KIND_UNSPECIFIED = 0; KIND_A = 3; }\nservice Shop { rpc Get(Item) returns (Item); }\n');
    const symbols = (await buildModules(dir))["buf.build/photon-hq/catalog"];
    assert.deepEqual(symbols, {
      rpcs: { "/acme.v1.Shop/Get": "acme/v1/a.proto" },
      messages: { "acme.v1.Item": { file: "acme/v1/a.proto", fields: { id: 1 } }, "acme.v1.Item.Part": { file: "acme/v1/a.proto", fields: { n: 2 } } },
      enums: { "acme.v1.Kind": { file: "acme/v1/a.proto", values: { KIND_UNSPECIFIED: 0, KIND_A: 3 } } },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("providers: the one deployed repository whose buf.yaml declares the module, with its apps", async () => {
  const files = {
    "photon-hq/catalog": { "packages/schema/buf.yaml": "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/catalog\n" },
    "photon-hq/storefront": { "package.json": "{}" },
  };
  const ctx = {
    deployments: { staging: {
      "catalog-service": { repository: "photon-hq/catalog", ref: "a".repeat(40) },
      "catalog-worker": { repository: "photon-hq/catalog", ref: "a".repeat(40) },
      "storefront-service": { repository: "photon-hq/storefront", ref: "b".repeat(40) },
      broken: { repository: "photon-hq/broken", ref: "c".repeat(40) },
    } },
    listFiles: async (repository) => {
      if (!files[repository]) throw new Error("cannot read");
      return Object.keys(files[repository]);
    },
    readFile: async (repository, _sha, path) => files[repository][path],
  };
  assert.deepEqual(await modulesAt(ctx, "photon-hq/catalog", "a".repeat(40)), [{ name: "buf.build/photon-hq/catalog", workspace: "packages/schema", dir: "packages/schema/proto" }]);
  // The unreadable repository may declare it too.
  assert.deepEqual(await providers(ctx, "staging", "buf.build/photon-hq/catalog"), { unknown: "declared by photon-hq/catalog; unreadable: photon-hq/broken" });
  assert.deepEqual(await providers(ctx, "staging", "buf.build/photon-hq/auth"), { unknown: "no readable deployed repository declares it; unreadable: photon-hq/broken" });
  delete ctx.deployments.staging.broken;
  const fresh = { ...ctx };
  assert.deepEqual(await providers(fresh, "staging", "buf.build/photon-hq/catalog"), { repository: "photon-hq/catalog", apps: ["catalog-service", "catalog-worker"] });
  assert.deepEqual(await providers(fresh, "staging", "buf.build/photon-hq/shared"), { none: true });
});
