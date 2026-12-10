// Config check (ENG-5027): start each workload's real entry point with the
// variables its environment gives it, and report the variable and code location
// that stop it. Non-secret values come from application-manifest, secrets are
// fakes (config-check/fakes.mjs), and every outbound connection is refused.
// Listening on every declared port passes; so does a worker with no port that
// stays up. The boot runs in the `config-boot` job (config-check/boot.mjs),
// never in this one:
//
// - plan: `prepare` reads the manifest and lists what to build and boot;
// - config-boot: builds the images and boots them with no network;
// - check: `evaluate` turns its results into findings.
//
// On an application-manifest pull request it runs the other way round: every
// workload whose variables the change touches is booted at each commit its
// environment runs, with the manifest before and after the change. It fails
// only when the change stops one that started before.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseYaml } from "../../blocks/check-production-dependencies/lockfiles.mjs";
import { checkRule, fakeValue, fieldValue } from "../config-check/fakes.mjs";
import { locate } from "../config-check/diagnose.mjs";
import { imageDigest, imageName, publishedImages, runsNode } from "../config-check/images.mjs";
import { checkoutManifest, renderEnvironment, secretKeys, workloads } from "../manifest.mjs";
import { ROOTS } from "../running.mjs";

/** Workload kinds that keep running; a Job's configuration is out of scope (design 五). */
const BOOTED = new Set(["Deployment", "StatefulSet", "DaemonSet", "RestateDeployment"]);
/** At most this many boots per run; past it the check is undecided. */
export const MAX_BOOTS = 60;
export const RESULTS = join("config", "results.json");

const short = (sha) => String(sha ?? "").slice(0, 7);
const list = (names) => names.map((name) => `\`${name}\``).join(", ");

/** Read a repository at a commit: the local clone for this one, the API for others. */
function source(ctx, repository, sha) {
  if (repository === ctx.repository) {
    return {
      list: async () => (await ctx.git("ls-tree", "-r", "--name-only", "-z", sha)).split("\0").filter(Boolean),
      read: (path) => ctx.git("show", `${sha}:${path}`).catch(() => undefined),
    };
  }
  return { list: () => ctx.listFiles(repository, sha), read: (path) => ctx.readFile(repository, sha, path).catch(() => undefined) };
}

/** Image name -> { dockerfile, context, buildArgs } at a commit; `apps.<app>.images` wins. */
async function imagesAt(src, overrides = {}) {
  const files = (await src.list()).filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path));
  const workflows = Object.fromEntries(await Promise.all(files.map(async (path) => [path, (await src.read(path)) ?? ""])));
  const images = publishedImages(workflows);
  for (const [image, dockerfile] of Object.entries(overrides)) images.set(image, { dockerfile, context: ".", buildArgs: [] });
  return images;
}

/** A running commit's own fake-value rules; one it gets wrong is left out. */
async function fakesAt(src) {
  try {
    const fakes = parseYaml((await src.read(".github/compat.yaml")) ?? "")?.fakes ?? {};
    return Object.fromEntries(Object.entries(fakes).filter(([name, rule]) => {
      try {
        checkRule(name, rule);
        return true;
      } catch {
        return false;
      }
    }));
  } catch {
    return {};
  }
}

/**
 * What one container gets: its variables (secrets and pod fields faked), the
 * files its ConfigMap and Secret volumes hold, and the directories its other
 * volumes mount.
 */
export function containerSpec({ objects, workload, container, fakes }) {
  const env = {};
  const faked = [];
  const unknown = [...container.unknownEnvFrom];
  for (const [name, entry] of Object.entries(container.env)) {
    if (entry.value !== undefined) env[name] = entry.value;
    else if (entry.secret) {
      env[name] = fakeValue(name, fakes[name]);
      faked.push(name);
    } else if (entry.field) env[name] = fieldValue(entry.field, workload.name);
    else unknown.push(name);
  }
  const files = [];
  const dirs = [];
  for (const mount of container.volumeMounts) {
    const volume = workload.volumes.find((entry) => entry.name === mount.name) ?? {};
    let entries;
    if (volume.configMap) {
      const data = objects.find((object) => object.kind === "ConfigMap" && object.metadata.name === volume.configMap.name)?.data ?? {};
      entries = volume.configMap.items ? volume.configMap.items.map((item) => [item.path, data[item.key] ?? ""]) : Object.entries(data);
    } else if (volume.secret) {
      const keys = volume.secret.items ? volume.secret.items.map((item) => [item.path, item.key])
        : (secretKeys(objects, workload.namespace, volume.secret.secretName) ?? []).map((key) => [key, key]);
      entries = keys.map(([path, key]) => [path, fakeValue(key, fakes[key])]);
    }
    if (!entries) {
      if (!mount.subPath) dirs.push(mount.mountPath);
      continue;
    }
    if (mount.subPath) {
      const entry = entries.find(([path]) => path === mount.subPath);
      if (entry) files.push({ path: mount.mountPath, content: String(entry[1]) });
    } else {
      for (const [path, content] of entries) files.push({ path: `${mount.mountPath.replace(/\/$/, "")}/${path}`, content: String(content) });
    }
  }
  return {
    env, fakes: faked, unknown, files, dirs,
    ports: container.ports.map((port) => port.containerPort),
    command: container.command, args: container.args, workingDir: container.workingDir,
  };
}

