import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import semver from "semver";
import { parse as parseToml } from "smol-toml";

export const GITHUB_PACKAGES = "https://npm.pkg.github.com";
export const NPMJS = "https://registry.npmjs.org";
const SCOPED_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const UNSCOPED_NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/;
const SCOPE = /^@[a-z0-9][a-z0-9._-]*\/$/;
export const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SUFFIX = /^-staging\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const SHA = /^[a-f0-9]{40}$/;
const CRATE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PRODUCTION_TAG_PREFIX = /^(?:[a-z0-9][a-z0-9._-]*-)?v$/;
export const MANIFEST = "release-manifest.json";
export const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies"];
const LEVELS = ["none", "patch", "minor", "major"];

export const sha256 = (buffer) =>
  createHash("sha256").update(buffer).digest("hex");
export const integrity = (buffer) =>
  `sha512-${createHash("sha512").update(buffer).digest("base64")}`;
const fileName = (name, version) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
/** A selection lists `@scope/` prefixes and exact package names. */
export const matchesPackage = (name, selection) =>
  typeof name === "string" && selection.some((entry) => (entry.endsWith("/") ? name.startsWith(entry) : name === entry));
const missingSelectedPackage = (selection, packages) =>
  selection.find((name) => !name.endsWith("/") && !packages.has(name));
const crateFile = (name, version) => `${name}-${version}.crate`;
const sorted = (values) => JSON.stringify([...values].sort());

