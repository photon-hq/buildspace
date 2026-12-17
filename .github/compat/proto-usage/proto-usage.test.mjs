import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { closure, emptyManifest, extractUsage, packageManifests, runsNothing, TOOL_VERSION } from "./proto-usage.mjs";
import { checkout, linked, pkg, rpcs, service, TSCONFIG, WRAPPER } from "./fixtures.mjs";

test("the list holds the RPCs, fields and enum values the code uses, and not what the SDK adds", () => {
  const root = checkout(service({
    "main.ts": `
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { AcmeService, Color } from "@acme/sdk";

const baseUrl = process.env.ACME_SERVICE_URL ?? "http://localhost:4010";
const client = createClient(AcmeService, createGrpcTransport({ baseUrl }));

export async function lookup(id: string) {
  const { name } = await client.get({ id, color: Color.RED });
  return name;
}
`,
    "main.test.ts": `import { AcmeService } from "@acme/sdk"; void AcmeService.method.put;`,
  }));
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/Get"]);
  assert.deepEqual(usage.uses.rpcs[0], { rpc: "/acme.v1.AcmeService/Get", sdk: "@acme/sdk@1.2.3", sites: [{ file: "apps/svc/src/main.ts", line: 10 }] });
  assert.deepEqual(usage.uses.fields.map(({ message, field, access }) => `${message}.${field} ${access.join("+")}`), [
    "acme.v1.GetRequest.color write",
    "acme.v1.GetRequest.id write",
    "acme.v1.GetResponse.name read",
  ]);
  assert.deepEqual(usage.uses.enums.map((entry) => `${entry.enum}.${entry.value}`), ["acme.v1.Color.COLOR_RED"]);
  assert.deepEqual(usage.bindings.map(({ service, origin }) => [service, origin]), [
    ["acme.v1.AcmeService", { env: "ACME_SERVICE_URL" }],
    ["acme.v1.AcmeService", { literal: "http://localhost:4010" }],
  ]);
  assert.deepEqual(usage.gaps, []);
  assert.equal(usage.tool, TOOL_VERSION);
});

test("a service implementing an RPC provides it", () => {
  const root = checkout(service({
    "server.ts": `
import type { ServiceImpl } from "@connectrpc/connect";
import type { AcmeService } from "@acme/sdk";
export const impl: ServiceImpl<typeof AcmeService> = {
  get: async (request) => ({ name: request.id }),
};
`,
  }));
  const usage = extractUsage(root);
  assert.deepEqual(usage.provides.rpcs.map((entry) => entry.rpc), ["/acme.v1.AcmeService/Get"]);
  assert.deepEqual(rpcs(usage), []);
});

// A wrapper in the same workspace: the service inherits what the members it uses reach.
test("a service inherits only the wrapper members it uses, bound to its own env var", () => {
  const root = linked(checkout({
    ...WRAPPER,
    ...service({
      "main.ts": `
import { createAcme } from "@acme/wrapper";
const acme = createAcme({ baseUrl: process.env.ACME_URL! });
export const run = () => acme.get("1");
`,
    }),
  }));
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/Get"]);
  assert.deepEqual(usage.uses.rpcs[0].sites, [{ file: "apps/svc/src/main.ts", line: 4, via: "@acme/wrapper@1.0.0#createAcme.get" }]);
  assert.deepEqual(usage.bindings.map(({ service, origin }) => [service, origin]), [["acme.v1.AcmeService", { env: "ACME_URL" }]]);
  assert.deepEqual(usage.gaps, []);
});

test("a workspace package is read from its source when its build output is not there", () => {
  const root = linked(checkout({
    ...WRAPPER,
    "packages/wrapper/package.json": pkg("@acme/wrapper", { exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } } }),
    "packages/wrapper/tsconfig.build.json": JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { outDir: "dist", rootDir: "src" } }),
    ...service({ "main.ts": `import { createAcme } from "@acme/wrapper"; export const run = () => createAcme({ baseUrl: process.env.ACME_URL! }).get("1");` }),
  }));
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/Get"]);
  assert.deepEqual(usage.gaps, []);
});

