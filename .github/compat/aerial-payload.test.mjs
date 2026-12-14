import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { aerialPayload, evaluatePayload } from "./checks/aerial-payload.mjs";
import { evaluateCompatibility } from "./fixtures/aerial-payload/model.mjs";

const sha = (n) => String(n).repeat(40);
const HEAD = sha(9);
const ECR = "123456789012.dkr.ecr.us-west-1.amazonaws.com";
const V1 = "example.message.v1";
const V2 = "example.message.v2";

// sender writes and reads its own namespace; fanout's two images read
// every namespace through a shared adapter package. Staging also keeps an old
// sender callback Deployment.
const sender = { id: "sender", repository: "photon-hq/sender", image: `${ECR}/sender`, overlays: { "photon-staging": "s/sender", "photon-production": "p/sender" } };
const webhook = { id: "fanout-webhook", repository: "photon-hq/fanout", image: `${ECR}/fanout-webhook`, overlays: { "photon-staging": "s/webhook", "photon-production": "p/webhook" } };
const websocket = { id: "fanout-websocket", repository: "photon-hq/fanout", image: `${ECR}/fanout-websocket`, overlays: { "photon-staging": "s/websocket", "photon-production": "p/websocket" } };
const INVENTORY = { clusters: ["photon-staging", "photon-production"], entries: [sender, webhook, websocket] };
const retained = { ...sender, id: "sender/sender-abc", retained: { name: "sender-abc" } };

// Main's images: staging is ahead of production.
const IMAGES = {
  "photon-staging": { [sender.id]: sha(1), [webhook.id]: sha(2), [websocket.id]: sha(2), [retained.id]: sha(3) },
  "photon-production": { [sender.id]: sha(4), [webhook.id]: sha(5), [websocket.id]: sha(5) },
};

const writer = (writes, reads = writes) => ({
  writes, reads, writeNamespaces: ["example"], readNamespaces: ["example"],
  packages: [
    { role: "reads", importer: "apps/service", package: "@photon-hq/example-aerial-contract", version: "0.0.0", workspace: "packages/aerial-contract" },
    { role: "writes", importer: "apps/service", package: "@photon-hq/example-aerial-contract", version: "0.0.0", workspace: "packages/aerial-contract" },
  ],
});
const reader = (reads) => ({ reads, packages: [{ role: "reads", importer: ".", package: "@photon-hq/example-adapter", version: "3.1.0" }] });

/** What each image declares, by `<id>@<commit>`. */
const CAPABILITIES = {
  [`${sender.id}@${sha(1)}`]: writer([V1]),
  [`${retained.id}@${sha(3)}`]: writer([V1]),
  [`${webhook.id}@${sha(2)}`]: reader([V1, V2]),
  [`${websocket.id}@${sha(2)}`]: reader([V1, V2]),
  [`${sender.id}@${sha(4)}`]: writer([V1]),
  [`${webhook.id}@${sha(5)}`]: reader([V1]),
  [`${websocket.id}@${sha(5)}`]: reader([V1]),
};

/** The gate's exports over this world, with the real evaluateCompatibility. */
function world(heads = {}, { gate: overrides = {}, capabilities = {} } = {}) {
  const calls = [];
  const table = { ...CAPABILITIES, ...capabilities, ...Object.fromEntries(Object.entries(heads).map(([id, value]) => [`${id}@${HEAD}`, value])) };
  const gate = {
    environments: (inventory) => inventory.clusters.map((cluster) => ({
      cluster,
      entries: [...inventory.entries.map((entry) => ({ ...entry, overlay: entry.overlays[cluster] })), ...(cluster === "photon-staging" ? [retained] : [])],
    })),
    async checkEnvironment(inventory, fileAt, ref, { capabilities }) {
      assert.equal(ref, "manifest-main");
      const components = [];
      for (const { cluster, entries } of gate.environments(inventory))
        for (const entry of entries) components.push({ ...(await capabilities(entry, `${entry.image}:main-${IMAGES[cluster][entry.id]}`)), environment: cluster });
      return { components };
    },
    evaluateCompatibility,
    ...overrides,
  };
  const resolve = async (entry, image) => {
    const commit = /([0-9a-f]{40})$/.exec(image)[1];
    calls.push(`${entry.id}@${commit}`);
    const found = table[`${entry.id}@${commit}`];
    return { id: entry.id, image, commit, ...(found ?? { errors: [`Missing runtime lockfile pin: apps/service → @photon-hq/example-aerial-contract`] }) };
  };
  return { gate, resolve, calls, inventory: INVENTORY, fileAt: () => undefined, ref: "manifest-main" };
}

const run = (w, repository, environments = ["staging", "production"]) => evaluatePayload({ ...w, repository, commit: HEAD, environments });

