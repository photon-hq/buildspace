import assert from "node:assert/strict";
import test from "node:test";
import { codeMap, dirsFor, prune, reached, runsIn } from "./code.mjs";

const PUBLISH = "photon-hq/buildspace/.github/workflows/publish-image.yml@0000000000000000000000000000000000000000";
const source = (files) => ({ list: async () => Object.keys(files), read: async (path) => files[path] });
const pkg = (name, deps = {}) => JSON.stringify({ name, dependencies: deps });

const monorepo = {
  ".github/workflows/docker.yml": `
jobs:
  publish:
    strategy: { matrix: { include: [{ image: shop-api, dockerfile: apps/api/Dockerfile }, { image: shop-worker, dockerfile: apps/worker/Dockerfile }] } }
    uses: ${PUBLISH}
    with: { image: "\${{ matrix.image }}", dockerfile: "\${{ matrix.dockerfile }}" }
`,
  "package.json": pkg("shop"),
  "apps/api/package.json": pkg("@shop/api", { "@shop/shared": "workspace:*" }),
  "apps/api/Dockerfile": "FROM node:22\nCOPY . .\nRUN pnpm --filter @shop/api... build\n",
  "apps/worker/package.json": pkg("@shop/worker"),
  "apps/worker/Dockerfile": "FROM node:22\nCOPY . .\n",
  "packages/shared/package.json": pkg("@shop/shared", { "@shop/db": "workspace:*" }),
  "packages/db/package.json": pkg("@shop/db"),
  "archive/web/package.json": pkg("web"),
};

test("an image runs the package its Dockerfile builds and the workspace packages it depends on", async () => {
  const code = await codeMap(source(monorepo));
  assert.deepEqual(dirsFor(code, "shop-api"), ["apps/api", "packages/db", "packages/shared"]);
  // No --filter: the nearest package.json above the Dockerfile.
  assert.deepEqual(dirsFor(code, "shop-worker"), ["apps/worker"]);
  assert.equal(dirsFor(code, "redis"), undefined);
  // A package no image builds runs nowhere; a file in no package (the root's) may run anywhere.
  assert.deepEqual(["archive/web/app.ts", "apps/worker/main.ts", "scripts/seed.ts"].map((file) => reached(code, file)), [false, true, true]);
  assert.equal(code.count, 2);
  // A Dockerfile at the root builds the whole repository.
  const whole = await codeMap(source({ ...monorepo, "Dockerfile": "FROM node:22\n", ".github/workflows/docker.yml": `jobs: { publish: { uses: "${PUBLISH}", with: { image: shop, dockerfile: Dockerfile } } }` }));
  assert.deepEqual([dirsFor(whole, "shop"), reached(whole, "archive/web/app.ts")], [["."], true]);
});

test("a Dockerfile a run-time matrix fills in is matched to the image by its directory", async () => {
  const code = await codeMap(source({
    ...monorepo,
    ".github/workflows/docker.yml": `
jobs:
  publish:
    strategy: { matrix: "\${{ fromJSON(needs.affected.outputs.matrix) }}" }
    uses: ${PUBLISH}
    with: { image: "\${{ matrix.repo }}", dockerfile: "apps/\${{ matrix.name }}/Dockerfile" }
`,
  }));
  assert.deepEqual([dirsFor(code, "shop-api"), dirsFor(code, "worker"), dirsFor(code, "other")], [["apps/api", "packages/db", "packages/shared"], ["apps/worker"], undefined]);
});

test("a usage list leaves out what lies in packages no image runs", async () => {
  const code = await codeMap(source(monorepo));
  const usage = {
    uses: { rpcs: [{ rpc: "/a.v1.A/Get", sites: [{ file: "apps/api/x.ts", line: 1 }, { file: "archive/web/x.ts", line: 2 }] }, { rpc: "/a.v1.A/Old", sites: [{ file: "archive/web/y.ts", line: 3 }] }] },
    provides: { restate: [{ service: "old", sites: [{ file: "archive/web/z.ts", line: 1 }] }] },
    bindings: [], gaps: [{ gap: "module-unresolved", sites: [{ file: "archive/web/a.ts", line: 1 }] }, { gap: "not-typescript", sites: [] }],
  };
  const pruned = prune(usage, code);
  assert.deepEqual(pruned.uses.rpcs, [{ rpc: "/a.v1.A/Get", sites: [{ file: "apps/api/x.ts", line: 1 }] }]);
  assert.deepEqual([pruned.provides.restate, pruned.gaps.map((gap) => gap.gap), pruned.code === code], [[], ["not-typescript"], true]);
  // Without a code map nothing is dropped.
  assert.deepEqual(prune(usage, undefined).uses, usage.uses);
});

test("code roles claim is kept, and an image on another base than Node.js runs none of the TypeScript", async () => {
  const files = {
    ...monorepo,
    ".github/compat.yaml": "version: 1\napps:\n  shop:\n    roles:\n      old: { paths: [\"archive/web/**\"] }\n    images:\n      shop-jobs: tools/jobs/Dockerfile\n",
    "tools/jobs/Dockerfile": "FROM eclipse-temurin:21\nCOPY . .\n",
  };
  const code = await codeMap(source(files));
  assert.deepEqual([reached(code, "archive/web/app.ts"), dirsFor(code, "shop-jobs")], [true, []]);
  const usage = { uses: { rpcs: [{ rpc: "/a.v1.A/Old", sites: [{ file: "archive/web/y.ts", line: 3 }] }] }, bindings: [], gaps: [] };
  assert.deepEqual(prune(usage, code).uses.rpcs.length, 1);
  // A package the Dockerfile names runs on any base (Bun here).
  const bun = await codeMap(source({ ...files, "tools/jobs/Dockerfile": "FROM oven/bun:1\nRUN bun install --filter @shop/worker\n" }));
  assert.deepEqual(dirsFor(bun, "shop-jobs"), dirsFor(code, "shop-worker"));
  assert.deepEqual([runsIn(code, [], "scripts/seed.ts"), runsIn(code, ["apps/worker"], "scripts/seed.ts"), runsIn(code, ["apps/worker"], "apps/api/x.ts")], [false, true, false]);
});
