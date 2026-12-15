// The config-boot job (ENG-5027): build each image the plan listed, start each
// workload in it with no network and the preload, and write what happened to
// $OUT/collect/config/results.json for the check job to judge.
//
// The code under test runs only inside containers: `docker build` runs the
// repository's Dockerfile in BuildKit, `docker run --network none` the image.
// The Compat App token (application-manifest pull requests only, to fetch
// other repositories) never enters either.
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RESULTS } from "../checks/config.mjs";
import { authedGit } from "../manifest.mjs";
import { judge, parseEvents } from "./diagnose.mjs";
import { FAKE_FORMATS } from "./fakes.mjs";
import { mountedSecrets, repositoryPath, secretKind } from "./images.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD_TIMEOUT_MS = 20 * 60_000;
const POLL_MS = 500;
const PRELOAD = "/compat/preload.mjs";
const EVENTS = "/compat-out";

/** A path the manifest mounts: absolute, with nothing docker's -v or --tmpfs would read as a separator, clear of the check's own mounts. */
function mountPath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || /[:,\n]/.test(path) || /^\/compat(-out)?(\/|$)/.test(path))
    throw new Error(`cannot mount at ${JSON.stringify(path)}`);
  return path;
}

/**
 * `docker run` arguments for a boot. Variables go in as `-e NAME=VALUE`
 * arguments (spawn passes multi-line values such as PEM keys intact), never
 * through the docker CLI's own environment, which the manifest must not set.
 * Kubernetes semantics: `command` replaces the image's ENTRYPOINT, `args` its CMD.
 */
export function runArgs(boot, { image, name, imageEnv = {}, preloadDir, outDir, filesDir }) {
  const env = { ...boot.env };
  const options = env.NODE_OPTIONS ?? imageEnv.NODE_OPTIONS ?? "";
  env.NODE_OPTIONS = `${options} --import=${PRELOAD} --enable-source-maps`.trim();
  env.COMPAT_OUT = EVENTS;
  env.COREPACK_ENABLE_NETWORK = "0";
  const args = ["run", "-d", "--name", name, "--network", "none", "--label", "compat-config=1",
    "-v", `${preloadDir}:/compat:ro`, "-v", `${outDir}:${EVENTS}`];
  for (const [key, value] of Object.entries(env)) args.push("-e", `${key}=${value}`);
  boot.files.forEach((file, index) => args.push("-v", `${join(filesDir, String(index))}:${mountPath(file.path)}:ro`));
  for (const dir of boot.dirs) args.push("--tmpfs", `${mountPath(dir)}:mode=1777`);
  if (boot.workingDir) args.push("-w", boot.workingDir);
  if (boot.command?.length) args.push("--entrypoint", boot.command[0]);
  args.push(image);
  if (boot.command?.length) args.push(...boot.command.slice(1), ...(boot.args ?? []));
  else if (boot.args?.length) args.push(...boot.args);
  return args;
}

/** What docker needs from the runner's environment; the tokens in it stay out. */
const HOST_ENV = ["PATH", "HOME", "TMPDIR", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "XDG_RUNTIME_DIR"];

/** Run docker; resolves { code, stdout, stderr } and never rejects. */
function docker(args, { env, cwd, timeout } = {}) {
  const base = Object.fromEntries(HOST_ENV.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  return new Promise((resolve) => {
    const child = spawn("docker", args, { cwd, env: { ...base, ...env }, timeout });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-1_000_000); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-1_000_000); });
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** What the container printed, stdout and stderr together. */
const containerLogs = async (name) => {
  const { stdout, stderr } = await docker(["logs", "--tail", "300", name]);
  return `${stdout}${stderr}`;
};

const tail = (text, lines) => String(text).split("\n").slice(-lines).join("\n");

/** A directory holding `repository` at `sha`: the checkout for this repository, a fetch for others. */
async function sourceDir(build, { workspace, repository, commit, token, temp }) {
  if (build.repository === repository && build.commit === commit) return workspace;
  const dir = await mkdtemp(join(temp, "source-"));
  const git = authedGit(token);
  await git(dir, "init", "-q");
  await git(dir, "fetch", "-q", "--depth", "1", `https://github.com/${build.repository}`, build.commit);
  await git(dir, "checkout", "-q", "FETCH_HEAD");
  return dir;
}

