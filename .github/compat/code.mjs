// Which code each image of a repository runs (ENG-5024), so a check reads a
// workload's calls from the code its image builds, not from the whole
// repository, and skips code no image builds (an archive, e2e, scripts).
//
// An image's Dockerfile builds one workspace package: the one its
// `pnpm --filter`, `turbo prune` or `--scope` names, else the nearest
// package.json above the Dockerfile. That package and every workspace package
// it depends on, transitively, is what the image runs. A Node.js Dockerfile
// with no package above it but the root's runs the whole repository; one on
// another base runs none of its TypeScript. Code in no workspace package but
// the root's may run in any image.
//
// `apps.<app>.images` in .github/compat.yaml names an image's Dockerfile, and
// code `apps.<app>.roles` paths claim is never left out.
import { dirname, matchesGlob } from "node:path";
import { parseYaml } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { CONFIG_PATH } from "./config.mjs";
import { imagesIn, runsNode, templateDockerfile } from "./config-check/images.mjs";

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
  // A package the Dockerfile names runs, whatever its base image (Bun, a custom Node base).
  let roots = named(text, packages);
  if (!roots.length && runsNode(text) === false) return [];
  const byDir = new Map(packages.map((pkg) => [pkg.dir, pkg]));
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
  let config;
  try {
    config = parseYaml((await src.read(CONFIG_PATH)) ?? "");
  } catch {
    // An invalid config is the plan's to report.
  }
  const apps = Object.values(config?.apps ?? {}).filter((app) => app && typeof app === "object");
  const overrides = Object.fromEntries(apps.flatMap((app) => Object.entries(app.images ?? {}).filter(([, dockerfile]) => typeof dockerfile === "string")));
  const claimed = apps.flatMap((app) => Object.values(app.roles ?? {}).flatMap((role) => (Array.isArray(role?.paths) ? role.paths : []).filter((glob) => typeof glob === "string")));
  const { paths, images: builds, templates: found } = await imagesIn(src, overrides);
  const images = Object.fromEntries([...builds].map(([image, build]) => [image, build.dockerfile]));
  const templates = found.map((template) => template.glob);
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
  const templated = paths.filter((path) => templates.some((glob) => matchesGlob(path, glob)) && !Object.values(images).includes(path));
  for (const dockerfile of new Set([...Object.values(images), ...templated])) dockerfiles[dockerfile] = dirsOf(dockerfile, (await src.read(dockerfile)) ?? "", packages);
  // Each named image, and each Dockerfile a template may build under a name only a run gives.
  const count = Object.keys(images).length + templated.length;
  return { images, templates, dockerfiles, packages: packages.map((pkg) => pkg.dir), claimed, count };
}

/** The directories `image` runs, or undefined when the map does not know it. */
export function dirsFor(code, image) {
  const dockerfile = code?.images?.[image] ?? templateDockerfile((code?.templates ?? []).map((glob) => ({ glob })), Object.keys(code?.dockerfiles ?? {}), image);
  return dockerfile ? code.dockerfiles[dockerfile] : undefined;
}

/** Whether an image that runs `dirs` runs `file`: one in them, or in no workspace package but the root's. */
export function runsIn(code, dirs, file) {
  return dirs.length > 0 && (covers(dirs, file) || !(code?.packages ?? []).some((dir) => dir !== "." && covers([dir], file)));
}

/** Whether some image may run `file`: true unless the map knows images and none runs it, and no role claims it. */
export function reached(code, file) {
  if (!Object.keys(code?.dockerfiles ?? {}).length) return true;
  return runsIn(code, Object.values(code.dockerfiles).flat(), file) || (code.claimed ?? []).some((glob) => matchesGlob(file, glob));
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