test("a wrapper value handed on whole brings every member it holds", () => {
  const root = linked(checkout({
    ...WRAPPER,
    ...service({ "main.ts": `import { plugin } from "@acme/wrapper"; export const registry = [plugin];` }),
  }));
  assert.deepEqual(rpcs(extractUsage(root)), ["/acme.v1.AcmeService/Put"]);
});

test("same-named methods on separate local clients keep their own RPCs", () => {
  const root = linked(checkout({
    ...WRAPPER,
    "packages/wrapper/src/index.ts": WRAPPER["packages/wrapper/src/index.ts"] + `
interface First { run(id: string): Promise<string> }
interface Second { run(id: string): Promise<string> }
export function pair(options: Options) {
  const client = createAcme(options);
  const first: First = { run: client.get };
  const second: Second = { run: client.put };
  return { first, second };
}`,
    ...service({ "main.ts": `
import { pair } from "@acme/wrapper";
pair({ baseUrl: process.env.ACME_URL! }).first.run("1");` }),
  }));
  assert.deepEqual(rpcs(extractUsage(root)), ["/acme.v1.AcmeService/Get"]);
});

test("an inferred return type exposes the members without the local variable name", () => {
  const manifest = packageManifests(checkout({
    ...WRAPPER,
    "packages/wrapper/src/index.ts": WRAPPER["packages/wrapper/src/index.ts"] + `
export function build(options: Options) {
  const client = createAcme(options);
  const result = { read: client.get, write: client.put };
  return result;
}`,
  })).get("@acme/wrapper");
  const { members } = closure(manifest.nodes, "build.read", false);
  assert.deepEqual([...members].flatMap((name) => manifest.nodes[name].uses)
    .map((i) => manifest.entries[i].rpc).filter(Boolean), ["/acme.v1.AcmeService/Get"]);
});

test("a published wrapper's manifest is read from its dist", () => {
  const manifest = packageManifests(checkout(WRAPPER)).get("@acme/wrapper");
  assert.equal(manifest.package, "@acme/wrapper@1.0.0");
  const get = closure(manifest.nodes, "createAcme.get", false).members;
  assert.deepEqual([...get].flatMap((key) => manifest.nodes[key].uses).map((i) => manifest.entries[i].rpc).filter(Boolean), ["/acme.v1.AcmeService/Get"]);
  const root = checkout({
    "node_modules/@acme/published/package.json": JSON.stringify({ name: "@acme/published", version: "2.0.0", types: "index.d.ts" }),
    "node_modules/@acme/published/index.d.ts": `
import type { GetResponse } from "@acme/sdk";
export interface Options { baseUrl: string }
export declare function createAcme(options: Options): { get(id: string): Promise<GetResponse>; put(id: string): Promise<GetResponse> };
`,
    "node_modules/@acme/published/dist/proto-usage.json": JSON.stringify({ ...manifest, package: "@acme/published@2.0.0" }),
    ...service({ "main.ts": `import { createAcme } from "@acme/published"; export const run = () => createAcme({ baseUrl: process.env.PUBLISHED_URL! }).put("1");` }),
  });
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/Put"]);
  assert.equal(usage.uses.rpcs[0].sites[0].via, "@acme/published@2.0.0#createAcme.put");
  assert.deepEqual(usage.bindings.map((entry) => entry.origin), [{ env: "PUBLISHED_URL" }]);
});

