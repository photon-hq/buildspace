import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../.github/package-release/package-release.mjs", import.meta.url));
const preload = fileURLToPath(new URL("./fixtures/package-release-cli-preload.mjs", import.meta.url));
const SHA = "a".repeat(40);
const PREVIOUS = "b".repeat(40);
const SUFFIX = "-staging.900.1";
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "package-release-cli-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function command(args, fixture, eventName = "push", pullRequest, extraEnv = {}) {
  const fixturePath = join(root, "fixture.json");
  const eventPath = join(root, "event.json");
  const output = join(root, "output");
  const log = join(root, "log");
  writeFileSync(fixturePath, JSON.stringify(fixture));
  if (pullRequest) writeFileSync(eventPath, JSON.stringify({ pull_request: pullRequest }));
  writeFileSync(output, "");
  const descriptor = openSync(log, "w");
  let result;
  try {
    result = spawnSync(process.execPath, ["--import", preload, cli, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        RELEASE_CLI_FIXTURE: fixturePath,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "photon-hq/adapter",
        GITHUB_SHA: SHA,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: "900",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        ...extraEnv,
      },
      stdio: ["ignore", descriptor, descriptor],
      timeout: 10_000,
    });
  } finally {
    closeSync(descriptor);
  }
  assert.ifError(result.error);
  return { status: result.status, log: readFileSync(log, "utf8"), output: readFileSync(output, "utf8") };
}

function version({ eventName = "pull_request", title = "feat: add a field", body = "", path = "crate/src/field.rs" } = {}) {
  const result = command(["version", "--paths", "crate"], {
    commits: [
      { sha: SHA, subject: "Merge pull into main", paths: [path] },
      { sha: PREVIOUS, subject: "fix: order versions", paths: ["crate/src/lib.rs"] },
    ],
  }, eventName, { number: 8, title, body });
  assert.equal(result.status, 0, result.log);
  const bump = JSON.parse(result.output.split("\n").find((line) => line.startsWith("bump=")).slice(5));
  return { ...result, bump };
}

for (const { title, body, expected, level } of [
  { title: "feat: add a field", body: null, expected: "0.2.0", level: "minor" },
  { title: "fix: update fields", body: "BREAKING CHANGE: remove the old field\n\nRelease-As: 1.0.0", expected: "1.0.0", level: "major" },
  { title: "fix: update fields", body: "Release-As: 0.4.0", expected: "0.4.0", level: "patch" },
]) {
  test(`version CLI reads the pull request metadata for ${expected}`, () => {
    const { bump, output } = version({ title, body });
    assert.match(output, new RegExp(`^source-commit=${SHA}$`, "m"));
    assert.equal(bump.version, expected);
    assert.equal(bump.level, level);
    assert.deepEqual(bump.changes.at(-1), { number: 8, title, level });
  });
}

test("version CLI reads an edited pull request title again for the same commit", () => {
  assert.equal(version({ title: "fix: add a field" }).bump.version, "0.1.1");
  assert.equal(version({ title: "feat: add a field" }).bump.version, "0.2.0");
});

test("version CLI excludes the pending pull request when it does not touch the selected paths", () => {
  const { bump, output } = version({ path: "docs/field.md" });
  assert.match(output, new RegExp(`^source-commit=${PREVIOUS}$`, "m"));
  assert.equal(bump.version, "0.1.1");
  assert.equal(bump.level, "patch");
  assert.deepEqual(bump.changes.map(({ sha }) => sha), [PREVIOUS]);
});

for (const eventName of ["push", "workflow_dispatch"]) {
  test(`version CLI does not use pending pull request metadata on ${eventName}`, () => {
    const { bump } = version({ eventName });
    assert.equal(bump.version, "0.1.1");
    assert.equal(bump.level, "patch");
    assert.equal(bump.changes.at(-1).sha, SHA);
    assert.equal(bump.changes.at(-1).number, undefined);
  });
}

test("version CLI does not need an event file for a push", () => {
  const result = command(["version"], { commits: [{ sha: SHA, subject: "fix: update fields", paths: ["crate/src/lib.rs"] }] });
  assert.equal(result.status, 0, result.log);
  assert.match(result.output, /^version=0\.1\.1\n/);
});

