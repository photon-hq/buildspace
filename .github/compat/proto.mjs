// Proto modules and their symbols, shared by the provider readiness check
// (ENG-5026) and the proto compatibility check (ENG-5020): which repository
// publishes a buf module, what the module declares at a commit (built with
// `buf build`), and which entries of a usage list (ENG-5852) it lacks.
import { execFile } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { promisify } from "node:util";
import { parseYaml } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { mapLimit } from "./manifest.mjs";

const exec = promisify(execFile);
export const SYMBOLS_KIND = "proto-symbols@1";

/**
 * The buf module and BSR commit of an SDK as a usage list names it:
 * "@buf/photon-hq_catalog.bufbuild_es@2.10.1-20251119095225-0a0a1f2b3c4d.1"
 * is { module: "buf.build/photon-hq/catalog", commit: "0a0a1f2b3c4d" }.
 * Code generated inside the repository ("local:...") has no module.
 */
export function moduleOf(sdk) {
  const match = /^@buf\/photon-hq_([a-z0-9-]+)\.[^@]+@(.+)$/.exec(sdk ?? "");
  if (!match) return undefined;
  return { module: `buf.build/photon-hq/${match[1]}`, version: match[2], commit: /-([0-9a-f]{12})(?:\.\d+)?$/.exec(match[2])?.[1] };
}

/**
 * The named photon-hq modules a buf.yaml at `path` declares: [{ name, workspace, dir }], paths relative to the repository.
 * A module path that is absolute or leaves the workspace throws: a pull request controls the file.
 */
export function parseBufYaml(text, path) {
  const workspace = normalize(dirname(path));
  const config = parseYaml(text) ?? {};
  const modules = config.version === "v2" ? config.modules ?? [] : [{ path: ".", name: config.name }];
  // Every module, named or not: `buf breaking` builds them all.
  const dirs = modules.map((module) => insideWorkspace(module?.path, path));
  return modules
    .map((module, i) => ({ name: module?.name, workspace, dir: normalize(join(workspace, dirs[i])) }))
    .filter((module) => /^buf\.build\/photon-hq\/[a-z0-9-]+$/.test(module.name ?? ""));
}

/** A path a buf.yaml at `where` names, normalized; one that is absolute or leaves the workspace throws. */
export function insideWorkspace(path = ".", where = "buf.yaml") {
  const relative = normalize(String(path));
  if (isAbsolute(relative) || relative === ".." || relative.startsWith("../")) throw new Error(`${where}: path ${path} leaves the workspace`);
  return relative;
}

/** The first line of what a failed command or call says. */
export const errorLine = (error) => String(error?.stderr || error?.message || error).trim().split("\n")[0];

export const isBufYaml = (path) => /(^|\/)buf\.yaml$/.test(path) && !path.split("/").includes("node_modules");

/** The modules a repository commit declares, read through the GitHub API. */
export async function modulesAt(ctx, repository, sha) {
  const paths = (await ctx.listFiles(repository, sha)).filter(isBufYaml);
  const found = await Promise.all(paths.map(async (path) => parseBufYaml((await ctx.readFile(repository, sha, path)) ?? "", path)));
  return found.flat();
}

/**
 * Who publishes `module` in `environment`: { repository, apps } from the
 * repositories deployed there (each read at its declared commit), or
 * { unknown: reason } when none or several declare it. Read once per run.
 */
