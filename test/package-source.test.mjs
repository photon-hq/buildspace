import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  integrity,
  keepRelease,
  packedScripts,
  pullRequestMoved,
  readArchive,
  readTarballManifest,
  releasedAsPacked,
  releasedUsage,
  releaseNames,
  replaceInArchive,
  reportedPackages,
  requireReviewers,
  samePackage,
  stampSource,
  upsertComment,
  writeInArchive,
} from "../.github/package-release/package-release.mjs";

const REPOSITORY = "photon-hq/adapter";
const HEAD = "b".repeat(40);
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "package-source-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A packed package as npm lays it out, with fixed times so packing twice gives the same bytes. */
function pack(directory, manifest, { format = "gnu", extra = {}, modes = {} } = {}) {
  const source = mkdtempSync(join(root, "source-"));
  const files = { "package/package.json": JSON.stringify(manifest), "package/index.js": "export {};\n", ...extra };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(source, path, ".."), { recursive: true });
    writeFileSync(join(source, path), contents);
    chmodSync(join(source, path), modes[path] ?? 0o644);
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

test("stamping adds the usage list of a package that has one, and tar still reads the pack", async (t) => {
  const list = { format: 1, tool: "proto-usage/1", package: "@photon-hq/adapter@0.0.0", entries: [], nodes: {} };
  for (const format of ["gnu", "posix"])
    await t.test(format, async () => {
      const directory = mkdtempSync(join(root, "pack-"));
      const file = pack(directory, { name: "@photon-hq/adapter", version: "1.2.0" }, { format });
      const other = pack(directory, { name: "@photon-hq/other", version: "1.0.0" }, { format });
      const before = readArchive(other);
      await stampSource({ directory, gitHead: HEAD, repository: REPOSITORY, usage: new Map([["@photon-hq/adapter", list]]) });
      const files = readArchive(file);
      assert.deepEqual(JSON.parse(files.get("package/dist/proto-usage.json")), { ...list, package: "@photon-hq/adapter@1.2.0" });
      assert.deepEqual(execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split("\n").filter((name) => name && !name.endsWith("/")).sort(),
        ["package/dist/proto-usage.json", "package/index.js", "package/package.json"]);
      assert.equal(execFileSync("tar", ["-xzOf", file, "package/dist/proto-usage.json"], { encoding: "utf8" }), files.get("package/dist/proto-usage.json").toString());
      assert.deepEqual([...readArchive(other).keys()], [...before.keys()]);
    });
});

test("a package with no usage list is published without one, with a warning, and npmjs packages get only the list", async () => {
  const list = { format: 1, tool: "proto-usage/1", package: "@photon-hq/adapter@0.0.0", entries: [], nodes: {} };
  const directory = join(root, "pack");
  const adapter = pack(directory, { name: "@photon-hq/adapter", version: "1.2.0" });
  const script = pack(directory, { name: "@photon-hq/script", version: "1.0.0" });
  const released = pack(directory, { name: "@photon-hq/released", version: "1.0.0" });
  const logs = [];
  const usage = new Map([["@photon-hq/adapter", list], ["@photon-hq/released", null]]);
  await stampSource({ directory, gitHead: HEAD, repository: REPOSITORY, usage, source: false, log: (line) => logs.push(line) });
  assert.deepEqual(readArchive(adapter).get("package/package.json").toString(), JSON.stringify({ name: "@photon-hq/adapter", version: "1.2.0" }));
  assert.deepEqual(JSON.parse(readArchive(adapter).get("package/dist/proto-usage.json")), { ...list, package: "@photon-hq/adapter@1.2.0" });
  assert.equal(readArchive(script).has("package/dist/proto-usage.json"), false);
  assert.equal(readArchive(released).has("package/dist/proto-usage.json"), false);
  assert.deepEqual(logs.map((line) => line.split(" ")[0]), ["::warning::@photon-hq/script"]);
});