test("version CLI refuses a push older than the latest release, but not a pull request's run", () => {
  const commits = [{ sha: SHA, subject: "fix: update fields", paths: ["crate/src/lib.rs"] }];
  const older = command(["version"], { commits, older: true });
  assert.equal(older.status, 1);
  assert.match(older.log, /::error::aaaaaaaaaaaa does not follow the latest release v0\.1\.0, so it cannot be released after it/);
  assert.equal(older.output, "");
  const pull = command(["version"], { commits, older: true }, "pull_request", { number: 8, title: "fix: update fields", body: "" });
  assert.equal(pull.status, 0, pull.log);
});

function pack(directory, version) {
  const source = mkdtempSync(join(root, "package-"));
  mkdirSync(join(source, "package"));
  writeFileSync(join(source, "package/package.json"), JSON.stringify({ name: "adapter", version }));
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `adapter-${version}.tgz`);
  execFileSync("tar", ["-czf", file, "-C", source, "package"]);
  return file;
}

const tarballManifest = (file) => JSON.parse(execFileSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" }));

function stamp(bump, packages = {}) {
  const production = pack(join(root, "production"), "0.1.0");
  const fixture = { packages: typeof packages === "function" ? packages(readFileSync(production)) : packages };
  const result = command([
    "stamp", "--git-head", SHA, "--bump", JSON.stringify(bump), "--production", join(root, "production"),
  ], fixture, "push", undefined, { NODE_AUTH_TOKEN: "token" });
  return { ...result, production };
}

test("stamp CLI records the source commit and repository in the production pack", () => {
  const result = stamp({ version: "0.1.0", from: null, level: "none", total: 0, changes: [], warnings: [] });
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(tarballManifest(result.production), {
    name: "adapter",
    version: "0.1.0",
    repository: { type: "git", url: "git+https://github.com/photon-hq/adapter.git" },
    gitHead: SHA,
  });
});

test("stamp CLI leaves a package released with exactly these files as packed", () => {
  const unchanged = { version: "0.1.0", from: "v0.1.0", level: "none", total: 0, changes: [], warnings: [] };
  let packed;
  const result = stamp(unchanged, (production) => {
    packed = production;
    return { adapter: { versions: { "0.1.0": { gitHead: PREVIOUS, dist: { integrity: `sha512-${createHash("sha512").update(production).digest("base64")}` } } }, "dist-tags": { latest: "0.1.0" } } };
  });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /::notice::adapter is released with exactly these files; it is left as packed/);
  assert.deepEqual(readFileSync(result.production), packed);
});

/** The stamp CLI with usage lists, on packages each with an `index.js`, in a checkout whose projects share their names. */
function stampUsage(scripts) {
  const checkout = join(root, "checkout");
  for (const name of Object.keys(scripts)) {
    const project = join(checkout, name);
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module" }));
    writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src"] }));
    writeFileSync(join(project, "src/index.ts"), "export function serve(): number {\n  return 1;\n}\n");
  }
  const production = join(root, "production");
  mkdirSync(production, { recursive: true });
  for (const [name, index] of Object.entries(scripts)) {
    const source = mkdtempSync(join(root, "package-"));
    mkdirSync(join(source, "package"));
    writeFileSync(join(source, "package/package.json"), JSON.stringify({ name, version: "0.1.0" }));
    writeFileSync(join(source, "package/index.js"), index);
    execFileSync("tar", ["-czf", join(production, `${name}-0.1.0.tgz`), "-C", source, "package"]);
  }
  const bump = { version: "0.1.0", from: null, level: "none", total: 0, changes: [], warnings: [] };
  const result = command(["stamp", "--git-head", SHA, "--bump", JSON.stringify(bump), "--production", production, "--proto-usage", checkout],
    { packages: {} }, "push", undefined, { NODE_AUTH_TOKEN: "token" });
  const list = (name) => JSON.parse(execFileSync("tar", ["-xOzf", join(production, `${name}-0.1.0.tgz`), "package/dist/proto-usage.json"], { encoding: "utf8" }));
  return { ...result, list };
}

