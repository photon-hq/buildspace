// An environment of application-manifest as the cluster sees it: every app's
// `kustomize build`, and the workloads in it with the env each container gets
// (ENG-5853; the config check, ENG-5027, boots the same workloads).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseAllDocuments } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { parseDeploymentRef } from "../package-consumers/consumers.mjs";
import { MANIFEST, ROOTS } from "./running.mjs";

const exec = promisify(execFile);

/** Run `fn` over `items`, `limit` at a time, keeping their order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const parseObjects = (text) => parseAllDocuments(text).map((doc) => doc.toJS()).filter((object) => object?.kind);

/**
 * Every app of `environment` in the application-manifest checkout `dir`: its
 * directory under the environment's root, built with kustomize. An app that
 * does not build maps to `{ error }`; Helm charts build through `helm`. `root` overrides the
 * environment's directory, for replaying a manifest from before a move.
 */
export async function renderEnvironment(dir, environment, { root = ROOTS[environment], kustomize = "kustomize" } = {}) {
  if (!root) throw new Error(`Unknown environment ${environment}`);
  const apps = (await readdir(join(dir, root), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, root, entry.name, "kustomization.yaml")))
    .map((entry) => entry.name).sort();
  const built = await mapLimit(apps, cpus().length, async (app) => {
    try {
      const { stdout } = await exec(kustomize, ["build", "--enable-helm", join(dir, root, app)], { maxBuffer: 256 * 1024 * 1024 });
      return parseObjects(stdout);
    } catch (error) {
      // No kustomize at all fails every app alike: not an app's problem.
      if (error.code === "ENOENT") throw error;
      return { error: (error.stderr || error.message).split("\n")[0] };
    }
  });
  return new Map(apps.map((app, i) => [app, built[i]]));
}

/** The pod template of a workload object, or undefined. */
export const podTemplate = (object) =>
  object.kind === "CronJob" ? object.spec?.jobTemplate?.spec?.template : object.spec?.template?.spec?.containers ? object.spec.template : undefined;

/** The keys a Secret named `name` will hold: from a Secret, or the ExternalSecret that makes it. */
export function secretKeys(objects, namespace, name) {
  for (const object of objects) {
    if (object.metadata?.namespace !== namespace && object.metadata?.namespace) continue;
    if (object.kind === "Secret" && object.metadata.name === name)
      return Object.keys({ ...object.data, ...object.stringData });
    if (object.kind === "ExternalSecret" && (object.spec?.target?.name ?? object.metadata.name) === name) {
      const template = object.spec?.target?.template;
      const data = (object.spec?.data ?? []).map((entry) => entry.secretKey);
      // A template replaces the store's keys, unless it merges with them.
      if (template?.data && template.mergePolicy !== "Merge") return Object.keys(template.data);
      // dataFrom takes whatever the store holds: unknown.
      if (object.spec?.dataFrom?.length) return undefined;
      return [...new Set([...Object.keys(template?.data ?? {}), ...data])];
    }
  }
  return undefined;
}

const FIELDS = { "metadata.namespace": (pod) => pod.namespace };

/** The ConfigMap named `name` that a pod in `namespace` sees. */
const configMap = (objects, namespace, name) => objects.find((object) => object.kind === "ConfigMap"
  && object.metadata.name === name && (!object.metadata.namespace || object.metadata.namespace === namespace));

/** What one env entry holds: { value }, { secret, from }, { field } or { unknown, from? }. */
function envValue(entry, { objects, namespace, labels }) {
  if (entry.value !== undefined) return { value: String(entry.value) };
  const from = entry.valueFrom ?? {};
  if (from.configMapKeyRef) {
    const map = configMap(objects, namespace, from.configMapKeyRef.name);
    const data = map?.data ?? {};
    return Object.hasOwn(data, from.configMapKeyRef.key) ? { value: String(data[from.configMapKeyRef.key]) } : { unknown: true };
  }
  if (from.secretKeyRef) return { secret: true, from: from.secretKeyRef.name };
  if (from.fieldRef) {
    const path = from.fieldRef.fieldPath;
    const label = /^metadata\.labels\['(.+)'\]$/.exec(path)?.[1];
    if (label !== undefined) return Object.hasOwn(labels, label) ? { value: String(labels[label]) } : { unknown: true };
    if (Object.hasOwn(FIELDS, path)) return { value: FIELDS[path]({ namespace }) };
    return { field: path };
  }
  if (from.resourceFieldRef) return { field: from.resourceFieldRef.resource };
  if (entry.valueFrom === undefined) return { value: "" };
  return { unknown: true };
}