/** What a change to the manifest can change about a container's start. */
const signature = (workload, container) => JSON.stringify({
  env: container.env, unknownEnvFrom: container.unknownEnvFrom, command: container.command, args: container.args,
  mounts: container.volumeMounts, volumes: workload.volumes.filter((volume) => container.volumeMounts.some((mount) => mount.name === volume.name)),
});

/**
 * The containers a manifest change touches: in a workload that keeps running
 * and existed before, whose variables, command or mounted volumes changed.
 * A workload or app that is added or removed starts nothing that ran before.
 */
export function touchedContainers(previous, objects) {
  const old = new Map(workloads(previous).map((workload) => [`${workload.kind}/${workload.name}`, workload]));
  return workloads(objects).filter((workload) => BOOTED.has(workload.kind)).flatMap((workload) => {
    const was = old.get(`${workload.kind}/${workload.name}`);
    return was ? workload.containers.flatMap((container) => {
      const prior = was.containers.find((entry) => entry.name === container.name);
      return prior && signature(was, prior) !== signature(workload, container) ? [{ workload, container, was, prior }] : [];
    }) : [];
  });
}

/** A retained Restate revision: it runs an older image, pinned by digest, until Restate drains it. */
const REVISION = "photon.codes/callback-revision";
const retained = (workload) => workload.labels?.[REVISION] !== undefined;

/** The workloads this check boots, with the containers an app's own images run. */
function bootable(objects, deployment, images) {
  return workloads(objects).filter((workload) => BOOTED.has(workload.kind) && !retained(workload)).flatMap((workload) => workload.containers
    .filter((container) => deployment.digests.includes(imageDigest(container.image)) || images.has(imageName(container.image)))
    .map((container) => ({ workload, container })));
}

/** Builds and boots, collected while preparing. */
function planner() {
  const builds = new Map();
  const boots = [];
  const problems = [];
  const nodes = new Map();
  return {
    builds, boots, problems,
    /** The build for an image at a commit, or undefined (with a problem) when it cannot be built or is not Node.js. */
    async build({ repository, sha, src, images, image, where }) {
      const key = `${repository}@${sha}:${image}`;
      if (builds.has(key)) return builds.get(key).id;
      const found = images.get(image);
      if (!found) {
        problems.push({ kind: "image-unknown", image, repository, sha, ...where });
        return undefined;
      }
      if (!nodes.has(key)) nodes.set(key, runsNode((await src.read(found.dockerfile)) ?? ""));
      // Only a Node.js process takes the preload; others are not checked (README).
      if (!nodes.get(key)) return undefined;
      const id = `b${builds.size + 1}`;
      builds.set(key, { id, repository, commit: sha, image, ...found });
      return id;
    },
  };
}

/** application-manifest at a ref, rendered for an environment: Map<app, objects | { error }>. */
function manifestRenderer(ctx) {
  const dirs = new Map();
  return async (ref, environment) => {
    if (!dirs.has(ref)) dirs.set(ref, checkoutManifest(ctx, ref));
    return renderEnvironment(await dirs.get(ref), environment);
  };
}