test("stamp CLI gives a package that runs no code the empty usage list, whichever project shares its name", () => {
  const types = stampUsage({ "adapter-api": "export {};\n" });
  assert.equal(types.status, 0, types.log);
  assert.match(types.log, /::notice::No package runs any code, so each gets the empty usage list and the checkout is not analyzed/);
  assert.deepEqual({ ...types.list("adapter-api"), tool: undefined }, { format: 1, tool: undefined, package: "adapter-api@0.1.0", entries: [], nodes: {} });
});

test("stamp CLI analyzes the checkout when a package runs code, and still gives one that runs none the empty list", () => {
  const mixed = stampUsage({ "adapter": "export function serve() {\n  return 1;\n}\n", "adapter-api": "export {};\n" });
  assert.equal(mixed.status, 0, mixed.log);
  assert.doesNotMatch(mixed.log, /the checkout is not analyzed/);
  assert.match(mixed.log, /::notice::The empty usage list goes to adapter-api, which runs no code/);
  assert.equal(mixed.list("adapter").package, "adapter@0.1.0");
  assert.deepEqual(mixed.list("adapter-api").nodes, {});
});

const outputValues = (output) => Object.fromEntries(output.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
const KEPT_BUMP = { version: "0.2.0", from: "adapter-v0.1.0", level: "minor", total: 1, changes: [{ number: 8, title: "feat: add a field", level: "minor" }], warnings: [] };
const TARBALL = "https://npm.pkg.github.com/download/adapter/0.1.0/released";

/** The unchanged CLI on a build packed at 0.2.0 whose files are `contents`, against a release at 0.1.0 holding `released`. */
function unchanged({ bump = KEPT_BUMP, contents = "export {};\n", released = "export {};\n", versionFiles = "" } = {}) {
  const build = (directory, version, index) => {
    const source = mkdtempSync(join(root, "package-"));
    mkdirSync(join(source, "package"));
    writeFileSync(join(source, "package/package.json"), JSON.stringify({ name: "adapter", version, gitHead: version === "0.1.0" ? PREVIOUS : SHA }));
    writeFileSync(join(source, "package/index.js"), index);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `adapter-${version}.tgz`);
    execFileSync("tar", ["-czf", file, "-C", source, "package"]);
    return file;
  };
  const production = build(join(root, "production"), "0.2.0", contents);
  const release = readFileSync(build(join(root, "released"), "0.1.0", released));
  const result = command([
    "unchanged", "--bump", JSON.stringify(bump), "--production-tag-prefix", "adapter-v",
    "--registry", "https://npm.pkg.github.com", "--production", join(root, "production"), `--version-files=${versionFiles}`,
  ], {
    packages: { adapter: { versions: { "0.1.0": { dist: { tarball: TARBALL, integrity: `sha512-${createHash("sha512").update(release).digest("base64")}` } } }, "dist-tags": { latest: "0.1.0" } } },
    tarballs: { [TARBALL]: release.toString("base64") },
  }, "push", undefined, { NODE_AUTH_TOKEN: "token" });
  return { ...result, production, release };
}

test("unchanged CLI keeps the latest release when every package holds its files", () => {
  const result = unchanged();
  assert.equal(result.status, 0, result.log);
  const values = outputValues(result.output);
  assert.equal(values.unchanged, "true");
  assert.deepEqual(JSON.parse(values.bump), { ...KEPT_BUMP, version: "0.1.0", level: "none", unchanged: true });
  assert.deepEqual(readFileSync(result.production), result.release);
  assert.match(result.log, /::notice::Every package holds the same files as adapter-v0\.1\.0, apart from the version/);
  assert.match(readFileSync(join(root, "summary"), "utf8"), /^### Version `0\.1\.0`\n\nThe packages hold the same files as /);
});

test("unchanged CLI leaves a changed build, a first release and a build no change counts toward as they are", () => {
  const changed = unchanged({ contents: "export const field = 1;\n" });
  assert.equal(changed.status, 0, changed.log);
  assert.equal(changed.output, "unchanged=false\n");
  assert.equal(tarballManifest(changed.production).version, "0.2.0");
  for (const bump of [{ ...KEPT_BUMP, version: "0.1.0", from: null }, { ...KEPT_BUMP, version: "0.1.0", level: "none" }]) {
    const result = unchanged({ bump });
    assert.equal(result.status, 0, result.log);
    assert.equal(result.output, "unchanged=false\n");
  }
});

test("unchanged CLI releases a Release-As above what the changes ask for, though no file changed", () => {
  const result = unchanged({ bump: { ...KEPT_BUMP, version: "1.0.0" } });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.output, "unchanged=false\n");
  assert.match(result.log, /::notice::A Release-As asks for 1\.0\.0, more than the changes since adapter-v0\.1\.0/);
  assert.equal(tarballManifest(result.production).version, "0.2.0");
});