test("Restate definitions and calls are named through the namer and variables", () => {
  const root = checkout(service({
    "restate.ts": `
import { object } from "@restatedev/restate-sdk";
import { connect } from "@restatedev/restate-sdk-clients";
import { createRestateServiceNamer } from "@acme/connect-basic";

const name = createRestateServiceNamer(process.env.NAMESPACE)("orders");
export const orders = object({ name, handlers: { place: async () => "ok", cancel: async () => "ok" } });

export async function place(id: string) {
  const client = connect({ url: process.env.RESTATE_INGRESS_URL! }).objectClient(orders, id);
  return client.place();
}
export async function verdict() {
  return connect({ url: "http://restate:8080" }).objectClient({ name: process.env.SPAM_OBJECT! } as typeof orders, "k").place();
}
export async function unknown(definition: typeof orders) {
  return connect({ url: "http://restate:8080" }).objectClient({ ...definition }, "k").cancel();
}
`,
  }));
  const usage = extractUsage(root);
  assert.deepEqual(usage.provides.restate.map(({ service, namespaced, kind, handlers }) => ({ service, namespaced, kind, handlers })), [
    { service: "orders", namespaced: true, kind: "object", handlers: ["cancel", "place"] },
  ]);
  assert.deepEqual(usage.uses.restate.map(({ service, serviceEnv, namespaced, handler }) => `${namespaced ? "*-" : ""}${service ?? `$${serviceEnv}`}/${handler}`),
    ["$SPAM_OBJECT/place", "*-orders/place"]);
  assert.deepEqual(usage.bindings.map((entry) => entry.origin), [{ env: "RESTATE_INGRESS_URL" }, { literal: "http://restate:8080" }]);
  assert.deepEqual(usage.gaps.map((gap) => `${gap.gap} ${gap.handler}`), ["restate-service-from-caller cancel"]);
});

test("what cannot be seen is a gap, never silence", () => {
  const root = checkout({
    "node_modules/@acme/legacy/package.json": JSON.stringify({ name: "@acme/legacy", version: "0.1.0", types: "index.d.ts" }),
    "node_modules/@acme/legacy/index.d.ts": `import type { GetResponse } from "@acme/sdk"; export declare function fetchName(): Promise<GetResponse>;`,
    ...service({
      "main.ts": `
import { fetchName } from "@acme/legacy";
import { helper } from "not-installed";
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { AcmeService, type GetResponse } from "@acme/sdk";
export const run = () => fetchName().then(helper);
export const client = (url: string) => createClient(AcmeService, createGrpcTransport({ baseUrl: url }));
export const log = (response: GetResponse) => JSON.stringify(response);
`,
    }),
  });
  const usage = extractUsage(root);
  assert.deepEqual(usage.gaps.map(({ gap, package: name, module, service }) => [gap, name ?? module ?? service]), [
    ["binding-from-caller", "acme.v1.AcmeService"],
    ["manifest-missing", "@acme/legacy@0.1.0"],
    ["module-unresolved", "not-installed"],
  ]);
  // Handed whole to code we cannot read, a message may have any field read.
  assert.deepEqual(usage.uses.messages.map(({ message, whole }) => [message, whole]), [["acme.v1.GetResponse", true]]);
});

test("a member read by a literal key is the same member as by a dot, and a computed key may be any", () => {
  const program = (get, name) => `
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { AcmeService } from "@acme/sdk";
const client = createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_SERVICE_URL! }));
export const lookup = async (id: string) => (await client${get}({ id }))${name};
`;
  const strip = ({ uses }) => JSON.stringify(uses, (key, value) => key === "sites" ? undefined : value);
  const dotted = extractUsage(checkout(service({ "main.ts": program(".get", ".name") })));
  const keyed = extractUsage(checkout(service({ "main.ts": program(`["get"]`, `["name"]`) })));
  assert.deepEqual(rpcs(keyed), ["/acme.v1.AcmeService/Get"]);
  assert.ok(keyed.uses.fields.some((entry) => entry.field === "name" && entry.access.includes("read")));
  assert.equal(strip(keyed), strip(dotted));
  const dynamic = extractUsage(checkout(service({ "main.ts": program("[process.env.METHOD as \"get\" | \"put\"]", ".name") })));
  assert.deepEqual(rpcs(dynamic), ["/acme.v1.AcmeService/AddedLater", "/acme.v1.AcmeService/Get", "/acme.v1.AcmeService/Put"]);
});

