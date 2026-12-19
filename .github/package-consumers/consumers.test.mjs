import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
// JSON is YAML: the fixtures need no YAML writer.
const stringify = (value) => JSON.stringify(value);
import {
  changedPackages,
  commitUses,
  deployedServices,
  github,
  gitDeployments,
  gitRepositories,
  packagesBetween,
  readConsumers,
  renderComment,
  watcher,
} from "./consumers.mjs";
import { cargoUses, pnpmUses } from "./graph.mjs";

const contract = "@photon-hq/telnyx-aerial-contract";
const adapter = "@photon-hq/semantic-adapter";
const plain = (uses) =>
  Object.fromEntries([...uses].map(([name, versions]) =>
    [name, Object.fromEntries([...versions].map(([version, vias]) => [version, [...vias].sort()]))]));

function pnpmLock(version, { direct = true, viaAdapter = false } = {}) {
  const importer = { dependencies: {} };
  if (direct) importer.dependencies[contract] = { specifier: version, version };
  if (viaAdapter) importer.dependencies[adapter] = { specifier: "3.0.0", version: "3.0.0(react@19.0.0)" };
  return stringify({
    lockfileVersion: "9.0",
    importers: {
      ".": {},
      "apps/api": importer,
      "apps/web": { dependencies: { "@photon-hq/local": { specifier: "workspace:*", version: "link:../../packages/local" } } },
    },
    packages: {},
    snapshots: {
      [`${contract}@${version}`]: {},
      "@photon-hq/semantic-adapter@3.0.0(react@19.0.0)": { dependencies: { [contract]: "7.0.1", react: "19.0.0" } },
      [`${contract}@7.0.1`]: {},
      "react@19.0.0": {},
    },
  });
}

test("pnpm: direct and transitive uses, with the direct dependency they come through", () => {
  const watched = (name) => name === contract;
  assert.deepEqual(plain(pnpmUses(pnpmLock("7.1.0"), watched)), { [contract]: { "7.1.0": [""] } });
  assert.deepEqual(plain(pnpmUses(pnpmLock("7.1.0", { direct: false, viaAdapter: true }), watched)),
    { [contract]: { "7.0.1": [adapter] } });
  assert.deepEqual(plain(pnpmUses(pnpmLock("7.1.0", { viaAdapter: true }), watched)),
    { [contract]: { "7.1.0": [""], "7.0.1": [adapter] } });
});

test("pnpm: an npm alias counts as a use of the package it resolves to", () => {
  const lock = stringify({
    lockfileVersion: "9.0",
    importers: { ".": { dependencies: {
      "@photon-hq/renamed": { specifier: `npm:${contract}@7.1.0`, version: `${contract}@7.1.0` },
      wrapper: { specifier: "1.0.0", version: "1.0.0" },
    } } },
    snapshots: {
      [`${contract}@7.1.0`]: {},
      "wrapper@1.0.0": { dependencies: { "old-name": `${contract}@7.0.1(react@19.0.0)` } },
      [`${contract}@7.0.1(react@19.0.0)`]: {},
    },
  });
  assert.deepEqual(plain(pnpmUses(lock, (name) => name === contract)),
    { [contract]: { "7.1.0": [""], "7.0.1": ["wrapper"] } });
});

test("pnpm: reads the application document after pnpm 12's toolchain document", () => {
  const toolchain = stringify({ lockfileVersion: "9.0", importers: { ".": { packageManagerDependencies: { pnpm: { specifier: "12.0.0", version: "12.0.0" } } } } });
  assert.deepEqual(plain(pnpmUses(`---\n${toolchain}\n---\n${pnpmLock("7.1.0")}`, (name) => name === contract)),
    { [contract]: { "7.1.0": [""] } });
});