test("unchanged CLI reads the version as unchanged only in the files version-files names", () => {
  const named = (version) => `export const VERSION = "${version}";\n`;
  const kept = unchanged({ contents: named("0.2.0"), released: named("0.1.0"), versionFiles: "index.js" });
  assert.equal(kept.status, 0, kept.log);
  assert.equal(outputValues(kept.output).unchanged, "true");
  // Anywhere else the version is a file's contents like any other.
  const changed = unchanged({ contents: named("0.2.0"), released: named("0.1.0"), versionFiles: "dist/version.js" });
  assert.equal(changed.status, 0, changed.log);
  assert.equal(changed.output, "unchanged=false\n");
  for (const outside of ["../index.js", "/package/index.js"]) {
    const refused = unchanged({ versionFiles: outside });
    assert.notEqual(refused.status, 0, outside);
    assert.match(refused.log, /name a path inside the package/, outside);
  }
});

test("unchanged CLI compares a build the level check raised, keeping the release only when no file changed", () => {
  // The titles asked for a patch, the level check for a minor: 0.1.0 would become 0.2.0.
  const raised = {
    ...KEPT_BUMP, required: "minor", releaseAsRaised: false,
    changes: [{ number: 8, title: "chore(openapi): sync the schema", level: "patch" }],
    warnings: ["The level check requires a minor release, more than the pull request titles ask for"],
  };
  const kept = unchanged({ bump: raised });
  assert.equal(kept.status, 0, kept.log);
  const values = outputValues(kept.output);
  assert.equal(values.unchanged, "true");
  assert.deepEqual(JSON.parse(values.bump), { ...raised, version: "0.1.0", level: "none", unchanged: true });
  assert.doesNotMatch(kept.log, /Release-As/);
  const changed = unchanged({ bump: raised, contents: "export const field = 1;\n" });
  assert.equal(changed.status, 0, changed.log);
  assert.equal(changed.output, "unchanged=false\n");
  assert.equal(tarballManifest(changed.production).version, "0.2.0");
  // A Release-As above the titles' patch releases whether or not any file
  // changed, though the level check's minor reaches the same version.
  const forced = unchanged({ bump: { ...raised, releaseAsRaised: true } });
  assert.equal(forced.status, 0, forced.log);
  assert.equal(forced.output, "unchanged=false\n");
  assert.match(forced.log, /A Release-As asks for 0\.2\.0, more than the changes since adapter-v0\.1\.0/);
});

const PULL = { number: 8, title: "feat: add a field", body: null, head: { sha: SHA } };
const MINOR = { version: "0.2.0", from: "v0.1.0", level: "minor", total: 1, changes: [{ number: 8, title: "feat: add a field", level: "minor" }], warnings: [] };