const scans = new WeakMap();
export async function providers(ctx, environment, module) {
  if (!scans.has(ctx)) scans.set(ctx, new Map());
  const memo = scans.get(ctx);
  if (!memo.has(environment)) {
    memo.set(environment, (async () => {
      // Apps of one repository may declare different commits: each is read, and the repository declares what any of them does.
      const byRepository = new Map();
      for (const [app, deployment] of Object.entries(ctx.deployments[environment] ?? {})) {
        if (!byRepository.has(deployment.repository)) byRepository.set(deployment.repository, { refs: new Set(), apps: [] });
        byRepository.get(deployment.repository).refs.add(deployment.ref);
        byRepository.get(deployment.repository).apps.push(app);
      }
      const reads = [...byRepository].flatMap(([repository, { refs }]) => [...refs].map((ref) => ({ repository, ref })));
      const found = await mapLimit(reads, 8, ({ repository, ref }) => modulesAt(ctx, repository, ref).catch(() => undefined));
      return [...byRepository].map(([repository, { apps }]) => {
        const mine = found.filter((_, i) => reads[i].repository === repository);
        return { repository, apps: apps.sort(), modules: mine.flatMap((list) => list ?? []), unreadable: mine.includes(undefined) };
      });
    })());
  }
  const scan = await memo.get(environment);
  const owners = scan.filter((entry) => entry.modules.some((found) => found.name === module));
  const unreadable = scan.filter((entry) => entry.unreadable).map((entry) => entry.repository);
  // An unreadable repository or commit may declare it too, so one owner is unique only when every one was read.
  if (owners.length === 1 && !unreadable.length) return { repository: owners[0].repository, apps: owners[0].apps };
  if (owners.length === 1) return { unknown: `declared by ${owners[0].repository}; unreadable: ${unreadable.join(", ")}` };
  if (owners.length > 1) return { unknown: `declared by ${owners.map((entry) => entry.repository).join(", ")}` };
  // A module no service publishes (shared types only) has no provider to be ready.
  return unreadable.length ? { unknown: `no readable deployed repository declares it; unreadable: ${unreadable.join(", ")}` } : { none: true };
}

/**
 * The symbols of a buf image (JSON, from `buf build -o -#format=json`):
 * { rpcs: { "/pkg.Service/Method": file }, messages: { "pkg.Message": { file, fields: { name: number } } },
 *   enums: { "pkg.Enum": { file, values: { NAME: number } } } }. Plain objects, so they can be cached as JSON.
 */
export function symbolsOf(image) {
  const out = { rpcs: {}, messages: {}, enums: {} };
  const addEnum = (prefix, file, entry) => {
    out.enums[`${prefix}${entry.name}`] = { file, values: Object.fromEntries((entry.value ?? []).map((value) => [value.name, value.number ?? 0])) };
  };
  const addMessage = (prefix, file, message) => {
    const name = `${prefix}${message.name}`;
    out.messages[name] = { file, fields: Object.fromEntries((message.field ?? []).map((field) => [field.name, field.number])) };
    for (const nested of message.nestedType ?? []) addMessage(`${name}.`, file, nested);
    for (const nested of message.enumType ?? []) addEnum(`${name}.`, file, nested);
  };
  for (const file of image.file ?? []) {
    const prefix = file.package ? `${file.package}.` : "";
    for (const message of file.messageType ?? []) addMessage(prefix, file.name, message);
    for (const entry of file.enumType ?? []) addEnum(prefix, file.name, entry);
    for (const service of file.service ?? [])
      for (const method of service.method ?? []) out.rpcs[`/${prefix}${service.name}/${method.name}`] = file.name;
  }
  return out;
}

/** BUF_TOKEN for buf.build only, so a buf.yaml naming another registry never receives it. */
export const bufToken = (token = process.env.BUF_TOKEN) =>
  token ? { BUF_TOKEN: token.includes("@") ? token : `${token}@buf.build` } : {};

// usage.mjs loads TypeScript, which only the jobs that analyze code install.
const usageModule = () => import("./usage.mjs");

/** `buf` with its arguments in `cwd`, with no token but BUF_TOKEN; stdout. Exit codes in `ok` are not errors. */
export async function buf(args, { cwd, ok = [0] } = {}) {
  const { childEnv } = await usageModule();
  try {
    const { stdout } = await exec(process.env.COMPAT_BUF ?? "buf", args, { cwd, env: childEnv(bufToken()), maxBuffer: 512 * 1024 * 1024, timeout: 5 * 60_000 });
    return stdout;
  } catch (error) {
    if (ok.includes(error.code)) return error.stdout;
    throw error;
  }
}