test("a narrowed client built in one file and called in another is one call, and listing a method in its type is none", () => {
  const usage = extractUsage(checkout(service({
    "client.ts": `
import { createClient, type Client } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { AcmeService } from "@acme/sdk";
export type Acme = Pick<Client<typeof AcmeService>, "get" | "put">;
export const createAcme = (baseUrl: string): Acme => createClient(AcmeService, createGrpcTransport({ baseUrl }));
`,
    "index.ts": `
import { createAcme } from "./client";
import { persist } from "./persistence";
const acme = createAcme(process.env.ACME_SERVICE_URL!);
export const run = () => persist(acme, "1");
`,
    "persistence.ts": `
import type { Acme } from "./client";
export async function persist(acme: Acme, id: string) {
  return (await acme.get({ id })).name;
}
`,
  })));
  assert.deepEqual(usage.uses.rpcs.map(({ rpc, sites }) => [rpc, sites]), [["/acme.v1.AcmeService/Get", [{ file: "apps/svc/src/persistence.ts", line: 4 }]]]);
  assert.deepEqual(usage.bindings.map(({ service, origin }) => [service, origin]), [["acme.v1.AcmeService", { env: "ACME_SERVICE_URL" }]]);
  assert.deepEqual(usage.gaps, []);
});

test("a wrapper released before usage lists is a gap with its version and commit, even when its types show no proto", () => {
  const legacy = (name, js, extra = {}) => ({
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: "0.3.0", types: "index.d.ts", ...extra }),
    [`node_modules/${name}/index.d.ts`]: `export declare function send(id: string): Promise<string>;`,
    [`node_modules/${name}/index.js`]: js,
  });
  const root = checkout({
    ...legacy("@acme/sender", `
import { createClient } from "@connectrpc/connect";
import { AcmeService } from "@acme/sdk";
export const send = async (id) => (await createClient(AcmeService, globalThis.transport).get({ id })).name;
`, { gitHead: "a".repeat(40), repository: { type: "git", url: "git+https://github.com/acme/sender.git" } }),
    ...legacy("@acme/relay", `export { send } from "@acme/sender";`),
    // Shares ConnectError with its users, calls nothing.
    ...legacy("@acme/strings", `import { ConnectError } from "@connectrpc/connect"; export const send = async (id) => { if (!id) throw new ConnectError("empty"); return id; };`),
    ...legacy("@acme/checks", `const { ConnectError } = require("@connectrpc/connect"); exports.send = async (id) => { if (!id) throw new ConnectError("empty"); return id; };`),
    ...service({
      "main.ts": `
import { send } from "@acme/sender";
import { send as relay } from "@acme/relay";
import { send as format } from "@acme/strings";
import { send as check } from "@acme/checks";
export const run = async () => [await send("1"), await relay("2"), await format("3"), await check("4")];
`,
    }),
  });
  assert.deepEqual(extractUsage(root).gaps.map(({ gap, package: name, source }) => [gap, name, source?.gitHead]), [
    ["manifest-missing", "@acme/relay@0.3.0", undefined],
    ["manifest-missing", "@acme/sender@0.3.0", "a".repeat(40)],
  ]);
});

const link = (root, from, name, to) => {
  mkdirSync(join(root, from, "node_modules", dirname(name)), { recursive: true });
  symlinkSync(join(root, to), join(root, from, "node_modules", name));
};
const GRPC = `
import { createClient } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { AcmeService, Color } from "@acme/sdk";`;

test("a computed key may mean any enum value, and a quoted key is the same field as a bare one", () => {
  const usage = extractUsage(checkout(service({
    "main.ts": `${GRPC}
const client = createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_SERVICE_URL! }));
export const color = (key: keyof typeof Color) => Color[key];
export const lookup = (id: string) => client.get({ "id": id });
`,
  })));
  assert.deepEqual(usage.uses.enums.map((entry) => entry.value), ["COLOR_RED", "COLOR_UNSPECIFIED"]);
  assert.deepEqual(usage.uses.fields.map(({ message, field, access }) => `${message}.${field} ${access}`), ["acme.v1.GetRequest.id write"]);
});