test("only the repositories the inventory names apply; application-manifest runs the gate itself", async () => {
  const check = aerialPayload({ inventory: async () => INVENTORY });
  assert.equal(await check.applies({ repository: "photon-hq/fanout", apps: [] }), true);
  assert.equal(await check.applies({ repository: "photon-hq/billing", apps: ["billing"] }), false);
  assert.equal(await check.applies({ repository: "photon-hq/application-manifest", manifest: { base: "a", head: "b" } }), false);
  // An unreadable inventory is undecided, not skipped.
  const unreadable = aerialPayload({ inventory: async () => { throw new Error("HTTP 502"); } });
  assert.equal(await unreadable.applies({ repository: "photon-hq/billing", apps: [] }), true);
});

test("a commit that reads and writes what its running image does reports nothing and reads no other image", async () => {
  const w = world({ [sender.id]: writer([V1]) });
  assert.deepEqual(await run(w, sender.repository), { findings: [], inconclusive: [], unmet: [] });
  assert.deepEqual(w.calls.sort(), [`${sender.id}@${HEAD}`, `${sender.id}@${HEAD}`, `${sender.id}@${sha(1)}`, `${sender.id}@${sha(4)}`].sort());
});

test("a new marker fails where a running reader cannot read it: production's readers, and staging's old callback Deployment", async () => {
  const w = world({ [sender.id]: writer([V1, V2]) });
  const result = await run(w, sender.repository);
  assert.deepEqual(result.inconclusive, []);
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.environment, finding.app, finding.marker, finding.peer, finding.peerCommit, finding.location]), [
    // Staging's readers read v2, but its retained callback is an older sender that does not.
    ["reader-missing", "staging", sender.id, V2, retained.id, sha(3), "packages/aerial-contract/emitted-schemas.json"],
    ["reader-missing", "production", sender.id, V2, webhook.id, sha(5), "packages/aerial-contract/emitted-schemas.json"],
    ["reader-missing", "production", sender.id, V2, websocket.id, sha(5), "packages/aerial-contract/emitted-schemas.json"],
  ]);
  assert.equal(result.findings[1].key, `production/reader-missing/${sender.id}/${V2}/${webhook.id}`);
  assert.deepEqual(result.unmet[1], { type: "payload-read", environment: "production", marker: V2, app: webhook.id });
  const guide = aerialPayload().guidance["reader-missing"](result.findings[1]);
  assert.match(guide.problem, /fanout-webhook running in production \(`5555555`\) cannot read/);
  assert.match(guide.action, /Release a fanout-webhook that reads `example\.message\.v2` to production first/);
  // A promotion looks at production alone.
  assert.equal((await run(world({ [sender.id]: writer([V1, V2]) }), sender.repository, ["production"])).findings.length, 2);
  assert.deepEqual((await run(world({ [sender.id]: writer([V1, V2]) }), sender.repository, ["staging"])).findings.map((finding) => finding.peer), [retained.id]);
});

test("a reader that drops a running writer's marker fails on both counts; both images of the repository are checked", async () => {
  const w = world({ [webhook.id]: reader([V2]), [websocket.id]: reader([V1, V2]) });
  const result = await run(w, webhook.repository, ["staging"]);
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.app, finding.marker, finding.peer ?? null, finding.location, finding.source]), [
    ["writer-unsupported", webhook.id, V1, sender.id, "pnpm-lock.yaml", "@photon-hq/example-adapter@3.1.0"],
    // The old callback Deployment still writes it too.
    ["writer-unsupported", webhook.id, V1, retained.id, "pnpm-lock.yaml", "@photon-hq/example-adapter@3.1.0"],
    ["read-dropped", webhook.id, V1, null, "pnpm-lock.yaml", "@photon-hq/example-adapter@3.1.0"],
  ]);
  assert.match(aerialPayload().guidance["writer-unsupported"](result.findings[1]).action, /Upgrade `@photon-hq\/example-adapter@3\.1\.0`/);
  assert.equal(result.findings[2].peerCommit, sha(2));
  assert.ok(w.calls.includes(`${websocket.id}@${HEAD}`));
});

test("what the commit itself cannot declare is undecided, and nothing else is judged", async () => {
  const w = world({ [webhook.id]: reader([V2]) });
  const result = await run(w, webhook.repository, ["staging"]);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.app, finding.environment]), [["unresolved", websocket.id, "staging"]]);
  assert.match(result.inconclusive[0].message, /Missing runtime lockfile pin/);
});

