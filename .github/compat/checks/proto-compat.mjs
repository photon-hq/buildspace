// Proto compatibility (ENG-5020): a change to a repository's own buf modules
// must not break what is running.
//
// - `buf breaking` with the WIRE_JSON rules, whatever the repository's
//   buf.yaml says, against the module at every commit staging and production
//   may run, and against every SDK version a running caller pins. On a pull
//   request only what the change adds is reported: the base is checked
//   against the same and its results are left out.
// - WIRE_JSON does not report deleted services, methods or messages, nor a
//   field or enum value deleted with its number and name reserved, nor a
//   whole module deleted or renamed. A deleted symbol (gone from the base, or
//   from what runs when there is no base) that a running caller's usage list
//   still uses is reported too.
//
// Internal event messages live in the same modules and are covered alike.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parseYaml } from "../../blocks/check-production-dependencies/lockfiles.mjs";
import { commitUses } from "../../package-consumers/consumers.mjs";
import { buf, buildModule, declares, errorLine, fileOf, insideWorkspace, isBufYaml, missing, moduleOf, parseBufYaml, siteOf } from "../proto.mjs";

const exec = promisify(execFile);
const short = (sha) => (sha ?? "").slice(0, 7);
const strings = (list) => Array.isArray(list) && list.every((entry) => typeof entry === "string") ? list : undefined;

/**
 * A workspace's buf.yaml cut to what `buf breaking` needs, with WIRE_JSON as its only rules.
 * The file comes from the pull request, so nothing else passes: not `plugins` (buf would run
 * them, with the job's environment), not `lint`, not a module's own `breaking` (which would
 * override WIRE_JSON). Paths may not leave the workspace.
 */
export function wireJsonConfig(text, where = "buf.yaml") {
  const config = parseYaml(text) ?? {};
  const out = { version: typeof config.version === "string" ? config.version : "v1" };
  if (out.version === "v2") {
    if (Array.isArray(config.modules))
      out.modules = config.modules.map((module) => ({
        path: insideWorkspace(module?.path, where),
        ...(typeof module?.name === "string" && { name: module.name }),
        ...(strings(module?.excludes) && { excludes: module.excludes.map((path) => insideWorkspace(path, where)) }),
      }));
  } else {
    if (typeof config.name === "string") out.name = config.name;
    if (strings(config.build?.excludes)) out.build = { excludes: config.build.excludes.map((path) => insideWorkspace(path, where)) };
  }
  if (strings(config.deps)) out.deps = config.deps;
  out.breaking = { use: ["WIRE_JSON"] };
  return JSON.stringify(out);
}

/** `buf breaking` of the workspace in `dir` against a directory or BSR reference: [{ type, message, path, line }]. */
export async function breaking(dir, against, run = buf) {
  const config = (path) => wireJsonConfig(readFileSync(join(path, "buf.yaml"), "utf8"), join(path, "buf.yaml"));
  // A directory's buf.yaml is cut the same way, so neither side's file is used as it stands.
  const againstConfig = isAbsolute(against) && existsSync(join(against, "buf.yaml")) ? ["--against-config", config(against)] : [];
  // Exit 100 is "breaking changes found".
  const out = await run(["breaking", ".", "--config", config(dir), "--against", against, ...againstConfig, "--error-format", "json"], { cwd: dir, ok: [0, 100] });
  return out.split("\n").filter(Boolean).map((line) => {
    const { type, message, path, start_line: lineNumber } = JSON.parse(line);
    return { type, message, path, line: lineNumber };
  });
}

/** Every BSR commit of a module, newest first; listed once per run. */
const listed = new Map();
export async function bsrCommit(module, prefix, run = buf) {
  if (!listed.has(module)) {
    listed.set(module, (async () => {
      const commits = [];
      let token;
      // ponytail: 50 pages of 250 commits; a module past that resolves old SDKs as unresolved.
      for (let page = 0; page < 50; page++) {
        const out = JSON.parse(await run(["registry", "module", "commit", "list", module, "--page-size", "250", "--format", "json", ...(token ? ["--page-token", token] : [])]));
        commits.push(...(out.commits ?? []).map((entry) => entry.commit));
        token = out.next_page;
        if (!token) break;
      }
      return commits;
    })().catch((error) => { listed.delete(module); throw error; }));
  }
  return (await listed.get(module)).find((commit) => commit.startsWith(prefix));
}