/** Before merging or promoting: the target environment's variables, this commit's code. */
async function prepareForward(ctx, render) {
  const plan = planner();
  const src = source(ctx, ctx.repository, ctx.commit);
  for (const environment of ctx.apps.length ? ctx.environments : []) {
    const rendered = await render("main", environment);
    for (const app of ctx.apps) {
      const deployment = ctx.deployments[environment]?.[app];
      const objects = rendered.get(app);
      if (!deployment || !objects) continue;
      const location = `application-manifest/${ROOTS[environment]}/${app}`;
      if (objects.error) {
        plan.problems.push({ kind: "manifest-unbuildable", app, environment, location, message: objects.error });
        continue;
      }
      const images = await imagesAt(src, ctx.config.apps[app]?.images);
      for (const { workload, container } of bootable(objects, deployment, images)) {
        const where = { app, environment, workload: workload.name, container: container.name, location };
        const build = await plan.build({ repository: ctx.repository, sha: ctx.commit, src, images, image: imageName(container.image), where });
        if (build) plan.boots.push({ id: `w${plan.boots.length + 1}`, build, ...where, kind: workload.kind, ...containerSpec({ objects, workload, container, fakes: ctx.config.fakes }) });
      }
    }
  }
  return { mode: "forward", builds: [...plan.builds.values()], boots: plan.boots, problems: plan.problems };
}

/** On an application-manifest pull request: every running commit of a touched workload, before and after. */
async function prepareReverse(ctx, render) {
  const plan = planner();
  for (const environment of Object.keys(ROOTS)) {
    const before = await render(ctx.manifest.base, environment);
    const after = await render(ctx.manifest.head, environment);
    for (const [app, objects] of after) {
      const previous = before.get(app);
      const deployment = ctx.deployments[environment]?.[app];
      if (!deployment || !previous || previous.error || objects.error) continue;
      const location = `${ROOTS[environment]}/${app}`;
      // Which commit a retained revision's digest was built from is not in the manifest.
      const all = touchedContainers(previous, objects);
      for (const { workload } of all.filter(({ workload }) => retained(workload)))
        plan.problems.push({ kind: "revision-unknown", app, environment, workload: workload.name, location });
      const touched = all.filter(({ workload }) => !retained(workload));
      if (!touched.length) continue;
      const running = await ctx.runningCommits(environment, app);
      if (running.previousUnknown) plan.problems.push({ kind: "history-unavailable", app, environment, location, sha: running.commits[0] });
      for (const sha of running.commits) {
        const src = source(ctx, deployment.repository, sha);
        const [images, fakes] = await Promise.all([imagesAt(src), fakesAt(src)]);
        for (const { workload, container, was, prior } of touched) {
          if (!deployment.digests.includes(imageDigest(container.image)) && !images.has(imageName(container.image))) continue;
          const where = { app, environment, workload: workload.name, container: container.name, location, repository: deployment.repository, sha };
          const build = await plan.build({ repository: deployment.repository, sha, src, images, image: imageName(container.image), where });
          if (!build) continue;
          for (const [side, objectsOf, w, c] of [["base", previous, was, prior], ["head", objects, workload, container]])
            plan.boots.push({ id: `w${plan.boots.length + 1}`, build, side, ...where, kind: w.kind, ...containerSpec({ objects: objectsOf, workload: w, container: c, fakes }) });
        }
      }
    }
  }
  return { mode: "reverse", builds: [...plan.builds.values()], boots: plan.boots, problems: plan.problems };
}

const describeVariables = ({ variables, guessed }) => {
  if (!variables?.length) return "";
  const missing = variables.filter((entry) => entry.state === "missing").map((entry) => entry.name);
  const invalid = variables.filter((entry) => entry.state === "invalid").map((entry) => entry.name);
  const parts = [missing.length && `${list(missing)} ${missing.length === 1 ? "is" : "are"} not set`, invalid.length && `${list(invalid)} ${invalid.length === 1 ? "is" : "are"} set but rejected`].filter(Boolean);
  return guessed ? `it read ${list(variables.map((entry) => entry.name))} unset, so probably one of them` : parts.join("; ");
};

const UNDECIDED = { "needs-connection": "needs-connection", timeout: "no-listen", error: "boot-error" };