function comment({ packages = "@photon-hq/adapter", pull = PULL, forbidden = false, bump = MINOR, level = "", kept = "" } = {}) {
  const calls = join(root, "calls");
  writeFileSync(calls, "");
  const result = command([
    "comment", "--bump", JSON.stringify(bump), `--required-level=${level}`, `--unchanged=${kept}`, "--production-tag-prefix", "",
    "--package", "", "--package-selection", "", "--registry", "https://npm.pkg.github.com", "--packages", packages,
  ], { pull, comments: [], forbidden, calls }, "pull_request", PULL);
  return { ...result, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

test("comment CLI tells the pull request what merging publishes", () => {
  const result = comment();
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /Version comment created/);
  const body = result.calls.at(-1).pop();
  assert.deepEqual(result.calls.at(-1), ["api", "--method", "POST", "repos/photon-hq/adapter/issues/8/comments", "-f"]);
  assert.match(body, /^body=<!-- comment-key: package-version:@photon-hq\/adapter -->\nMerging publishes `@photon-hq\/adapter` \*\*0\.2\.0\*\*, a minor release after/);
});

const PATCH = { version: "1.4.3", from: "adapter-v1.4.2", level: "patch", total: 1, changes: [{ number: 8, title: "fix: rename a field", level: "patch" }], warnings: [] };

test("require-level CLI raises the version job's bump to the level the build reports", () => {
  const raise = (level, prefix = "adapter-v") => command(["require-level", "--bump", JSON.stringify(PATCH), `--required-level=${level}`, "--production-tag-prefix", prefix], {});
  const raised = raise("major\n");
  assert.equal(raised.status, 0, raised.log);
  const values = outputValues(raised.output);
  assert.deepEqual([values.version, values["required-level"]], ["2.0.0", "major"]);
  assert.deepEqual(JSON.parse(values.bump), {
    ...PATCH,
    version: "2.0.0",
    level: "major",
    warnings: ["The level check requires a major release, more than the pull request titles ask for"],
    required: "major",
    releaseAsRaised: false,
  });
  assert.match(raised.log, /::warning::The level check requires a major release/);
  assert.match(readFileSync(join(root, "summary"), "utf8"), /^### Version `2\.0\.0`/);
  const kept = raise("patch");
  assert.equal(kept.status, 0, kept.log);
  assert.deepEqual([outputValues(kept.output).version, JSON.parse(outputValues(kept.output).bump).required], ["1.4.3", "patch"]);
  const unchecked = raise("");
  assert.deepEqual(outputValues(unchecked.output), { version: "1.4.3", bump: JSON.stringify(PATCH), "required-level": "" });
  for (const level of ["breaking", "ma jor", "--major", "minor\npatch"]) {
    const wrong = raise(level);
    assert.equal(wrong.status, 1, level);
    assert.match(wrong.log, /::error::The level-check script reported ".+"; report none, patch, minor or major/s, level);
  }
  // The level applies to the latest release under the line's own prefix.
  const elsewhere = raise("major", "v");
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.log, /::error::adapter-v1\.4\.2 is not a release tag under v/);
  assert.equal(raise("", "v").status, 0);
});

test("comment CLI applies the level the build reports, and refuses one it does not know", () => {
  const raised = comment({ bump: { ...PATCH, from: "v1.4.2" }, level: "minor" });
  assert.equal(raised.status, 0, raised.log);
  const body = raised.calls.at(-1).pop();
  assert.match(body, /\*\*1\.5\.0\*\*, a minor release after/);
  assert.match(body, /> The level check requires a minor release, more than the pull request titles ask for/);
  const wrong = comment({ level: "breaking" });
  assert.equal(wrong.status, 1, wrong.log);
  assert.deepEqual(wrong.calls, []);
});

test("comment CLI says merging publishes nothing when the build kept the latest release", () => {
  const kept = comment({ kept: "true" });
  assert.equal(kept.status, 0, kept.log);
  assert.match(kept.calls.at(-1).pop(), /\nMerging publishes nothing: `@photon-hq\/adapter` would hold the same files as \[`v0\.1\.0`\]/);
  const changed = comment({ kept: "false" });
  assert.equal(changed.status, 0, changed.log);
  assert.match(changed.calls.at(-1).pop(), /\nMerging publishes `@photon-hq\/adapter` \*\*0\.2\.0\*\*/);
  const wrong = comment({ kept: "yes" });
  assert.equal(wrong.status, 1, wrong.log);
  assert.match(wrong.log, /The build reported unchanged "yes"; report true or false/);
});

test("comment CLI takes the build's word that nothing changed over the level it reported", () => {
  const kept = comment({ bump: { ...PATCH, from: "v1.4.2" }, level: "minor", kept: "true" });
  assert.equal(kept.status, 0, kept.log);
  assert.match(kept.calls.at(-1).pop(), /\nMerging publishes nothing: `@photon-hq\/adapter` would hold the same files as \[`v1\.4\.2`\]/);
  const changed = comment({ bump: { ...PATCH, from: "v1.4.2" }, level: "minor", kept: "false" });
  assert.equal(changed.status, 0, changed.log);
  assert.match(changed.calls.at(-1).pop(), /\*\*1\.5\.0\*\*, a minor release after/);
});

test("comment CLI leaves the comment alone when a pull request moved on", () => {
  const result = comment({ pull: { ...PULL, title: "fix: add a field" } });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /The pull request changed after this run started/);
  assert.deepEqual(result.calls, [["api", "repos/photon-hq/adapter/pulls/8"]]);
});

