import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  bumpNotes,
  classify,
  latestReleaseTag,
  nextVersion,
  releaseAsRaised,
  releaseBump,
  releaseChanges,
  releaseLevel,
  requireLevel,
  sameReleaseMetadata,
  sourceCommit,
  tagVersion,
  unchangedBump,
  versionComment,
} from "../.github/package-release/release-version.mjs";

const REPOSITORY = "photon-hq/adapter";
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "release-version-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const change = (title, body = "", number = 1) => ({ number, title, ...classify({ title, body }) });

test("a change's Conventional Commits type decides the release it asks for", () => {
  for (const [title, level] of [
    ["fix: retry", "patch"],
    ["feat: retry", "minor"],
    ["feat(api): retry (ENG-1)", "minor"],
    ["FEAT: retry", "minor"],
    ["feat!: drop retry", "major"],
    ["fix(api)!: drop retry", "major"],
    ["docs: explain retry", "patch"],
    ["chore(deps): bump semver", "patch"],
    ['Revert "feat: retry"', "patch"],
  ])
    assert.deepEqual([title, classify({ title }).level, classify({ title }).conventional], [title, level, true]);
  assert.deepEqual(classify({ title: "Add retry (#16)" }), { level: "patch", conventional: false, releaseAs: [] });
  assert.deepEqual(classify({ title: "feature: retry" }).level, "patch");
  assert.equal(classify({ title: "chore: rework", body: "Rework.\n\nBREAKING CHANGE: the retry option is gone" }).level, "major");
  assert.equal(classify({ title: "chore: rework", body: "BREAKING-CHANGE: gone" }).level, "major");
  assert.equal(classify({ title: "chore: rework", body: "Mentions a BREAKING CHANGE: inline" }).level, "patch");
  assert.equal(classify({ title: "fix: retry", body: null }).level, "patch");
});

test("Release-As lines in a description ask for a version", () => {
  assert.deepEqual(classify({ title: "chore: prepare 2.0", body: "Notes.\n\nRelease-As: 2.0.0\n" }).releaseAs, ["2.0.0"]);
  assert.deepEqual(classify({ title: "chore: x", body: "release-as: v3.1.0\r\nRelease-As:  4.0.0  " }).releaseAs, ["3.1.0", "4.0.0"]);
  assert.deepEqual(classify({ title: "chore: x", body: "We could Release-As: 2.0.0 later" }).releaseAs, []);
});

test("sameReleaseMetadata ignores edits that leave the release and warnings unchanged", () => {
  const base = { title: "feat: add retry", body: null };
  for (const same of [
    { title: "feat: add retry", body: "" },
    { title: "feat: add retry", body: "Summary\n\n<!-- codesmith:footer -->\n<!-- walkthrough_start -->" },
    { title: "feat(api): add retry with backoff", body: "- [x] tested" },
  ])
    assert.equal(sameReleaseMetadata(base, same), true);
  assert.equal(sameReleaseMetadata({ title: "fix: retry", body: "" }, { title: "chore(deps): bump", body: "Notes" }), true);
  assert.equal(sameReleaseMetadata({ title: "fix: retry", body: "" }, { title: 'Revert "feat: retry"', body: "" }), true);
  assert.equal(sameReleaseMetadata({ title: "feat!: drop", body: "" }, { title: "feat!: drop", body: "BREAKING CHANGE: gone" }), true);
  assert.equal(
    sameReleaseMetadata({ title: "fix: a", body: "Release-As: v2.0.0" }, { title: "fix: b", body: "Notes\n\nrelease-as:  2.0.0  " }),
    true
  );

  for (const changed of [
    { title: "fix: add retry", body: "" },
    { title: "feat!: add retry", body: "" },
    { title: "feat: add retry", body: "BREAKING CHANGE: removed" },
    { title: "feat: add retry", body: "Release-As: 2.0.0" },
    { title: "feat: add retry", body: "Release-As: 2.0" },
    { title: "Add retry", body: "" },
  ])
    assert.equal(sameReleaseMetadata(base, changed), false);
  assert.equal(sameReleaseMetadata({ title: "Add retry", body: "" }, { title: "Add retries", body: "" }), false);
  assert.equal(sameReleaseMetadata({ title: "Add retry", body: "" }, { title: "fix: add retry", body: "" }), false);
  assert.equal(
    sameReleaseMetadata({ title: "fix: a", body: "Release-As: 2.0.0" }, { title: "fix: a", body: "Release-As: 3.0.0" }),
    false
  );
  assert.equal(
    sameReleaseMetadata({ title: "fix: a", body: "Release-As: 2.0.0" }, { title: "fix: a", body: "" }),
    false
  );
  assert.equal(
    sameReleaseMetadata(
      { title: "fix: a", body: "Release-As: 2.0.0\nRelease-As: 3.0.0" },
      { title: "fix: a", body: "Release-As: 3.0.0\nRelease-As: 2.0.0" }
    ),
    false
  );
});