export function exec(command, args, env = process.env) {
  return execFileSync(command, args, {
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export const notFound = (error, pattern = /HTTP 404/) =>
  pattern.test(String(error?.stderr ?? ""));

/**
 * A registry's reader of package metadata. npmjs is public: it is read without
 * credentials, and with `write=true`, as npm reads before a write, so its CDN
 * cannot answer with a packument or a 404 cached minutes ago.
 */
export function registryMetadata(registryUrl = GITHUB_PACKAGES, token = process.env.NODE_AUTH_TOKEN) {
  const npmjs = registryUrl === NPMJS;
  return async (name) => {
    if (!npmjs && !token) throw new Error("NODE_AUTH_TOKEN is required to read GitHub Packages");
    const response = await fetch(`${registryUrl}/${encodeURIComponent(name)}${npmjs ? "?write=true" : ""}`, {
      headers: npmjs ? { accept: "application/json" } : { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return { versions: {}, "dist-tags": {} };
    if (!response.ok)
      throw new Error(`${name}: registry returned HTTP ${response.status}`);
    const body = await response.json();
    for (const field of ["versions", "dist-tags"])
      if (!body?.[field] || typeof body[field] !== "object" || Array.isArray(body[field]))
        throw new Error(`${name}: invalid registry metadata (${field})`);
    return { versions: body.versions, "dist-tags": body["dist-tags"] };
  };
}

/** A registry's reader of a released tarball, checked against the integrity the registry records for it. */
export function registryTarball(registryUrl = GITHUB_PACKAGES, token = process.env.NODE_AUTH_TOKEN) {
  const npmjs = registryUrl === NPMJS;
  return async ({ tarball, integrity: expected }) => {
    if (!npmjs && !token) throw new Error("NODE_AUTH_TOKEN is required to read GitHub Packages");
    const response = await fetch(tarball, { headers: npmjs ? {} : { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`${tarball}: registry returned HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (integrity(buffer) !== expected) throw new Error(`${tarball} does not match the integrity its registry records`);
    return buffer;
  };
}

export function cached(registry) {
  const entries = new Map();
  return (name) => {
    if (!entries.has(name)) entries.set(name, registry(name));
    return entries.get(name);
  };
}

export function readTarballManifest(path) {
  return JSON.parse(
    execFileSync("tar", ["-xOzf", path, "package/package.json"], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  );
}

/** The records of a PAX extended header, each `<length> <key>=<value>\n`. */
function paxRecords(body) {
  const records = {};
  for (let at = 0; at < body.length && body[at] !== 0; ) {
    const space = body.indexOf(0x20, at);
    const length = Number(body.subarray(at, space).toString("latin1"));
    if (space < 0 || !Number.isSafeInteger(length) || at + length > body.length || body[at + length - 1] !== 0x0a)
      throw new Error("The archive has an invalid extended header");
    const record = body.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals < 1) throw new Error("The archive has an invalid extended header");
    records[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return records;
}

/**
 * The entries of an uncompressed tar archive with GNU long names and PAX
 * extended headers, per entry and global, applied: each entry's name and type,
 * where its header starts and where the next entry starts, its contents, and
 * whether an extended header set its size.
 */
function* tarEntries(archive) {
  let longName;
  let extended = {};
  const global = {};
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) return;
    const field = (start, length) =>
      header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
    const type = String.fromCharCode(header[156]);
    const metadata = ["L", "K", "x", "g"].includes(type);
    const attributes = metadata ? {} : Object.fromEntries(Object.entries({ ...global, ...extended }).filter(([, value]) => value !== ""));
    const sized = "size" in attributes;
    const size = sized ? Number(attributes.size) : Number.parseInt(field(124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("The archive has an entry of invalid size");
    const body = archive.subarray(offset + 512, offset + 512 + size);
    const next = offset + 512 + Math.ceil(size / 512) * 512;
    if (metadata) {
      if (type === "L") longName = body.toString("utf8").replace(/\0.*$/s, "");
      if (type === "x") Object.assign(extended, paxRecords(body));
      if (type === "g") Object.assign(global, paxRecords(body));
    } else {
      const prefix = header.subarray(257, 263).toString("latin1") === "ustar\0" ? field(345, 155) : "";
      const name = attributes.path ?? longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
      yield { name, type, offset, next, header, body, sized };
      longName = undefined;
      extended = {};
    }
    offset = next;
  }
}

const isRegular = (type) => type === "0" || type === "\0";

/** The regular files of a gzipped tar archive, such as a `.crate`, by path. */
export const readArchive = (path) => archiveFiles(readFileSync(path), path);

// A package's scripts: JavaScript and TypeScript sources, but not declarations,
// which TypeScript names `.d.ts`, `.d.mts`, `.d.cts`, or `.d.<extension>.ts`
// for another file type.
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION = /\.d\.(?:[cm]?ts|[^/]+\.ts)$/;

/** The scripts a packed `.tgz` holds, each path with its source text. */
export const packedScripts = (path) =>
  [...readArchive(path)].filter(([name]) => SCRIPT.test(name) && !DECLARATION.test(name)).map(([name, body]) => [name, body.toString("utf8")]);

function archiveFiles(gzipped, label) {
  return new Map([...regularFiles(gzipped, label)].map(({ name, body }) => [name, body]));
}

/** The regular files of a gzipped tar archive, each with its mode. */
function* regularFiles(gzipped, label) {
  const names = new Set();
  for (const { name, type, header, body } of tarEntries(gunzipSync(gzipped))) {
    if (type === "5") continue;
    if (!isRegular(type)) throw new Error(`${label}: ${name} is not a regular file`);
    if (names.has(name)) throw new Error(`${label} holds ${name} more than once`);
    names.add(name);
    const mode = Number.parseInt(header.subarray(100, 108).toString("latin1").replace(/\0.*$/s, "").trim() || "0", 8);
    yield { name, body, mode };
  }
}

/**
 * A gzipped tar archive with one regular file's contents replaced. Every other
 * byte of the archive is kept, so the same archive and contents always give
 * the same result.
 */
export function replaceInArchive(gzipped, path, contents) {
  const archive = gunzipSync(gzipped);
  const matches = [...tarEntries(archive)].filter(({ name }) => name === path);
  if (!matches.length) throw new Error(`The archive has no ${path}`);
  if (matches.length > 1) throw new Error(`The archive holds ${path} more than once`);
  const [{ type, offset, next, header, sized }] = matches;
  if (!isRegular(type)) throw new Error(`${path} is not a regular file`);
  if (sized) throw new Error(`${path} has its size in an extended header, which is not supported`);
  return gzipSync(Buffer.concat([archive.subarray(0, offset), sizedHeader(header, contents.length), padded(contents), archive.subarray(next)]));
}

/**
 * Adds a file to a packed package, or replaces the one there. A new entry
 * takes its mode, owner and time from package/package.json, so packing
 * twice still gives the same bytes.
 */
export function writeInArchive(gzipped, path, contents) {
  const archive = gunzipSync(gzipped);
  const entries = [...tarEntries(archive)];
  if (entries.some(({ name }) => name === path)) return replaceInArchive(gzipped, path, contents);
  if (Buffer.byteLength(path) > 100) throw new Error(`${path} is too long to add`);
  const template = entries.find(({ name }) => name === "package/package.json");
  if (!template) throw new Error("The archive has no package/package.json");
  const header = Buffer.from(template.header);
  header.fill(0, 0, 100);
  header.write(path, 0, 100, "utf8");
  if (header.subarray(257, 263).toString("latin1") === "ustar\0") header.fill(0, 345, 500);
  header.write("0", 156, 1, "latin1");
  const end = entries.at(-1).next;
  return gzipSync(Buffer.concat([archive.subarray(0, end), sizedHeader(header, contents.length), padded(contents), Buffer.alloc(1024)]));
}

/** A tar header for `size` bytes of contents, its checksum recomputed. */
function sizedHeader(header, size) {
  const sized = Buffer.from(header);
  sized.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
  sized.fill(" ", 148, 156);
  const checksum = sized.reduce((sum, byte) => sum + byte, 0);
  sized.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "latin1");
  return sized;
}

function padded(contents) {
  const blocks = Buffer.alloc(Math.ceil(contents.length / 512) * 512);
  contents.copy(blocks);
  return blocks;
}

/** The owner/name of a GitHub repository URL, lowercased, or undefined for anything else. */
function githubRepository(url) {
  const match = /^(?:git\+)?(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|github:)?([^/\s:]+)\/([^/#?\s:]+?)(?:\.git)?\/?(?:#.*)?$/i.exec(url ?? "");
  return match && `${match[1]}/${match[2]}`.toLowerCase();
}

/**
 * The packages of a build that releases no new version whose packed bytes
 * already are their release, whatever it recorded about its source: they are
 * left as packed, so promote still finds them released.
 */
export async function releasedAsPacked({ bump, directory, lookup }) {
  const kept = new Set();
  if (!bump.from || bump.level !== "none") return kept;
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".tgz"))) {
    const path = join(directory, file);
    const { name, version } = readTarballManifest(path);
    const released = (await lookup(name)).versions[version];
    if (released?.dist?.integrity === integrity(await readFile(path))) kept.add(name);
  }
  return kept;
}

/**
 * The usage lists of a build that releases no new version, for each package
 * whose version is already released: the list it was released with, or null
 * when it was released without one. Stamped with these, the build still packs
 * the bytes of its release, whatever the analysis says today.
 */
export async function releasedUsage({ bump, directory, lookup, download }) {
  const lists = new Map();
  if (!bump.from || bump.level !== "none") return lists;
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".tgz")).sort()) {
    const { name, version } = readTarballManifest(join(directory, file));
    const released = (await lookup(name)).versions[version];
    if (!released?.dist?.tarball) continue;
    const list = archiveFiles(await download(released.dist), released.dist.tarball).get(`package/${USAGE_PATH}`);
    lists.set(name, list ? JSON.parse(list) : null);
  }
  return lists;
}

const USAGE_PATH = "dist/proto-usage.json";

/**
 * A packed package's files as a consumer installs them, less what every build
 * records anew: the version, the source commit (`gitHead`), and the version its
 * usage list names and the analyzer that made it. In `versionFiles`, paths
 * inside the package that name its version, such as the module an SDK sends
 * in its User-Agent, the version reads as a placeholder wherever it stands
 * alone, with no digit, letter, dot, plus or hyphen beside it. Every other
 * file is compared as it is, so a dependency pin that happens to match the
 * versions still counts. Of a file's mode only whether it is executable
 * counts, as in Git: runners pack with different umasks and owners.
 */
function installedFiles(gzipped, label, versionFiles = []) {
  const files = new Map(
    [...regularFiles(gzipped, label)].map(({ name, body, mode }) => [name, { contents: body, executable: (mode & 0o111) !== 0 }])
  );
  const manifest = files.get("package/package.json");
  const { version } = manifest ? JSON.parse(manifest.contents.toString("utf8")) : {};
  const without = (path, fields) => {
    const file = files.get(path);
    if (!file) return;
    const parsed = JSON.parse(file.contents.toString("utf8"));
    for (const field of fields) delete parsed[field];
    file.contents = Buffer.from(JSON.stringify(parsed));
  };
  without("package/package.json", ["version", "gitHead"]);
  without(`package/${USAGE_PATH}`, ["package", "tool"]);
  if (typeof version === "string" && version !== "") {
    const own = new RegExp(`(?<![0-9A-Za-z.+-])${version.replace(/[.+]/g, "\\$&")}(?![0-9A-Za-z.+-])`, "g");
    for (const path of versionFiles) {
      const file = files.get(`package/${path}`);
      if (!file || path === "package.json") continue;
      // Latin-1 maps every byte to one character, so any file round-trips.
      file.contents = Buffer.from(file.contents.toString("latin1").replace(own, "\0version\0"), "latin1");
    }
  }
  return files;
}

/** Whether two packed packages hold the same files, apart from their version (also in `versionFiles`) and source commit. */
export function samePackage(packed, released, { versionFiles = [] } = {}) {
  const left = installedFiles(packed, "the packed package", versionFiles);
  const right = installedFiles(released, "the released package", versionFiles);
  return left.size === right.size && [...left].every(([path, { contents, executable }]) => {
    const other = right.get(path);
    return other?.executable === executable && other.contents.equals(contents);
  });
}

/**
 * Whether every package packed in `directory` holds the same files as its
 * release at `version` (see samePackage). When all do, each is replaced by
 * the released package itself, so the build keeps that release; a package
 * with no release at `version`, or one whose files changed, leaves every
 * package as packed. So does a release whose promotion stopped before it
 * moved `latest`: its tag may name another commit, so this build could never
 * finish it.
 */
export async function keepRelease({ directory, version, lookup, download, versionFiles = [] }) {
  const releases = [];
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".tgz")).sort()) {
    const path = join(directory, file);
    const { name } = readTarballManifest(path);
    const metadata = await lookup(name);
    const released = metadata.versions[version];
    const latest = metadata["dist-tags"]?.latest;
    if (!released?.dist?.tarball || !semver.valid(latest) || semver.lt(latest, version)) return false;
    const contents = await download(released.dist);
    if (!samePackage(await readFile(path), contents, { versionFiles })) return false;
    releases.push({ path, contents });
  }
  if (!releases.length) return false;
  for (const { path, contents } of releases) await writeFile(path, contents);
  return true;
}

/**
 * Record in every packed `.tgz` of `directory` the repository it is built from
 * and its source commit, as npm records them: `repository` and `gitHead`. A
 * `directory` the package declares for this repository is kept; a repository
 * that names another source is replaced, with a warning. With `source` false
 * (packages for npmjs) neither is written. Packages
 * named in `kept` are left as packed. With `usage` (name → usage list, or null
 * for none), each package also gets its list of other services' APIs at
 * dist/proto-usage.json, where a consumer's compat check reads it; a package
 * the map does not name is published without one, with a warning.
 */
export async function stampSource({ directory, gitHead, repository, kept = new Set(), usage, source = true, log = () => {} }) {
  if (source && !SHA.test(gitHead)) throw new Error("An exact source commit is required");
  const url = `git+https://github.com/${repository}.git`;
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".tgz")).sort()) {
    const path = join(directory, file);
    const manifest = readTarballManifest(path);
    if (kept.has(manifest.name)) continue;
    let packed = await readFile(path);
    if (source) {
      const declared = typeof manifest.repository === "string" ? { url: manifest.repository } : manifest.repository;
      const ours = githubRepository(declared?.url) === repository.toLowerCase();
      if (declared && !ours)
        log(`::warning::${manifest.name} declares repository ${declared.url ?? JSON.stringify(declared)}, but it is built from ${repository}; ${url} is recorded`);
      manifest.repository = { type: "git", url, ...(ours && declared.directory && { directory: declared.directory }) };
      manifest.gitHead = gitHead;
      packed = replaceInArchive(packed, "package/package.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    }
    if (usage && !usage.has(manifest.name))
      log(`::warning::${manifest.name} is published without its usage list (${USAGE_PATH}): no TypeScript project of the checkout is this package; a consumer's compat check reports it as unknown`);
    const uses = usage?.get(manifest.name);
    if (uses) {
      const list = Buffer.from(`${JSON.stringify({ ...uses, package: `${manifest.name}@${manifest.version}` })}\n`);
      packed = writeInArchive(packed, `package/${USAGE_PATH}`, list);
    }
    await writeFile(path, packed);
  }
}

/**
 * What a `.crate` says about itself: the normalized manifest's name and
 * version, the commit `cargo package` recorded, and a digest of every file but
 * that record, so an unchanged crate from another commit compares equal.
 */
export function readCrate(path) {
  const files = readArchive(path);
  const roots = new Set([...files.keys()].map((name) => name.split("/")[0]));
  if (roots.size !== 1) throw new Error(`${path} is not a crate`);
  const [root] = roots;
  const text = (name) => files.get(`${root}/${name}`)?.toString("utf8");
  const manifest = parseToml(text("Cargo.toml") ?? "");
  const vcs = JSON.parse(text(".cargo_vcs_info.json") ?? "{}");
  const digest = createHash("sha256");
  for (const name of [...files.keys()].sort())
    if (name !== `${root}/.cargo_vcs_info.json`) digest.update(`${name}\0${sha256(files.get(name))}\n`);
  return {
    root,
    name: manifest.package?.name,
    version: manifest.package?.version,
    sourceSha: vcs.git?.sha1,
    dirty: vcs.git?.dirty === true,
    path: vcs.path_in_vcs,
    original: text("Cargo.toml.orig") ?? "",
    digest: digest.digest("hex"),
  };
}

/** Why a crate cannot describe this build, if it cannot. */
function crateProblem(crate, sourceSha) {
  if (typeof crate.name !== "string" || !CRATE_NAME.test(crate.name)) return `invalid crate name ${crate.name}`;
  if (!STABLE.test(crate.version ?? "")) return `${crate.name} ${crate.version}: a production candidate must be X.Y.Z`;
  if (crate.root !== `${crate.name}-${crate.version}`) return `${crate.name} is packaged under ${crate.root}`;
  if (crate.sourceSha !== sourceSha || crate.dirty)
    return `${crate.name} was packaged from ${crate.sourceSha ?? "an unknown commit"}${crate.dirty ? " with uncommitted changes" : ""}, not ${sourceSha}`;
}

/** Why a bump cannot name a build's version, if it cannot. */
export function bumpProblem(bump) {
  if (!STABLE.test(bump?.version ?? "")) return `version ${bump?.version}`;
  if (bump.from !== null && typeof bump.from !== "string") return `from ${bump.from}`;
  if (!LEVELS.includes(bump.level)) return `level ${bump.level}`;
  if (!Number.isInteger(bump.total) || !Array.isArray(bump.changes) || !Array.isArray(bump.warnings)) return "changes";
  if (bump.required !== undefined && !LEVELS.includes(bump.required)) return `required level ${bump.required}`;
  if (bump.unchanged !== undefined && (bump.unchanged !== true || !bump.from || bump.level !== "none")) return "unchanged";
}

export function dependencyTarget(name, spec) {
  if (!spec.startsWith("npm:")) return [name, spec];
  const alias = spec.slice(4);
  const separator = alias.indexOf("@", 1);
  const target = separator === -1 ? alias : alias.slice(0, separator);
  if (!SCOPED_NAME.test(target) && !UNSCOPED_NAME.test(target))
    throw new Error(`${name}: invalid npm alias ${spec}`);
  return [target, separator === -1 ? "*" : alias.slice(separator + 1) || "*"];
}

function dependencyDepths(manifests, resolveAliases) {
  const depths = new Map();
  const visit = (name, path) => {
    if (depths.has(name)) return depths.get(name);
    if (path.includes(name))
      throw new Error(`Packages depend on each other: ${[...path, name].join(" -> ")}`);
    let depth = 0;
    const manifest = manifests.get(name);
    for (const field of [...DEPENDENCY_FIELDS, "peerDependencies"]) {
      const dependencies = manifest[field];
      if (dependencies === undefined) continue;
      if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies))
        throw new Error(`${name}: invalid ${field}`);
      for (const dependency of Object.keys(dependencies).sort()) {
        if (typeof dependencies[dependency] !== "string")
          throw new Error(`${name}: invalid ${field} spec for ${dependency}`);
        const target = resolveAliases ? dependencyTarget(dependency, dependencies[dependency])[0] : dependency;
        if (manifests.has(target) && (resolveAliases || target !== name))
          depth = Math.max(depth, visit(target, [...path, name]) + 1);
      }
    }
    depths.set(name, depth);
    return depth;
  };
  for (const name of [...manifests.keys()].sort()) visit(name, []);
  return depths;
}

/** Keep the deterministic order recorded by release manifest formats 1–3. */
export function publishOrder(manifests) {
  return [...dependencyDepths(manifests, false).keys()];
}

function publishLayers(manifests) {
  const layers = [];
  for (const [name, depth] of dependencyDepths(manifests, true))
    (layers[depth] ??= []).push(name);
  return layers;
}

export function logLayers(channel, layers, log) {
  for (const [i, layer] of layers.entries()) log(`${channel} layer ${i + 1}: ${layer.join(", ")}`);
}

/**
 * A repository whose `vX.Y.Z` tags already name something else, such as the
 * releases of a service, gives its packages a production tag prefix of their
 * own: `<name>-v`. GitHub Packages holds the owner's scope; a public package
 * on npmjs names its own scope, or only itself when unscoped, unless the
 * package selection lists the build's exact names and scopes.
 */
export function releaseNames({ repository, packageInput = "", packageSelection = "", tagPrefix = "", productionTagPrefix = "", registryUrl = GITHUB_PACKAGES }) {
  const [owner, repo] = repository.split("/");
  if (productionTagPrefix && !PRODUCTION_TAG_PREFIX.test(productionTagPrefix))
    throw new Error(`Invalid production tag prefix ${productionTagPrefix}: use v or <name>-v`);
  if (![GITHUB_PACKAGES, NPMJS].includes(registryUrl))
    throw new Error(`Unsupported registry ${registryUrl}: use ${GITHUB_PACKAGES} or ${NPMJS}`);
  const isUnscoped = (name) => typeof name === "string" && UNSCOPED_NAME.test(name) && !["node_modules", "favicon.ico"].includes(name);
  const unscoped = isUnscoped(packageInput);
  if (registryUrl === NPMJS && !SCOPED_NAME.test(packageInput) && !unscoped)
    throw new Error("A package on npmjs is named by the package input, @scope/name or name");
  const listed = packageSelection.split(/\s+/).filter(Boolean);
  if (listed.length && (registryUrl !== NPMJS || listed.some((entry) => !SCOPE.test(entry) && !SCOPED_NAME.test(entry) && !isUnscoped(entry))))
    throw new Error("The package selection lists the @scope/ prefixes and names of a build on npmjs");
  if (listed.length && !matchesPackage(packageInput, listed))
    throw new Error(`The package selection must include the package input ${packageInput}`);
  return {
    registryUrl,
    selection: listed.length ? listed : [registryUrl === NPMJS ? (unscoped ? packageInput : `${packageInput.split("/")[0]}/`) : `@${owner}/`],
    primary: packageInput || `@${owner}/${repo}`,
    tagPrefix: tagPrefix || `${repo}-staging-`,
    productionTagPrefix: productionTagPrefix || "v",
  };
}

/**
 * The package names a build job reported, as a list: that job ran the
 * caller's code, so every name must be a package of this release, and the
 * primary package must be one of them.
 */
export function reportedPackages(list, names) {
  const packages = [...new Set(list.split(/\s+/).filter(Boolean))];
  const foreign = packages.find((name) => !(SCOPED_NAME.test(name) || UNSCOPED_NAME.test(name)) || !matchesPackage(name, names.selection));
  if (foreign !== undefined) throw new Error(`${foreign} is not a package of this release`);
  if (!packages.includes(names.primary)) throw new Error(`The build reported no ${names.primary}`);
  return packages;
}

async function readPacked(directory, selection) {
  const files = (await readdir(directory)).filter((file) => file.endsWith(".tgz")).sort();
  if (!files.length)
    throw new Error(`The pack command wrote no .tgz file to ${directory}`);
  const packed = new Map();
  for (const file of files) {
    const path = join(directory, file);
    const manifest = readTarballManifest(path);
    if (!matchesPackage(manifest.name, selection))
      throw new Error(`${file}: ${manifest.name} is not in the release selection ${selection.join(" ")}`);
    if (packed.has(manifest.name))
      throw new Error(`${manifest.name} was packed more than once`);
    packed.set(manifest.name, { path, manifest });
  }
  return packed;
}

async function readCrates(directory, expected, sourceSha) {
  const files = expected.length
    ? (await readdir(directory)).filter((file) => file.endsWith(".crate")).sort()
    : [];
  const packaged = new Map();
  for (const file of files) {
    const path = join(directory, file);
    const crate = readCrate(path);
    const problem = crateProblem(crate, sourceSha);
    if (problem) throw new Error(`${file}: ${problem}`);
    if (packaged.has(crate.name)) throw new Error(`${crate.name} was packaged more than once`);
    packaged.set(crate.name, { path, version: crate.version });
  }
  if (sorted(packaged.keys()) !== sorted(expected))
    throw new Error(`The packaged crates (${[...packaged.keys()].join(", ") || "none"}) are not the crates input (${expected.join(", ")})`);
  return packaged;
}

/**
 * Validate the packs of one source commit, and the crates packaged from it,
 * and lay them out with a manifest that promotion can verify: the stable
 * candidates, every package at the version `bump` computed.
 */
export async function collect({
  productionDirectory,
  crateDirectory,
  crates = [],
  suffix,
  bump,
  sourceSha,
  repository,
  packageInput,
  packageSelection,
  tagPrefix,
  productionTagPrefix,
  registryUrl,
  output,
  runUrl,
  log = () => {},
}) {
  if (!SUFFIX.test(suffix)) throw new Error(`Invalid staging suffix: ${suffix}`);
  if (!SHA.test(sourceSha)) throw new Error("An exact source commit is required");
  const problem = bumpProblem(bump);
  if (problem) throw new Error(`Invalid release version: ${problem}`);
  const names = releaseNames({ repository, packageInput, packageSelection, tagPrefix, productionTagPrefix, registryUrl });
  // Cargo pins an internal crate by the vX.Y.Z tag of its release.
  if (crates.length && names.productionTagPrefix !== "v")
    throw new Error("Crates are released under vX.Y.Z tags; a build with crates cannot use another production tag prefix");
  const production = await readPacked(productionDirectory, names.selection);
  const packaged = await readCrates(crateDirectory, crates, sourceSha);
  const packed = [...production.keys()].sort();
  if (!production.has(names.primary))
    throw new Error(
      `${names.primary} was not packed; set the package input to the package that names the release`
    );
  const missing = missingSelectedPackage(names.selection, production);
  if (missing) throw new Error(`${missing} was not packed; every exact package selection must be present`);
  const filenames = new Set();
  for (const name of packed) {
    const candidate = production.get(name).manifest.version;
    if (!STABLE.test(candidate))
      throw new Error(`${name}@${candidate}: a production candidate must be X.Y.Z`);
    if (candidate !== bump.version)
      throw new Error(`${name}@${candidate}: every package of the build is packed at its release version ${bump.version}, RELEASE_VERSION`);
    const file = fileName(name, candidate);
    if (filenames.has(file))
      throw new Error(`${file}: multiple packages map to the same release filename`);
    filenames.add(file);
  }
  const productionManifests = new Map(packed.map((name) => [name, production.get(name).manifest]));
  logLayers("production", publishLayers(productionManifests), log);
  await mkdir(output, { recursive: true });
  const entry = async ({ path, manifest }) => {
    const file = fileName(manifest.name, manifest.version);
    await copyFile(path, join(output, file));
    const buffer = await readFile(path);
    return {
      version: manifest.version,
      file,
      sha256: sha256(buffer),
      integrity: integrity(buffer),
    };
  };
  const packages = [];
  for (const name of publishOrder(productionManifests))
    packages.push({
      name,
      production: await entry(production.get(name)),
    });
  const crateEntries = [];
  for (const [name, { path, version }] of [...packaged].sort(([left], [right]) => left.localeCompare(right))) {
    const file = crateFile(name, version);
    await copyFile(path, join(output, file));
    crateEntries.push({ name, version, file, sha256: sha256(await readFile(path)) });
  }
  const primary = packages.find(({ name }) => name === names.primary);
  const manifest = {
    formatVersion: 3,
    repository,
    sourceSha,
    runUrl,
    suffix,
    package: names.primary,
    registry: names.registryUrl,
    selection: names.selection,
    stagingTag: `${names.tagPrefix}${primary.production.version}${suffix}`,
    productionTag: `${names.productionTagPrefix}${primary.production.version}`,
    packages,
    crates: crateEntries,
    bump,
  };
  await writeFile(join(output, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * The build's staging version, `X.Y.Z-staging.<run>.<attempt>`: it names the
 * build's prerelease, and promote finds the build by it.
 */
export function stagingVersion(manifest) {
  const primary = manifest.packages.find(({ name }) => name === manifest.package);
  return `${primary.production.version}${manifest.suffix}`;
}

/**
 * Format 1 predates crates; it is read as a build without any. Format 3 records
 * the bump that computed the build's version; earlier builds took theirs from
 * package.json.
 */
export async function readManifest(directory) {
  const manifest = JSON.parse(await readFile(join(directory, MANIFEST), "utf8"));
  if (manifest.formatVersion === 1) manifest.crates = [];
  if (![1, 2, 3].includes(manifest.formatVersion) || !Array.isArray(manifest.packages) || !Array.isArray(manifest.crates))
    throw new Error("Unsupported release manifest");
  return manifest;
}

async function verifyFiles(directory, manifest) {
  const files = [
    ...manifest.packages.map((pkg) => pkg.production),
    ...manifest.crates,
  ];
  for (const { file, sha256: expected, integrity: expectedIntegrity } of files) {
    const buffer = await readFile(join(directory, file));
    if (sha256(buffer) !== expected || (file.endsWith(".tgz") && integrity(buffer) !== expectedIntegrity))
      throw new Error(`${file} does not match the release manifest`);
  }
}

/**
 * Rebuild a manifest's claims from the files it lists and the caller's own
 * coordinates. The build job ran repository code, so a job that writes trusts
 * nothing in the manifest until it matches.
 */
export async function verifyManifest(
  directory,
  manifest,
  { repository, sourceSha, runId, packageInput, packageSelection, tagPrefix, productionTagPrefix, registryUrl, crates, bump }
) {
  const names = releaseNames({ repository, packageInput, packageSelection, tagPrefix, productionTagPrefix, registryUrl });
  const fail = (reason) => {
    throw new Error(`The release manifest does not describe this build: ${reason}`);
  };
  if (manifest.repository !== repository) fail(`repository ${manifest.repository}`);
  if (!SHA.test(manifest.sourceSha) || (sourceSha && manifest.sourceSha !== sourceSha))
    fail(`source ${manifest.sourceSha}`);
  if (!SUFFIX.test(manifest.suffix) || (runId && !manifest.suffix.startsWith(`-staging.${runId}.`)))
    fail(`suffix ${manifest.suffix}`);
  if (manifest.package !== names.primary) fail(`package ${manifest.package}`);
  if ((manifest.registry ?? GITHUB_PACKAGES) !== names.registryUrl) fail(`registry ${manifest.registry ?? GITHUB_PACKAGES}`);
  const selection = manifest.selection ?? releaseNames({ repository, packageInput, registryUrl }).selection;
  if (!Array.isArray(selection) || sorted(new Set(selection)) !== sorted(new Set(names.selection)))
    fail("package selection differs from the staged policy");
  if (manifest.formatVersion === 3 && bumpProblem(manifest.bump)) fail(`bump ${bumpProblem(manifest.bump)}`);
  if (bump && JSON.stringify(manifest.bump) !== JSON.stringify(bump)) fail("bump, which is not the version this run computed");
  const seen = new Set();
  for (const pkg of manifest.packages) {
    if (!matchesPackage(pkg.name, names.selection) || seen.has(pkg.name))
      fail(`package ${pkg.name}`);
    seen.add(pkg.name);
    if (
      !pkg.production ||
      !STABLE.test(pkg.production.version) ||
      (manifest.bump && pkg.production.version !== manifest.bump.version)
    )
      fail(`${pkg.name} versions`);
    if (pkg.production.file !== fileName(pkg.name, pkg.production.version))
      fail(`${pkg.name} production file ${pkg.production.file ?? "(none)"}`);
  }
  const missing = missingSelectedPackage(names.selection, seen);
  if (missing) fail(`selected package ${missing} is missing`);
  const crateNames = new Set();
  for (const crate of manifest.crates) {
    if (!CRATE_NAME.test(crate.name ?? "") || crateNames.has(crate.name)) fail(`crate ${crate.name}`);
    crateNames.add(crate.name);
    if (!STABLE.test(crate.version ?? "")) fail(`${crate.name} version`);
    if (crate.file !== crateFile(crate.name, crate.version)) fail(`file ${crate.file}`);
  }
  if (crates && sorted(crateNames) !== sorted(crates)) fail(`crates ${[...crateNames].join(", ") || "none"}`);
  await verifyFiles(directory, manifest);
  for (const crate of manifest.crates) {
    const contents = readCrate(join(directory, crate.file));
    const problem = crateProblem(contents, manifest.sourceSha);
    if (problem) fail(problem);
    if (contents.name !== crate.name || contents.version !== crate.version)
      fail(`${crate.file} holds ${contents.name} ${contents.version}`);
  }
  const packed = new Map();
  for (const pkg of manifest.packages) {
    const { file, version } = pkg.production;
    const contents = readTarballManifest(join(directory, file));
    if (contents.name !== pkg.name || contents.version !== version)
      fail(`${file} holds ${contents.name}@${contents.version}`);
    packed.set(pkg.name, contents);
  }
  if (JSON.stringify(publishOrder(packed)) !== JSON.stringify(manifest.packages.map(({ name }) => name)))
    fail("publish order");
  const layers = publishLayers(packed);
  const primary = manifest.packages.find(({ name }) => name === names.primary);
  if (!primary) fail(`${names.primary} is missing`);
  if (
    manifest.stagingTag !== `${names.tagPrefix}${stagingVersion(manifest)}` ||
    manifest.productionTag !== `${names.productionTagPrefix}${primary.production.version}`
  )
    fail("release tags");
  if (manifest.crates.length && names.productionTagPrefix !== "v") fail("crates under a production tag prefix");
  return layers;
}