test("a build that releases no new version keeps the usage list each package was released with", async () => {
  const directory = join(root, "pack");
  const listed = pack(directory, { name: "@photon-hq/listed", version: "1.1.0" }, { extra: { "package/dist/proto-usage.json": `{"format":1,"entries":["old"]}\n` } });
  pack(directory, { name: "@photon-hq/unlisted", version: "1.1.0" });
  pack(directory, { name: "@photon-hq/new", version: "2.0.0" });
  const tarballs = { listed: readFileSync(listed), unlisted: readFileSync(join(directory, "photon-hq-unlisted-1.1.0.tgz")) };
  const dist = (name) => ({ tarball: `https://registry.test/${name}.tgz`, integrity: integrity(tarballs[name]) });
  const registry = {
    "@photon-hq/listed": { versions: { "1.1.0": { dist: dist("listed") } } },
    "@photon-hq/unlisted": { versions: { "1.1.0": { dist: dist("unlisted") } } },
    "@photon-hq/new": { versions: {} },
  };
  const lookup = async (name) => registry[name];
  const download = async ({ tarball }) => tarballs[tarball.match(/\/(\w+)\.tgz$/)[1]];
  const unchanged = { version: "1.1.0", from: "v1.1.0", level: "none", total: 0, changes: [], warnings: [] };
  assert.deepEqual(Object.fromEntries(await releasedUsage({ bump: unchanged, directory, lookup, download })), {
    "@photon-hq/listed": { format: 1, entries: ["old"] },
    "@photon-hq/unlisted": null,
  });
  assert.equal((await releasedUsage({ bump: { ...unchanged, level: "patch" }, directory, lookup, download })).size, 0);
});

test("a package's scripts are its JavaScript and TypeScript sources, without declarations as TypeScript names them", () => {
  const scripts = [
    "dist/index.js", "dist/client.mjs", "dist/server.cjs", "dist/view.jsx", "src/index.ts", "src/view.tsx",
    // Only `.ts` takes another file type's declarations; TypeScript runs these.
    "dist/client.d.impl.mts", "dist/worker.d.test.cts",
  ];
  const declarations = ["dist/index.d.ts", "dist/index.d.mts", "dist/index.d.cts", "dist/page.d.html.ts", "dist/page.d.a.b.ts"];
  const extra = Object.fromEntries([...scripts, ...declarations, "README.md", "dist/index.js.map"].map((path) => [`package/${path}`, "export {};\n"]));
  const file = pack(join(root, "scripts"), { name: "@photon-hq/adapter-api", version: "1.0.0" }, { extra });
  assert.deepEqual(packedScripts(file).map(([name]) => name).sort(), ["package/index.js", ...scripts.map((path) => `package/${path}`)].sort());
});