test("the largest change since the latest release decides the next version", () => {
  const base = "1.26.0";
  assert.equal(nextVersion(base, [change("fix: a")]).version, "1.26.1");
  assert.equal(nextVersion(base, [change("fix: a"), change("fix: b")]).version, "1.26.1");
  assert.equal(nextVersion(base, [change("fix: a"), change("feat: b"), change("docs: c")]).version, "1.27.0");
  assert.deepEqual(nextVersion(base, [change("feat!: a"), change("feat: b")]), { version: "2.0.0", level: "major", warnings: [] });
  assert.deepEqual(nextVersion(base, []), { version: "1.26.0", level: "none", warnings: [] });
  assert.equal(nextVersion("0.9.3", [change("feat: a")]).version, "0.10.0");
});

test("below 1.0.0 a breaking change raises the minor, and Release-As: 1.0.0 leaves 0.x", () => {
  assert.deepEqual(nextVersion("0.9.3", [change("fix!: a")]), { version: "0.10.0", level: "major", warnings: [] });
  assert.equal(nextVersion("0.39.0", [change("chore: rework", "BREAKING CHANGE: gone")]).version, "0.40.0");
  assert.equal(nextVersion("0.39.0", [change("feat!: stable", "Release-As: 1.0.0")]).version, "1.0.0");
  assert.equal(nextVersion("1.0.0", [change("fix!: a")]).version, "2.0.0");
  assert.deepEqual(
    [["0.4.0", "major"], ["0.4.0", "minor"], ["0.4.0", "patch"], ["1.4.0", "major"], ["0.4.0", "none"]].map(([version, level]) => releaseLevel(version, level)),
    ["minor", "minor", "patch", "major", "none"]
  );
});

test("a level check raises the version the changes ask for, and never lowers it", () => {
  const fixed = releaseBump({ from: "v1.4.2", base: "1.4.2", changes: [change("fix: a", "", 3)] });
  assert.equal(requireLevel(fixed, "", "1.4.2"), fixed);
  assert.deepEqual(requireLevel(fixed, "none", "1.4.2"), { ...fixed, required: "none" });
  assert.deepEqual(requireLevel(fixed, "patch", "1.4.2"), { ...fixed, required: "patch" });
  const raised = requireLevel(fixed, "major", "1.4.2");
  assert.deepEqual([raised.version, raised.level, raised.required], ["2.0.0", "major", "major"]);
  assert.deepEqual(raised.warnings, ["The level check requires a major release, more than the pull request titles ask for"]);
  assert.equal(requireLevel(releaseBump({ from: "v0.39.0", base: "0.39.0", changes: [change("fix: a", "", 3)] }), "major", "0.39.0").version, "0.40.0");
  assert.equal(requireLevel(releaseBump({ from: "v1.4.2", base: "1.4.2", changes: [] }), "patch", "1.4.2").version, "1.4.3");
  assert.throws(() => requireLevel(fixed, "breaking", "1.4.2"), /reported "breaking"; report none, patch, minor or major/);
});