test("where a URL comes from follows JavaScript: the last spread wins, a default fills a left-out argument, each call keeps its own", () => {
  const usage = extractUsage(checkout(service({
    "options.ts": `export const options = (url: string) => ({ baseUrl: url });`,
    // Two calls at the same offset of two files, both reaching one transport.
    "a.ts": `import { options } from "./options";\nexport const fromA = () => options(process.env.A_URL!);`,
    "b.ts": `import { options } from "./options";\nexport const fromB = () => options(process.env.B_URL!);`,
    "main.ts": `${GRPC}
import { fromA } from "./a";
import { fromB } from "./b";
export const either = createClient(AcmeService, createGrpcTransport(process.env.FLAG ? fromA() : fromB()));
export const spread = createClient(AcmeService, createGrpcTransport({ baseUrl: "https://default.example", ...{ baseUrl: process.env.OVERRIDE_URL! } }));
const make = (url = "https://fallback.example") => createClient(AcmeService, createGrpcTransport({ baseUrl: url }));
export const defaulted = make();
const unset = (url = "https://unset.example") => createClient(AcmeService, createGrpcTransport({ baseUrl: url }));
export const passedUndefined = unset(undefined);
`,
  })));
  assert.deepEqual(usage.bindings.map(({ origin }) => origin), [{ env: "A_URL" }, { env: "B_URL" }, { env: "OVERRIDE_URL" }, { literal: "https://fallback.example" }, { literal: "https://unset.example" }]);
  assert.deepEqual(usage.gaps, []);
});

test("work a wrapper does when it loads reaches every consumer, and a gap reaches each member that leads to it", () => {
  const root = linked(checkout({
    "node_modules/@acme/sender/package.json": JSON.stringify({ name: "@acme/sender", version: "0.3.0", types: "index.d.ts" }),
    "node_modules/@acme/sender/index.d.ts": `export declare function send(id: string): Promise<string>;`,
    "node_modules/@acme/sender/index.js": `import { createClient } from "@connectrpc/connect"; export const send = async (id) => id;`,
    "packages/wrapper/package.json": pkg("@acme/wrapper", { types: "src/index.ts" }),
    "packages/wrapper/tsconfig.json": TSCONFIG,
    "packages/wrapper/src/index.ts": `${GRPC}
import { send } from "@acme/sender";
const client = createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_URL! }));
export const ready = client.put({ id: "warm-up" });
export function ping() { return "pong"; }
export const first = () => send("1");
export const second = () => send("2");
`,
    ...service({ "main.ts": `import { ping, second } from "@acme/wrapper"; export const run = () => [ping(), second()];` }),
  }));
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/Put"]);
  assert.deepEqual(usage.gaps.map(({ gap, package: name }) => [gap, name]), [["manifest-missing", "@acme/sender@0.3.0"]]);
});

test("workspace packages count once each, whatever the kind of dependency and in a cycle", () => {
  const root = checkout({
    ...WRAPPER,
    // Sorted before the wrapper, and depending on it only optionally: still analyzed after it.
    "apps/svc/package.json": pkg("@acme/app", { optionalDependencies: { "@acme/wrapper": "workspace:*" } }),
    "apps/svc/tsconfig.json": TSCONFIG,
    "apps/svc/src/main.ts": `import { createAcme } from "@acme/wrapper"; export const run = () => createAcme({ baseUrl: process.env.ACME_URL! }).get("1");`,
    "packages/a/package.json": pkg("@acme/a", { dependencies: { "@acme/b": "workspace:*" } }),
    "packages/a/tsconfig.json": TSCONFIG,
    "packages/a/src/index.ts": `${GRPC}
import { put } from "@acme/b";
const client = createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_URL! }));
export const run = async () => [await client.addedLater({}), await put()];
`,
    "packages/b/package.json": pkg("@acme/b", { types: "src/index.ts", dependencies: { "@acme/a": "workspace:*" } }),
    "packages/b/tsconfig.json": TSCONFIG,
    "packages/b/src/index.ts": `${GRPC}
const client = createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_URL! }));
export const put = () => client.put({});
`,
  });
  linked(root);
  link(root, "packages/a", "@acme/b", "packages/b");
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/AddedLater", "/acme.v1.AcmeService/Get", "/acme.v1.AcmeService/Put"]);
  assert.deepEqual(usage.gaps, []);
});