/** One module's symbols from a checkout: its own files only, with imports resolved from the BSR. */
export async function buildModule(dir, module, run = buf) {
  // A v2 workspace's module is built by naming its directory; buf finds the workspace above it.
  return symbolsOf(JSON.parse(await run(["build", module.dir, "--exclude-imports", "-o", "-#format=json"], { cwd: dir })));
}

/** Every module of a checkout: { <module>: symbols | { error } }. */
export async function buildModules(dir, run = buf) {
  const paths = (await readdir(dir, { recursive: true })).map((path) => path.split("\\").join("/")).filter((path) => isBufYaml(path) && !path.startsWith(".git/"));
  const out = {};
  for (const path of paths.sort()) {
    for (const module of parseBufYaml(await readFile(join(dir, path), "utf8"), path)) {
      try {
        out[module.name] = await buildModule(dir, module, run);
      } catch (error) {
        out[module.name] = { error: errorLine(error) };
      }
    }
  }
  return out;
}

/**
 * What a repository commit's modules declare, through the check's cache.
 * ponytail: not cached yet. Check jobs only read the cache and Produce does not compute
 * proto-symbols@1, so every run fetches and builds each commit; have Produce write them once a real PR shows the cost.
 */
export function protoAt(ctx, repository, sha, { build = buildModules } = {}) {
  return ctx.cached(SYMBOLS_KIND, { repository, sha }, async () => {
    const dir = await (await usageModule()).fetchCommit(repository, sha);
    try {
      return await build(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

/**
 * The entries of a usage list that come from `module` and that `symbols`
 * lack: [{ kind, symbol, entry, now? }]. A field or enum value whose name
 * is there with another number is "renumbered", `now` holding the number.
 * `ambiguous` marks a field the analysis could not pin to one declaration.
 */
export function missing(usage, symbols, module) {
  const mine = (entry) => moduleOf(entry.sdk)?.module === module;
  const out = [];
  const check = (kind, symbol, entry, number, extra = {}) => {
    if (!declares(symbols, { kind, entry })) out.push({ kind, symbol, entry, ...extra });
    else if (number !== undefined && number !== entry.number) out.push({ kind, symbol, entry, now: number, ...extra });
  };
  for (const entry of (usage.uses?.rpcs ?? []).filter(mine)) check("rpc", entry.rpc, entry);
  for (const entry of (usage.uses?.messages ?? []).filter(mine)) check("message", entry.message, entry);
  // A missing message is one cause: its fields are not reported again.
  const gone = new Set(out.filter((gap) => gap.kind === "message").map((gap) => gap.symbol));
  for (const entry of (usage.uses?.fields ?? []).filter(mine))
    if (!gone.has(entry.message)) check("field", `${entry.message}.${entry.field}`, entry, symbols.messages[entry.message]?.fields?.[entry.field], entry.ambiguous ? { ambiguous: true } : {});
  for (const entry of (usage.uses?.enums ?? []).filter(mine)) check("enum-value", `${entry.enum}.${entry.value}`, entry, symbols.enums[entry.enum]?.values?.[entry.value]);
  return out;
}

/** Whether `symbols` declares what a usage entry of `kind` ("rpc", "message", "field", "enum-value") names. */
export function declares(symbols, { kind, entry }) {
  if (kind === "rpc") return Object.hasOwn(symbols.rpcs, entry.rpc);
  if (kind === "message") return Object.hasOwn(symbols.messages, entry.message);
  if (kind === "field") return Object.hasOwn(symbols.messages[entry.message]?.fields ?? {}, entry.field);
  return Object.hasOwn(symbols.enums[entry.enum]?.values ?? {}, entry.value);
}

/** The proto file that declares what a usage entry of `kind` names. */
export function fileOf(symbols, { kind, entry }) {
  if (kind === "rpc") return symbols.rpcs[entry.rpc];
  if (kind === "enum-value") return symbols.enums[entry.enum]?.file;
  return symbols.messages[entry.message]?.file;
}

/** Where a usage entry is used: "file:line", and the wrapper it goes through. */
export const siteOf = (entry) => {
  const site = entry.sites?.[0];
  return site ? { location: `${site.file}:${site.line}`, ...(site.via && { via: site.via }) } : {};
};
