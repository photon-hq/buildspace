import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bufToken, buildModules, missing, moduleOf, modulesAt, parseBufYaml, providers, siteOf, symbolsOf } from "./proto.mjs";

const SDK = "@buf/photon-hq_platforms.bufbuild_es@2.16.0-20261106131916-9faddee7c0fd.1";

/** A buf image as `buf build -o -#format=json` writes it. */
export const image = ({ rpcs = ["Get"], fields = [["id", 1], ["name", 2]], values = [["COLOR_UNSPECIFIED", 0], ["COLOR_RED", 1]] } = {}) => ({
  file: [{
    name: "photon/platforms/v1/platforms.proto",
    package: "photon.platforms.v1",
    messageType: [{
      name: "Line",
      field: fields.map(([name, number]) => ({ name, number, type: "TYPE_STRING", jsonName: name })),
      nestedType: [{ name: "Owner", field: [{ name: "org", number: 1 }] }],
      enumType: [{ name: "Kind", value: [{ name: "KIND_UNSPECIFIED", number: 0 }] }],
    }],
    enumType: [{ name: "Color", value: values.map(([name, number]) => ({ name, number })) }],
    service: [{ name: "PlatformService", method: rpcs.map((name) => ({ name, inputType: ".photon.platforms.v1.Line", outputType: ".photon.platforms.v1.Line" })) }],
  }],
});

export const usageOf = ({ rpcs = [], fields = [], enums = [], messages = [], sdk = SDK } = {}) => ({
  uses: {
    rpcs: rpcs.map((rpc) => ({ rpc: `/photon.platforms.v1.PlatformService/${rpc}`, sdk, sites: [{ file: "src/a.ts", line: 3 }] })),
    messages: messages.map((message) => ({ message: `photon.platforms.v1.${message}`, sdk, sites: [{ file: "src/a.ts", line: 4 }] })),
    fields: fields.map(([message, field, number, extra = {}]) => ({ message: `photon.platforms.v1.${message}`, field, number, access: ["read"], sdk, sites: [{ file: "src/b.ts", line: 5 }], ...extra })),
    enums: enums.map(([value, number]) => ({ enum: "photon.platforms.v1.Color", value, number, sdk, sites: [{ file: "src/c.ts", line: 6 }] })),
    restate: [],
  },
  provides: { rpcs: [], restate: [] }, bindings: [], gaps: [],
});

test("an SDK names its module and BSR commit; generated code in the repository names none", () => {
  assert.deepEqual(moduleOf(SDK), { module: "buf.build/photon-hq/platforms", version: "2.16.0-20261106131916-9faddee7c0fd.1", commit: "9faddee7c0fd" });
  assert.equal(moduleOf("@buf/photon-hq_ten-dlc.bufbuild_es@2.10.1-20251119095225-0a0a1f2b3c4d.1").module, "buf.build/photon-hq/ten-dlc");
  assert.equal(moduleOf("local:src/gen/a_pb.ts"), undefined);
  assert.equal(moduleOf("@buf/bufbuild_protovalidate.bufbuild_es@2.0.0-1"), undefined);
});

test("buf.yaml v1 and v2 declare named photon-hq modules; unnamed or foreign ones are not", () => {
  assert.deepEqual(parseBufYaml("version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/platforms\n  - path: scratch\n", "packages/schema/buf.yaml"),
    [{ name: "buf.build/photon-hq/platforms", workspace: "packages/schema", dir: "packages/schema/proto" }]);
  assert.deepEqual(parseBufYaml("version: v1\nname: buf.build/photon-hq/auth\n", "proto/buf.yaml"),
    [{ name: "buf.build/photon-hq/auth", workspace: "proto", dir: "proto" }]);
  assert.deepEqual(parseBufYaml("version: v1\nname: buf.build/acme/x\n", "buf.yaml"), []);
});

test("symbolsOf reads services, nested messages and enums with their numbers", () => {
  const symbols = symbolsOf(image());
  assert.deepEqual(Object.keys(symbols.rpcs), ["/photon.platforms.v1.PlatformService/Get"]);
  assert.deepEqual(symbols.messages["photon.platforms.v1.Line"].fields, { id: 1, name: 2 });
  assert.deepEqual(symbols.messages["photon.platforms.v1.Line.Owner"].fields, { org: 1 });
  assert.deepEqual(symbols.enums["photon.platforms.v1.Line.Kind"].values, { KIND_UNSPECIFIED: 0 });
  assert.deepEqual(symbols.enums["photon.platforms.v1.Color"].values, { COLOR_UNSPECIFIED: 0, COLOR_RED: 1 });
  assert.equal(symbols.rpcs["/photon.platforms.v1.PlatformService/Get"], "photon/platforms/v1/platforms.proto");
});