test("a package holds the same files as its release whatever version, source commit, usage list version and analyzer each records", () => {
  const usage = (version, entries = ["photon.Api/Get"], tool = "proto-usage/1 typescript@6.0.3") =>
    ({ "package/dist/proto-usage.json": JSON.stringify({ format: 1, tool, package: `@photon-hq/adapter-api@${version}`, entries }) });
  const manifest = (version, extra = {}) => ({ name: "@photon-hq/adapter-api", version, repository: { type: "git", url: "git+https://github.com/photon-hq/adapter.git" }, ...extra });
  const released = readFileSync(pack(join(root, "released"), manifest("1.1.0", { gitHead: "c".repeat(40) }), { extra: usage("1.1.0") }));
  const same = readFileSync(pack(join(root, "same"), manifest("1.2.0", { gitHead: HEAD }), { extra: usage("1.2.0") }));
  assert.equal(samePackage(same, released), true);
  // A newer TypeScript in the analyzer that found the same uses is not a change.
  const analyzer = readFileSync(pack(join(root, "analyzer"), manifest("1.2.0", { gitHead: HEAD }), { extra: usage("1.2.0", undefined, "proto-usage/1 typescript@6.1.0") }));
  assert.equal(samePackage(analyzer, released), true);
  // An SDK that names its own version, in its User-Agent say, holds the same files.
  const named = (version, text) => ({ ...usage(version), "package/dist/version.js": `export const VERSION = "${text}";\nexport const userAgent = "adapter-api/${text}";\n` });
  const namedRelease = (text) => readFileSync(pack(join(root, `named-release-${text}`), manifest("1.1.0", { gitHead: "c".repeat(40) }), { extra: named("1.1.0", text) }));
  const namedBuild = (text) => readFileSync(pack(join(root, `named-build-${text}`), manifest("1.2.0", { gitHead: HEAD }), { extra: named("1.2.0", text) }));
  const versionFiles = ["dist/version.js"];
  assert.equal(samePackage(namedBuild("1.2.0"), namedRelease("1.1.0"), { versionFiles }), true);
  // Only in the files the caller names: elsewhere, such as a dependency pin
  // that happens to match the versions, the version is contents like any other.
  assert.equal(samePackage(namedBuild("1.2.0"), namedRelease("1.1.0")), false);
  assert.equal(samePackage(namedBuild("1.2.0"), namedRelease("1.1.0"), { versionFiles: ["dist/other.js"] }), false);
  // Only the version standing alone: the release's version left in a build is
  // a change, and so is a longer version that holds it.
  assert.equal(samePackage(namedBuild("1.1.0"), namedRelease("1.1.0"), { versionFiles }), false);
  assert.equal(samePackage(namedBuild("11.2.0"), namedRelease("11.1.0"), { versionFiles }), false);
  const changed = [
    pack(join(root, "types"), manifest("1.2.0", { gitHead: HEAD }), { extra: { ...usage("1.2.0"), "package/index.js": "export const field = 1;\n" } }),
    pack(join(root, "dependency"), manifest("1.2.0", { gitHead: HEAD, dependencies: { zod: "4.4.3" } }), { extra: usage("1.2.0") }),
    pack(join(root, "usage"), manifest("1.2.0", { gitHead: HEAD }), { extra: usage("1.2.0", ["photon.Api/List"]) }),
    pack(join(root, "added"), manifest("1.2.0", { gitHead: HEAD }), { extra: { ...usage("1.2.0"), "package/README.md": "# API\n" } }),
    pack(join(root, "removed"), manifest("1.2.0", { gitHead: HEAD })),
    // Made executable: a consumer runs it, so the release changed.
    pack(join(root, "executable"), manifest("1.2.0", { gitHead: HEAD }), { extra: usage("1.2.0"), modes: { "package/index.js": 0o755 } }),
  ];
  for (const file of changed) assert.equal(samePackage(readFileSync(file), released), false, file);
  // Another umask is not a change.
  const umask = pack(join(root, "umask"), manifest("1.2.0", { gitHead: HEAD }), { extra: usage("1.2.0"), modes: { "package/index.js": 0o664 } });
  assert.equal(samePackage(readFileSync(umask), released), true);
});