test("a level check that leaves the version as it is raises only the level, without a warning", () => {
  const asked = releaseBump({ from: "v1.4.2", base: "1.4.2", changes: [change("chore: prepare", "Release-As: 3.0.0", 4)] });
  const feature = releaseBump({ from: "v0.39.0", base: "0.39.0", changes: [change("feat: a", "", 5)] });
  const first = releaseBump({ changes: [] });
  for (const [bump, base, version] of [[asked, "1.4.2", "3.0.0"], [feature, "0.39.0", "0.40.0"], [first, undefined, "0.1.0"]]) {
    assert.equal(bump.version, version);
    assert.deepEqual(requireLevel(bump, "major", base), { ...bump, level: "major", required: "major", releaseAsRaised: bump === asked });
  }
});

test("a Release-As above what the changes ask for still counts after a level check raises the level", () => {
  const fix = (body) => releaseBump({ from: "v1.4.2", base: "1.4.2", changes: [change("fix: a", body, 3)] });
  // The script's minor lands on the version the Release-As asked for.
  const asked = requireLevel(fix("Release-As: 1.5.0"), "minor", "1.4.2");
  assert.deepEqual([asked.version, asked.level], ["1.5.0", "minor"]);
  assert.equal(releaseAsRaised(asked, "1.4.2"), true);
  // A Release-As the changes already asked for is no Release-As above them,
  // and neither is a version only the script raised.
  for (const body of ["Release-As: 1.4.3", ""]) {
    const raised = requireLevel(fix(body), "minor", "1.4.2");
    assert.deepEqual([raised.version, releaseAsRaised(raised, "1.4.2")], ["1.5.0", false], body);
  }
  assert.equal(releaseAsRaised(requireLevel(releaseBump({ changes: [] }), "major", undefined), undefined), false, "a first release");
});

test("a release tag names its version only under the line's prefix", () => {
  assert.equal(tagVersion("v1.4.2", "v"), "1.4.2");
  assert.equal(tagVersion("adapter-v1.4.2", "adapter-v"), "1.4.2");
  for (const [tag, prefix] of [["adapter-v1.4.2", "v"], ["v1.4.2", "adapter-v"], ["v1.4", "v"], ["v1.4.2-rc.1", "v"]])
    assert.throws(() => tagVersion(tag, prefix), new RegExp(`${tag} is not a release tag under ${prefix}`));
});

test("a line without a release starts at 0.1.0", () => {
  assert.equal(nextVersion(undefined, []).version, "0.1.0");
  assert.equal(nextVersion(undefined, [change("feat!: a")]).version, "0.1.0");
  assert.equal(nextVersion(undefined, [change("chore: adopt", "Release-As: 2.0.3")]).version, "2.0.3");
});

test("Release-As raises the version but never lowers it", () => {
  const base = "1.26.0";
  assert.equal(nextVersion(base, [change("chore: prepare", "Release-As: 2.0.0", 1), change("feat: b", "", 2)]).version, "2.0.0");
  assert.equal(nextVersion(base, [change("chore: prepare", "Release-As: 1.26.5", 1), change("feat: b", "", 2)]).version, "1.27.0");
  const ignored = nextVersion(base, [change("fix: a", "Release-As: 1.20.0", 3), change("fix: b", "Release-As: 2.0", 4)]);
  assert.equal(ignored.version, "1.26.1");
  assert.deepEqual(ignored.warnings, [
    "#3 asks for Release-As 1.20.0, which is not newer than 1.26.0; ignored",
    "#4 asks for Release-As 2.0, which is not X.Y.Z; ignored",
  ]);
});

test("a change that is not a Conventional Commit counts as a patch, with a warning", () => {
  const { version, warnings } = nextVersion("1.0.0", [{ sha: "f".repeat(40), title: "Add retry", ...classify({ title: "Add retry" }) }]);
  assert.equal(version, "1.0.1");
  assert.deepEqual(warnings, ['ffffffffffff "Add retry" is not a Conventional Commit; it counts as a patch']);
});