test("cargo: internal crates show their release tag and the crate they come through", () => {
  const lock = [
    '[[package]]\nname = "service"\nversion = "0.1.0"\ndependencies = ["photon-client", "service-core"]',
    '[[package]]\nname = "service-core"\nversion = "0.1.0"\ndependencies = ["photon-error 0.1.0"]',
    '[[package]]\nname = "photon-client"\nversion = "0.1.0"\nsource = "git+https://github.com/photon-hq/client?tag=v1.2.0#abc"\ndependencies = ["photon-error"]',
    '[[package]]\nname = "photon-error"\nversion = "0.1.0"\nsource = "git+https://github.com/photon-hq/error?tag=v0.3.0#def"',
  ].join("\n\n");
  assert.deepEqual(plain(cargoUses(lock, (name) => name === "photon-error")),
    { "photon-error": { "v0.3.0": ["", "photon-client"] } });
  // A rev or branch pin shows its short commit.
  const pinned = [
    '[[package]]\nname = "service"\nversion = "0.1.0"\ndependencies = ["photon-error"]',
    '[[package]]\nname = "photon-error"\nversion = "0.1.0"\nsource = "git+https://github.com/photon-hq/error?branch=main#0123456789abcdef"',
  ].join("\n\n");
  assert.deepEqual(plain(cargoUses(pinned, (name) => name === "photon-error")),
    { "photon-error": { "0123456": [""] } });
  // The same name and version from two sources: the reference names its source.
  const git = "git+https://github.com/photon-hq/error?tag=v0.3.0#def";
  const twice = [
    `[[package]]\nname = "service"\nversion = "0.1.0"\ndependencies = ["photon-error 0.1.0 (${git.split("#")[0]})"]`,
    '[[package]]\nname = "photon-error"\nversion = "0.1.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"',
    `[[package]]\nname = "photon-error"\nversion = "0.1.0"\nsource = "${git}"`,
  ].join("\n\n");
  assert.deepEqual(plain(cargoUses(twice, (name) => name === "photon-error")),
    { "photon-error": { "v0.3.0": [""] } });
});

test("changed packages: the innermost published package owning each changed file", async () => {
  const files = new Map([
    ["package.json", JSON.stringify({ name: "root", private: true })],
    ["packages/aerial-contract/package.json", JSON.stringify({ name: contract, version: "7.1.0" })],
    ["packages/internal/package.json", JSON.stringify({ name: "@photon-hq/internal", private: true })],
    ["crates/error/Cargo.toml", '[package]\nname = "photon-error"\nversion = "0.1.0"\npublish = false'],
    ["services/api/Cargo.toml", '[package]\nname = "api"\nversion = "0.1.0"'],
    ["proto/buf.yaml", stringify({ version: "v2", modules: [{ path: "aerial", name: "buf.build/photon-hq/aerial" }, { path: "scratch" }] })],
  ]);
  const read = [...files].map(([path, text]) => [path, async () => text]);
  const paths = new Set([...files.keys(), "crates/error/src/lib.rs", "services/api/src/main.rs"]);
  const changed = ["README.md", "packages/aerial-contract/src/index.ts", "packages/internal/a.ts",
    "crates/error/src/lib.rs", "services/api/src/main.rs", "proto/aerial/v1/aerial.proto", "proto/scratch/x.proto"];
  // A binary crate is no dependency; a library is, publish = false or not.
  assert.deepEqual((await changedPackages(changed, read, paths)).map(({ kind, name }) => `${kind}:${name}`),
    ["crate:photon-error", "npm:@photon-hq/telnyx-aerial-contract", "buf:buf.build/photon-hq/aerial"].sort((a, b) => a.split(":")[1].localeCompare(b.split(":")[1])));
  assert.deepEqual(await changedPackages(["README.md"], read, paths), []);
  // A buf.yaml change touches the modules it declares, which live below it.
  assert.deepEqual((await changedPackages(["proto/buf.yaml"], read, paths)).map(({ name }) => name), ["buf.build/photon-hq/aerial"]);
  const watched = watcher(await changedPackages(changed, read, paths));
  assert.ok(watched(contract) && watched("@buf/photon-hq_aerial.bufbuild_es") && watched("photon-error"));
  assert.ok(!watched("@buf/photon-hq_aerial-v2.bufbuild_es") && !watched("@photon-hq/internal"));
});

test("changed packages: an npm package and a crate in one directory", async () => {
  const read = [
    ["pkg/package.json", async () => JSON.stringify({ name: contract })],
    ["pkg/Cargo.toml", async () => '[package]\nname = "aerial-contract"\nversion = "0.1.0"'],
  ];
  const paths = new Set(["pkg/package.json", "pkg/Cargo.toml", "pkg/src/lib.rs"]);
  const names = async (changed) => (await changedPackages(changed, read, paths)).map(({ name }) => name);
  assert.deepEqual(await names(["pkg/src/lib.rs"]), [contract, "aerial-contract"]);
  assert.deepEqual(await names(["pkg/Cargo.toml"]), ["aerial-contract"]);
});

