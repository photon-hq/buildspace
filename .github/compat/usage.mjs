// Usage lists for the compat checks (ENG-5853): a repository commit's
// checkout, its dependencies installed without running any of their
// scripts, and the proto-usage analysis (ENG-5852) run in a child process.
//
// A wrapper package released before it shipped dist/proto-usage.json leaves
// a manifest-missing gap. When the package recorded its source commit, its
// list is analyzed from that commit and put where the release would have put
// it, and the consumer is analyzed again.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { authedGit } from "./manifest.mjs";
import { TOOL_VERSION } from "./proto-usage/report.mjs";

const exec = promisify(execFile);
const TOOL = fileURLToPath(new URL("./proto-usage/proto-usage.mjs", import.meta.url));
export const USAGE_KIND = `proto-usage@${TOOL_VERSION}`;
export const MANIFESTS_KIND = `proto-manifests@${TOOL_VERSION}`;
const BIG = 512 * 1024 * 1024;

/** owner/name from a package.json repository URL, or undefined. */
export function repositoryName(url) {
  return /github\.com[/:]([^/]+\/[^/#]+?)(?:\.git)?(?:#.*)?$/.exec(url ?? "")?.[1];
}

/**
 * A user npmrc holding only registry credentials, so a checkout's own .npmrc
 * decides where packages come from and the tokens never sit in the environment.
 */
export async function writeNpmrc(dir, { packagesToken = process.env.PACKAGES_READ_TOKEN, bufToken = process.env.BUF_TOKEN } = {}) {
  const path = join(dir, "compat.npmrc");
  const lines = [];
  if (packagesToken) lines.push(`//npm.pkg.github.com/:_authToken=${packagesToken}`);
  if (bufToken) lines.push(`//buf.build/gen/npm/v1/:_authToken=${bufToken}`);
  await writeFile(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  return path;
}

/** Install a checkout's dependencies from its lockfile; no lifecycle script and no pnpmfile runs. */
export async function install(dir, npmrc) {
  if (!existsSync(join(dir, "package.json"))) return;
  const env = { ...process.env, CI: "true", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", npm_config_userconfig: npmrc };
  for (const key of ["PACKAGES_READ_TOKEN", "BUF_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "NODE_AUTH_TOKEN"]) delete env[key];
  const run = (command, args) => exec(command, args, { cwd: dir, env, maxBuffer: BIG, timeout: 10 * 60_000 });
  // Corepack picks the pnpm the checkout's packageManager names; COMPAT_PNPM replaces it where there is none.
  const pnpm = process.env.COMPAT_PNPM ? [process.env.COMPAT_PNPM] : ["corepack", "pnpm"];
  if (existsSync(join(dir, "pnpm-lock.yaml")))
    return run(pnpm[0], [...pnpm.slice(1), "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--config.confirmModulesPurge=false"]);
  if (existsSync(join(dir, "package-lock.json"))) return run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"]);
  throw new Error("no lockfile (pnpm-lock.yaml, package-lock.json or bun.lock)");
}

/** The proto-usage tool on a checkout, in its own process: `repo` (usage list) or `manifests`. */
async function tool(command, dir) {
  const { stdout } = await exec(process.execPath, ["--max-old-space-size=6144", TOOL, command, dir], { maxBuffer: BIG, timeout: 15 * 60_000 });
  return JSON.parse(stdout);
}

/** Where `name@version` is installed under a checkout: pnpm's store, and npm's or bun's tree. */
export function installedDirs(root, name, version) {
  const dirs = [];
  const matches = (dir) => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      return pkg.name === name && pkg.version === version;
    } catch {
      return false;
    }
  };
  const store = join(root, "node_modules", ".pnpm");
  const flat = name.replace("/", "+");
  if (existsSync(store))
    for (const entry of readdirSync(store))
      if (entry === `${flat}@${version}` || entry.startsWith(`${flat}@${version}_`)) dirs.push(join(store, entry, "node_modules", name));
  const walk = (dir, depth) => {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(candidate) && matches(candidate)) dirs.push(candidate);
    if (depth === 0 || !existsSync(join(dir, "node_modules"))) return;
    for (const entry of readdirSync(join(dir, "node_modules"), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@")) for (const scoped of readdirSync(join(dir, "node_modules", entry.name))) walk(join(dir, "node_modules", entry.name, scoped), depth - 1);
      else walk(join(dir, "node_modules", entry.name), depth - 1);
    }
  };
  walk(root, 2);
  return [...new Set(dirs.filter(matches))];
}

/**
 * The usage list of an installed checkout. `manifestsOf(repository, sha)`
 * gives a wrapper's package lists by name, from its source commit, for the
 * wrappers released without one.
 */
export async function analyze(dir, { manifestsOf, log = () => {} } = {}) {
  // Not a TypeScript repository: whatever it calls, the analysis cannot see.
  if (!existsSync(join(dir, "package.json"))) {
    return { format: 1, tool: TOOL_VERSION, uses: { rpcs: [], messages: [], fields: [], enums: [], restate: [] }, provides: { rpcs: [], restate: [] }, bindings: [], gaps: [{ gap: "not-typescript", sites: [] }] };
  }
  let usage = await tool("repo", dir);
  let filled = 0;
  for (const gap of usage.gaps.filter((entry) => entry.gap === "manifest-missing" && entry.source)) {
    const at = gap.package.lastIndexOf("@");
    const [name, version] = [gap.package.slice(0, at), gap.package.slice(at + 1)];
    const repository = repositoryName(gap.source.repository);
    if (!repository || !manifestsOf) continue;
    let manifest;
    try {
      manifest = (await manifestsOf(repository, gap.source.gitHead))[name];
    } catch (error) {
      log(`${gap.package}: cannot analyze ${repository}@${gap.source.gitHead}: ${error.message.split("\n")[0]}`);
      continue;
    }
    if (!manifest) continue;
    for (const target of installedDirs(dir, name, version)) {
      await mkdir(join(target, "dist"), { recursive: true });
      await writeFile(join(target, "dist", "proto-usage.json"), JSON.stringify({ ...manifest, package: gap.package }));
      filled++;
    }
  }
  if (filled) usage = await tool("repo", dir);
  return usage;
}

/** A shallow checkout of `repository@sha` in a new directory. */
export async function fetchCommit(repository, sha, { token = process.env.GH_TOKEN, parent = process.env.RUNNER_TEMP ?? tmpdir() } = {}) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a commit sha: ${sha}`);
  const dir = await mkdtemp(join(parent, "usage-"));
  const git = authedGit(token);
  await git(dir, "init", "-q");
  await git(dir, "fetch", "-q", "--depth", "1", `https://github.com/${repository}`, sha);
  await git(dir, "checkout", "-q", "FETCH_HEAD");
  return dir;
}

/** Check out, install and run `fn` on a commit; the checkout is removed afterwards. */
async function withCommit(repository, sha, fn) {
  const dir = await fetchCommit(repository, sha);
  try {
    await install(dir, await writeNpmrc(dir));
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A wrapper repository's package lists by package name, cached by commit. */
export const manifestsOf = (cached) => (repository, sha) =>
  cached(MANIFESTS_KIND, { repository, sha }, () => withCommit(repository, sha, (dir) => tool("manifests", dir)));

/**
 * The usage list of a commit some environment runs, through the check's
 * cache (ENG-5019's ctx.cached: memory, then S3, then computed). One at a
 * time: an analysis can take gigabytes.
 */
let queue = Promise.resolve();
export function usageOf(ctx, repository, sha) {
  return ctx.cached(USAGE_KIND, { repository, sha }, () => {
    const run = queue.then(() => withCommit(repository, sha, (dir) => analyze(dir, { manifestsOf: manifestsOf(ctx.cached), log: console.log })));
    queue = run.catch(() => {});
    return run;
  });
}

// The `usage` job: the candidate's checkout, installed and analyzed, written to `out`.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, dir, out] = process.argv.slice(2);
  if (command !== "checkout" || !dir || !out) {
    console.error("Usage: usage.mjs checkout <checkout> <out.json>");
    process.exit(2);
  }
  const memory = new Map();
  const cached = (kind, { repository, sha }, compute) => {
    const key = `${kind}/${repository}/${sha}`;
    if (!memory.has(key)) memory.set(key, compute());
    return memory.get(key);
  };
  await install(dir, await writeNpmrc(process.env.RUNNER_TEMP ?? tmpdir()));
  const usage = await analyze(dir, { manifestsOf: manifestsOf(cached), log: (line) => console.log(`::warning::${line}`) });
  await writeFile(out, `${JSON.stringify(usage)}\n`);
  console.log(`RPCs: ${usage.uses.rpcs.length}, bindings: ${usage.bindings.length}, gaps: ${usage.gaps.length}`);
}