test("the latest release is the highest stable tag under the line's prefix", () => {
  const tags = ["v1.9.0", "v1.10.0", "v2.0.0-rc.1", "adapter-v9.0.0", "adapter-staging-3.0.0-staging.1.1", "v1.10", "vv1.0.0"];
  assert.equal(latestReleaseTag(tags, "v"), "v1.10.0");
  assert.equal(latestReleaseTag(tags, "adapter-v"), "adapter-v9.0.0");
  assert.equal(latestReleaseTag(tags, "core-v"), undefined);
});

/** A repository whose main branch landed pull requests by squash, merge and rebase, and one direct push. */
function history() {
  const directory = join(root, "repository");
  mkdirSync(directory);
  const git = (...args) => execFileSync("git", ["-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
  const commit = (path, message) => {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), `${message}\n`);
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  commit("pkg/index.js", "feat: start");
  git("tag", "v1.0.0");
  const commits = {};
  commits.squash = commit("pkg/index.js", "feat: add retry (#2)");
  git("checkout", "-qb", "service");
  commit("service/main.js", "work on the service");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "service", "-m", "Merge pull request #3 from photon-hq/service");
  commits.merge = git("rev-parse", "HEAD");
  commits.direct = commit("pkg/util.js", "fix: patch directly");
  commits.rebased = [commit("pkg/a.js", "wip one"), commit("pkg/b.js", "wip two")];
  return { directory, commits };
}

/** GitHub's answer for the commits a query names: `pulls` maps a commit to its pull requests. */
function github(pulls, queries = []) {
  return (command, args) => {
    if (command === "git") return execFileSync("git", args, { encoding: "utf8" });
    assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
    const query = args.find((arg) => arg.startsWith("query="));
    queries.push(query);
    const repository = {};
    for (const [, index, oid] of query.matchAll(/c(\d+): object\(oid: "([a-f0-9]{40})"\)/g))
      repository[`c${index}`] = { associatedPullRequests: { nodes: pulls[oid] ?? [] } };
    return JSON.stringify({ data: { repository } });
  };
}

const merged = (number, title, mergeCommit, body = "", baseRefName = "main") => ({
  number,
  title,
  body,
  baseRefName,
  mergedAt: "2026-10-26T00:00:00Z",
  mergeCommit: { oid: mergeCommit },
});

test("changes since the release are read from the pull requests that merged them", () => {
  const { directory, commits } = history();
  const pulls = {
    [commits.squash]: [merged(2, "feat: add retry", commits.squash, "Release-As: 1.5.0")],
    [commits.merge]: [merged(3, "feat!: rewrite the service", commits.merge)],
    [commits.rebased[0]]: [merged(4, "fix: tidy", commits.rebased[1])],
    [commits.rebased[1]]: [merged(4, "fix: tidy", commits.rebased[1])],
    [commits.direct]: [{ ...merged(9, "feat: elsewhere", commits.direct), baseRefName: "release" }, { ...merged(10, "feat: open", commits.direct), mergedAt: null }],
  };
  const all = releaseChanges({ repository: REPOSITORY, prefix: "v", head: commits.rebased[1], directory, exec: github(pulls) });
  assert.equal(all.from, "v1.0.0");
  assert.equal(all.base, "1.0.0");
  assert.deepEqual(all.changes.map(({ number, sha, title, level }) => [number ?? sha, title, level]), [
    [2, "feat: add retry", "minor"],
    [3, "feat!: rewrite the service", "major"],
    [commits.direct, "fix: patch directly", "patch"],
    [4, "fix: tidy", "patch"],
  ]);
  assert.deepEqual(all.changes[0].releaseAs, ["1.5.0"]);
  assert.equal(releaseBump(all).version, "2.0.0");

  const pkg = releaseChanges({ repository: REPOSITORY, prefix: "v", paths: ["pkg"], head: commits.rebased[1], directory, exec: github(pulls) });
  assert.deepEqual(pkg.changes.map(({ number, sha }) => number ?? sha), [2, commits.direct, 4]);
  assert.equal(releaseBump(pkg).version, "1.5.0");

  const service = releaseChanges({ repository: REPOSITORY, prefix: "v", paths: ["service"], head: commits.squash, directory, exec: github(pulls) });
  assert.deepEqual(service.changes, []);
  assert.equal(releaseBump(service).version, "1.0.0");
});