test("missing: what the code uses and the proto lacks, or numbers differently", () => {
  const symbols = symbolsOf(image());
  const usage = usageOf({
    rpcs: ["Get", "Put"], messages: ["Line", "Gone"],
    fields: [["Line", "id", 1], ["Line", "name", 3], ["Line", "email", 4], ["Line", "id", 9, { ambiguous: true }]],
    enums: [["COLOR_RED", 1], ["COLOR_BLUE", 2], ["COLOR_UNSPECIFIED", 5]],
  });
  assert.deepEqual(missing(usage, symbols, "buf.build/photon-hq/platforms").map(({ kind, symbol, now, ambiguous }) => ({ kind, symbol, now, ambiguous })), [
    { kind: "rpc", symbol: "/photon.platforms.v1.PlatformService/Put", now: undefined, ambiguous: undefined },
    { kind: "message", symbol: "photon.platforms.v1.Gone", now: undefined, ambiguous: undefined },
    { kind: "field", symbol: "photon.platforms.v1.Line.name", now: 2, ambiguous: undefined },
    { kind: "field", symbol: "photon.platforms.v1.Line.email", now: undefined, ambiguous: undefined },
    { kind: "field", symbol: "photon.platforms.v1.Line.id", now: 1, ambiguous: true },
    { kind: "enum-value", symbol: "photon.platforms.v1.Color.COLOR_BLUE", now: undefined, ambiguous: undefined },
    { kind: "enum-value", symbol: "photon.platforms.v1.Color.COLOR_UNSPECIFIED", now: 0, ambiguous: undefined },
  ]);
  // Another module's entries, and generated code in the repository, are not this module's.
  assert.deepEqual(missing(usageOf({ rpcs: ["Put"], sdk: "local:src/gen.ts" }), symbols, "buf.build/photon-hq/platforms"), []);
  assert.deepEqual(missing(usage, symbols, "buf.build/photon-hq/auth"), []);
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
    await writeFile(join(dir, "packages/schema/buf.yaml"), "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/platforms\n  - path: broken\n    name: buf.build/photon-hq/broken\n");
    await writeFile(join(dir, "node_modules/x/buf.yaml"), "version: v1\nname: buf.build/photon-hq/vendored\n");
    const calls = [];
    const run = async (args) => {
      calls.push(args);
      if (args[1] === "packages/schema/broken") throw Object.assign(new Error("failed"), { stderr: "broken/a.proto:1:1: syntax error\n" });
      return JSON.stringify(image());
    };
    const built = await buildModules(dir, run);
    assert.deepEqual(Object.keys(built).sort(), ["buf.build/photon-hq/broken", "buf.build/photon-hq/platforms"]);
    assert.deepEqual(built["buf.build/photon-hq/broken"], { error: "broken/a.proto:1:1: syntax error" });
    assert.deepEqual(calls[0], ["build", "packages/schema/proto", "--exclude-imports", "-o", "-#format=json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("providers: the one deployed repository whose buf.yaml declares the module, with its apps", async () => {
  const files = {
    "photon-hq/platforms": { "packages/schema/buf.yaml": "version: v2\nmodules:\n  - path: proto\n    name: buf.build/photon-hq/platforms\n" },
    "photon-hq/imessage-service": { "package.json": "{}" },
  };
  const ctx = {
    deployments: { staging: {
      "platforms-service": { repository: "photon-hq/platforms", ref: "a".repeat(40) },
      "platforms-worker": { repository: "photon-hq/platforms", ref: "a".repeat(40) },
      "imessage-service": { repository: "photon-hq/imessage-service", ref: "b".repeat(40) },
      broken: { repository: "photon-hq/broken", ref: "c".repeat(40) },
    } },
    listFiles: async (repository) => {
      if (!files[repository]) throw new Error("cannot read");
      return Object.keys(files[repository]);
    },
    readFile: async (repository, _sha, path) => files[repository][path],
  };
  assert.deepEqual(await modulesAt(ctx, "photon-hq/platforms", "a".repeat(40)), [{ name: "buf.build/photon-hq/platforms", workspace: "packages/schema", dir: "packages/schema/proto" }]);
  assert.deepEqual(await providers(ctx, "staging", "buf.build/photon-hq/platforms"), { repository: "photon-hq/platforms", apps: ["platforms-service", "platforms-worker"] });
  assert.deepEqual(await providers(ctx, "staging", "buf.build/photon-hq/auth"), { unknown: "no readable deployed repository declares it; unreadable: photon-hq/broken" });
  delete ctx.deployments.staging.broken;
  const fresh = { ...ctx };
  assert.deepEqual(await providers(fresh, "staging", "buf.build/photon-hq/cosmos"), { none: true });
});