test("renders one table per package; buf SDK versions show the module commit and its date", () => {
  const packages = [
    { kind: "npm", name: contract },
    { kind: "buf", name: "buf.build/photon-hq/aerial", prefix: "@buf/photon-hq_aerial." },
    { kind: "npm", name: "@photon-hq/unused" },
    { kind: "crate", name: "service-core" },
  ];
  const uses = (entries) => ({ uses: new Map(entries.map(([name, version, via]) => [name, new Map([[version, new Set([via])]])])) });
  const services = [
    { service: "aerial", production: uses([[contract, "7.0.1", ""]]), staging: uses([[contract, "7.1.0", ""]]), main: uses([[contract, "7.1.0", ""], ["@buf/photon-hq_aerial.bufbuild_es", "2.10.1-20251119095225-0a0a1f2b3c4d.1", ""]]) },
    { service: "base-bffs", production: uses([[contract, "7.0.1", adapter]]), staging: { error: "HTTP 403" }, main: uses([]) },
    { service: "billing-v2", production: uses([]), main: uses([]) },
    { service: "hidden", production: { error: "repository not readable" }, main: { error: "repository not readable" } },
    { service: "manifest", production: { missing: true }, staging: { missing: true }, main: { missing: true } },
    { service: "dashboard-v2", production: { untracked: true }, staging: { untracked: true }, main: uses([[contract, "7.1.0", ""]]) },
  ];
  assert.equal(renderComment(packages, services, "abcdef0123456789"), [
    "### Services using the packages this PR changes",
    "",
    `#### \`${contract}\``,
    "",
    "| Service | Production | Staging | main |",
    "| --- | --- | --- | --- |",
    "| aerial | 7.0.1 | 7.1.0 | 7.1.0 |",
    `| base-bffs (via \`${adapter}\`) | 7.0.1 | ? | none |`,
    "| dashboard-v2 | ? | ? | 7.1.0 |",
    "",
    "#### `buf.build/photon-hq/aerial` SDKs",
    "",
    "| Service | Production | Staging | main |",
    "| --- | --- | --- | --- |",
    "| aerial | none | none | 2025-11-19 · 0a0a1f2b3c4d |",
    "",
    "No use of `@photon-hq/unused` found in the services that could be checked.",
    "",
    "Not checked (no pnpm-lock.yaml or Cargo.lock): manifest production/staging/main.",
    "",
    "Could not read: base-bffs staging (HTTP 403); hidden production/main (repository not readable).",
    "",
    "Only main is checked for dashboard-v2: they are not deployed from application-manifest.",
    "",
    "Checked for abcdef0.",
  ].join("\n"));
  // Only unused crates: nothing to comment.
  assert.equal(renderComment([{ kind: "crate", name: "service-core" }], services), "");
  // Every read succeeded: absence is stated; a direct use elsewhere keeps the via.
  const complete = [
    { service: "aerial", production: uses([[contract, "7.0.1", adapter]]), main: uses([[contract, "7.1.0", ""]]) },
  ];
  assert.equal(renderComment([packages[0], packages[2]], complete), [
    "### Services using the packages this PR changes",
    "",
    `#### \`${contract}\``,
    "",
    "| Service | Production | Staging | main |",
    "| --- | --- | --- | --- |",
    `| aerial (direct and via \`${adapter}\`) | 7.0.1 | — | 7.1.0 |`,
    "",
    "No deployed service uses `@photon-hq/unused`.",
  ].join("\n"));
});

const run = promisify(execFile);