/** The build-time variable that holds each kind of BuildKit secret (images.mjs secretKind). */
const SECRET_ENV = { packages: "COMPAT_NPM_TOKEN", buf: "COMPAT_BUF_TOKEN", fake: "COMPAT_FAKE_SECRET" };

/** `path` inside the checkout `dir`, also once symlinks resolve; throws otherwise. */
async function inside(dir, path) {
  repositoryPath(path);
  const [root, full] = await Promise.all([realpath(dir), realpath(join(dir, path))]);
  if (full !== root && !full.startsWith(root + sep)) throw new Error(`${path} leaves the repository`);
  return path;
}

async function buildImage(build, options) {
  const started = Date.now();
  let dir;
  try {
    dir = await sourceDir(build, options);
    const tag = `compat-config/${build.id}:latest`;
    const dockerfile = await inside(dir, build.dockerfile);
    // The ids the publish job passes, else the ones the Dockerfile mounts, by what they hold.
    const secrets = { npm_token: "packages", github_token: "packages", buf_token: "buf" };
    for (const id of mountedSecrets(await readFile(join(dir, dockerfile), "utf8"))) secrets[id] ??= secretKind(id);
    Object.assign(secrets, build.secrets);
    const args = ["build", "-t", tag, "-f", dockerfile, "--build-arg", `GIT_SHA=${build.commit}`];
    for (const [id, kind] of Object.entries(secrets)) args.push("--secret", `id=${id},env=${SECRET_ENV[kind]}`);
    for (const arg of build.buildArgs ?? []) args.push("--build-arg", arg);
    args.push(await inside(dir, build.context ?? "."));
    const built = await docker(args, {
      cwd: dir, timeout: BUILD_TIMEOUT_MS,
      env: { DOCKER_BUILDKIT: "1", COMPAT_NPM_TOKEN: options.npmToken ?? "", COMPAT_BUF_TOKEN: options.bufToken ?? "", COMPAT_FAKE_SECRET: "compat-fake" },
    });
    if (built.code !== 0) return { ok: false, error: tail(built.stderr, 20), seconds: (Date.now() - started) / 1000 };
    const inspected = await docker(["image", "inspect", "--format", "{{json .Config.Env}}", tag]);
    const imageEnv = Object.fromEntries((JSON.parse(inspected.stdout || "[]") ?? []).map((entry) => [entry.split("=")[0], entry.slice(entry.indexOf("=") + 1)]));
    return { ok: true, tag, imageEnv, seconds: (Date.now() - started) / 1000 };
  } catch (error) {
    return { ok: false, error: error.message.split("\n")[0], seconds: (Date.now() - started) / 1000 };
  } finally {
    if (dir && dir !== options.workspace) await rm(dir, { recursive: true, force: true });
  }
}

async function bootOne(boot, build, { temp, preloadDir }) {
  const root = await mkdtemp(join(temp, `${boot.id}-`));
  const outDir = join(root, "out");
  const filesDir = join(root, "files");
  await mkdir(outDir);
  // The container's user is not the runner's.
  await chmod(outDir, 0o777);
  await mkdir(filesDir);
  await Promise.all(boot.files.map((file, index) => writeFile(join(filesDir, String(index)), file.content, { mode: 0o644 })));
  const name = `compat-${boot.id}-${process.pid}`;
  const started = Date.now();
  const events = async () => parseEvents(await Promise.all((await readdir(outDir)).filter((file) => file.endsWith(".ndjson")).map((file) => readFile(join(outDir, file), "utf8"))));
  // What the process sees: the image's ENV, then the manifest's.
  const env = { ...build.imageEnv, ...boot.env };
  try {
    const run = await docker(runArgs(boot, { image: build.tag, name, imageEnv: build.imageEnv, preloadDir, outDir, filesDir }));
    if (run.code !== 0) return { status: "error", message: tail(run.stderr, 3).trim() };
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      // Events first: a port that listened before an inspect that finds the process running was listening while it ran.
      const recorded = await events();
      const inspected = await docker(["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", name]);
      const state = inspected.stdout.trim().split(" ");
      if (inspected.code !== 0 || !["true", "false"].includes(state[0])) return { status: "error", message: tail(inspected.stderr, 3).trim() || "docker inspect failed" };
      const exited = state[0] === "true" ? undefined : Number(state[1]);
      const logs = exited === undefined ? "" : await containerLogs(name);
      const verdict = judge({ events: exited === undefined ? recorded : await events(), logs, env, ports: boot.ports, exited, elapsed: Date.now() - started });
      if (verdict) return { ...verdict, seconds: (Date.now() - started) / 1000, logs: tail(logs || await containerLogs(name), 60) };
    }
  } catch (error) {
    return { status: "error", message: error.message.split("\n")[0] };
  } finally {
    await docker(["rm", "-f", name]);
    await rm(root, { recursive: true, force: true });
  }
}