test("comment CLI still comments after a non-semantic description edit", () => {
  const result = comment({ pull: { ...PULL, body: "Summary\n\n<!-- codesmith:footer -->" } });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /Version comment created/);
  assert.equal(result.calls.length, 3);
  assert.deepEqual(result.calls.at(-1).slice(0, 4), ["api", "--method", "POST", "repos/photon-hq/adapter/issues/8/comments"]);
});

test("comment CLI warns when the call cannot write to pull requests", () => {
  const result = comment({ forbidden: true });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /::warning::Grant pull-requests: write to the stage call/);
});

test("comment CLI checks the packages the build job reports", () => {
  for (const [packages, error] of [
    ["@photon-hq/adapter @other/adapter", /@other\/adapter is not a package of this release/],
    ["@photon-hq/adapter-core", /The build reported no @photon-hq\/adapter/],
  ]) {
    const result = comment({ packages });
    assert.equal(result.status, 1, result.log);
    assert.match(result.log, error);
    assert.deepEqual(result.calls, []);
  }
});

function crate(directory, version, sourceSha, lib) {
  const source = mkdtempSync(join(root, "crate-"));
  const name = `adapter-${version}`;
  mkdirSync(join(source, name, "src"), { recursive: true });
  const manifest = `[package]\nname = "adapter"\nversion = "${version}"\nedition = "2024"\n`;
  writeFileSync(join(source, name, "Cargo.toml"), manifest);
  writeFileSync(join(source, name, "Cargo.toml.orig"), manifest);
  writeFileSync(join(source, name, ".cargo_vcs_info.json"), JSON.stringify({ git: { sha1: sourceSha }, path_in_vcs: "crate" }));
  writeFileSync(join(source, name, "src/lib.rs"), lib);
  mkdirSync(directory, { recursive: true });
  const file = `${name}.crate`;
  execFileSync("tar", ["-czf", join(directory, file), "-C", source, name]);
  return { name: "adapter", version, file, sha256: createHash("sha256").update(readFileSync(join(directory, file))).digest("hex") };
}

const COLLECTED = {
  version: "0.2.0", from: "v0.1.0", level: "minor", total: 1,
  changes: [{ number: 8, title: "feat: add a field", level: "minor" }], warnings: [],
};

function collect({ crateVersion = "0.1.0", lib = "pub fn changed() {}", warning = false, bump = COLLECTED } = {}) {
  const production = join(root, "production");
  const crates = join(root, "crates");
  const released = join(root, "released");
  pack(production, "0.2.0");
  crate(crates, crateVersion, SHA, lib);
  const previous = crate(released, "0.1.0", PREVIOUS, "pub fn original() {}");
  writeFileSync(join(released, "release-manifest.json"), JSON.stringify({ formatVersion: 2, packages: [], crates: [previous] }));
  return command([
    "collect", "--production", production, "--crate-directory", crates,
    "--crates", "adapter", `--suffix=${SUFFIX}`, "--package", "adapter", "--package-selection", "", "--registry", "https://registry.npmjs.org",
    "--output", join(root, "release"), "--bump", JSON.stringify(bump),
  ], {
    released,
    registry: {
      versions: warning ? { "0.2.0": { dist: { integrity: "different-contents" } } } : {},
      "dist-tags": { latest: "0.1.0" },
    },
  });
}

