// Which Dockerfile builds each image a repository publishes (ENG-5027). Every
// service publishes through buildspace's publish-image.yml, so its workflows
// name each image with its Dockerfile, often through a matrix:
//
//   uses: photon-hq/buildspace/.github/workflows/publish-image.yml@<sha>
//   with: { image: ${{ matrix.image }}, dockerfile: ${{ matrix.dockerfile }} }
//
// `apps.<app>.images` in .github/compat.yaml covers a repository that does not.
import { parseYaml } from "../../blocks/check-production-dependencies/lockfiles.mjs";

const PUBLISH = /^photon-hq\/buildspace\/\.github\/workflows\/publish-image\.yml@/;
const EXPRESSION = /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g;

/** The rows a job's matrix expands to: `include` rows, or the product of its lists. */
function rows(matrix) {
  if (!matrix || typeof matrix !== "object") return [{}];
  const lists = Object.entries(matrix).filter(([key, value]) => key !== "include" && key !== "exclude" && Array.isArray(value));
  let product = [{}];
  for (const [key, values] of lists) product = product.flatMap((row) => values.map((value) => ({ ...row, [key]: value })));
  const include = Array.isArray(matrix.include) ? matrix.include : [];
  return lists.length ? [...product, ...include] : include.length ? include : [{}];
}

/** A value with its matrix expressions filled in; undefined when one is left. */
const fill = (value, row) => {
  if (typeof value !== "string") return value === undefined ? undefined : String(value);
  const filled = value.replace(EXPRESSION, (whole, key) => (row[key] === undefined ? whole : String(row[key])));
  return filled.includes("${{") ? undefined : filled;
};

/**
 * Map image name -> { dockerfile, context, buildArgs } from workflow files,
 * `{ path: text }`. Build arguments that are expressions are left out.
 */
export function publishedImages(workflows) {
  const images = new Map();
  for (const text of Object.values(workflows)) {
    let workflow;
    try {
      workflow = parseYaml(text);
    } catch {
      continue;
    }
    for (const job of Object.values(workflow?.jobs ?? {})) {
      if (typeof job?.uses !== "string" || !PUBLISH.test(job.uses)) continue;
      for (const row of rows(job.strategy?.matrix)) {
        const image = fill(job.with?.image, row);
        const dockerfile = fill(job.with?.dockerfile, row);
        if (!image || !dockerfile || images.has(image)) continue;
        const buildArgs = String(job.with?.["build-args"] ?? "").split("\n").map((line) => fill(line.trim(), row))
          .filter((line) => line && /^[A-Za-z_][A-Za-z0-9_]*=/.test(line));
        images.set(image, { dockerfile, context: fill(job.with?.context, row) ?? ".", buildArgs });
      }
    }
  }
  return images;
}

/** The image name a container runs: the last path segment, without tag or digest. */
export const imageName = (reference) => String(reference).split("@")[0].replace(/:[^/:]*$/, "").split("/").pop();

/** The image's sha256 digest, when the reference pins one. */
export const imageDigest = (reference) => /@sha256:([0-9a-f]{64})$/.exec(String(reference))?.[1];

/** Whether a Dockerfile's final stage runs on a Node.js base image. */
export function runsNode(dockerfile) {
  const from = [...String(dockerfile).matchAll(/^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gim)];
  if (!from.length) return false;
  // A final stage FROM an earlier stage inherits that stage's base.
  const stages = new Map();
  for (const [, base, alias] of from) stages.set(alias?.toLowerCase(), stages.get(base.toLowerCase()) ?? base);
  const last = from.at(-1);
  const base = stages.get(last[2]?.toLowerCase()) ?? stages.get(last[1].toLowerCase()) ?? last[1];
  return /(^|\/)node(js)?[\w.-]*(:|@|$)/i.test(base);
}