test("a commit that does not follow the latest release is not released after it", () => {
  const { directory, commits } = history();
  execFileSync("git", ["-C", directory, "tag", "v1.1.0", commits.direct]);
  const changes = (head, pending) => releaseChanges({ repository: REPOSITORY, prefix: "v", head, pending, directory, exec: github({}) });
  assert.throws(() => changes(commits.squash), new RegExp(`${commits.squash.slice(0, 12)} does not follow the latest release v1\\.1\\.0`));
  // A re-run of the released commit, a newer commit, and a pull request's run still read their changes.
  assert.deepEqual(changes(commits.direct).changes, []);
  assert.equal(changes(commits.rebased[1]).changes.length, 2);
  assert.equal(changes(commits.squash, { number: 2, title: "feat: add retry" }).from, "v1.1.0");
  // Another ref of the same name does not stand in for the release.
  execFileSync("git", ["-C", directory, "update-ref", "refs/v1.1.0", commits.squash]);
  assert.throws(() => changes(commits.squash), /does not follow the latest release v1\.1\.0/);
  assert.equal(changes(commits.rebased[1]).changes.length, 2);
});

test("a line without a release reads its whole history, and commits are looked up in pages", () => {
  const { directory } = history();
  const git = (...args) => execFileSync("git", ["-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
  for (let index = 0; index < 60; index++) git("commit", "-q", "--allow-empty", "-m", `chore: empty ${index}`);
  const head = git("rev-parse", "HEAD");
  const queries = [];
  const { from, changes } = releaseChanges({ repository: REPOSITORY, prefix: "core-v", head, directory, exec: github({}, queries) });
  assert.equal(from, undefined);
  // Six first-parent commits of history() and the 60 empty ones; the merged branch's own commit is not one.
  assert.equal(changes.length, 66);
  assert.equal(changes[0].title, "feat: start");
  assert.equal(queries.length, 2);
  assert.equal(releaseBump({ from, changes }).version, "0.1.0");
  assert.throws(() => releaseChanges({ repository: REPOSITORY, prefix: "v", head: "main", directory, exec: github({}) }), /exact source commit/);
});

test("a pull request's run counts the pull request as merged when it touches the paths", () => {
  const directory = join(root, "repository");
  mkdirSync(directory);
  const git = (...args) => execFileSync("git", ["-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
  const commit = (path, message) => {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), `${message}\n`);
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  // GitHub tests a pull request as the merge of its branch into main.
  const merge = (path) => {
    git("checkout", "-qB", "pull", "main");
    commit(path, "wip");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "pull", "-m", "Merge pull into main");
    const sha = git("rev-parse", "HEAD");
    git("reset", "-q", "--hard", "HEAD^");
    return sha;
  };
  git("init", "-q", "-b", "main");
  commit("crate/src/lib.rs", "feat: start");
  git("tag", "v0.1.0");
  const fix = commit("crate/src/lib.rs", "fix: order versions (#7)");
  const pulls = { [fix]: [merged(7, "fix: order versions", fix)] };
  const pending = { number: 8, title: "feat: add a field", body: "" };
  const bump = (head, paths) => releaseBump(releaseChanges({ repository: REPOSITORY, prefix: "v", paths, head, pending, directory, exec: github(pulls) }));

  const inside = bump(merge("crate/src/field.rs"), ["crate"]);
  assert.deepEqual([inside.version, inside.level], ["0.2.0", "minor"]);
  assert.deepEqual(inside.changes.map(({ number }) => number), [7, 8]);
  const outside = bump(merge("docs/field.md"), ["crate"]);
  assert.deepEqual([outside.version, outside.level], ["0.1.1", "patch"]);
});

test("a bump lists the newest changes and how the version was reached", () => {
  const changes = Array.from({ length: 205 }, (_, index) => change(`fix: ${index}`, "", index + 1));
  const bump = releaseBump({ from: "v1.0.0", base: "1.0.0", changes });
  assert.equal(bump.version, "1.0.1");
  assert.equal(bump.total, 205);
  assert.equal(bump.changes.length, 200);
  assert.deepEqual(bump.changes[0], { number: 6, title: "fix: 5", level: "patch" });
  const notes = bumpNotes(bump, REPOSITORY).join("\n");
  assert.ok(notes.startsWith("### Version `1.0.1`\n\nA patch release after [`v1.0.0`](https://github.com/photon-hq/adapter/releases/tag/v1.0.0)."));
  assert.ok(notes.includes("- **patch** fix: 204 ([#205](https://github.com/photon-hq/adapter/pull/205))"));
  assert.ok(notes.endsWith("- …and 5 earlier"));
});

test("a bump's notes name a first release, an unchanged line, and every warning", () => {
  const first = bumpNotes(releaseBump({ changes: [] }), REPOSITORY);
  assert.deepEqual(first, ["### Version `0.1.0`", "", "The first release of this line."]);
  const unchanged = bumpNotes(releaseBump({ from: "v1.0.0", base: "1.0.0", changes: [] }), REPOSITORY);
  assert.equal(unchanged[2], "No change since [`v1.0.0`](https://github.com/photon-hq/adapter/releases/tag/v1.0.0) counts toward a new version.");
  const sha = "f".repeat(40);
  const warned = bumpNotes(releaseBump({ from: "v1.0.0", base: "1.0.0", changes: [{ sha, title: "Add retry", ...classify({ title: "Add retry" }) }] }), REPOSITORY);
  assert.deepEqual(warned.slice(-4), [
    `- **patch** Add retry ([\`ffffffffffff\`](https://github.com/photon-hq/adapter/commit/${sha}))`,
    "",
    "> [!WARNING]",
    '> ffffffffffff "Add retry" is not a Conventional Commit; it counts as a patch',
  ]);
});

test("a build whose packages hold the latest release's files keeps that release", () => {
  const bump = { version: "1.2.0", from: "v1.1.0", level: "minor", total: 1, changes: [{ number: 8, title: "feat: add retry", level: "minor" }], warnings: [] };
  const kept = unchangedBump(bump, "1.1.0");
  assert.deepEqual(kept, { ...bump, version: "1.1.0", level: "none", unchanged: true });
  assert.throws(() => unchangedBump({ ...bump, from: null }, undefined), /Only a build after a release can keep that release/);
  // A Release-As above what the changes ask for releases whatever the files.
  assert.equal(releaseAsRaised(bump, "1.1.0"), false);
  assert.equal(releaseAsRaised({ ...bump, version: "2.0.0" }, "1.1.0"), true);
  assert.equal(releaseAsRaised({ ...bump, version: "0.4.0", level: "major" }, "0.3.2"), false);
  assert.equal(releaseAsRaised({ ...bump, version: "1.1.0", level: "none" }, "1.1.0"), false);
  const notes = bumpNotes(kept, REPOSITORY);
  assert.deepEqual(notes.slice(0, 5), [
    "### Version `1.1.0`",
    "",
    "The packages hold the same files as [`v1.1.0`](https://github.com/photon-hq/adapter/releases/tag/v1.1.0), apart from the version, so nothing is released. The changes since count toward the next release:",
    "",
    "- **minor** feat: add retry ([#8](https://github.com/photon-hq/adapter/pull/8))",
  ]);
  const body = versionComment({ bump: kept, number: 8, packages: ["@photon-hq/adapter-api"], repository: REPOSITORY, head: "c".repeat(40) });
  assert.equal(
    body,
    "Merging publishes nothing: `@photon-hq/adapter-api` would hold the same files as [`v1.1.0`](https://github.com/photon-hq/adapter/releases/tag/v1.1.0), apart from the version. This pull request still counts toward the next release.\n\n<sub>Computed for cccccccccccc.</sub>"
  );
});

test("below 1.0.0 the notes and the pull request comment say a major change raised the minor", () => {
  const head = "c".repeat(40);
  const bump = releaseBump({ from: "v0.39.0", base: "0.39.0", changes: [change("feat!: drop a field", "", 9)] });
  assert.equal(bump.version, "0.40.0");
  assert.equal(
    bumpNotes(bump, REPOSITORY)[2],
    "A minor release after [`v0.39.0`](https://github.com/photon-hq/adapter/releases/tag/v0.39.0): below 1.0.0, a major change raises the minor version. The changes since, with the release each asks for:"
  );
  const body = versionComment({ bump, number: 9, packages: ["@photon-hq/adapter"], repository: REPOSITORY, head });
  assert.match(body, /^Merging publishes `@photon-hq\/adapter` \*\*0\.40\.0\*\*, a minor release after \[`v0\.39\.0`\]\([^)]+\): below 1\.0\.0, a major change raises the minor version\.$/m);
  assert.match(body, /footer a major, which is a minor below 1\.0\.0\.<\/sub>$/);
  const checked = versionComment({
    bump: requireLevel(releaseBump({ from: "v0.39.0", base: "0.39.0", changes: [change("fix: rename a field", "", 9)] }), "major", "0.39.0"),
    number: 9,
    packages: ["@photon-hq/adapter"],
    repository: REPOSITORY,
    head,
  });
  assert.match(checked, /\*\*0\.40\.0\*\*, a minor release after/);
  assert.match(checked, /> \[!WARNING\]\n> The level check requires a major release, more than the pull request titles ask for/);
  assert.match(checked, /The repository's level check can only raise it\.<\/sub>$/);
  const stable = releaseBump({ from: "v0.39.0", base: "0.39.0", changes: [change("feat!: stable", "Release-As: 1.0.0", 9)] });
  assert.equal(stable.version, "1.0.0");
  assert.equal(
    bumpNotes(stable, REPOSITORY)[2],
    "A major release after [`v0.39.0`](https://github.com/photon-hq/adapter/releases/tag/v0.39.0). The changes since, with the release each asks for:"
  );
  const leaving = versionComment({ bump: stable, number: 9, packages: ["@photon-hq/adapter"], repository: REPOSITORY, head });
  assert.match(leaving, /^Merging publishes `@photon-hq\/adapter` \*\*1\.0\.0\*\*, a major release after \[`v0\.39\.0`\]\([^)]+\)\.$/m);
});

test("a release only the level check asks for is described without a list of changes", () => {
  const head = "c".repeat(40);
  const comment = (bump) => versionComment({ bump, number: 9, packages: ["@photon-hq/adapter"], repository: REPOSITORY, head });
  const patch = requireLevel(releaseBump({ from: "v1.4.2", base: "1.4.2", changes: [] }), "patch", "1.4.2");
  assert.deepEqual(bumpNotes(patch, REPOSITORY), [
    "### Version `1.4.3`",
    "",
    "A patch release after [`v1.4.2`](https://github.com/photon-hq/adapter/releases/tag/v1.4.2).",
    "",
    "> [!WARNING]",
    "> The level check requires a patch release, more than the pull request titles ask for",
  ]);
  const body = comment(patch);
  assert.match(body, /^This pull request changes nothing that counts toward the version\. Merging it still publishes `@photon-hq\/adapter` \*\*1\.4\.3\*\*, a patch release after \[`v1\.4\.2`\]\([^)]+\)\.$/m);
  assert.doesNotMatch(body, /earlier/);
  assert.match(body, /> The level check requires a patch release, more than the pull request titles ask for/);
  const minor = requireLevel(releaseBump({ from: "v0.39.0", base: "0.39.0", changes: [] }), "major", "0.39.0");
  assert.equal(
    bumpNotes(minor, REPOSITORY)[2],
    "A minor release after [`v0.39.0`](https://github.com/photon-hq/adapter/releases/tag/v0.39.0): below 1.0.0, a major change raises the minor version."
  );
  assert.match(comment(minor), /\*\*0\.40\.0\*\*, a minor release after \[`v0\.39\.0`\]\([^)]+\): below 1\.0\.0, a major change raises the minor version\.$/m);
});