test("a factory called with a URL and also handed on keeps the unknown URL of the hand-off", () => {
  const root = checkout({
    "packages/factory/package.json": pkg("@acme/factory", { types: "src/index.ts" }),
    "packages/factory/tsconfig.json": TSCONFIG,
    "packages/factory/src/index.ts": `${GRPC}
export function connectAcme(baseUrl: string) { return createClient(AcmeService, createGrpcTransport({ baseUrl })); }
`,
    "apps/svc/package.json": pkg("svc", { dependencies: { "@acme/factory": "workspace:*" } }),
    "apps/svc/tsconfig.json": TSCONFIG,
    "apps/svc/src/main.ts": `
import { connectAcme } from "@acme/factory";
export const run = () => connectAcme(process.env.ACME_URL!).get({});
export const factories = [connectAcme];
`,
  });
  link(root, "apps/svc", "@acme/factory", "packages/factory");
  const usage = extractUsage(root);
  assert.deepEqual(usage.bindings.map(({ origin }) => origin), [{ env: "ACME_URL" }]);
  assert.deepEqual(usage.gaps.map(({ gap, service, sites }) => [gap, service, sites.map((s) => s.line)]), [["binding-from-caller", "acme.v1.AcmeService", [4]]]);
});

test("a published wrapper's default export, a member picked at run time, an undefined argument, and a list stamped for another version", () => {
  const manifest = packageManifests(checkout({
    "packages/wrapper/package.json": pkg("@acme/wrapper", { types: "src/index.ts" }),
    "packages/wrapper/tsconfig.json": TSCONFIG,
    "packages/wrapper/src/index.ts": `${GRPC}
export default () => createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_URL! })).get({});
export const createAcme = () => {
  const client = createClient(AcmeService, createGrpcTransport({ baseUrl: process.env.ACME_URL! }));
  return { put: () => client.put({}) };
};
export function make(baseUrl = "https://fallback.example") { return createClient(AcmeService, createGrpcTransport({ baseUrl })); }
`,
  })).get("@acme/wrapper");
  // What tsc emits for that source.
  const types = `
import type { GetResponse } from "@acme/sdk";
declare const _default: () => Promise<GetResponse>;
export default _default;
export declare const createAcme: () => { put(): Promise<GetResponse> };
export declare function make(baseUrl?: string): unknown;
`;
  const published = (name, list) => ({
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: "2.0.0", types: "index.d.ts" }),
    [`node_modules/${name}/index.d.ts`]: types,
    [`node_modules/${name}/index.js`]: `import { createClient } from "@connectrpc/connect";`,
    [`node_modules/${name}/dist/proto-usage.json`]: JSON.stringify(list),
  });
  const usage = extractUsage(checkout({
    ...published("@acme/published", { ...manifest, package: "@acme/published@2.0.0" }),
    // Left over from a build of another version: not this version's list.
    ...published("@acme/stale", manifest),
    ...service({
      "main.ts": `
import run, { createAcme, make } from "@acme/published";
import stale from "@acme/stale";
export const first = () => run();
export const second = (key: "put") => { const acme = createAcme(); return acme[key](); };
export const third = () => make(undefined);
export const fourth = () => stale();
`,
    }),
  }));
  assert.deepEqual(usage.uses.rpcs.map(({ rpc, sites }) => [rpc, sites.map((s) => s.via)]), [
    ["/acme.v1.AcmeService/Get", ["@acme/published@2.0.0#default"]],
    ["/acme.v1.AcmeService/Put", ["@acme/published@2.0.0#createAcme.put"]],
  ]);
  assert.deepEqual(usage.bindings.map(({ origin }) => origin), [{ env: "ACME_URL" }, { literal: "https://fallback.example" }]);
  assert.deepEqual(usage.gaps.map(({ gap, package: name }) => [gap, name]), [["manifest-invalid", "@acme/stale@2.0.0"]]);
});

