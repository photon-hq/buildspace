// Comment on a PR that changes a published package: which deployed services
// use it, and at which version in production, in staging and on main (ENG-5843).
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseToml, parseYaml } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { cargoUses, mergeUses, pnpmUses } from "./graph.mjs";

const exec = promisify(execFile);
const MANIFEST = "photon-hq/application-manifest";
export const ENVIRONMENTS = [
  ["production", "clusters/photon-production-usw2"],
  ["staging", "clusters/photon-staging-usw2"],
];
const COLUMNS = ["production", "staging", "main"];
// Deployed by workflow_dispatch, not from application-manifest: their running
// commits are not recorded yet (M1), so only main is read.
export const MAIN_ONLY = ["dashboard-v2", "landing-v1", "mcp-internal"];
const LIMIT = 60_000;
const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|Cargo\.lock)$/;

const within = (path, dir) => dir === "." || path === dir || path.startsWith(`${dir}/`);

/**
 * The packages a change touches: npm packages under @photon-hq/ that are not
 * private, library crates, and buf modules, whose SDKs are `@buf/photon-hq_<module>.*`.
 * `files` maps a manifest path to a reader of its content; `paths` holds every file path.
 */
export async function changedPackages(changed, files, paths = new Set()) {
  const packages = [];
  for (const [path, read] of files) {
    const dir = dirname(path);
    try {
      if (path.endsWith("package.json")) {
        const manifest = JSON.parse(await read());
        if (manifest.name?.startsWith("@photon-hq/") && !manifest.private)
          packages.push({ kind: "npm", name: manifest.name, dir, manifest: path });
      } else if (path.endsWith("Cargo.toml")) {
        // Internal crates are `publish = false` too; only a library can be a dependency.
        const manifest = parseToml(await read());
        const name = manifest.package?.name;
        if (typeof name === "string" && (manifest.lib || paths.has(join(dir, "src/lib.rs"))))
          packages.push({ kind: "crate", name, dir, manifest: path });
      } else if (path.endsWith("buf.yaml")) {
        const config = parseYaml(await read());
        const modules = config.version === "v2" ? config.modules ?? [] : [{ path: ".", name: config.name }];
        for (const module of modules) {
          const name = /^buf\.build\/photon-hq\/([a-z0-9-]+)$/.exec(module.name ?? "")?.[1];
          if (name) packages.push({ kind: "buf", name: `buf.build/photon-hq/${name}`, prefix: `@buf/photon-hq_${name}.`, dir: normalize(join(dir, module.path ?? ".")), manifest: path });
        }
      }
    } catch {
      // Not a manifest the ecosystem could have published.
    }
  }
  // A manifest belongs to the packages it declares (a buf.yaml sits outside its
  // modules); any other file to every package of the innermost directory holding it.
  const touched = new Map();
  for (const path of changed) {
    let owners = packages.filter((entry) => entry.manifest === path);
    if (!owners.length) {
      const holding = packages.filter((entry) => within(path, entry.dir));
      const innermost = Math.max(...holding.map((entry) => entry.dir.length));
      owners = holding.filter((entry) => entry.dir.length === innermost);
    }
    for (const owner of owners) touched.set(`${owner.kind}:${owner.name}`, owner);
  }
  return [...touched.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function watcher(packages) {
  const names = new Set(packages.filter((entry) => entry.kind !== "buf").map((entry) => entry.name));
  const prefixes = packages.filter((entry) => entry.kind === "buf").map((entry) => entry.prefix);
  return (name) => names.has(name) || prefixes.some((prefix) => name.startsWith(prefix));
}

/**
 * The uses in every pnpm-lock.yaml and Cargo.lock of a commit, given its file
 * paths. A commit with an npm or Cargo project but neither lockfile is
 * { missing: true }, so it is not read as using nothing; one with no such
 * project (lago is Ruby) cannot use the packages.
 */
export async function commitUses(paths, read, watched) {
  const found = (pattern) => paths.filter((path) => pattern.test(path) && !path.split("/").includes("node_modules"));
  const lockfiles = found(LOCKFILE);
  if (!lockfiles.length) return found(/(^|\/)(package\.json|Cargo\.toml)$/).length ? { missing: true } : { uses: new Map() };
  const uses = await Promise.all(lockfiles.map(async (path) => {
    const text = await read(path);
    try {
      return !text ? new Map() : path.endsWith("Cargo.lock") ? cargoUses(text, watched) : pnpmUses(text, watched);
    } catch (error) {
      throw new Error(`${path}: ${error.message}`);
    }
  }));
  return { uses: mergeUses(...uses) };
}

// A buf SDK version is <plugin>-<timestamp>-<module commit>.<n>: show the
// module commit and its date, which orders the commits.
const display = (version) => {
  const sdk = /^\d+\.\d+\.\d+-(\d{4})(\d{2})(\d{2})\d{6}-([0-9a-f]{12})\.\d+$/.exec(version);
  return sdk ? `${sdk[1]}-${sdk[2]}-${sdk[3]} · ${sdk[4]}` : version;
};
const code = (value) => `\`${String(value).replace(/[`|\r\n]/g, "")}\``;