/** The repository's buf workspaces at a commit of the local clone: [{ workspace, modules: [{ name, dir }] }]. */
async function workspacesAt(ctx, sha) {
  const paths = (await ctx.git("ls-tree", "-r", "--name-only", "-z", sha)).split("\0").filter(isBufYaml);
  const workspaces = [];
  for (const path of paths) {
    const modules = parseBufYaml(await ctx.git("show", `${sha}:${path}`), path);
    if (modules.length) workspaces.push({ workspace: modules[0].workspace, modules: modules.map(({ name, dir }) => ({ name, dir })) });
  }
  return workspaces;
}

/**
 * Those of `paths` a commit has, in a new directory: from the local clone, or fetched when the clone
 * lacks the commit (a hotfix). A workspace the commit does not have yet is left out, not an error.
 */
async function treeAt(ctx, sha, paths) {
  if (!(await ctx.hasCommit(sha))) return (await import("../usage.mjs")).fetchCommit(ctx.repository, sha);
  const dir = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "proto-"));
  const present = (await ctx.git("ls-tree", "--name-only", "-z", sha, "--", ...paths)).split("\0").filter(Boolean);
  if (!present.length) return dir;
  await ctx.git("archive", "--format=tar", "-o", join(dir, "tree.tar"), sha, "--", ...present);
  await exec("tar", ["-xf", join(dir, "tree.tar"), "-C", dir]);
  await rm(join(dir, "tree.tar"));
  return dir;
}

/** The buf SDK versions a caller's commit pins, from its lockfiles: Map<module, Map<version, BSR commit prefix>>, or { missing }. */
async function pinsAt(ctx, repository, sha, modules) {
  const prefixes = modules.map((module) => `@buf/photon-hq_${module.split("/").pop()}.`);
  const paths = await ctx.listFiles(repository, sha);
  const result = await commitUses(paths, (path) => ctx.readFile(repository, sha, path), (name) => prefixes.some((prefix) => name.startsWith(prefix)));
  if (result.missing) return { missing: true };
  const pins = new Map();
  for (const [name, versions] of result.uses)
    for (const version of versions.keys()) {
      const sdk = moduleOf(`${name}@${version}`);
      if (!sdk) continue;
      if (!pins.has(sdk.module)) pins.set(sdk.module, new Map());
      pins.get(sdk.module).set(sdk.version, sdk.commit);
    }
  return pins;
}

/** A module a commit does not have: everything a caller uses from it is gone. */
const ABSENT = { absent: true, rpcs: {}, messages: {}, enums: {} };

const DEFAULTS = {
  workspaces: workspacesAt,
  changed: async (ctx, paths) => Boolean((await ctx.git("diff", "--name-only", ctx.base, ctx.commit, "--", ...paths)).trim()),
  tree: treeAt,
  has: (dir, path) => existsSync(join(dir, path)),
  build: (dir, module) => buildModule(dir, module),
  breaking: (dir, against) => breaking(dir, against),
  bsrCommit: (module, prefix) => bsrCommit(module, prefix),
  pins: pinsAt,
  // Loaded when used: the analysis needs TypeScript, which only the jobs that analyze install.
  usageOf: async (ctx, repository, sha) => (await import("../usage.mjs")).usageOf(ctx, repository, sha),
};