test("a build keeps the latest release only when every package holds its files", async () => {
  const directory = join(root, "pack");
  const manifest = (name, version) => ({ name, version, gitHead: version === "1.1.0" ? "c".repeat(40) : HEAD });
  const released = {
    "@photon-hq/adapter-api": readFileSync(pack(join(root, "released"), manifest("@photon-hq/adapter-api", "1.1.0"))),
    "@photon-hq/adapter-query-api": readFileSync(pack(join(root, "released"), manifest("@photon-hq/adapter-query-api", "1.1.0"))),
  };
  const registry = (names, latest = "1.1.0") => Object.fromEntries(names.map((name) => [
    name,
    { versions: { "1.1.0": { dist: { tarball: `https://registry.test/${encodeURIComponent(name)}`, integrity: integrity(released[name]) } } }, "dist-tags": { latest } },
  ]));
  const download = async ({ tarball }) => released[decodeURIComponent(tarball.slice("https://registry.test/".length))];
  const build = (extra = {}) => {
    rmSync(directory, { recursive: true, force: true });
    pack(directory, manifest("@photon-hq/adapter-api", "1.2.0"));
    return pack(directory, manifest("@photon-hq/adapter-query-api", "1.2.0"), { extra });
  };

  build();
  const lookup = async (name) => registry(Object.keys(released))[name];
  assert.equal(await keepRelease({ directory, version: "1.1.0", lookup, download }), true);
  assert.deepEqual(readFileSync(join(directory, "photon-hq-adapter-api-1.2.0.tgz")), released["@photon-hq/adapter-api"]);
  assert.deepEqual(readFileSync(join(directory, "photon-hq-adapter-query-api-1.2.0.tgz")), released["@photon-hq/adapter-query-api"]);

  // One changed package releases them all, as packed.
  const query = build({ "package/index.js": "export const field = 1;\n" });
  const packed = readFileSync(query);
  assert.equal(await keepRelease({ directory, version: "1.1.0", lookup, download }), false);
  assert.deepEqual(readFileSync(query), packed);
  assert.equal(readTarballManifest(join(directory, "photon-hq-adapter-api-1.2.0.tgz")).version, "1.2.0");

  // A package with no release at that version is new.
  build();
  const partial = async (name) => registry(["@photon-hq/adapter-api"])[name] ?? { versions: {}, "dist-tags": {} };
  assert.equal(await keepRelease({ directory, version: "1.1.0", lookup: partial, download }), false);
  assert.equal(readTarballManifest(join(directory, "photon-hq-adapter-api-1.2.0.tgz")).version, "1.2.0");

  // A release whose promotion stopped before it moved `latest` is not kept:
  // its tag may name another commit, so this build could never finish it.
  build();
  const unfinished = async (name) => ({ ...registry(Object.keys(released))[name], ...(name === "@photon-hq/adapter-query-api" && { "dist-tags": { latest: "1.0.0" } }) });
  assert.equal(await keepRelease({ directory, version: "1.1.0", lookup: unfinished, download }), false);
  assert.equal(readTarballManifest(join(directory, "photon-hq-adapter-api-1.2.0.tgz")).version, "1.2.0");
  const untagged = async (name) => ({ ...registry(Object.keys(released))[name], "dist-tags": {} });
  assert.equal(await keepRelease({ directory, version: "1.1.0", lookup: untagged, download }), false);
});

