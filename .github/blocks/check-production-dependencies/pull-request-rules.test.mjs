// Rules for pull request checks, npm aliases and Buf SDK labels.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { stringify } from "yaml";
import {
  auditProductionDependencies,
  checkProductionDependencies,
  readProductionInputs,
  renderProductionReport,
} from "./check-production-dependencies.mjs";
import {
  cargoFixture,
  errorCommit,
  fixture,
  indirect,
  lockedCrate,
  metadata,
  name,
  toolchainFixture,
} from "./fixtures.mjs";

const exec = promisify(execFile);

// pnpm records an alias's target in the importer version and, for a catalog,
// only in the lockfile catalog's specifier.
function aliasFixture(old = "1.0.0") {
  const inputs = fixture("2.0.0");
  inputs.workspace.catalog.legacy = `npm:${indirect}@1.0.0`;
  inputs.lockfile.catalogs.default.legacy = {
    specifier: `npm:${indirect}@1.0.0`,
    version: "1.0.0",
  };
  Object.assign(inputs.manifests["apps/example"].dependencies, {
    legacy: "catalog:",
    "@photon-hq/example-v1": `npm:${name}@${old}`,
  });
  Object.assign(inputs.lockfile.importers["apps/example"].dependencies, {
    legacy: { specifier: "catalog:", version: `${indirect}@1.0.0` },
    "@photon-hq/example-v1": {
      specifier: `npm:${name}@${old}`,
      version: `${name}@${old}`,
    },
  });
  inputs.lockfile.packages[`${name}@${old}`] = {};
  inputs.lockfile.snapshots[`${name}@${old}`] = {};
  return inputs;
}

test("an alias that keeps an old stable version passes as a pin of its target", async () => {
  assert.deepEqual(await checkProductionDependencies(aliasFixture(), metadata), [
    `${name}@1.0.0`,
    `${name}@2.0.0`,
    `${indirect}@1.0.0`,
  ]);
  const inputs = aliasFixture();
  inputs.lockfile.importers["apps/example"].dependencies[
    "@photon-hq/example-v1"
  ].version = `${indirect}@1.0.0`;
  await assert.rejects(
    checkProductionDependencies(inputs, metadata),
    /apps\/example: @photon-hq\/example-v1 lockfile importer does not match/
  );
});

test("Buf SDKs generated off the BSR main label fail where they are declared or locked", async () => {
  const sdk = "@buf/photon-hq_example.bufbuild_es";
  const main = "2.16.0-20260101000000-0123456789ab.1";
  const off = "2.16.0-00000000000000-0123456789ab.1";
  const inputs = fixture();
  inputs.workspace.catalog[sdk] = main;
  inputs.lockfile.packages[`${sdk}@${main}`] = {};
  await checkProductionDependencies(inputs, metadata);
  for (const place of ["catalog", "packages", "peer", "snapshot", "alias", "lockfile catalog"]) {
    const inputs = fixture();
    if (place === "catalog") inputs.workspace.catalog[sdk] = off;
    if (place === "packages") inputs.lockfile.packages[`${sdk}@${off}`] = {};
    if (place === "peer")
      inputs.lockfile.snapshots[`public@1.0.0(${sdk}@${off})`] = {};
    if (place === "snapshot")
      inputs.lockfile.snapshots[`${name}@1.0.0`].dependencies[sdk] = off;
    if (place === "alias") inputs.workspace.catalog.legacy = `npm:${sdk}@${off}`;
    if (place === "lockfile catalog")
      inputs.lockfile.catalogs.default[sdk] = { specifier: off, version: main };
    await assert.rejects(
      checkProductionDependencies(inputs, metadata),
      new RegExp(`${sdk}@${off}: is generated from a commit that is not on the BSR main label`)
    );
  }
  // A range bound off the main label fails even when main is locked.
  const range = fixture();
  range.workspace.catalog[sdk] = `>=${off} <3.0.0`;
  range.lockfile.catalogs.default[sdk] = { specifier: `>=${off} <3.0.0`, version: main };
  await assert.rejects(
    checkProductionDependencies(range, metadata),
    /is generated from a commit that is not on the BSR main label/
  );
  // A toolchain declaration is checked even when its lockfile locks main.
  const tooling = fixture();
  tooling.workspace.configDependencies = { tool: `npm:${sdk}@${off}` };
  const tools = toolchainFixture();
  tools.importers["."].configDependencies.tool = {
    specifier: `npm:${sdk}@${off}`,
    version: `${sdk}@${main}`,
  };
  tools.packages[`${sdk}@${main}`] = {};
  tools.snapshots[`${sdk}@${main}`] = {};
  tooling.toolchainLockfiles = [tools];
  await assert.rejects(
    checkProductionDependencies(tooling, metadata),
    new RegExp(`${sdk}@${off}: is generated from a commit that is not on the BSR main label`)
  );
});

