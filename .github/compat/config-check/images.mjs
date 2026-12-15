// Which Dockerfile builds each image a repository publishes (ENG-5027). Every
// service publishes through buildspace's publish-image.yml, so its workflows
// name each image with its Dockerfile, often through a matrix:
//
//   uses: photon-hq/buildspace/.github/workflows/publish-image.yml@<sha>
//   with: { image: ${{ matrix.image }}, dockerfile: ${{ matrix.dockerfile }} }
//
// A matrix a run fills in (`fromJSON(needs.x.outputs.matrix)`) leaves the
// Dockerfile as a glob, matched to the image by directory name.
// `apps.<app>.images` in .github/compat.yaml covers a repository that does neither.
import { matchesGlob } from "node:path";
import { parseYaml } from "../../blocks/check-production-dependencies/lockfiles.mjs";

const PUBLISH = /^photon-hq\/buildspace\/\.github\/workflows\/publish-image\.yml@/;
const EXPRESSION = /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The rows a job's matrix expands to, as GitHub expands them: the product of
 * its lists less `exclude`, then each `include` entry added to every row
 * whose original values it keeps, or as a row of its own when it fits none.
 */
function rows(matrix) {
  if (!matrix || typeof matrix !== "object") return [{}];
  const lists = Object.entries(matrix).filter(([key, value]) => key !== "include" && key !== "exclude" && Array.isArray(value));
  const include = Array.isArray(matrix.include) ? matrix.include.filter((entry) => entry && typeof entry === "object") : [];
  if (!lists.length) return include.length ? include : [{}];
  let product = [{}];
  for (const [key, values] of lists) product = product.flatMap((row) => values.map((value) => ({ ...row, [key]: value })));
  const exclude = Array.isArray(matrix.exclude) ? matrix.exclude : [];
  product = product.filter((row) => !exclude.some((entry) => Object.entries(entry ?? {}).every(([key, value]) => same(row[key], value))));
  const original = new Set(lists.map(([key]) => key));
  const out = product.map((row) => ({ ...row }));
  for (const entry of include) {
    let added = false;
    product.forEach((row, i) => {
      if (Object.entries(entry).every(([key, value]) => !original.has(key) || same(row[key], value))) {
        Object.assign(out[i], entry);
        added = true;
      }
    });
    if (!added) out.push({ ...entry });
  }
  return out;
}

/** A path in the repository: relative, not leaving it, not read as a flag; throws otherwise. */
export function repositoryPath(path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.startsWith("-") || path.split(/[/\\]/).includes(".."))
    throw new Error(`${JSON.stringify(path)} is not a path inside the repository`);
  return path;
}

/** A value with its matrix expressions filled in; undefined when one is left. */
const fill = (value, row) => {
  if (typeof value !== "string") return value === undefined ? undefined : String(value);
  const filled = value.replace(EXPRESSION, (whole, key) => (row[key] === undefined ? whole : String(row[key])));
  return filled.includes("${{") ? undefined : filled;
};

/**
 * Which token a BuildKit secret gets, from its id or the expression a caller
 * passes it: "buf" (BUF_TOKEN), "packages" (a token that reads GitHub
 * Packages or repositories), or "fake" for anything else, so no token
 * reaches a service it was not meant for.
 */
export const secretKind = (text) => /buf/i.test(text) ? "buf"
  : /npm|node_auth|github|gh_|packages|read_token|github\.token/i.test(text) ? "packages" : "fake";

/** BuildKit secret ids a Dockerfile mounts; without an `id`, BuildKit takes the target's file name. */
export const mountedSecrets = (dockerfile) =>
  [...String(dockerfile).matchAll(/--mount=\S*type=secret\S*/g)].map(([mount]) =>
    /[=,]id=([^,\s]+)/.exec(mount)?.[1] ?? /[=,](?:target|dst|destination)=([^,\s]+)/.exec(mount)?.[1].split("/").pop()).filter(Boolean);

/** A publish job's BuildKit secrets for a matrix row, id -> kind: its `build-secrets` lines, and the minted App token's id. */
function jobSecrets(job, row) {
  const secrets = {};
  for (const line of String(job.secrets?.["build-secrets"] ?? "").split("\n")) {
    const match = /^\s*([^=\s]+)=(.*)$/.exec(line);
    const id = match && fill(match[1], row);
    if (id) secrets[id] = secretKind(`${id} ${match[2]}`);
  }
  if (String(job.with?.["app-token-repositories"] ?? "").trim()) {
    const id = fill(job.with?.["app-token-secret"] ?? "github_token", row);
    if (id) secrets[id] = "packages";
  }
  return secrets;
}

/** Every publish-image job of the workflow files, `{ path: text }`, with each row its matrix expands to. */
function* publishRows(workflows) {
  for (const text of Object.values(workflows)) {
    let workflow;
    try {
      workflow = parseYaml(text);
    } catch {
      continue;
    }
    for (const job of Object.values(workflow?.jobs ?? {}))
      if (typeof job?.uses === "string" && PUBLISH.test(job.uses)) for (const row of rows(job.strategy?.matrix)) yield { job, row };
  }
}