test("writing a file the pack already holds replaces it", () => {
  const file = pack(join(root, "pack"), { name: "@photon-hq/adapter", version: "1.2.0" }, { extra: { "package/dist/proto-usage.json": "{}" } });
  const written = writeInArchive(readFileSync(file), "package/dist/proto-usage.json", Buffer.from("[]"));
  writeFileSync(file, written);
  assert.equal(readArchive(file).get("package/dist/proto-usage.json").toString(), "[]");
  assert.equal(readArchive(file).size, 3);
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

test("a build that releases no new version leaves a package as packed when its files are the release", async () => {
  const directory = join(root, "pack");
  const adapter = pack(directory, { name: "@photon-hq/adapter", version: "1.1.0" });
  pack(directory, { name: "@photon-hq/adapter-core", version: "1.1.0" });
  const registry = {
    // Released as packed; npm recorded the commit it was published from in the registry alone.
    "@photon-hq/adapter": { versions: { "1.1.0": { gitHead: HEAD, dist: { integrity: integrity(readFileSync(adapter)) } } } },
    // Released stamped: its packed files are not the release until they are stamped.
    "@photon-hq/adapter-core": { versions: { "1.1.0": { gitHead: HEAD, dist: { integrity: "sha512-stamped" } } } },
  };
  const lookup = async (name) => registry[name];
  const unchanged = { version: "1.1.0", from: "v1.1.0", level: "none", total: 0, changes: [], warnings: [] };
  const kept = await releasedAsPacked({ bump: unchanged, directory, lookup });
  assert.deepEqual([...kept], ["@photon-hq/adapter"]);
  assert.deepEqual([...(await releasedAsPacked({ bump: { ...unchanged, version: "1.1.1", level: "patch" }, directory, lookup }))], []);
  assert.deepEqual([...(await releasedAsPacked({ bump: { ...unchanged, from: null }, directory, lookup: () => assert.fail("no lookup") }))], []);

  const before = readFileSync(adapter);
  await stampSource({ directory, gitHead: HEAD, repository: REPOSITORY, kept });
  assert.deepEqual(readFileSync(adapter), before);
  assert.equal(readTarballManifest(join(directory, "photon-hq-adapter-core-1.1.0.tgz")).gitHead, HEAD);
});

test("an archive's file is replaced under ustar, GNU and PAX names", () => {
  const long = `package/${"nested/".repeat(20)}package.json`;
  // No ustar prefix can split it, so the PAX format names it in an extended header.
  const unsplittable = `package/${"a".repeat(120)}.json`;
  for (const format of ["ustar", "gnu", "posix"]) {
    const extra = { [long]: "{}", ...(format === "posix" && { [unsplittable]: "{}" }) };
    const file = pack(join(root, format), { name: "@photon-hq/adapter", version: "1.2.0" }, { format, extra });
    for (const path of Object.keys(extra)) {
      const contents = Buffer.from("x".repeat(700));
      const replaced = join(root, `${format}.tgz`);
      writeFileSync(replaced, replaceInArchive(readFileSync(file), path, contents));
      const files = readArchive(replaced);
      assert.deepEqual(files.get(path), contents, `${format} ${path}`);
      assert.deepEqual(files.get("package/package.json"), readArchive(file).get("package/package.json"), format);
      assert.equal(execFileSync("tar", ["-xOzf", replaced, path], { encoding: "utf8" }), contents.toString(), `${format} ${path}`);
    }
  }
  assert.throws(() => replaceInArchive(readFileSync(join(root, "gnu", "photon-hq-adapter-1.2.0.tgz")), "package/missing.json", Buffer.from("{}")), /The archive has no package\/missing\.json/);
});

/** A tar entry as ustar lays it out: its header block, then its body padded to whole blocks. */
function entry(name, body, type = "0") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "latin1");
  for (const [offset, value] of [[100, "0000644"], [108, "0000000"], [116, "0000000"], [124, body.length.toString(8).padStart(11, "0")], [136, "00000000000"]])
    header.write(`${value}\0`, offset, "latin1");
  header.write(type, 156, "latin1");
  header.write("ustar\u000000", 257, "latin1");
  header.fill(" ", 148, 156);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** A PAX extended header's records, each prefixed with its own length. */
function pax(records) {
  return Buffer.from(Object.entries(records).map(([key, value]) => {
    const record = ` ${key}=${value}\n`;
    let length = record.length + 1;
    while (`${length}${record}`.length !== length) length += 1;
    return `${length}${record}`;
  }).join(""));
}

const tgz = (...entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

test("an archive that holds the file twice, or sizes it in an extended header, is not changed", () => {
  const manifest = Buffer.from('{"name":"adapter"}');
  const twice = tgz(entry("package/package.json", manifest), entry("package/package.json", Buffer.from("{}")));
  writeFileSync(join(root, "twice.tgz"), twice);
  assert.throws(() => replaceInArchive(twice, "package/package.json", Buffer.from("{}")), /The archive holds package\/package\.json more than once/);
  assert.throws(() => readArchive(join(root, "twice.tgz")), /holds package\/package\.json more than once/);

  for (const header of [entry("PaxHeaders/package.json", pax({ size: manifest.length }), "x"), entry("pax_global_header", pax({ size: manifest.length }), "g")]) {
    const sized = tgz(header, entry("package/package.json", manifest));
    writeFileSync(join(root, "sized.tgz"), sized);
    assert.deepEqual(readArchive(join(root, "sized.tgz")).get("package/package.json"), manifest);
    assert.throws(() => replaceInArchive(sized, "package/package.json", Buffer.from("{}")), /has its size in an extended header/);
  }

  const renamed = tgz(entry("PaxHeaders/file", pax({ path: "package/renamed.json" }), "x"), entry("package/file", manifest));
  writeFileSync(join(root, "renamed.tgz"), replaceInArchive(renamed, "package/renamed.json", Buffer.from("{}")));
  assert.deepEqual([...readArchive(join(root, "renamed.tgz"))], [["package/renamed.json", Buffer.from("{}")]]);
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
  const bot = { type: "Bot" };
  // A person quoting the comment keeps its marker; only the bot's own comment is the one to keep.
  const quoted = { id: 3, user: { type: "User" }, body: `> ${marker}\n> Merging publishes 1.1.1` };
  const create = comments([{ id: 1, user: bot, body: "unrelated" }, quoted]);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: "Merging publishes 1.2.0", run: create.run }), "created");
  assert.deepEqual(create.calls.at(-1), ["api", "--method", "POST", "repos/photon-hq/adapter/issues/8/comments", "-f", `body=${marker}\nMerging publishes 1.2.0`]);

  const existing = [{ id: 1, user: bot, body: "unrelated" }, quoted, { id: 2, user: bot, body: `${marker}\nMerging publishes 1.1.1` }];
  const update = comments(existing);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: "Merging publishes 1.2.0", run: update.run }), "updated");
  assert.deepEqual(update.calls.at(-1).slice(0, 4), ["api", "--method", "PATCH", "repos/photon-hq/adapter/issues/comments/2"]);

  const same = comments(existing);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: "Merging publishes 1.1.1", run: same.run }), "unchanged");
  assert.equal(same.calls.length, 1);

  const remove = comments(existing);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: null, run: remove.run }), "deleted");
  assert.deepEqual(remove.calls.at(-1), ["api", "--method", "DELETE", "repos/photon-hq/adapter/issues/comments/2"]);
  assert.equal(upsertComment({ repository: REPOSITORY, number: 8, key, body: null, run: comments([quoted]).run }), "absent");

  assert.throws(() => upsertComment({ repository: REPOSITORY, number: 8, key: "a-->b", body: "x", run: comments().run }), /comment key/);
});

