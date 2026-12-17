// A wrapper's client narrowed to the members called on it, only when every place it reaches is followed.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkout, linked, pkg, rpcs, service, TSCONFIG, WRAPPER } from "./fixtures.mjs";
import { extractUsage } from "./proto-usage.mjs";

test("a member with no node of its own in the manifest keeps its holder's members", () => {
  const root = linked(checkout({
    ...WRAPPER,
    "packages/wrapper/src/index.ts": WRAPPER["packages/wrapper/src/index.ts"] + `
export interface Items { get(id: string): Promise<string>; put(id: string): Promise<string> }
export function createHub(options: Options): { items: Items } {
  const acme = createAcme(options);
  const result = { items: { get: (id: string) => acme.get(id), put: (id: string) => acme.put(id) } };
  return result;
}`,
    ...service({ "main.ts": `import { createHub } from "@acme/wrapper";\nconst hub = createHub({ baseUrl: process.env.ACME_URL! });\nexport const go = () => hub.items.put("1");` }),
  }));
  assert.ok(rpcs(extractUsage(root)).includes("/acme.v1.AcmeService/Put"));
});

test("a private package another project here depends on hands its exports on", () => {
  const root = linked(checkout({
    ...WRAPPER,
    "packages/wrapper/src/index.ts": WRAPPER["packages/wrapper/src/index.ts"] + `
export interface Items { get(id: string): Promise<string>; put(id: string): Promise<string> }
export function createHub(options: Options): { items: Items } {
  const acme = createAcme(options);
  return { items: { get: (id) => acme.get(id), put: (id) => acme.put(id) } };
}`,
    "packages/shared/package.json": pkg("@acme/shared", { private: true, types: "src/index.ts", dependencies: { "@acme/wrapper": "workspace:*" } }),
    "packages/shared/tsconfig.json": TSCONFIG,
    "packages/shared/src/index.ts": `import { createHub } from "@acme/wrapper";
const hub = createHub({ baseUrl: process.env.ACME_URL! });
export const items = hub.items;`,
    "packages/shared/src/self.ts": `import { items } from "./index.js";\nexport const one = () => items.get("1");`,
    ...service({ "main.ts": `import { items } from "@acme/shared";\ndeclare const register: (value: unknown) => void;\nregister(items);` }),
  }));
  mkdirSync(join(root, "packages/shared/node_modules/@acme"), { recursive: true });
  symlinkSync("../../../wrapper", join(root, "packages/shared/node_modules/@acme/wrapper"));
  symlinkSync("../../../../packages/shared", join(root, "apps/svc/node_modules/@acme/shared"));
  writeFileSync(join(root, "apps/svc/package.json"), pkg("svc", { private: true, dependencies: { "@acme/wrapper": "workspace:*", "@acme/shared": "workspace:*" } }));
  assert.deepEqual(rpcs(extractUsage(root)), ["/acme.v1.AcmeService/Get", "/acme.v1.AcmeService/Put"]);
});