/**
 * `services` is [{ service, repository, production?, staging?, main? }], where
 * each environment holds that commit's { uses }, { missing }, { untracked } or
 * { error }. A cell is `—` when not deployed, `none` when the package is not
 * used and `?` when the commit could not be checked. `head` is the commit the
 * comment describes. Empty when there is nothing to say.
 */
export function renderComment(packages, services, head) {
  const sections = [];
  const unused = [];
  const failures = [];
  const unchecked = [];
  for (const service of services) {
    const failed = COLUMNS.filter((column) => service[column]?.error);
    const reasons = [...new Set(failed.map((column) => service[column].error))];
    if (failed.length) failures.push(`${service.service} ${failed.join("/")} (${reasons.join("; ")})`);
    const missing = COLUMNS.filter((column) => service[column]?.missing);
    if (missing.length) unchecked.push(`${service.service} ${missing.join("/")}`);
  }
  for (const entry of packages) {
    const matches = entry.kind === "buf" ? (name) => name.startsWith(entry.prefix) : (name) => name === entry.name;
    const rows = [];
    for (const service of services) {
      const cells = [];
      // A column that uses the package directly needs no path; a column that
      // only reaches it indirectly keeps its paths, whatever the others do.
      const vias = new Set();
      let used = false;
      let direct = false;
      for (const column of COLUMNS) {
        if (!service[column]?.uses) {
          cells.push(service[column] ? "?" : "—");
          continue;
        }
        const versions = new Set();
        const through = new Set();
        for (const [name, found] of service[column].uses) {
          if (!matches(name)) continue;
          for (const [version, paths] of found) {
            versions.add(display(version));
            for (const via of paths) through.add(via);
          }
        }
        used ||= versions.size > 0;
        if (through.has("")) direct = true;
        else for (const via of through) vias.add(via);
        cells.push(versions.size ? [...versions].sort().join(", ").replace(/[|\r\n]/g, "") : "none");
      }
      if (!used) continue;
      const indirect = [...vias].sort();
      const label = !indirect.length ? service.service
        : `${service.service} (${direct ? "direct and " : ""}via ${indirect.map(code).join(", ")})`;
      rows.push(`| ${label} | ${cells.join(" | ")} |`);
    }
    const title = entry.kind === "buf" ? `${code(entry.name)} SDKs` : code(entry.name);
    if (rows.length) sections.push(`#### ${title}`, "", "| Service | Production | Staging | main |", "| --- | --- | --- | --- |", ...rows, "");
    else if (entry.kind !== "crate") unused.push(title);
  }
  // A service's own crates are packages too; with no use to show, say nothing.
  if (!sections.length && !unused.length) return "";
  const lines = ["### Services using the packages this PR changes", "", ...sections];
  if (unused.length && (failures.length || unchecked.length)) lines.push(`No use of ${unused.join(", ")} found in the services that could be checked.`, "");
  else if (unused.length) lines.push(`No deployed service uses ${unused.join(", ")}.`, "");
  if (unchecked.length) lines.push(`Not checked (no pnpm-lock.yaml or Cargo.lock): ${unchecked.join("; ")}.`, "");
  if (failures.length) lines.push(`Could not read: ${failures.join("; ")}.`, "");
  const mainOnly = services.filter((service) => service.production?.untracked).map((service) => service.service);
  if (mainOnly.length) lines.push(`Only main is checked for ${mainOnly.join(", ")}: they are not deployed from application-manifest.`, "");
  let body = lines.join("\n").trimEnd();
  if (body.length > LIMIT) body = `${body.slice(0, body.lastIndexOf("\n", LIMIT))}\n\nThe list is cut off at GitHub's comment size limit.`;
  // A failed run keeps the previous comment; this says which push it describes.
  if (head) body += `\n\nChecked for ${head.slice(0, 7)}.`;
  return body;
}