test("a run comments while its pull request still asks for the same release on the same commit", () => {
  const pull = { number: 8, title: "feat: add a field", body: null, head: { sha: HEAD } };
  const moved = (current, started = pull) => pullRequestMoved({ repository: REPOSITORY, pull: started, run: (command, args) => {
    assert.deepEqual([command, ...args], ["gh", "api", "repos/photon-hq/adapter/pulls/8"]);
    return JSON.stringify({ ...started, body: "", ...current });
  } });
  assert.equal(moved({}), false);
  assert.equal(moved({ body: "Summary\n\n<!-- codesmith:footer -->\n<!-- walkthrough_start -->" }), false);
  assert.equal(moved({ title: "feat(api): add a field", body: "- [x] checked" }), false);
  assert.equal(moved({ head: { sha: "c".repeat(40) } }), true);
  assert.equal(moved({ title: "fix: add a field" }), true);
  assert.equal(moved({ body: "BREAKING CHANGE: removed" }), true);
  assert.equal(moved({ body: "Release-As: 2.0.0" }), true);
  assert.equal(moved({ title: "Add a field" }), true);
  assert.equal(moved({ title: "Add fields" }, { ...pull, title: "Add a field" }), true);
});

test("the packages a build job reports are this release's", () => {
  const names = releaseNames({ repository: REPOSITORY });
  assert.deepEqual(reportedPackages("@photon-hq/adapter @photon-hq/adapter-core @photon-hq/adapter", names), ["@photon-hq/adapter", "@photon-hq/adapter-core"]);
  assert.throws(() => reportedPackages("@photon-hq/adapter @other/adapter", names), /@other\/adapter is not a package of this release/);
  assert.throws(() => reportedPackages("@photon-hq/adapter [x](https://example.com)", names), /is not a package of this release/);
  assert.throws(() => reportedPackages("@photon-hq/adapter-core", names), /The build reported no @photon-hq\/adapter/);
  assert.throws(() => reportedPackages("", names), /The build reported no @photon-hq\/adapter/);
});

test("a reviewed merge to main is the approval, as a trusted dispatch is", () => {
  const unprotected = () => JSON.stringify({ protection_rules: [] });
  assert.throws(() => requireReviewers({ repository: REPOSITORY, environment: "production", run: unprotected }), /must exist and require a reviewer/);
  const untouched = () => assert.fail("no environment lookup");
  requireReviewers({ repository: REPOSITORY, environment: "production", merged: true, run: untouched });
  requireReviewers({ repository: REPOSITORY, environment: "production", approvedBy: "release-controller[bot]", run: untouched });
});