test("collect CLI prints package warnings before failing the crate version gate", () => {
  const result = collect({ warning: true });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /::warning::adapter@0\.2\.0 cannot be promoted: it is released with other contents/);
  assert.match(result.log, /::error::This build cannot be staged:/);
  assert.match(result.log, /set its Cargo\.toml version to at least 0\.2\.0 and stage again/);
  assert.ok(result.log.indexOf("::warning::") < result.log.indexOf("::error::"));
  assert.equal(result.output, "");
});

test("collect CLI accepts a crate raised by the pull request's bump", () => {
  const result = collect({ crateVersion: "0.2.0" });
  assert.equal(result.status, 0, result.log);
  assert.match(result.output, /^staging-version=0\.2\.0-staging\.900\.1\nproduction-version=0\.2\.0\npackages=adapter\n$/);
});

test("collect CLI accepts unchanged crate contents at their existing version", () => {
  const result = collect({ lib: "pub fn original() {}" });
  assert.equal(result.status, 0, result.log);
});

test("publish CLI applies the level the build reports to the version job's bump", () => {
  const computed = { version: "0.1.1", from: "v0.1.0", level: "patch", total: 1, changes: [{ number: 8, title: "fix: order fields", level: "patch" }], warnings: [] };
  const levelled = {
    ...computed,
    version: "0.2.0",
    level: "minor",
    warnings: ["The level check requires a minor release, more than the pull request titles ask for"],
    // In the order requireLevel writes them: the publish job compares the JSON.
    releaseAsRaised: false,
    required: "minor",
  };
  const collected = collect({ crateVersion: "0.2.0", bump: levelled });
  assert.equal(collected.status, 0, collected.log);
  const publish = (level) => command([
    "publish", "--channel", "staging", "--dry-run", "--directory", join(root, "release"), "--package", "adapter",
    "--package-selection", "", "--registry", "https://registry.npmjs.org", "--crates=adapter", "--bump", JSON.stringify(computed),
    `--required-level=${level}`,
  ], {});
  const checked = publish("minor");
  assert.equal(checked.status, 0, checked.log);
  assert.match(readFileSync(join(root, "summary"), "utf8"), /Verified the local staging publish plan; nothing published\./);
  for (const level of ["", "major"]) {
    const other = publish(level);
    assert.equal(other.status, 1, level);
    assert.match(other.log, /bump, which is not the version this run computed/, level);
  }
});

test("publish CLI keeps the latest release only when the build reports it unchanged", () => {
  const computed = { version: "0.2.0", from: "v0.1.0", level: "minor", total: 1, changes: [{ number: 8, title: "feat: add a field", level: "minor" }], warnings: [] };
  const production = join(root, "production");
  const released = `sha512-${createHash("sha512").update(readFileSync(pack(production, "0.1.0"))).digest("base64")}`;
  const collected = command([
    "collect", "--production", production, "--crates", "", `--suffix=${SUFFIX}`, "--package", "adapter", "--package-selection", "",
    "--registry", "https://registry.npmjs.org", "--output", join(root, "release"),
    "--bump", JSON.stringify({ ...computed, version: "0.1.0", level: "none", unchanged: true }),
  ], { registry: { versions: { "0.1.0": { dist: { integrity: released } } }, "dist-tags": { latest: "0.1.0" } } });
  assert.equal(collected.status, 0, collected.log);
  assert.doesNotMatch(collected.log, /::warning::/);
  assert.match(collected.output, /^staging-version=0\.1\.0-staging\.900\.1\nproduction-version=0\.1\.0\n/);
  const publish = (kept) => command([
    "publish", "--channel", "staging", "--dry-run", "--directory", join(root, "release"), "--package", "adapter",
    "--package-selection", "", "--registry", "https://registry.npmjs.org", "--crates=", "--bump", JSON.stringify(computed),
    "--required-level=", `--unchanged=${kept}`,
  ], {});
  const checked = publish("true");
  assert.equal(checked.status, 0, checked.log);
  for (const kept of ["", "false"]) {
    const other = publish(kept);
    assert.equal(other.status, 1, kept);
    assert.match(other.log, /bump, which is not the version this run computed/, kept);
  }
});