export function github(token, fetchImpl = fetch) {
  return async (path, accept = "application/vnd.github+json") => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetchImpl(`https://api.github.com/${path}`, {
        headers: { authorization: `Bearer ${token}`, accept, "x-github-api-version": "2022-11-28" },
        redirect: "follow",
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 404) return undefined;
      if (response.ok) return accept.endsWith("+json") && !accept.includes("raw") ? response.json() : response.text();
      // GitHub answers 403 or 429 once the token's requests for the hour are spent.
      const reset = response.headers?.get("x-ratelimit-remaining") === "0" && Number(response.headers.get("x-ratelimit-reset"));
      if (reset) throw new Error(`GitHub rate limit reached (HTTP ${response.status}); it resets at ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC`);
      if (attempt === 3 || ![429, 500, 502, 503, 504].includes(response.status))
        throw new Error(`HTTP ${response.status}`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  };
}

export async function pool(items, size, task) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  }));
  return results;
}

/** A deployment-ref.yaml's source repository, commit and image digests; undefined for a placeholder. */
export function parseDeploymentRef(text) {
  const deployment = text && parseYaml(text)?.deployment;
  const repository = /^https:\/\/github\.com\/(photon-hq\/[A-Za-z0-9._-]+)$/.exec(deployment?.repoURL ?? "")?.[1];
  if (!repository || !/^[0-9a-f]{40}$/.test(deployment.ref ?? "")) return undefined;
  const images = deployment.images ?? (deployment.image ? [deployment.image] : []);
  return { repository, ref: deployment.ref, digests: images.map((image) => String(image).split("@sha256:")[1]).filter(Boolean) };
}

/**
 * What application-manifest declares in each environment, from the paths of
 * its files and `read`, which gives the texts of a list of them:
 * { production: { <service>: { repository, ref, digests } }, staging: { ... } }.
 * The caller makes sure each environment's directory is there: one that is not
 * must be an error, never "nothing is deployed".
 */
export async function deploymentsFrom(paths, read) {
  const refs = ENVIRONMENTS.flatMap(([environment, root]) => paths.flatMap((path) => {
    const service = path.startsWith(`${root}/`) && /^([^/]+)\/deployment-ref\.yaml$/.exec(path.slice(root.length + 1))?.[1];
    return service ? [{ environment, service, path }] : [];
  })).sort((a, b) => a.service.localeCompare(b.service));
  const texts = await read(refs.map((ref) => ref.path));
  const deployments = Object.fromEntries(ENVIRONMENTS.map(([environment]) => [environment, {}]));
  refs.forEach((ref, index) => {
    const deployment = parseDeploymentRef(texts[index]);
    if (deployment) deployments[ref.environment][ref.service] = deployment;
  });
  return deployments;
}

/** deploymentsFrom application-manifest's default branch, main. `open` is gitRepositories(...). */
export async function gitDeployments(open) {
  const manifest = await open(MANIFEST);
  // Not "no services": the previous comment must stay as it was.
  if (!manifest.head) throw new Error(`Cannot read ${MANIFEST}: ${brief(manifest.failed.get("HEAD"))}`);
  const files = await manifest.files(manifest.head);
  // Git keeps no empty directory: an environment without files is not there.
  for (const [, root] of ENVIRONMENTS)
    if (![...files.keys()].some((path) => path.startsWith(`${root}/`))) throw new Error(`Cannot read ${MANIFEST}/${root}`);
  return deploymentsFrom([...files.keys()], async (paths) => {
    const oids = paths.map((path) => files.get(path));
    await manifest.load(oids);
    return pool(oids, 8, manifest.read);
  });
}