test("every message the gate writes is classified; a running image's unknown support is undecided; others stay readable", async () => {
  const failures = [
    `${sender.id}: no proven deployed reader for ${V2}`,
    `${webhook.id}: GitHub source read failed with HTTP 502: /repos/photon-hq/fanout/contents/pnpm-lock.yaml?ref=${sha(2)}`,
    `${sender.id}: read support of its image on main is unknown: Image tag x does not name a full source commit`,
    `${sender.id}: Application emits a schema not supplied by its installed builders`,
  ];
  const w = world({ [sender.id]: writer([V1, V2]) }, {
    gate: { evaluateCompatibility: () => ({ blocked: true, failures }) },
    capabilities: { [`${webhook.id}@${sha(2)}`]: { reads: [], errors: [failures[1].slice(webhook.id.length + 2)] } },
  });
  const result = await run(w, sender.repository, ["staging"]);
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.marker ?? finding.message]), [
    ["no-reader", V2],
    ["incompatible", failures[3]],
  ]);
  assert.deepEqual(result.unmet, [{ type: "payload-read", environment: "staging", marker: V2 }]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.app]), [["unresolved", webhook.id], ["unresolved", sender.id]]);
  assert.match(aerialPayload().guidance.incompatible(result.findings[1]).problem, /^staging: sender: Application emits/);
});

test("a running peer known only by its errors is undecided, not passed", async () => {
  const w = world({ [sender.id]: writer([V1, V2]) }, { capabilities: { [`${webhook.id}@${sha(2)}`]: { errors: ["registry read failed"] } } });
  const result = await run(w, sender.repository, ["staging"]);
  assert.deepEqual(result.inconclusive, [{ kind: "unresolved", app: webhook.id, environment: "staging", message: "registry read failed" }]);
});

test("without the gate the check is undecided", async () => {
  const check = aerialPayload({ gate: async () => { throw new Error("application-manifest was not fetched"); } });
  const result = await check.evaluate({ repository: sender.repository, commit: HEAD, environments: ["staging"] });
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.message]), [["gate-unavailable", "application-manifest was not fetched"]]);
});

test("the check loads the gate and inventory from the fetched application-manifest and lends it the job's tokens", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payload-gate-"));
  const saved = { ...process.env };
  t.after(async () => {
    for (const key of ["PAYLOAD_GATE_DIR", "GH_TOKEN", "PACKAGES_READ_TOKEN", "PAYLOAD_REPOSITORY_TOKEN", "PAYLOAD_PACKAGES_READ_TOKEN"])
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    await rm(dir, { recursive: true, force: true });
  });
  const fixture = new URL("./fixtures/aerial-payload/model.mjs", import.meta.url).href;
  await mkdir(join(dir, "scripts/payload-gate"), { recursive: true });
  await mkdir(join(dir, "payload-versioning"));
  await writeFile(join(dir, "payload-versioning/inventory.json"), JSON.stringify({ clusters: ["photon-staging"], entries: [sender] }));
  await writeFile(join(dir, "kustomization.yaml"), "main\n");
  await writeFile(join(dir, "scripts/payload-gate/model.mjs"), `export { evaluateCompatibility } from ${JSON.stringify(fixture)};\n`);
  await writeFile(join(dir, "scripts/payload-gate/check.mjs"), `
export const environments = (inventory) => inventory.clusters.map((cluster) => ({ cluster, entries: inventory.entries.map((entry) => ({ ...entry, overlay: entry.overlays[cluster] })) }));
export async function checkEnvironment(inventory, fileAt, ref, { capabilities }) {
  if (fileAt(ref, "kustomization.yaml") !== "main\\n" || fileAt(ref, "absent") !== undefined) throw new Error("fileAt does not read main");
  return { components: [{ ...(await capabilities(inventory.entries[0], inventory.entries[0].image + ":main-${sha(1)}")), environment: "photon-staging" }] };
}
`);
  await writeFile(join(dir, "scripts/payload-gate/resolve.mjs"), `
export async function resolveCapabilities(entry, image) {
  if (process.env.PAYLOAD_REPOSITORY_TOKEN !== "app" || process.env.PAYLOAD_PACKAGES_READ_TOKEN !== "packages") return { id: entry.id, image, errors: ["no token"] };
  const writes = image.endsWith("${HEAD}") ? ["${V1}", "${V2}"] : ["${V1}"];
  return { id: entry.id, image, writes, reads: writes, writeNamespaces: ["example"], readNamespaces: ["example"], packages: [] };
}
`);
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "main");
  Object.assign(process.env, { PAYLOAD_GATE_DIR: dir, GH_TOKEN: "app", PACKAGES_READ_TOKEN: "packages" });
  delete process.env.PAYLOAD_REPOSITORY_TOKEN;
  delete process.env.PAYLOAD_PACKAGES_READ_TOKEN;
  const result = await aerialPayload().evaluate({ repository: sender.repository, commit: HEAD, environments: ["staging", "production"] });
  // Read with the tokens and main's files (else undecided); v2's reader is the commit itself, which replaces the running image.
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [] });
});