test("a toolchain config dependency's alias must resolve to the declared target", async () => {
  const inputs = fixture();
  inputs.workspace.configDependencies = { tool: `npm:${indirect}@1.0.0` };
  const tools = toolchainFixture();
  tools.importers["."].configDependencies.tool = {
    specifier: `npm:${indirect}@1.0.0`,
    version: `${indirect}@1.0.0`,
  };
  for (const pkg of [name, indirect]) {
    tools.packages[`${pkg}@1.0.0`] = {};
    tools.snapshots[`${pkg}@1.0.0`] = {};
  }
  inputs.toolchainLockfiles = [tools];
  await checkProductionDependencies(inputs, metadata);
  tools.importers["."].configDependencies.tool.version = `${name}@1.0.0`;
  await assert.rejects(
    checkProductionDependencies(inputs, metadata),
    /tool: toolchain config dependency does not match its workspace declaration/
  );
});

const refuse = async () => {
  throw new Error("lookup made");
};

test("a pull request check applies the version rules without registry or release lookups", async () => {
  const report = await auditProductionDependencies(fixture(), refuse, refuse, {
    pullRequest: true,
  });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(
    report.packages.map(({ production, reason }) => [production, reason]),
    [
      [true, "Exact stable version"],
      [true, "Exact stable version"],
    ]
  );
  assert.match(renderProductionReport(report), /release check also verifies that each version is published/);
  const staging = await auditProductionDependencies(
    fixture("1.0.0-staging.1"),
    refuse,
    refuse,
    { pullRequest: true }
  );
  assert.ok(
    staging.errors.includes(
      `${name}@1.0.0-staging.1: must be pinned to an exact stable production version`
    )
  );
  const crates = await auditProductionDependencies(cargoFixture(), refuse, refuse, {
    pullRequest: true,
  });
  assert.deepEqual(crates.errors, []);
  assert.ok(crates.crates.every((row) => row.production && row.reason === "Release tag"));
  await assert.rejects(checkProductionDependencies(fixture(), refuse), /lookup made/);
});

test("a pull request check still looks up a crate pinned to a commit on its repository's default branch", async () => {
  const inputs = cargoFixture();
  inputs.cargo.lockfile.package[3] = lockedCrate("photon-error", "0.1.0", "error", `rev=${errorCommit}`, errorCommit);
  const looked = [];
  const loadCommit = async (repository, commit) => {
    looked.push(`${repository} ${commit}`);
    return { branch: "main", merged: repository === "photon-hq/error" };
  };
  const report = await auditProductionDependencies(inputs, refuse, refuse, { pullRequest: true, loadCommit });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(looked, [`photon-hq/error ${errorCommit}`]);
  assert.deepEqual(
    report.crates.map(({ name, production, reason }) => [name, production, reason]),
    [
      ["photon-error", true, "Commit on the default branch"],
      ["photon-example", true, "Release tag"],
    ]
  );
  const unmerged = await auditProductionDependencies(inputs, refuse, refuse, {
    pullRequest: true,
    loadCommit: async () => ({ branch: "main", merged: false }),
  });
  assert.deepEqual(unmerged.errors, [`photon-error@0.1.0: photon-hq/error commit ${errorCommit} is not on its default branch main`]);
});

test("a single-package pnpm repository is read from its root, and a pull request check passes a commit with nothing to check", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "production-pull-request-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args) => (await exec("git", args, { cwd: root })).stdout;
  const commit = async (message) => {
    await git("add", "-A");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", message);
    return (await git("rev-parse", "HEAD")).trim();
  };
  const single = async (version) => {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "service", dependencies: { [name]: version } }));
    await writeFile(join(root, "pnpm-lock.yaml"), stringify({
      lockfileVersion: "9.0",
      importers: { ".": { dependencies: { [name]: { specifier: version, version } } } },
      packages: { [`${name}@${version}`]: {} },
      snapshots: { [`${name}@${version}`]: {} },
    }));
    return commit(version);
  };
  const cli = (ref) =>
    exec(process.execPath, [new URL("./check-production-dependencies.mjs", import.meta.url).pathname, "--ref", ref, "--pull-request"], { cwd: root });
  await git("init", "-q");
  await writeFile(join(root, "README.md"), "no workspace\n");
  const empty = await commit("no workspace");
  const staging = await single("1.0.0-staging.1");
  const stable = await single("1.0.0");

  await assert.rejects(readProductionInputs(root, empty), /neither a pnpm workspace nor a Cargo workspace/);
  const nothing = await readProductionInputs(root, empty, { pullRequest: true });
  assert.deepEqual(nothing, { source: empty });
  assert.deepEqual(
    (await auditProductionDependencies(nothing, refuse, refuse, { pullRequest: true })).errors,
    []
  );
  const inputs = await readProductionInputs(root, stable);
  assert.deepEqual(inputs.workspace, {});
  assert.deepEqual(Object.keys(inputs.manifests), ["."]);
  assert.deepEqual(await checkProductionDependencies(inputs, metadata), [`${name}@1.0.0`]);
  await cli(empty);
  await cli(stable);
  await assert.rejects(
    cli(staging),
    (error) => error.code === 1 && error.stdout.includes("example&#64;1.0.0-staging.1")
  );
});