/** Deployed services with their repository and the commits running in each environment, given deploymentsFrom's answer. */
export function deployedServices(deployments) {
  const services = new Map();
  for (const [environment, found] of Object.entries(deployments)) {
    for (const [name, deployment] of Object.entries(found)) {
      const service = services.get(name) ?? { service: name, repository: deployment.repository };
      service[environment] = deployment.ref;
      services.set(name, service);
    }
  }
  for (const name of MAIN_ONLY)
    if (!services.has(name)) services.set(name, { service: name, repository: `photon-hq/${name}`, mainOnly: true });
  return [...services.values()].sort((a, b) => a.service.localeCompare(b.service));
}

/**
 * The environment that hands git a GitHub token. Not the command line: a failed
 * command's message shows its arguments.
 */
export function gitEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!token) return env;
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "http.https://github.com/.extraheader",
    [`GIT_CONFIG_VALUE_${n}`]: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/**
 * Reads photon-hq repositories with git, which spends none of the GitHub App's
 * hourly REST API requests that its other workflows share. Each repository is a
 * bare partial clone in `root` that fetches only the commits asked for, without
 * file contents, and then only the files read. `remote` maps a repository to
 * its URL. Opening a repository gives { head, failed, files, load, read }: head
 * is its default branch's commit, undefined when that could not be fetched, and
 * failed maps each ref that could not be fetched ("HEAD" or a commit) to why.
 */