/**
 * The workloads among an app's objects: every object with a pod template.
 * Each container's `env` maps a name to what it holds, later sources winning
 * as Kubernetes does (envFrom, then env). `unknownEnvFrom` lists sources
 * whose keys cannot be known, so any variable may come from them, and a
 * variable an earlier source set may have been replaced: it is unknown.
 */
export function workloads(objects) {
  const list = [];
  for (const object of objects) {
    const template = podTemplate(object);
    if (!template?.spec?.containers) continue;
    const namespace = object.metadata.namespace;
    const labels = template.metadata?.labels ?? {};
    const scope = { objects, namespace, labels };
    const containers = template.spec.containers.map((container) => {
      const env = {};
      const unknownEnvFrom = [];
      const unknown = (name) => {
        unknownEnvFrom.push(name);
        for (const key of Object.keys(env)) env[key] = { unknown: true, from: name };
      };
      for (const source of container.envFrom ?? []) {
        const prefix = source.prefix ?? "";
        if (source.configMapRef) {
          const map = configMap(objects, namespace, source.configMapRef.name);
          if (!map) unknown(source.configMapRef.name);
          for (const [key, value] of Object.entries(map?.data ?? {})) env[prefix + key] = { value: String(value) };
        } else if (source.secretRef) {
          const keys = secretKeys(objects, namespace, source.secretRef.name);
          if (!keys) unknown(source.secretRef.name);
          for (const key of keys ?? []) env[prefix + key] = { secret: true, from: source.secretRef.name };
        }
      }
      for (const entry of container.env ?? []) env[entry.name] = envValue(entry, scope);
      return {
        name: container.name, image: container.image, command: container.command, args: container.args,
        workingDir: container.workingDir,
        ports: (container.ports ?? []).filter((port) => (port.protocol ?? "TCP") === "TCP").map(({ name, containerPort }) => ({ name, containerPort })),
        volumeMounts: container.volumeMounts ?? [], env, unknownEnvFrom,
      };
    });
    list.push({
      kind: object.kind, name: object.metadata.name, namespace,
      serviceAccount: template.spec.serviceAccountName ?? template.spec.serviceAccount ?? "default",
      labels, volumes: template.spec.volumes ?? [],
      // A retained Restate revision names the commit it runs.
      version: object.metadata.labels?.["app.kubernetes.io/version"] ?? labels["app.kubernetes.io/version"],
      containers,
    });
  }
  return list;
}

/** Git with a GitHub token from the environment, never on the command line. */
function authedGit(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (token) {
    Object.assign(env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    });
  }
  return async (cwd, ...args) => (await exec("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/**
 * A directory holding application-manifest at `ref` (a sha or "main"). On an
 * application-manifest pull request the local clone has it; elsewhere it is
 * fetched with the Compat App token.
 */
export async function checkoutManifest(ctx, ref, { token = process.env.GH_TOKEN } = {}) {
  const dir = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "manifest-"));
  if (ctx.repository === MANIFEST && ref !== "main") {
    await ctx.git("worktree", "add", "--detach", dir, ref);
    return dir;
  }
  const git = authedGit(token);
  await git(dir, "init", "-q");
  await git(dir, "fetch", "-q", "--depth", "1", `https://github.com/${MANIFEST}`, ref);
  await git(dir, "checkout", "-q", "FETCH_HEAD");
  return dir;
}

/**
 * What a checkout of application-manifest declares in each environment:
 * { production: { <service>: { repository, ref, digests } }, staging: { ... } }.
 * consumers.mjs readDeployments answers the same with a GitHub request per
 * service; a fetch spends none of the token's hourly requests.
 */
export async function deploymentsIn(dir) {
  const deployments = {};
  for (const [environment, root] of Object.entries(ROOTS)) {
    const names = (await readdir(join(dir, root), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    deployments[environment] = {};
    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      const text = await readFile(join(dir, root, name, "deployment-ref.yaml"), "utf8").catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
      const deployment = parseDeploymentRef(text);
      if (deployment) deployments[environment][name] = deployment;
    }
  }
  return deployments;
}

export { authedGit };