test("one project that cannot be read costs only its own list, and a bad manifest or a member named toString is no crash", () => {
  const root = linked(checkout({
    ...WRAPPER,
    "packages/broken/package.json": "{",
    "packages/broken/tsconfig.json": TSCONFIG,
    // A fixture copying a real package's name is not that package.
    "packages/wrapper/test/fixture/package.json": pkg("@acme/wrapper"),
    "packages/wrapper/test/fixture/tsconfig.json": TSCONFIG,
    "node_modules/@acme/bad/package.json": JSON.stringify({ name: "@acme/bad", version: "0.3.0", types: "index.d.ts" }),
    "node_modules/@acme/bad/index.d.ts": `export declare function send(id: string): Promise<string>;`,
    "node_modules/@acme/bad/index.js": `import { createClient } from "@connectrpc/connect"; export const send = async (id) => id;`,
    "node_modules/@acme/bad/dist/proto-usage.json": JSON.stringify({ format: 1 }),
    ...service({
      "main.ts": `
import { createAcme } from "@acme/wrapper";
import { send } from "@acme/bad";
export function toString() { return createAcme({ baseUrl: process.env.ACME_URL! }).get("1"); }
export const run = () => send("x");
`,
    }),
  }));
  const warnings = [];
  assert.deepEqual([...packageManifests(root, { warn: (message) => warnings.push(message) }).keys()].sort(), ["@acme/wrapper", "svc"]);
  assert.match(warnings.join("\n"), /^packages\/broken could not be analyzed, so it has no usage list: /);
  const usage = extractUsage(root);
  assert.deepEqual(rpcs(usage), ["/acme.v1.AcmeService/Get"]);
  assert.deepEqual(usage.gaps.map(({ gap, project, package: name }) => [gap, project ?? name]), [
    ["analysis-failed", "packages/broken"],
    ["manifest-invalid", "@acme/bad@0.3.0"],
  ]);
});

test("the same checkout gives the same bytes", () => {
  const root = linked(checkout({ ...WRAPPER, ...service({ "main.ts": `import { plugin, createAcme } from "@acme/wrapper"; export const all = [plugin, createAcme({ baseUrl: process.env.X! }).get];` }) }));
  assert.equal(JSON.stringify(extractUsage(root)), JSON.stringify(extractUsage(root)));
});

test("a script runs nothing only when it holds no statement but an empty export", () => {
  for (const [file, text] of [["index.js", ""], ["index.js", "export {};\n//# sourceMappingURL=index.js.map\n"], ["client.mjs", "/* types */ export {}"]])
    assert.equal(runsNothing(file, text), true, text);
  for (const [file, text] of [
    ["index.js", "export const field = 1;\n"],
    ["index.js", 'export { field } from "./field.js";\n'],
    ["index.mjs", 'import "./setup.js";\nexport {};\n'],
    ["index.cjs", '"use strict";\n'],
    ["index.ts", "export type Field = string;\n"],
  ])
    assert.equal(runsNothing(file, text), false, text);
});

test("the empty list has the shape of an analyzed one that found nothing", () => {
  assert.deepEqual(emptyManifest("@photon-hq/adapter-api", "1.2.0"),
    { format: 1, tool: TOOL_VERSION, package: "@photon-hq/adapter-api@1.2.0", entries: [], nodes: {} });
});
