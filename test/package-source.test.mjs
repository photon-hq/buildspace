import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  readArchive,
  readTarballManifest,
  releasedWithoutSource,
  replaceInArchive,
  requireReviewers,
  stampSource,
  upsertComment,
} from "../.github/package-release/package-release.mjs";

const REPOSITORY = "photon-hq/adapter";
const HEAD = "b".repeat(40);
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "package-source-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A packed package as npm lays it out, with fixed times so packing twice gives the same bytes. */
function pack(directory, manifest, { format = "gnu", extra = {} } = {}) {
  const source = mkdtempSync(join(root, "source-"));
  const files = { "package/package.json": JSON.stringify(manifest), "package/index.js": "export {};\n", ...extra };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(source, path, ".."), { recursive: true });
    writeFileSync(join(source, path), contents);
  }
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${manifest.name.replace(/^@/, "").replace("/", "-")}-${manifest.version}.tgz`);
  execFileSync("tar", [`--format=${format}`, "--mtime=1985-10-26 08:15:00", "--owner=0", "--group=0", "--sort=name", "-czf", file, "-C", source, "package"]);
  return file;
}

test("stamping records the source commit and repository and keeps every other file", async () => {
  const long = `package/${"deep/".repeat(25)}index.d.ts`;
  const file = pack(join(root, "pack"), { name: "@photon-hq/adapter", version: "1.2.0", main: "index.js" }, { extra: { [long]: "export {};\n" } });
  const before = readArchive(file);
  const listing = () => execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
  const listed = listing();
  await stampSource({ directory: join(root, "pack"), gitHead: HEAD, repository: REPOSITORY });
  const after = readArchive(file);
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [path, contents] of before)
    if (path !== "package/package.json") assert.deepEqual(after.get(path), contents, path);
  assert.deepEqual(readTarballManifest(file), {
    name: "@photon-hq/adapter",
    version: "1.2.0",
    main: "index.js",
    repository: { type: "git", url: "git+https://github.com/photon-hq/adapter.git" },
    gitHead: HEAD,
  });
  assert.equal(listing(), listed);
});

test("stamping the same pack twice gives the same bytes", async () => {
  const manifest = { name: "@photon-hq/adapter", version: "1.2.0" };
  const first = pack(join(root, "one"), manifest);
  copyFileSync(first, join(root, "copy.tgz"));
  mkdirSync(join(root, "two"));
  copyFileSync(join(root, "copy.tgz"), join(root, "two", "adapter.tgz"));
  await stampSource({ directory: join(root, "one"), gitHead: HEAD, repository: REPOSITORY });
  await stampSource({ directory: join(root, "two"), gitHead: HEAD, repository: REPOSITORY });
  assert.deepEqual(readFileSync(first), readFileSync(join(root, "two", "adapter.tgz")));
});

test("stamping keeps a directory declared for this repository and replaces another repository", async (t) => {
  const stamped = async (repository) => {
    const directory = mkdtempSync(join(root, "pack-"));
    const file = pack(directory, { name: "@photon-hq/adapter", version: "1.2.0", repository });
    const logs = [];
    await stampSource({ directory, gitHead: HEAD, repository: REPOSITORY, log: (line) => logs.push(line) });
    return { repository: readTarballManifest(file).repository, logs };
  };
  const ours = { type: "git", url: "git+https://github.com/photon-hq/adapter.git" };
  const cases = {
    "an https URL with a directory": [{ type: "git", url: "https://github.com/Photon-HQ/adapter", directory: "packages/adapter" }, { ...ours, directory: "packages/adapter" }],
    "an ssh URL": [{ url: "git@github.com:photon-hq/adapter.git" }, ours],
    "the shorthand": ["photon-hq/adapter", ours],
    "a github: shorthand": ["github:photon-hq/adapter", ours],
  };
  for (const [name, [declared, expected]] of Object.entries(cases))
    await t.test(name, async () => {
      const { repository, logs } = await stamped(declared);
      assert.deepEqual(repository, expected);
      assert.deepEqual(logs, []);
    });
  await t.test("another repository", async () => {
    const { repository, logs } = await stamped({ type: "git", url: "https://github.com/photon-hq/template.git", directory: "packages/x" });
    assert.deepEqual(repository, ours);
    assert.match(logs.join("\n"), /::warning::@photon-hq\/adapter declares repository https:\/\/github\.com\/photon-hq\/template\.git, but it is built from photon-hq\/adapter/);
  });
});

test("a build that releases no new version matches its release's record of the source", async () => {
  const directory = join(root, "pack");
  pack(directory, { name: "@photon-hq/adapter", version: "1.1.0" });
  pack(directory, { name: "@photon-hq/adapter-core", version: "1.1.0" });
  const registry = {
    "@photon-hq/adapter": { versions: { "1.1.0": { dist: {} } } },
    "@photon-hq/adapter-core": { versions: { "1.1.0": { gitHead: HEAD } } },
  };
  const lookup = async (name) => registry[name];
  const unchanged = { version: "1.1.0", from: "v1.1.0", level: "none", total: 0, changes: [], warnings: [] };
  const kept = await releasedWithoutSource({ bump: unchanged, directory, lookup });
  assert.deepEqual([...kept], ["@photon-hq/adapter"]);
  assert.deepEqual([...(await releasedWithoutSource({ bump: { ...unchanged, version: "1.1.1", level: "patch" }, directory, lookup }))], []);
  assert.deepEqual([...(await releasedWithoutSource({ bump: { ...unchanged, from: null }, directory, lookup: () => assert.fail("no lookup") }))], []);

  const before = readFileSync(join(directory, "photon-hq-adapter-1.1.0.tgz"));
  await stampSource({ directory, gitHead: HEAD, repository: REPOSITORY, kept });
  assert.deepEqual(readFileSync(join(directory, "photon-hq-adapter-1.1.0.tgz")), before);
  assert.equal(readTarballManifest(join(directory, "photon-hq-adapter-core-1.1.0.tgz")).gitHead, HEAD);
});

test("an archive's file is replaced under ustar and GNU long names", () => {
  const long = `package/${"nested/".repeat(20)}package.json`;
  for (const format of ["ustar", "gnu"]) {
    const file = pack(join(root, format), { name: "@photon-hq/adapter", version: "1.2.0" }, { format, extra: { [long]: "{}" } });
    const contents = Buffer.from("x".repeat(700));
    const replaced = join(root, `${format}.tgz`);
    writeFileSync(replaced, replaceInArchive(readFileSync(file), long, contents));
    const files = readArchive(replaced);
    assert.deepEqual(files.get(long), contents, format);
    assert.deepEqual(files.get("package/package.json"), readArchive(file).get("package/package.json"), format);
    assert.equal(execFileSync("tar", ["-xOzf", replaced, long], { encoding: "utf8" }), contents.toString(), format);
  }
  assert.throws(() => replaceInArchive(readFileSync(join(root, "gnu", "photon-hq-adapter-1.2.0.tgz")), "package/missing.json", Buffer.from("{}")), /The archive has no package\/missing\.json/);
});

test("stamping needs an exact source commit", async () => {
  pack(join(root, "pack"), { name: "@photon-hq/adapter", version: "1.2.0" });
  await assert.rejects(stampSource({ directory: join(root, "pack"), gitHead: "main", repository: REPOSITORY }), /An exact source commit is required/);
});

/** GitHub's comments on one pull request, as `gh api` serves and changes them. */
function comments(existing = []) {
  const calls = [];
  const run = (command, args) => {
    assert.equal(command, "gh");
    calls.push(args);
    if (args.includes("--paginate")) return JSON.stringify([existing.slice(0, 1), existing.slice(1)]);
    return "{}";
  };
  return { calls, run };
}

test("a pull request keeps one version comment, found by its key", () => {
  const key = "package-version:@photon-hq/adapter";
  const marker = `<!-- comment-key: ${key} -->`;
  const create = comments([{ id: 1, body: "unrelated" }]);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: "Merging publishes 1.2.0", run: create.run }), "created");
  assert.deepEqual(create.calls.at(-1), ["api", "--method", "POST", "repos/photon-hq/adapter/issues/8/comments", "-f", `body=${marker}\nMerging publishes 1.2.0`]);

  const existing = [{ id: 1, body: "unrelated" }, { id: 2, body: `${marker}\nMerging publishes 1.1.1` }];
  const update = comments(existing);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: "Merging publishes 1.2.0", run: update.run }), "updated");
  assert.deepEqual(update.calls.at(-1).slice(0, 4), ["api", "--method", "PATCH", "repos/photon-hq/adapter/issues/comments/2"]);

  const same = comments(existing);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: "Merging publishes 1.1.1", run: same.run }), "unchanged");
  assert.equal(same.calls.length, 1);

  const remove = comments(existing);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: null, run: remove.run }), "deleted");
  assert.deepEqual(remove.calls.at(-1), ["api", "--method", "DELETE", "repos/photon-hq/adapter/issues/comments/2"]);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: null, run: comments([]).run }), "absent");

  assert.throws(() => upsertComment({ repository: REPOSITORY, number: 8, key: "a-->b", body: "x", run: comments().run }), /comment key/);
});

test("a reviewed merge to main is the approval, as a trusted dispatch is", () => {
  const unprotected = () => JSON.stringify({ protection_rules: [] });
  assert.throws(() => requireReviewers({ repository: REPOSITORY, environment: "production", run: unprotected }), /must exist and require a reviewer/);
  const untouched = () => assert.fail("no environment lookup");
  requireReviewers({ repository: REPOSITORY, environment: "production", merged: true, run: untouched });
  requireReviewers({ repository: REPOSITORY, environment: "production", approvedBy: "release-controller[bot]", run: untouched });
});