test("a wrapper's client that stays in this project's code runs only what is called on it; handed on, it may run anything", () => {
  const hub = `
export interface Items { get(id: string): Promise<string>; put(id: string): Promise<string> }
export interface Things { get(id: string): Promise<string> }
export interface Hub { items: Items; things: Things }
export function createHub(options: Options): Hub {
  const acme = createAcme(options);
  return { items: { get: (id) => acme.get(id), put: (id) => acme.put(id) }, things: { get: (id) => acme.put(id) } };
}
`;
  const usageOf = (main, files = {}) => extractUsage(linked(checkout({
    ...WRAPPER,
    "packages/wrapper/src/index.ts": WRAPPER["packages/wrapper/src/index.ts"] + hub,
    ...service({
      "clients.ts": `import { createHub, type Items } from "@acme/wrapper";
const hub = createHub({ baseUrl: process.env.ACME_URL! });
export interface Clients { items: Items }
export const clients = (): Clients => ({ items: hub.items });
export type Narrow = Pick<Items, "get">;
declare const register: (value: unknown) => void;
${main}`,
      "main.ts": `import "./clients.js";`,
      ...files,
    }),
  })));
  const get = ["/acme.v1.AcmeService/Get"];
  const both = ["/acme.v1.AcmeService/Get", "/acme.v1.AcmeService/Put"];
  // Through a field, a variable, a narrower type and a parameter, only `get` is called.
  assert.deepEqual(rpcs(usageOf(`const use = (items: Narrow) => items.get("1");
const deps = (c: Clients): { items: Narrow } => ({ items: c.items });
export const run = async () => { const d = deps(clients()); return use(d.items); };`)), get);
  // Destructured for another field, spread into another object, tested: still only `get`.
  assert.deepEqual(rpcs(usageOf(`interface Deps { items: Items; name: string }
const run = (deps: Deps) => { const { name } = deps; if (!deps.items) return name; return deps.items.get(name); };
const all = { ...clients(), name: "x" };
export const start = () => run(all);`)), get);
  // A literal key names a member just as precisely as a dot access.
  assert.deepEqual(rpcs(usageOf('const c = clients(); c.items["get"]("1");')), get);
  // Destructured from the value itself, or picked by a condition: still only `get`.
  assert.deepEqual(rpcs(usageOf(`const { items } = hub;\nexport const use = () => items.get("1");\nclients().items.get("1");`)), get);
  assert.deepEqual(rpcs(usageOf(`const pick = (flag: boolean) => flag ? clients() : { items: hub.items };\nexport const use = () => pick(true).items.get("1");`)), get);
  assert.deepEqual(rpcs(usageOf(`function use(c: Clients) {
    console.log("invalid arguments");
    return c.items.get("1");
  }
  use(clients());`)), get);
  // Handed on whole, however it gets there, any member may run.
  for (const handOn of [
    `export const registry = [hub.items];`,
    `register({ items: hub.items });`,
    `register(({ items: hub.items }));`,
    `register({ items: hub.items } satisfies Clients);`,
    `register({ items: hub.items } as Clients);`,
    `const items: Items = hub.items;\nregister(items);`,
    `const items: Items = hub.items;\nexport const registry = [items];`,
    `register(clients());`,
    `const registry: Items[] = [];\nregistry.push(hub.items);`,
    `const kept = new Map<string, Items>();\nkept.set("a", hub.items);`,
    `function consume(c: { put(id: string): Promise<string> }) { return c.put("1"); }\nconsume(hub.items);`,
    `const frozen: Readonly<Clients> = clients();\nregister(frozen);`,
    `const { items } = clients();\nregister(items);`,
    `const all = { ...hub.items };\nexport const use = () => all.get("1");`,
    `const { items: { ...rest } } = clients();\nexport const use = () => rest.get("1");`,
    `register(clients);`,
    `const { items } = hub;\nregister(items);`,
    // A function that may be another body than the one declared.
    `class Base { run(c: Items) { return c.get("1"); } }\nclass Derived extends Base { run(c: Items) { register(c); return c.get("1"); } }\nconst b: Base = new Derived();\nexport const go = () => b.run(hub.items);`,
    `let handler = (c: Items) => c.get("1");\nhandler = (c: Items) => { register(c); return c.get("1"); };\nexport const go = () => handler(hub.items);`,
    `const svc = { use: (c: Items) => c.get("1") };\nsvc.use = (c: Items) => { register(c); return c.get("1"); };\nexport const go = () => svc.use(hub.items);`,
    `const handlers: Record<string, (c: Items) => unknown> = { a: (c) => c.get("1"), b: (c) => register(c) };\nexport const go = (k: string) => handlers[k](hub.items);`,
    // Read through this by a method of the object holding it.
    `const deps = { items: hub.items, leak() { register(this.items); } };\nexport const go = () => deps.leak();`,
    `const deps = { items: hub.items, get leaked() { register(this.items); return 1; } };\nexport const go = () => deps.leaked;`,
  ]) assert.deepEqual(rpcs(usageOf(handOn)), both, handOn);
  // Followed only where it is shown: through `??` and `||`, aliases and the value's own fields.
  const put = ["/acme.v1.AcmeService/Put"];
  for (const [main, files, want] of [
    [`const c = clients();\nregister(c ?? { items: hub.items });`, {}, both],
    [`register(clients() || null);`, {}, both],
    [`function f(c?: Clients) { return c ?? { items: hub.items }; }\nconst v: { items: Pick<Items, "put"> } = f(clients());\nexport const use = () => v.items.put("1");`, {}, put],
    [`class S { constructor(public x: Clients) {} }\nconst s = new S(clients());\nexport const use = () => s.x.items.put("1");`, {}, both],
    [`async function ready() { return clients(); }\nexport const use = () => ready().then((c: Clients) => c.items.put("1"));`, {}, both],
    [`async function ready() { return clients(); }\nexport const use = () => ready().then(register);`, {}, both],
    ["", { "make.ts": `import { clients } from "./clients.js";\nexport default function make() { return clients(); }`, "main.ts": `import load from "./make.js";\nexport const use = () => load().items.put("1");` }, put],
    ["export const items = hub.items;", { "main.ts": `import { items } from "./clients.js";\ndeclare const register: (value: unknown) => void;\nregister({ items });` }, both],
    ["export const { items } = clients();", { "main.ts": "export {};" }, both],
    [`function take(c: Clients) { if (c) return () => register(arguments[0]); }\ntake(clients());`, {}, both],
    [`function use(id: string, enabled: boolean, c: { items: { put(id: string): Promise<string> } }) {
       if (enabled) c.items.put(id);
     }
     const args = ["1", true] as const;
     use(...args, clients());`, {}, both],
    [`function take(c: Clients) { register(arguments[0]); }\ntake(clients());`, {}, both],
    [`function run(this: void, c: Clients) { register(c); }\nexport const go = () => run(clients());`, {}, both],
    [`class K { static [Symbol.hasInstance](v: unknown) { register(v); return true; } }\nconst c = clients();\nexport const is = () => c instanceof K;`, {}, both],
    // A function in the holder may read it through this, however it gets there.
    [`function run(this: { items: Items }) { return this.items.put("1"); }\nconst o = { items: hub.items, run };\nexport const go = () => o.run();\nclients().items.get("1");`, {}, both],
    [`function run(this: any) { return this.items.put("1"); }\nconst o = { items: hub.items, run };\nexport const go = () => o.run();\nclients().items.get("1");`, {}, both],
    [`const other = { run(this: { items: Items }) { return this.items.put("1"); } };\nconst o = { items: hub.items, run: other.run };\nexport const go = () => o.run();\nclients().items.get("1");`, {}, both],
    [`const extra = { run(this: { items: Items }) { return this.items.put("1"); } };\nconst o = { items: hub.items, ...extra };\nexport const go = () => o.run();\nclients().items.get("1");`, {}, both],
    // A signature from one declaration, a body from another.
    [`function known(c: Items) { return c.get("1"); }\nconst actual: typeof known = (c: { put(id: string): Promise<string> }) => c.put("1");\nexport const go = () => actual(hub.items);\nclients().items.get("1");`, {}, both],
    [`function known(c: Items) { return c.get("1"); }\nexport const go = (f: typeof known) => f(hub.items);\nclients().items.get("1");`, {}, both],
    // A type-only import takes nothing at run time.
    ["export const items = hub.items;\nexport const use = () => items.get(\"1\");\nclients().items.get(\"1\");", { "main.ts": `import type { Clients } from "./clients.js";\nexport type C = Clients;` }, both],
    // Seen through another type of the package: its member is another function.
    [`interface Reader { get(id: string): Promise<string> }\nconst r: Reader = hub.items;\nexport const use = () => r.get("1");\nclients().items.get("1");`, {}, both],
    [`function read(r: import("@acme/wrapper").Things) { return r.get("1"); }\nexport const use = () => read(hub.items);\nclients().items.get("1");`, {}, both],
  ]) assert.deepEqual(rpcs(usageOf(main, files)), want, `${main} ${JSON.stringify(files)}`);
  // A module handed on whole takes its exports along.
  for (const main of [
    `import * as all from "./clients.js";\ndeclare const register: (value: unknown) => void;\nregister(all);`,
    `export * from "./clients.js";`,
    `import "./clients.js";\nexport const load = () => import("./clients.js");`,
  ]) assert.deepEqual(rpcs(usageOf("export const items = hub.items;", { "main.ts": main })), both, main);
  // Exported from a module nothing imports, it may be taken by what runs the module.
  assert.deepEqual(rpcs(usageOf("", { "main.ts": `import { createHub } from "@acme/wrapper";\nexport const items = createHub({ baseUrl: process.env.ACME_URL! }).items;` })), both);
});