export function gitRepositories(root, token, remote = (repository) => `https://github.com/${repository}.git`) {
  const env = gitEnv(token);
  const git = async (dir, args, input) => {
    const run = exec("git", ["-C", dir, ...args], { env, maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
    if (input !== undefined) {
      // A command that fails before reading its input closes the pipe; its own error says why.
      run.child.stdin.on("error", () => {});
      run.child.stdin.end(input);
    }
    try {
      return (await run).stdout;
    } catch (error) {
      // The message starts "Command failed: git -C <temporary directory>"; git's fatal: line says why.
      const lines = error.stderr?.trim().split("\n") ?? [];
      throw new Error(error.killed ? "git timed out after 2 minutes" : lines.find((line) => /^(fatal|error): /.test(line)) ?? lines.at(-1) ?? error.message.split("\n")[0]);
    }
  };
  return async (repository, commits = []) => {
    const dir = await mkdtemp(join(root, `${repository.replace("/", "_")}-`));
    await git(dir, ["init", "-q", "--bare"]);
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.url", remote(repository)],
      ["remote.origin.promisor", "true"],
      ["remote.origin.partialclonefilter", "blob:none"],
    ]) await git(dir, ["config", key, value]);
    const fetch = (refspecs) => git(dir, ["fetch", "-q", "--depth=1", "--no-tags", "--filter=blob:none", "origin", ...refspecs]);
    const wanted = [["HEAD", "+HEAD:refs/heads/head"], ...commits.map((sha) => [sha, sha])];
    const failed = new Map();
    // One commit that cannot be fetched fails the whole fetch: then fetch each alone.
    await fetch(wanted.map(([, refspec]) => refspec)).catch(async () => {
      for (const [ref, refspec] of wanted) await fetch([refspec]).catch((error) => failed.set(ref, error));
    });
    return {
      head: failed.has("HEAD") ? undefined : (await git(dir, ["rev-parse", "refs/heads/head"])).trim(),
      failed,
      /** A fetched commit's files: path → blob id. */
      async files(sha) {
        const files = new Map();
        for (const line of (await git(dir, ["ls-tree", "-rz", "--full-tree", sha])).split("\0")) {
          const [, type, oid, path] = /^\d+ (\w+) ([0-9a-f]+)\t(.*)$/s.exec(line) ?? [];
          if (type === "blob") files.set(path, oid);
        }
        return files;
      },
      /**
       * Fetch these blobs in one request, ahead of reading them. Only a
       * prefetch: if it fails, each read fetches its own blob.
       */
      async load(oids) {
        if (oids.length)
          await git(dir, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", "origin"], `${[...new Set(oids)].join("\n")}\n`)
            .catch((error) => console.log(`${repository}: reading files one by one (${error.message})`));
      },
      read: (oid) => git(dir, ["cat-file", "blob", oid]),
    };
  };
}

const brief = (error) => error.message.split("\n")[0].slice(0, 120);

/** Uses at the default branch's head and at each of `commits`, reading each lockfile once. */
export async function repositoryUses(open, repository, commits, watched) {
  const repo = await open(repository, commits);
  if (!repo.head) return { error: brief(repo.failed.get("HEAD")) };
  // Each commit fails alone.
  const uses = new Map();
  const trees = new Map();
  for (const sha of new Set([repo.head, ...commits])) {
    if (repo.failed.has(sha)) uses.set(sha, { error: brief(repo.failed.get(sha)) });
    else await repo.files(sha).then((files) => trees.set(sha, files), (error) => uses.set(sha, { error: brief(error) }));
  }
  await repo.load([...trees.values()].flatMap((files) =>
    [...files].filter(([path]) => LOCKFILE.test(path) && !path.split("/").includes("node_modules")).map(([, oid]) => oid)));
  for (const [sha, files] of trees)
    uses.set(sha, await commitUses([...files.keys()], (path) => repo.read(files.get(path)), watched).catch((error) => ({ error: brief(error) })));
  return { head: repo.head, uses };
}

/** Fill each service's production, staging and main columns with that commit's uses. `open` is gitRepositories(...). */
export async function readConsumers(open, services, watched) {
  const commits = new Map();
  for (const service of services) {
    const shas = commits.get(service.repository) ?? new Set();
    if (!service.mainOnly) for (const sha of [service.production, service.staging]) if (sha) shas.add(sha);
    commits.set(service.repository, shas);
  }
  const found = new Map();
  await pool([...commits], 8, async ([repository, shas]) =>
    found.set(repository, await repositoryUses(open, repository, [...shas], watched).catch((error) => ({ error: brief(error) }))));
  for (const service of services) {
    const read = found.get(service.repository);
    for (const [column, sha] of [["production", service.production], ["staging", service.staging], ["main", read.head]]) {
      if (service.mainOnly && column !== "main") service[column] = { untracked: true };
      else if (read.error) service[column] = column === "main" || sha ? { error: read.error } : undefined;
      else service[column] = sha ? read.uses.get(sha) : undefined;
    }
  }
  return services;
}

/**
 * The packages changed between the PR's merge base and head, found in both
 * trees: a deleted, moved or renamed package is still known at the merge base.
 */
export async function packagesBetween(git, base, head) {
  const fork = (await git("merge-base", base, head)).trim();
  const changed = (await git("diff", "--no-renames", "--name-only", "-z", `${fork}..${head}`)).split("\0").filter(Boolean);
  const touched = new Map();
  for (const commit of [fork, head]) {
    const paths = new Set((await git("ls-tree", "-rz", "--name-only", commit)).split("\0").filter(Boolean));
    const manifests = [...paths]
      .filter((path) => /(^|\/)(package\.json|Cargo\.toml|buf\.yaml)$/.test(path) && !path.split("/").includes("node_modules"));
    for (const entry of await changedPackages(changed, manifests.map((path) => [path, () => git("show", `${commit}:${path}`)]), paths))
      touched.set(`${entry.kind}:${entry.name}`, entry);
  }
  return [...touched.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function main() {
  const { GITHUB_REPOSITORY: repository, BASE_SHA: base, HEAD_SHA: head, GH_TOKEN: token, OUTPUT: output } = process.env;
  const git = async (...args) => (await exec("git", args, { maxBuffer: 64 * 1024 * 1024 })).stdout;
  const packages = await packagesBetween(git, base, head);
  let body = "";
  if (packages.length) {
    console.log(`Changed packages: ${packages.map((entry) => entry.name).join(", ")}`);
    const root = await mkdtemp(join(tmpdir(), "package-consumers-"));
    try {
      const open = gitRepositories(root, token);
      const services = deployedServices(await gitDeployments(open)).filter((service) => service.repository !== repository);
      body = renderComment(packages, await readConsumers(open, services, watcher(packages)), head);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  await writeFile(output, body);
  console.log(body || "Nothing to comment: no published package changes, or no deployed service uses them");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
