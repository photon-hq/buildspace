// The config-boot job (ENG-5027): build each image the plan listed, start each
// workload in it with no network and the preload, and write what happened to
// $OUT/collect/config/results.json for the check job to judge.
//
// The code under test runs only inside containers: `docker build` runs the
// repository's Dockerfile in BuildKit, `docker run --network none` the image.
// The Compat App token (application-manifest pull requests only, to fetch
// other repositories) never enters either.
import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { authedGit } from "../manifest.mjs";
import { judge, parseEvents } from "./diagnose.mjs";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD_TIMEOUT_MS = 20 * 60_000;
const POLL_MS = 500;
const PRELOAD = "/compat/preload.mjs";
const EVENTS = "/compat-out";

/**
 * `docker run` arguments for a boot, and the environment that holds its
 * variables: values go through the docker CLI's own environment (`-e NAME`),
 * so multi-line values such as PEM keys survive. Kubernetes semantics:
 * `command` replaces the image's ENTRYPOINT, `args` its CMD.
 */
export function runArgs(boot, { image, name, imageEnv = {}, preloadDir, outDir, filesDir }) {
  const env = { ...boot.env };
  const options = env.NODE_OPTIONS ?? imageEnv.NODE_OPTIONS ?? "";
  env.NODE_OPTIONS = `${options} --import=${PRELOAD} --enable-source-maps`.trim();
  env.COMPAT_OUT = EVENTS;
  env.COREPACK_ENABLE_NETWORK = "0";
  const args = ["run", "-d", "--name", name, "--network", "none", "--label", "compat-config=1",
    "-v", `${preloadDir}:/compat:ro`, "-v", `${outDir}:${EVENTS}`];
  for (const key of Object.keys(env)) args.push("-e", key);
  boot.files.forEach((file, index) => args.push("-v", `${join(filesDir, String(index))}:${file.path}:ro`));
  for (const dir of boot.dirs) args.push("--tmpfs", `${dir}:mode=1777`);
  if (boot.workingDir) args.push("-w", boot.workingDir);
  if (boot.command?.length) args.push("--entrypoint", boot.command[0]);
  args.push(image);
  if (boot.command?.length) args.push(...boot.command.slice(1), ...(boot.args ?? []));
  else if (boot.args?.length) args.push(...boot.args);
  return { args, env };
}

/** Run docker; resolves { code, stdout, stderr } and never rejects. */
function docker(args, { env, cwd, timeout } = {}) {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { cwd, env: { ...process.env, ...env }, timeout });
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

async function buildImage(build, options) {
  const started = Date.now();
  try {
    const dir = await sourceDir(build, options);
    const tag = `compat-config/${build.id}:latest`;
    const args = ["build", "-t", tag, "-f", build.dockerfile,
      "--secret", "id=npm_token,env=COMPAT_NPM_TOKEN", "--secret", "id=github_token,env=COMPAT_NPM_TOKEN",
      "--secret", "id=buf_token,env=COMPAT_BUF_TOKEN", "--build-arg", `GIT_SHA=${build.commit}`];
    for (const arg of build.buildArgs ?? []) args.push("--build-arg", arg);
    args.push(build.context ?? ".");
    const built = await docker(args, {
      cwd: dir, timeout: BUILD_TIMEOUT_MS,
      env: { DOCKER_BUILDKIT: "1", COMPAT_NPM_TOKEN: options.npmToken ?? "", COMPAT_BUF_TOKEN: options.bufToken ?? "" },
    });
    if (built.code !== 0) return { ok: false, error: tail(built.stderr, 20), seconds: (Date.now() - started) / 1000 };
    const inspected = await docker(["image", "inspect", "--format", "{{json .Config.Env}}", tag]);
    const imageEnv = Object.fromEntries((JSON.parse(inspected.stdout || "[]") ?? []).map((entry) => [entry.split("=")[0], entry.slice(entry.indexOf("=") + 1)]));
    return { ok: true, tag, imageEnv, seconds: (Date.now() - started) / 1000 };
  } catch (error) {
    return { ok: false, error: error.message.split("\n")[0], seconds: (Date.now() - started) / 1000 };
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
  const { args, env } = runArgs(boot, { image: build.tag, name, imageEnv: build.imageEnv, preloadDir, outDir, filesDir });
  const started = Date.now();
  const run = await docker(args, { env });
  if (run.code !== 0) return { status: "error", message: tail(run.stderr, 3).trim() };
  const events = async () => parseEvents(await Promise.all((await readdir(outDir)).filter((file) => file.endsWith(".ndjson")).map((file) => readFile(join(outDir, file), "utf8"))));
  try {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const state = (await docker(["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", name])).stdout.trim().split(" ");
      const exited = state[0] === "true" ? undefined : Number(state[1]);
      const logs = exited === undefined ? "" : await containerLogs(name);
      const verdict = judge({ events: await events(), logs, env: boot.env, ports: boot.ports, exited, elapsed: Date.now() - started });
      if (verdict) return { ...verdict, seconds: (Date.now() - started) / 1000, logs: tail(logs || await containerLogs(name), 60) };
    }
  } finally {
    await docker(["rm", "-f", name]);
  }
}

/** Build and boot everything `prepared` lists; returns { builds, boots }. */
export async function bootAll(prepared, options) {
  const preloadDir = await mkdtemp(join(options.temp, "preload-"));
  await copyFile(join(HERE, "preload.mjs"), join(preloadDir, "preload.mjs"));
  await chmod(preloadDir, 0o755);
  const builds = {};
  for (const build of prepared.builds) {
    builds[build.id] = await buildImage(build, options);
    console.log(`Build ${build.image} (${build.repository}@${build.commit.slice(0, 7)}): ${builds[build.id].ok ? "ok" : "failed"} in ${builds[build.id].seconds}s`);
  }
  const boots = {};
  for (const boot of prepared.boots) {
    const build = builds[boot.build];
    if (!build?.ok) continue;
    boots[boot.id] = await bootOne(boot, build, { temp: options.temp, preloadDir });
    console.log(`Boot ${boot.environment} ${boot.workload}/${boot.container}${boot.side ? ` (${boot.side})` : ""}: ${boots[boot.id].status} in ${boots[boot.id].seconds ?? 0}s`);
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
  const file = join(env.OUT, "collect", "config", "results.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(results, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
