// Which code each image of a repository runs (ENG-5024), so a check reads a
// workload's calls from the code its image builds, not from the whole
// repository, and skips code no image builds (an archive, e2e, scripts).
//
// An image's Dockerfile builds one workspace package: the one its
// `pnpm --filter`, `turbo prune` or `--scope` names, else the nearest
// package.json above the Dockerfile. That package and every workspace package
// it depends on, transitively, is what the image runs. A Dockerfile with no
// package above it but the root's runs the whole repository.
//
// `apps.<app>.roles` in .github/compat.yaml still wins where it is set.
import { dirname, matchesGlob } from "node:path";
import { parseYaml } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { CONFIG_PATH } from "./config.mjs";
import { imageTemplates, publishedImages, templateDockerfile } from "./config-check/images.mjs";

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const DEPENDENCIES = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** Whether `file` lies in one of `dirs` ("." is the whole repository). */
export const covers = (dirs, file) => dirs.some((dir) => dir === "." || file === dir || file.startsWith(`${dir}/`));

/** The workspace packages the Dockerfile's commands name, by name or by path. */
function named(text, packages) {
  const names = [...String(text).matchAll(/(?:--filter|--scope|\bturbo\s+prune)[=\s]+["']?([@\w./-]+?)(?:\.\.\.)?["']?(?=[\s;&|)\\]|$)/g)].map(([, name]) => name);
  return packages.filter((pkg) => names.some((name) => name === pkg.name || name.replace(/^\.\//, "") === pkg.dir));
}

/** The directories the image built by `dockerfile` runs. */
function dirsOf(dockerfile, text, packages) {
  const byDir = new Map(packages.map((pkg) => [pkg.dir, pkg]));
  let roots = named(text, packages);
  if (!roots.length) {
    for (let dir = dirname(dockerfile); dir !== "."; dir = dirname(dir)) {
      if (byDir.has(dir)) {
        roots = [byDir.get(dir)];
        break;
      }
    }
  }
  if (!roots.length) return ["."];
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const pkg = queue.shift();
    if (seen.has(pkg.dir)) continue;
    seen.add(pkg.dir);
    for (const name of pkg.deps) if (byName.has(name)) queue.push(byName.get(name));
  }
  return seen.has(".") ? ["."] : [...seen].sort();
}

/**
 * What a commit's images run, from its files `{ list(), read(path) }`:
 * { images: { image: dockerfile }, templates: [glob], dockerfiles: { dockerfile: [dir] }, packages: [dir] }.
 */
export async function codeMap(src) {
  const paths = await src.list();
  const workflows = Object.fromEntries(await Promise.all(paths.filter((path) => WORKFLOW.test(path)).map(async (path) => [path, (await src.read(path)) ?? ""])));
  const images = Object.fromEntries([...publishedImages(workflows)].map(([image, build]) => [image, build.dockerfile]));
  let config;
  try {
    config = parseYaml((await src.read(CONFIG_PATH)) ?? "");
  } catch {
    // An invalid config is the plan's to report.
  }
  for (const app of Object.values(config?.apps ?? {}))
    for (const [image, dockerfile] of Object.entries(app?.images ?? {})) if (typeof dockerfile === "string") images[image] = dockerfile;
  const templates = imageTemplates(workflows).map((template) => template.glob);
  const packages = [];
  for (const path of paths.filter((entry) => /(^|\/)package\.json$/.test(entry) && !entry.split("/").includes("node_modules"))) {
    try {
      const pkg = JSON.parse((await src.read(path)) ?? "");
      packages.push({ dir: dirname(path), name: pkg.name, deps: DEPENDENCIES.flatMap((field) => Object.keys(pkg[field] ?? {})) });
    } catch {
      // Not a package this reading can use.
    }
  }
  const dockerfiles = {};
  const built = new Set([...Object.values(images), ...paths.filter((path) => templates.some((glob) => matchesGlob(path, glob)))]);
  for (const dockerfile of built) dockerfiles[dockerfile] = dirsOf(dockerfile, (await src.read(dockerfile)) ?? "", packages);
  return { images, templates, dockerfiles, packages: packages.map((pkg) => pkg.dir) };
}

/** The directories `image` runs, or undefined when the map does not know it. */
export function dirsFor(code, image) {
  const dockerfile = code?.images?.[image] ?? templateDockerfile((code?.templates ?? []).map((glob) => ({ glob })), Object.keys(code?.dockerfiles ?? {}), image);
  return dockerfile ? code.dockerfiles[dockerfile] : undefined;
}

/** Whether some image may run `file`: true unless it lies in a package (not the root) no image builds. */
export function reached(code, file) {
  const dirs = Object.values(code?.dockerfiles ?? {}).flat();
  if (!dirs.length || covers(dirs, file)) return true;
  return !(code.packages ?? []).some((dir) => dir !== "." && covers([dir], file));
}

/**
 * A usage list without what lies in packages no image runs (each site there,
 * and each entry or gap left with no site), with the map kept as `code`.
 */
export function prune(usage, code) {
  if (!Object.keys(code?.dockerfiles ?? {}).length) return { ...usage, code };
  const keep = (sites) => sites.filter((site) => !site?.file || reached(code, site.file));
  const entries = (list) => (list ?? []).flatMap((entry) => {
    if (!Array.isArray(entry.sites) || !entry.sites.length) return [entry];
    const sites = keep(entry.sites);
    return sites.length ? [{ ...entry, sites }] : [];
  });
  const lists = (group) => Object.fromEntries(Object.entries(group ?? {}).map(([kind, list]) => [kind, entries(list)]));
  return { ...usage, uses: lists(usage.uses), provides: lists(usage.provides), bindings: entries(usage.bindings), gaps: entries(usage.gaps), code };
}

/** A checkout's files for codeMap. */
export function directorySource(dir, { git, readFile }) {
  return {
    list: async () => (await git(dir, "ls-files", "-z")).split("\0").filter(Boolean),
    read: (path) => readFile(`${dir}/${path}`, "utf8").catch(() => undefined),
  };
}