const STARTED = new Set(["listening", "running"]);

/**
 * A boot, again with its made-up secrets in other shapes (FAKE_FORMATS) when
 * it rejects only those. The first verdict that is no longer about the same
 * variables (a start, or a later failure) stands, else the first one.
 */
export async function bootRetrying(boot, build, options, boot1 = bootOne) {
  const first = await boot1(boot, build, options);
  const about = (result) => result.guessed ? "" : (result.variables ?? []).map((entry) => entry.name).sort().join(",");
  const names = (first.variables ?? []).map((entry) => entry.name);
  if (STARTED.has(first.status) || !about(first) || !names.every((name) => boot.fakes.includes(name))) return first;
  for (const format of FAKE_FORMATS) {
    const result = await boot1({ ...boot, env: { ...boot.env, ...Object.fromEntries(names.map((name) => [name, format()])) } }, build, options);
    if (STARTED.has(result.status) || about(result) !== about(first)) return result;
  }
  return first;
}

/** Build and boot everything `prepared` lists; returns { builds, boots }. */
export async function bootAll(prepared, options) {
  const preloadDir = await mkdtemp(join(options.temp, "preload-"));
  await copyFile(join(HERE, "preload.mjs"), join(preloadDir, "preload.mjs"));
  await chmod(preloadDir, 0o755);
  const builds = {};
  const boots = {};
  // One image at a time, removed after its boots: a manifest change can need many.
  for (const build of prepared.builds) {
    builds[build.id] = await buildImage(build, options);
    console.log(`Build ${build.image} (${build.repository}@${build.commit.slice(0, 7)}): ${builds[build.id].ok ? "ok" : "failed"} in ${builds[build.id].seconds}s`);
    if (!builds[build.id].ok) continue;
    for (const boot of prepared.boots.filter((entry) => entry.build === build.id)) {
      boots[boot.id] = await bootRetrying(boot, builds[build.id], { temp: options.temp, preloadDir });
      console.log(`Boot ${boot.environment} ${boot.workload}/${boot.container}${boot.side ? ` (${boot.side})` : ""}: ${boots[boot.id].status} in ${boots[boot.id].seconds ?? 0}s`);
    }
    await docker(["rmi", "-f", builds[build.id].tag]);
  }
  // The image tag and env are this job's business only.
  return { builds: Object.fromEntries(Object.entries(builds).map(([id, { ok, error, seconds }]) => [id, { ok, error, seconds }])), boots };
}

async function main() {
  const env = process.env;
  const context = JSON.parse(await readFile(join(env.OUT, "context.json"), "utf8"));
  const prepared = context.prepared?.config;
  const results = prepared?.boots?.length ? await bootAll(prepared, {
    workspace: env.SOURCE ?? process.cwd(), repository: context.repository, commit: context.commit,
    token: env.GH_TOKEN, npmToken: env.NPM_TOKEN, bufToken: env.BUF_TOKEN, temp: env.RUNNER_TEMP ?? tmpdir(),
  }) : { builds: {}, boots: {} };
  const file = join(env.OUT, "collect", RESULTS);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(results, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