test("a package's source is the newest commit that touches the build's paths", () => {
  const directory = join(root, "repository");
  mkdirSync(directory);
  const git = (...args) => execFileSync("git", ["-C", directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
  const commit = (path, message) => {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), `${message}\n`);
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const feature = commit("pkg/index.js", "feat: start");
  const service = commit("service/main.js", "fix: the service");
  assert.equal(sourceCommit({ head: service, paths: ["pkg"], directory }), feature);
  assert.equal(sourceCommit({ head: service, paths: ["pkg", "service"], directory }), service);
  assert.equal(sourceCommit({ head: service, directory }), service);
  assert.throws(() => sourceCommit({ head: service, paths: ["missing"], directory }), /No commit at or before/);
  assert.throws(() => sourceCommit({ head: "main", directory }), /An exact source commit is required/);
});

test("a pull request is told what merging it publishes", async (t) => {
  const HEAD = "c".repeat(40);
  const comment = (bump, number = 8, packages = ["@photon-hq/adapter"]) =>
    versionComment({ bump, number, packages, repository: REPOSITORY, head: HEAD });
  const ours = { number: 8, title: "feat: add retry", level: "minor" };
  const earlier = { number: 7, title: "fix: order", level: "patch" };
  await t.test("its own change", () => {
    const body = comment({ version: "1.2.0", from: "v1.1.0", level: "minor", total: 1, changes: [ours], warnings: [] });
    assert.match(body, /^Merging publishes `@photon-hq\/adapter` \*\*1\.2\.0\*\*, a minor release after \[`v1\.1\.0`\]\(https:\/\/github\.com\/photon-hq\/adapter\/releases\/tag\/v1\.1\.0\)\.$/m);
    assert.doesNotMatch(body, /earlier/);
    assert.match(body, /Computed for cccccccccccc\./);
  });
  await t.test("with earlier unreleased changes, every package and a warning", () => {
    const body = comment(
      { version: "1.2.0", from: "v1.1.0", level: "minor", total: 2, changes: [earlier, ours], warnings: ['#8 "add retry" is not a Conventional Commit; it counts as a patch'] },
      8,
      ["@photon-hq/adapter-core", "@photon-hq/adapter"]
    );
    assert.match(body, /^Merging publishes `@photon-hq\/adapter-core`, `@photon-hq\/adapter` \*\*1\.2\.0\*\*/);
    assert.match(body, /It also releases 1 earlier change merged since then\./);
    assert.match(body, /> \[!WARNING\]\n> #8 "add retry" is not a Conventional Commit; it counts as a patch/);
  });
  await t.test("a first release", () => {
    assert.match(comment({ version: "0.1.0", from: null, level: "minor", total: 1, changes: [ours], warnings: [] }), /\*\*0\.1\.0\*\*, the first release of this line\./);
  });
  await t.test("a pull request outside the paths, with earlier changes unreleased", () => {
    const body = comment({ version: "1.1.1", from: "v1.1.0", level: "patch", total: 1, changes: [earlier], warnings: [] });
    assert.match(body, /^This pull request changes nothing that counts toward the version\. Merging it still publishes `@photon-hq\/adapter` \*\*1\.1\.1\*\*: 1 earlier change merged since \[`v1\.1\.0`\]/);
  });
  await t.test("nothing to publish", () => {
    assert.equal(comment({ version: "1.1.0", from: "v1.1.0", level: "none", total: 0, changes: [], warnings: [] }), null);
  });
});