/** A repository at <root>/remote/<name> whose commits hold `snapshots` (path → text); returns their ids. */
async function remote(root, name, snapshots) {
  const dir = join(root, "remote", name);
  await mkdir(dir, { recursive: true });
  const git = async (...args) => (await run("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args])).stdout.trim();
  await git("init", "-q", "-b", "main");
  // What GitHub allows: fetches without file contents, and of any commit or blob.
  await git("config", "uploadpack.allowFilter", "true");
  await git("config", "uploadpack.allowAnySHA1InWant", "true");
  const commits = [];
  for (const files of snapshots) {
    await git("rm", "-rqf", "--ignore-unmatch", ".");
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    await git("add", "-A");
    await git("commit", "-q", "--allow-empty", "-m", "snapshot");
    commits.push(await git("rev-parse", "HEAD"));
  }
  return commits;
}

const local = (root) => gitRepositories(root, undefined, (repository) => pathToFileURL(join(root, "remote", repository.replace("photon-hq/", ""))).href);

test("reads deployment refs, main heads and each commit's lockfiles once, with git", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-consumers-"));
  try {
    const project = (lockfile, path = "pnpm-lock.yaml") => ({ "package.json": "{}", [path]: lockfile, "node_modules/x/pnpm-lock.yaml": "not read", "src/index.ts": "" });
    const aerial = await remote(root, "aerial", [project(pnpmLock("7.0.1")), project(pnpmLock("7.1.0"))]);
    await remote(root, "voice", [project(pnpmLock("7.1.0"), "server/pnpm-lock.yaml")]);
    const [manifest] = await remote(root, "manifest", [{ "package.json": "{}", "package-lock.json": "{}" }]);
    await remote(root, "dashboard-v2", [project(pnpmLock("7.1.0"))]);
    const gone = "f".repeat(40);
    const ref = (repository, sha) => stringify({ deployment: { repoURL: `https://github.com/photon-hq/${repository}`, ref: sha } });
    await remote(root, "application-manifest", [{
      "README.md": "",
      "clusters/photon-production-usw2/aerial/deployment-ref.yaml": ref("aerial", aerial[0]),
      "clusters/photon-production-usw2/hidden/deployment-ref.yaml": ref("hidden", gone),
      "clusters/photon-production-usw2/manifest/deployment-ref.yaml": ref("manifest", manifest),
      "clusters/photon-production-usw2/placeholder/values.yaml": "",
      "clusters/photon-staging-usw2/aerial/deployment-ref.yaml": ref("aerial", aerial[1]),
      "clusters/photon-staging-usw2/voice/deployment-ref.yaml": ref("voice", gone),
    }]);
    const open = local(root);
    const reads = [];
    const counted = async (...args) => {
      const repository = await open(...args);
      return { ...repository, read: (oid) => (reads.push(oid), repository.read(oid)) };
    };
    const services = deployedServices(await gitDeployments(counted));
    const mainOnly = (name) => ({ service: name, repository: `photon-hq/${name}`, mainOnly: true });
    assert.deepEqual(services, [
      { service: "aerial", repository: "photon-hq/aerial", production: aerial[0], staging: aerial[1] },
      mainOnly("dashboard-v2"),
      { service: "hidden", repository: "photon-hq/hidden", production: gone },
      mainOnly("landing-v1"),
      { service: "manifest", repository: "photon-hq/manifest", production: manifest },
      mainOnly("mcp-internal"),
      { service: "voice", repository: "photon-hq/voice", staging: gone },
    ]);
    const watched = (name) => name === contract;
    reads.length = 0;
    const read = Object.fromEntries((await readConsumers(counted, services, watched)).map((service) => [service.service, service]));
    assert.deepEqual(plain(read.aerial.production.uses), { [contract]: { "7.0.1": [""] } });
    assert.deepEqual(plain(read.aerial.main.uses), { [contract]: { "7.1.0": [""] } });
    // A repository that cannot be read is a failed read, not a service that uses nothing, and says why.
    assert.equal(read.hidden.staging, undefined);
    assert.deepEqual(read.hidden.production, read.hidden.main);
    assert.match(read.hidden.main.error, /^fatal: .*hidden/);
    // An npm project without a lockfile anywhere: not checked, not "uses nothing".
    assert.deepEqual([read.manifest.production, read.manifest.main], [{ missing: true }, { missing: true }]);
    // A deployed commit that cannot be fetched fails alone; main is still read.
    assert.equal(read.voice.production, undefined);
    assert.match(read.voice.staging.error, /^fatal: .*f{40}/);
    // Lockfiles below the root are read too.
    assert.deepEqual(plain(read.voice.main.uses), { [contract]: { "7.1.0": [""] } });
    // Services deployed outside application-manifest: only main is read.
    assert.deepEqual([read["dashboard-v2"].production, read["dashboard-v2"].staging], [{ untracked: true }, { untracked: true }]);
    assert.deepEqual(plain(read["dashboard-v2"].main.uses), { [contract]: { "7.1.0": [""] } });
    // aerial's staging and main are one commit: two aerial lockfiles, one each for voice and dashboard-v2.
    assert.equal(reads.length, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed prefetch leaves each read to fetch its own file", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-consumers-"));
  try {
    await remote(root, "aerial", [{ "pnpm-lock.yaml": "pnpm", "Cargo.lock": "cargo" }]);
    const repository = await local(root)("photon-hq/aerial");
    const files = await repository.files(repository.head);
    // An object the remote does not have fails the whole request.
    await repository.load([...files.values(), "0".repeat(40)]);
    assert.deepEqual([await repository.read(files.get("pnpm-lock.yaml")), await repository.read(files.get("Cargo.lock"))], ["pnpm", "cargo"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unreadable application-manifest, or one without an environment, fails instead of listing no services", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-consumers-"));
  try {
    await assert.rejects(gitDeployments(local(root)), /^Error: Cannot read photon-hq\/application-manifest: fatal: /);
    await remote(root, "application-manifest", [{ "clusters/photon-production-usw2/aerial/values.yaml": "" }]);
    await assert.rejects(gitDeployments(local(root)), /Cannot read photon-hq\/application-manifest\/clusters\/photon-staging-usw2/);
    assert.deepEqual(deployedServices({ production: {}, staging: {} }).map((service) => service.service), ["dashboard-v2", "landing-v1", "mcp-internal"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a commit with an npm or Cargo project but no lockfile is not checked; one with neither uses nothing", async () => {
  const none = async () => "";
  assert.deepEqual(await commitUses(["package.json", "node_modules/x/pnpm-lock.yaml"], none, () => true), { missing: true });
  assert.deepEqual(await commitUses(["tools/Cargo.toml"], none, () => true), { missing: true });
  assert.deepEqual(plain((await commitUses(["Gemfile.lock", "go.mod", "node_modules/x/package.json"], none, () => true)).uses), {});
});

test("a deleted or renamed package, or one a file moves out of, still counts as changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "package-consumers-"));
  const run = promisify(execFile);
  const git = async (...args) => (await run("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args])).stdout;
  const put = async (path, text) => {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
  };
  try {
    await git("init", "-q", "-b", "main");
    await put("gone/package.json", JSON.stringify({ name: "@photon-hq/gone" }));
    await put("gone/index.js", "x");
    await put("old/package.json", JSON.stringify({ name: "@photon-hq/moved" }));
    await put("old/index.js", "export const value = 1;\n".repeat(20));
    await put("renamed/package.json", JSON.stringify({ name: "@photon-hq/before" }));
    await git("add", ".");
    await git("commit", "-qm", "base");
    const base = (await git("rev-parse", "HEAD")).trim();
    await git("rm", "-rq", "gone");
    // A file moved out of its package: a rename would list only the new path.
    await mkdir(join(dir, "scripts"));
    await git("mv", "old/index.js", "scripts/index.js");
    await put("renamed/package.json", JSON.stringify({ name: "@photon-hq/after" }));
    await git("add", ".");
    await git("commit", "-qm", "head");
    const head = (await git("rev-parse", "HEAD")).trim();
    assert.deepEqual((await packagesBetween(git, base, head)).map((entry) => entry.name), ["@photon-hq/after", "@photon-hq/before", "@photon-hq/gone", "@photon-hq/moved"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a spent rate limit is named with the time it resets, and is not retried", async () => {
  let requests = 0;
  const limited = async () => {
    requests++;
    return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.UTC(2026, 0, 2, 11, 55) / 1000) } });
  };
  await assert.rejects(github("token", limited)("repos/acme/shop"), /^Error: GitHub rate limit reached \(HTTP 403\); it resets at 11:55 UTC$/);
  assert.equal(requests, 1);
  // Any other 403 stays what it was.
  await assert.rejects(github("token", async () => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "41" } }))("repos/acme/shop"), /^Error: HTTP 403$/);
});