async function evaluate(ctx, deps) {
  const out = { findings: [], inconclusive: [], unmet: [] };
  const workspaces = await deps.workspaces(ctx, ctx.commit);
  // The base's modules too: one this change deletes or renames still has callers.
  const baseWorkspaces = ctx.base ? await deps.workspaces(ctx, ctx.base) : [];
  if (!workspaces.length && !baseWorkspaces.length) return out;
  const paths = [...new Set([...workspaces, ...baseWorkspaces].map((entry) => entry.workspace))];
  // Nothing in the modules changed: nothing new to break.
  if (ctx.base && !(await deps.changed(ctx, paths))) return out;
  const dirs = (list) => new Map(list.flatMap((entry) => entry.modules).map(({ name, dir }) => [name, dir]));
  const [candidateDirs, baseDirs] = [dirs(workspaces), dirs(baseWorkspaces)];
  const names = [...new Set([...candidateDirs.keys(), ...baseDirs.keys()])];
  /** Where a module is at a commit: the base's own layout, else the candidate's. */
  const dirAt = (sha, name) => (sha === ctx.base && baseDirs.get(name)) || candidateDirs.get(name) || baseDirs.get(name);

  const trees = new Map();
  const tree = (sha) => {
    if (!trees.has(sha)) trees.set(sha, deps.tree(ctx, sha, paths));
    return trees.get(sha);
  };
  /** module -> symbols at a commit; one the commit lacks is ABSENT, one that does not build { error }. */
  const symbolsAt = async (sha) => {
    const dir = await tree(sha);
    const symbols = {};
    for (const name of names) {
      const moduleDir = dirAt(sha, name);
      symbols[name] = !deps.has(dir, moduleDir) ? ABSENT
        : await deps.build(dir, { name, dir: moduleDir }).catch((error) => ({ error: errorLine(error) }));
    }
    return symbols;
  };

  try {
    const candidate = await symbolsAt(ctx.commit);
    const broken = names.filter((name) => candidate[name].error);
    for (const name of broken) out.inconclusive.push({ kind: "proto-unreadable", key: `${name}@${ctx.commit}`, module: name, sha: ctx.commit, reason: candidate[name].error });
    const base = ctx.base ? await symbolsAt(ctx.base) : undefined;

    // What to compare against: this repository's running commits, and the SDK versions running callers pin.
    const own = [];
    const pinned = new Map();
    const callers = [];
    for (const environment of ctx.environments) {
      for (const [app, deployment] of Object.entries(ctx.deployments[environment] ?? {})) {
        let running;
        try {
          running = await ctx.runningCommits(environment, app);
        } catch {
          running = { commits: [deployment.ref], previousUnknown: true };
        }
        const mine = deployment.repository === ctx.repository;
        // An unreadable earlier commit matters for this repository's apps and for callers of its modules.
        let calls = mine;
        for (const sha of running.commits) {
          if (mine) {
            own.push({ environment, app, sha });
            continue;
          }
          let pins;
          try {
            pins = await deps.pins(ctx, deployment.repository, sha, names);
          } catch (error) {
            out.inconclusive.push({ kind: "caller-unreadable", key: `${deployment.repository}@${sha}`, app, environment, repository: deployment.repository, sha, reason: errorLine(error) });
            continue;
          }
          if (pins.missing) {
            out.inconclusive.push({ kind: "lockfile-missing", key: `${deployment.repository}@${sha}`, app, environment, repository: deployment.repository, sha });
            continue;
          }
          if (!pins.size) continue;
          calls = true;
          callers.push({ environment, app, repository: deployment.repository, sha, modules: [...pins.keys()] });
          for (const [module, versions] of pins)
            for (const [version, prefix] of versions) {
              const key = `${module}@${version}`;
              if (!pinned.has(key)) pinned.set(key, { module, version, prefix, by: [] });
              pinned.get(key).by.push({ environment, app, sha });
            }
        }
        if (running.previousUnknown && calls)
          out.inconclusive.push({ kind: "running-unknown", key: `${environment}/${app}`, app, environment, sha: running.commits[0] });
      }
    }

    // WIRE_JSON against each target, once per commit; on a pull request, what the base already breaks is left out.
    const targets = [];
    const ownShas = new Map();
    for (const { environment, app, sha } of own) ownShas.set(sha, [...(ownShas.get(sha) ?? []), `${environment} ${app}`]);
    for (const [sha, apps] of ownShas) targets.push({ label: `${apps.join(", ")} at ${short(sha)}`, own: sha });
    for (const { module, version, prefix, by } of pinned.values()) {
      const commit = prefix && await deps.bsrCommit(module, prefix).catch(() => undefined);
      if (!commit) {
        out.inconclusive.push({ kind: "sdk-commit-unresolved", key: `${module}@${version}`, module, version, callers: by.map(({ app }) => app) });
        continue;
      }
      const apps = [...new Set(by.map(({ app }) => app))];
      targets.push({ label: `the SDK ${version} that ${apps.join(", ")} pin${apps.length > 1 ? "" : "s"}`, ref: `${module}:${commit}`, module });
    }
    const wire = new Map();
    for (const { workspace, modules: here } of workspaces) {
      if (here.every(({ name }) => broken.includes(name))) continue;
      for (const target of targets) {
        if (target.module && !here.some(({ name }) => name === target.module)) continue;
        let against = target.ref;
        if (!against) {
          const ownTree = await tree(target.own);
          // A workspace that commit does not have yet: nothing of it runs there to break.
          if (!deps.has(ownTree, workspace)) continue;
          against = join(ownTree, workspace);
        }
        let found;
        let before = [];
        try {
          found = await deps.breaking(join(await tree(ctx.commit), workspace), against);
          const baseTree = ctx.base && await tree(ctx.base);
          // A workspace the base does not have is new: everything it breaks is this change's.
          if (baseTree && deps.has(baseTree, workspace)) before = await deps.breaking(join(baseTree, workspace), against);
        } catch (error) {
          out.inconclusive.push({ kind: "breaking-failed", key: `${workspace}/${target.label}`, workspace, against: target.label, reason: errorLine(error) });
          continue;
        }
        const old = new Set(before.map(({ type, message }) => `${type}:${message}`));
        for (const result of found) {
          const key = `${result.type}:${result.message}`;
          if (old.has(key)) continue;
          if (!wire.has(key)) wire.set(key, { kind: "wire-breaking", key, ...result, location: `${workspace}/${result.path}:${result.line}`, against: [] });
          if (!wire.get(key).against.includes(target.label)) wire.get(key).against.push(target.label);
        }
      }
    }
    out.findings.push(...wire.values());

    // Deletions a running caller still uses, a whole module's included.
    const running = base ? undefined : await Promise.all([...ownShas.keys()].map(symbolsAt));
    const seen = new Set();
    for (const caller of callers) {
      const id = `${caller.repository}@${caller.sha}`;
      let usage;
      try {
        usage = await deps.usageOf(ctx, caller.repository, caller.sha);
      } catch (error) {
        out.inconclusive.push({ kind: "usage-unavailable", key: id, ...caller, reason: errorLine(error) });
        continue;
      }
      for (const gap of (usage.gaps ?? []).filter((entry) => entry.gap === "manifest-missing"))
        out.inconclusive.push({ kind: "usage-gap", key: `${id}/${gap.gap}/${gap.package}`, ...caller, gap: gap.gap, package: gap.package });
      for (const module of caller.modules) {
        const now = candidate[module];
        const references = (base ? [base[module]] : running.map((symbols) => symbols[module])).filter((symbols) => symbols && !symbols.error && !symbols.absent);
        if (!now || now.error || !references.length) continue;
        const dir = base?.[module] && !base[module].absent ? dirAt(ctx.base, module) : candidateDirs.get(module);
        for (const gap of missing(usage, now, module)) {
          // Renumbering is WIRE_JSON's; what no reference declares was never this change's to delete.
          const reference = gap.now === undefined && references.find((symbols) => declares(symbols, gap));
          if (!reference) continue;
          const key = `${caller.environment}/${caller.app}/${gap.symbol}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const { location: callerLocation, via } = siteOf(gap.entry);
          out.findings.push({
            kind: "still-used", key, module, symbol: gap.symbol, what: gap.kind, location: `${dir}/${fileOf(reference, gap)}`,
            ...(now.absent && { moduleDeleted: true }),
            environment: caller.environment, app: caller.app, repository: caller.repository, sha: caller.sha, callerLocation, via,
          });
          out.unmet.push({ type: "not-used", environment: caller.environment, module, symbol: gap.symbol });
        }
      }
    }
    return out;
  } finally {
    for (const dir of await Promise.all([...trees.values()].map((promise) => promise.catch(() => undefined))))
      if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/** The check, with what it reads replaceable for tests. */
export function protoCompat(overrides = {}) {
  const deps = { ...DEFAULTS, ...overrides };
  return {
    id: "proto-compat",
    title: "Proto compatibility",
    mode: "hint",
    // main reaches production next, so a merge already looks at production.
    environments: { staging: ["staging", "production"], production: ["production"] },
    applies: (repo) => !repo.manifest && repo.paths.some(isBufYaml),
    evaluate: (ctx) => evaluate(ctx, deps),
    guidance: GUIDANCE,
  };
}

const GUIDANCE = {
  "wire-breaking": (finding) => ({
    // buf's message ends in links to the protobuf docs.
    problem: `${(finding.message ?? "A wire-incompatible change").split(" See https://")[0]} (${finding.type ?? "WIRE_JSON"}), against ${(finding.against ?? []).join("; ") || "what runs"}`,
    action: "Add a new field, message or method instead, and delete the old one once no running caller uses it; never change a field's number or type. A deleted field keeps its number and name in `reserved`",
  }),
  "still-used": (finding) => ({
    problem: `This change deletes ${finding.what === "enum-value" ? "enum value" : finding.what ?? "a symbol"} \`${finding.symbol}\`${finding.moduleDeleted ? ` (with all of ${finding.module})` : ""}; ${finding.environment} runs ${finding.app} at \`${short(finding.sha)}\`, which uses it (${finding.repository} ${finding.callerLocation ?? ""}${finding.via ? ` through \`${finding.via.split("#")[0]}\`` : ""})`,
    action: `Keep it until ${finding.app} stops using it and that version runs in ${finding.environment}`,
  }),
  "proto-unreadable": (finding) => ({
    problem: `${finding.module} does not build at \`${short(finding.sha)}\`: ${finding.reason}`,
    action: "Fix `buf build`; nothing about it could be checked",
  }),
  "breaking-failed": (finding) => ({
    problem: `\`buf breaking\` of ${finding.workspace} against ${finding.against} failed: ${finding.reason}`,
    action: "Re-run; if it persists, run the same `buf breaking` locally",
  }),
  "sdk-commit-unresolved": (finding) => ({
    problem: `No BSR commit of ${finding.module} matches SDK ${finding.version}, which ${(finding.callers ?? []).join(", ")} pin`,
    action: "Check the version in the caller's lockfile; it cannot be compared until it resolves",
  }),
  "running-unknown": (finding) => ({
    problem: `${finding.environment} may still run ${finding.app} at a commit before \`${short(finding.sha)}\` that could not be read`,
    action: "Re-run; if it persists, check that the Compat App can read application-manifest",
  }),
  "caller-unreadable": (finding) => ({
    problem: `Cannot read the lockfiles of ${finding.repository}@\`${short(finding.sha)}\`, which ${finding.environment} runs as ${finding.app}${finding.reason ? `: ${finding.reason}` : ""}`,
    action: "Check that the Compat App can read that repository",
  }),
  "lockfile-missing": (finding) => ({
    problem: `${finding.repository}@\`${short(finding.sha)}\` (${finding.environment} ${finding.app}) has a package.json or Cargo.toml but no pnpm-lock.yaml or Cargo.lock, the only lockfiles the check reads, so which SDK it pins is unknown`,
    action: "Check by hand which SDK versions it pins, or exempt this finding",
  }),
  "usage-unavailable": (finding) => ({
    problem: `No usage list for ${finding.repository}@\`${short(finding.sha)}\` (${finding.environment} ${finding.app})${finding.reason ? `: ${finding.reason}` : ""}`,
    action: "Re-run; Produce caches the usage lists of running commits after a deploy",
  }),
  "usage-gap": (finding) => ({
    problem: `${finding.app}'s usage list cannot see what it uses through \`${finding.package}\``,
    action: "Release that wrapper again with Buildspace so it ships dist/proto-usage.json",
  }),
};

export default protoCompat();