export default {
  id: "config",
  title: "Config",
  mode: "hint",
  applies: (repo) => Boolean(repo.manifest) || repo.apps.length > 0,

  /** `render` stands in for application-manifest in tests. */
  async prepare(ctx, { render = manifestRenderer(ctx) } = {}) {
    const prepared = ctx.manifest ? await prepareReverse(ctx, render) : await prepareForward(ctx, render);
    if (prepared.boots.length > MAX_BOOTS) {
      prepared.problems.push({ kind: "too-many", count: prepared.boots.length });
      prepared.boots = prepared.boots.slice(0, MAX_BOOTS);
    }
    return prepared;
  },

  async evaluate(ctx) {
    const findings = [];
    const unmet = [];
    const prepared = ctx.prepared;
    if (!prepared || prepared.error) return { inconclusive: [{ kind: "prepare-failed", message: prepared?.error ?? "the plan prepared nothing" }] };
    const inconclusive = [...prepared.problems];
    if (!prepared.boots.length) return { findings, inconclusive, unmet };
    let results;
    try {
      results = JSON.parse(await readFile(join(ctx.collect, RESULTS), "utf8"));
    } catch {
      return { findings, inconclusive: [...inconclusive, { kind: "no-boot-results" }], unmet };
    }
    const builds = new Map(prepared.builds.map((build) => [build.id, build]));
    const files = new Map();
    const filesAt = (repository, sha) => {
      const key = `${repository}@${sha}`;
      if (!files.has(key)) files.set(key, source(ctx, repository, sha).list().catch(() => []));
      return files.get(key);
    };
    const reported = new Set();
    const undecided = async (boot, result, build) => {
      if (!build.ok) {
        if (!reported.has(boot.build)) inconclusive.push({ kind: "build-failed", image: builds.get(boot.build).image, message: build.error, app: boot.app, environment: boot.environment, location: builds.get(boot.build).dockerfile });
        reported.add(boot.build);
        return true;
      }
      if (!result) {
        inconclusive.push({ kind: "boot-error", app: boot.app, environment: boot.environment, workload: boot.workload, location: boot.location, message: "no result" });
        return true;
      }
      if (UNDECIDED[result.status]) {
        inconclusive.push({ kind: UNDECIDED[result.status], app: boot.app, environment: boot.environment, workload: boot.workload, location: boot.location, ...result });
        return true;
      }
      return false;
    };
    const started = (result) => result && ["listening", "running"].includes(result.status);

    if (prepared.mode === "forward") {
      for (const boot of prepared.boots) {
        const result = results.boots?.[boot.id];
        if (await undecided(boot, result, results.builds?.[boot.build] ?? { ok: false, error: "not built" })) continue;
        if (started(result)) continue;
        const names = (result.variables ?? []).map((entry) => entry.name);
        const where = { app: boot.app, environment: boot.environment, workload: boot.workload, container: boot.container };
        // A variable the manifest sets from a source it cannot read may be set after all.
        if (boot.unknown.length && result.variables?.some((entry) => entry.state === "missing")) {
          inconclusive.push({ kind: "unknown-source", ...where, location: boot.location, sources: boot.unknown, variables: result.variables, message: result.message });
          continue;
        }
        const code = locate(result.stack, await filesAt(ctx.repository, ctx.commit));
        if (names.length && !result.guessed && names.every((name) => boot.fakes.includes(name))) {
          inconclusive.push({ kind: "fake-rejected", ...where, location: code ?? boot.location, key: `${boot.environment}/${boot.workload}:${names.join(",")}`, variables: result.variables, message: result.message });
          continue;
        }
        findings.push({
          kind: "does-not-start", ...where, location: code ?? boot.location, manifest: boot.location,
          key: `${boot.environment}/${boot.workload}:${names.join(",") || "unknown"}`,
          variables: result.variables, guessed: result.guessed, message: result.message,
        });
        for (const entry of result.guessed ? [] : result.variables ?? [])
          unmet.push({ type: "manifest-env", environment: boot.environment, app: boot.app, workload: boot.workload, variable: entry.name });
      }
      return { findings, inconclusive, unmet };
    }

    const pairs = new Map();
    for (const boot of prepared.boots) {
      const key = `${boot.environment}/${boot.app}/${boot.sha}/${boot.workload}/${boot.container}`;
      pairs.set(key, { ...pairs.get(key), [boot.side]: boot });
    }
    for (const { base, head } of pairs.values()) {
      const before = results.boots?.[base.id];
      const after = results.boots?.[head.id];
      const build = results.builds?.[head.build] ?? { ok: false, error: "not built" };
      // A workload that did not start before the change is not this change's doing.
      if (!started(before)) continue;
      if (await undecided(head, after, build) || started(after)) continue;
      const names = (after.variables ?? []).map((entry) => entry.name);
      findings.push({
        kind: "manifest-stops-start", app: head.app, environment: head.environment, workload: head.workload, container: head.container,
        location: head.location, sha: head.sha, repository: head.repository,
        key: `${head.environment}/${head.workload}:${names.join(",") || "unknown"}`,
        code: locate(after.stack, await filesAt(head.repository, head.sha)),
        variables: after.variables, guessed: after.guessed, message: after.message,
      });
      unmet.push({ type: "running-commits", environment: head.environment, app: head.app, repository: head.repository });
    }
    return { findings, inconclusive, unmet };
  },

  guidance: {
    "does-not-start": (finding) => ({
      problem: `${finding.environment}'s \`${finding.workload}\` does not start${describeVariables(finding) ? `: ${describeVariables(finding)}` : ""} (\`${finding.message}\`)`,
      action: finding.variables?.length && !finding.guessed
        ? `Set ${list(finding.variables.map((entry) => entry.name))} for \`${finding.workload}\` in application-manifest (${finding.manifest}) and merge that first, or stop requiring ${finding.variables.length === 1 ? "it" : "them"} here`
        : `Read the error at this location: the workload stops with ${finding.environment}'s variables, and application-manifest (${finding.manifest}) has to give it what it needs first`,
    }),
    "manifest-stops-start": (finding) => ({
      problem: `${finding.environment} runs ${finding.app} at \`${short(finding.sha)}\`, and its \`${finding.workload}\` does not start with this change${describeVariables(finding) ? `: ${describeVariables(finding)}` : ""} (\`${finding.message}\`${finding.code ? ` at ${finding.repository}/${finding.code}` : ""})`,
      action: `Keep the variable until a release of ${finding.app} that no longer needs it runs in ${finding.environment}`,
    }),
    "fake-rejected": (finding) => ({
      problem: `\`${finding.workload}\` rejected the check's fake value for ${list((finding.variables ?? []).map((entry) => entry.name))} (\`${finding.message}\`); the real one comes from a Secret`,
      action: "Declare the value's format under `fakes` in .github/compat.yaml (value, prefix, random or url)",
    }),
    "needs-connection": (finding) => ({
      problem: `${finding.environment}'s \`${finding.workload}\` stops at startup because it cannot reach ${finding.connection?.host}:${finding.connection?.port}; the check refuses every connection, so its variables were not judged`,
      action: "Nothing to fix in the configuration: the check cannot judge a workload that connects before it listens. This never blocks a merge",
    }),
    "no-listen": (finding) => ({
      problem: `${finding.environment}'s \`${finding.workload}\` did not listen on ${list((finding.ports ?? []).map(String))} within 90 seconds${finding.connection ? `; it last tried ${finding.connection.host}:${finding.connection.port}` : ""}`,
      action: "If it waits for a connection before it listens, the check cannot judge it; otherwise check its ports in application-manifest",
    }),
    "unknown-source": (finding) => ({
      problem: `\`${finding.workload}\` does not start without ${list((finding.variables ?? []).map((entry) => entry.name))}, which may come from ${list(finding.sources ?? [])}, whose keys application-manifest does not list`,
      action: "List the keys in the ExternalSecret's target template, or check the variable by hand",
    }),
    "boot-error": (finding) => ({
      problem: `\`${finding.workload}\` could not be started: ${finding.message}`,
      action: "Re-run the Config boot job; if it fails again, the check needs a fix in photon-hq/buildspace",
    }),
    "build-failed": (finding) => ({
      problem: `The image \`${finding.image}\` did not build: ${String(finding.message ?? "").split("\n").at(-1)}`,
      action: "Open the Config boot job's log; an image that does not build here fails the repository's own image build too",
    }),
    "image-unknown": (finding) => ({
      problem: `No workflow of ${finding.repository ?? "this repository"} publishes the image \`${finding.image}\` through buildspace's publish-image.yml`,
      action: `Name its Dockerfile under \`apps.${finding.app}.images\` in .github/compat.yaml`,
    }),
    "manifest-unbuildable": (finding) => ({
      problem: `\`kustomize build\` of ${finding.location} fails: ${finding.message}`,
      action: "Fix the app's kustomization in application-manifest",
    }),
    "history-unavailable": (finding) => ({
      problem: `${finding.environment} may still run ${finding.app} at a commit before \`${short(finding.sha)}\`, which could not be read`,
      action: "Run the check again; if it keeps failing, check that the Compat App can read application-manifest",
    }),
    "revision-unknown": (finding) => ({
      problem: `The change touches \`${finding.workload}\`, a retained Restate revision whose commit the manifest does not name, so it was not started`,
      action: "Check by hand that the revision starts without what this change removes",
    }),
    "too-many": (finding) => ({
      problem: `The change needs ${finding.count} boots; only the first ${MAX_BOOTS} ran`,
      action: "Split the change, or review the rest by hand",
    }),
    "no-boot-results": () => ({
      problem: "The Config boot job left no results",
      action: "Open the Config boot job's log; re-run it if it was cancelled or timed out",
    }),
    "prepare-failed": (finding) => ({
      problem: `The plan could not list what to boot: ${finding.message}`,
      action: "Re-run; if it fails again, the check needs a fix in photon-hq/buildspace",
    }),
  },
};