const isPath = (path) => {
  try {
    repositoryPath(path);
    return true;
  } catch {
    return false;
  }
};

const buildOf = (job, row, dockerfile, context) => ({
  dockerfile, context,
  buildArgs: String(job.with?.["build-args"] ?? "").split("\n").map((line) => fill(line.trim(), row))
    .filter((line) => line && /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)),
  secrets: jobSecrets(job, row),
});

/**
 * Map image name -> { dockerfile, context, buildArgs, secrets } from workflow
 * files, `{ path: text }`. Build arguments that are expressions are left out.
 */
export function publishedImages(workflows) {
  const images = new Map();
  for (const { job, row } of publishRows(workflows)) {
    const image = fill(job.with?.image, row);
    const dockerfile = fill(job.with?.dockerfile, row);
    const context = fill(job.with?.context, row) ?? ".";
    if (!image || !dockerfile || images.has(image) || !isPath(dockerfile) || !isPath(context)) continue;
    images.set(image, buildOf(job, row, dockerfile, context));
  }
  return images;
}

/**
 * Publish jobs whose image or Dockerfile only a run fills in, as a matrix read
 * from another job's output does (`fromJSON(needs.x.outputs.matrix)`): the
 * Dockerfile as a glob, each unknown part a `*`, with the rest of the build.
 */
export function imageTemplates(workflows) {
  const templates = [];
  for (const { job, row } of publishRows(workflows)) {
    const dockerfile = job.with?.dockerfile;
    if (typeof dockerfile !== "string" || (fill(job.with?.image, row) && fill(dockerfile, row))) continue;
    const glob = dockerfile.replace(/\$\{\{[^}]*\}\}/g, "*");
    const context = fill(job.with?.context, row) ?? ".";
    if (glob.includes("${{") || !isPath(glob) || !isPath(context)) continue;
    templates.push({ ...buildOf(job, row, glob, context), glob });
  }
  return templates;
}

/**
 * The Dockerfile a template builds `image` from: of the files its glob
 * matches, the one in a directory the image is named after (`apps/api/Dockerfile`
 * for `api` or `shop-api`); undefined when none or several are.
 */
export function templateDockerfile(templates, paths, image) {
  const named = paths.filter((path) => templates.some((template) => matchesGlob(path, template.glob))
    && path.split("/").slice(0, -1).some((part) => image === part || image.endsWith(`-${part}`)));
  return named.length === 1 ? named[0] : undefined;
}

/** The build of `image`: a publish job that names it, else a template's (see templateDockerfile). */
export function imageBuild(images, templates, paths, image) {
  if (images.has(image)) return images.get(image);
  const dockerfile = templateDockerfile(templates, paths, image);
  const template = dockerfile && templates.find((entry) => matchesGlob(dockerfile, entry.glob));
  return template && { dockerfile, context: template.context, buildArgs: template.buildArgs, secrets: template.secrets };
}

/** The image name a container runs: the last path segment, without tag or digest. */
export const imageName = (reference) => String(reference).split("@")[0].replace(/:[^/:]*$/, "").split("/").pop();

/** The image's sha256 digest, when the reference pins one. */
export const imageDigest = (reference) => /@sha256:([0-9a-f]{64})$/.exec(String(reference))?.[1];

/**
 * Whether a Dockerfile's final stage runs on a Node.js base image: true,
 * false, or undefined when its base cannot be told (no FROM, or an ARG
 * neither a default nor `buildArgs` fills).
 */
export function runsNode(dockerfile, buildArgs = []) {
  const text = String(dockerfile);
  const first = text.search(/^\s*FROM\s/im);
  if (first < 0) return undefined;
  // FROM lines see the ARGs declared before the first FROM.
  const args = new Map();
  for (const [, name, value] of text.slice(0, first).matchAll(/^\s*ARG\s+([A-Za-z_]\w*)(?:=(\S*))?/gm))
    args.set(name, value?.replace(/^(["'])(.*)\1$/, "$2"));
  for (const arg of buildArgs) {
    const name = arg.slice(0, arg.indexOf("="));
    if (args.has(name)) args.set(name, arg.slice(arg.indexOf("=") + 1));
  }
  const expand = (base) => base.replace(/\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)/g, (whole, braced, fallback, bare) => {
    const value = args.get(braced ?? bare);
    return value ? value : fallback ?? whole;
  });
  const from = [...text.matchAll(/^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gim)].map(([, base, alias]) => [, expand(base), alias]);
  // A final stage FROM an earlier stage inherits that stage's base.
  const stages = new Map();
  for (const [, base, alias] of from) stages.set(alias?.toLowerCase(), stages.get(base.toLowerCase()) ?? base);
  const last = from.at(-1);
  const base = stages.get(last[2]?.toLowerCase()) ?? stages.get(last[1].toLowerCase()) ?? last[1];
  if (base.includes("$")) return undefined;
  return /(^|\/)node(js)?[\w.-]*(:|@|$)/i.test(base);
}
