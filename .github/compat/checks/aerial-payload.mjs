// Aerial messages (ENG-5855): application-manifest's payload deployment gate,
// run on the pull requests of the services it inventories, so a writer that
// emits a marker a running reader cannot read is caught before merge rather
// than on the image's GitOps PR.
//
// The gate's code and inventory stay in application-manifest, their only copy:
// the check job fetches main there (PAYLOAD_GATE_DIR) and this module imports
// it. The gate reads the candidate commit's lockfile, its committed schema
// declarations and published package archives; it never runs the commit.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { github } from "../../package-consumers/consumers.mjs";
import { MANIFEST } from "../running.mjs";

export const INVENTORY = "payload-versioning/inventory.json";
const CLUSTERS = { staging: "photon-staging", production: "photon-production" };
const short = (sha) => (sha ?? "").slice(0, 7);
const commitOf = (image) => /([0-9a-f]{40})$/.exec(image ?? "")?.[1];
const first = (message) => String(message).split("\n")[0].slice(0, 300);

/** The inventory on application-manifest's main. */
async function readInventory() {
  const text = await github(process.env.GH_TOKEN)(`repos/${MANIFEST}/contents/${INVENTORY}?ref=main`, "application/vnd.github.raw+json");
  if (!text) throw new Error(`${INVENTORY} is missing on application-manifest main`);
  return JSON.parse(text);
}

/** The gate as application-manifest's main has it, from the check job's checkout. */
async function loadGate(dir = process.env.PAYLOAD_GATE_DIR) {
  if (!dir) throw new Error("application-manifest was not fetched");
  // The gate reads these names; the check job's tokens are the Compat App's.
  if (process.env.GH_TOKEN && !process.env.PAYLOAD_REPOSITORY_TOKEN) process.env.PAYLOAD_REPOSITORY_TOKEN = process.env.GH_TOKEN;
  if (process.env.PACKAGES_READ_TOKEN && !process.env.PAYLOAD_PACKAGES_READ_TOKEN) process.env.PAYLOAD_PACKAGES_READ_TOKEN = process.env.PACKAGES_READ_TOKEN;
  const load = (path) => import(pathToFileURL(join(dir, "scripts/payload-gate", path)).href);
  const [{ environments, checkEnvironment }, { evaluateCompatibility }, { resolveCapabilities }] =
    await Promise.all([load("check.mjs"), load("model.mjs"), load("resolve.mjs")]);
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    gate: { environments, checkEnvironment, evaluateCompatibility },
    resolve: resolveCapabilities,
    inventory: JSON.parse(readFileSync(join(dir, INVENTORY), "utf8")),
    ref: git("rev-parse", "HEAD").trim(),
    fileAt: (ref, path) => {
      try { return git("show", `${ref}:${path}`); } catch { return undefined; }
    },
  };
}

// The gate's messages (scripts/payload-gate/model.mjs, evaluateCompatibility).
// ponytail: matched by text; one the patterns miss is still reported, as
// `incompatible`. A structured result from the gate would replace these.
const MESSAGES = [
  [/^(?<app>\S+) emits (?<marker>\S+); running reader (?<peer>\S+) \((?<image>[^)]+)\) does not support it$/, "reader-missing"],
  [/^(?<app>\S+) does not support (?<marker>\S+) from running writer (?<peer>\S+) \((?<image>[^)]+)\)$/, "writer-unsupported"],
  [/^(?<app>\S+): no proven deployed reader for (?<marker>\S+)$/, "no-reader"],
  [/^(?<app>\S+) drops (?<marker>\S+), which its image on main \((?<image>[^)]+)\) reads; stored payloads may still carry it$/, "read-dropped"],
];
const UNKNOWN_BASELINE = /^(?<app>\S+): read support of its image on main is unknown: (?<message>.+)$/;

/** The surface the gate compares: an unchanged one cannot break anything new. */
const surface = (capability) => JSON.stringify(["reads", "writes", "readNamespaces", "writeNamespaces", "readKinds"].map((key) => capability[key] ?? null));

/** Where in the candidate commit a marker's declaration comes from. */
function locate(entry, candidate, marker, role) {
  if (role === "writes" && entry.capabilities?.path) return { location: entry.capabilities.path };
  const namespace = marker.split(".")[0];
  const packages = (candidate.packages ?? []).filter((item) => item.role === role);
  const own = packages.find((item) => item.package === `@photon-hq/${namespace}-aerial-contract`) ?? packages[0];
  if (!own) return { location: "pnpm-lock.yaml" };
  const location = own.workspace ? `${own.workspace}/${role === "writes" ? "emitted-schemas.json" : "native-read-schemas.json"}` : "pnpm-lock.yaml";
  return { location, source: `${own.package}@${own.version}` };
}

/**
 * Run the gate for `commit` of `repository` in each environment. Pure over
 * its inputs: `gate` holds the gate's exports, `resolve(entry, image)` its
 * capability resolver, `fileAt`/`ref` application-manifest's main.
 *
 * Mirrors `checkPlan` in application-manifest's scripts/payload-gate/check.mjs,
 * the source of truth: it takes the plan of a GitOps pull request, and here the
 * candidate is the image tag `:sha-<commit>` with no plan. Running is the image main
 * declares per cluster, and the candidate's surface is compared with that
 * image, not with the pull request's base.
 */
export async function evaluatePayload({ gate, resolve, inventory, fileAt, ref, repository, commit, environments }) {
  const findings = [];
  const inconclusive = [];
  const unmet = [];
  const views = gate.environments(inventory);
  // The images main declares in every cluster; the stand-in resolver only records them.
  const declared = (await gate.checkEnvironment(inventory, fileAt, ref, { capabilities: (entry, image) => ({ id: entry.id, image }) })).components;
  for (const environment of environments) {
    const cluster = CLUSTERS[environment];
    const view = views.find((item) => item.cluster === cluster);
    const own = view?.entries.filter((entry) => entry.repository === repository && !entry.retained) ?? [];
    if (!own.length) continue;
    const running = new Map();
    // An image main cannot name comes back from the gate already marked unknown.
    const current = (entry) => {
      if (!running.has(entry.id)) {
        const component = declared.find((item) => item.environment === cluster && item.id === entry.id);
        running.set(entry.id, component && component.image !== "unknown" ? resolve(entry, component.image) : Promise.resolve(component ?? { id: entry.id, image: "unknown", errors: [`${entry.id}: main declares no image`] }));
      }
      return running.get(entry.id);
    };
    const candidates = await Promise.all(own.map((entry) => resolve(entry, `${entry.image}:sha-${commit}`)));
    const failed = candidates.filter((candidate) => candidate.errors?.length);
    if (failed.length) {
      for (const candidate of failed)
        for (const message of candidate.errors) inconclusive.push({ kind: "unresolved", app: candidate.id, environment, message: first(message) });
      continue;
    }
    const before = await Promise.all(own.map(current));
    if (candidates.every((candidate, index) => !before[index].errors?.length && surface(candidate) === surface(before[index]))) continue;
    const peers = await Promise.all(view.entries.map(current));
    const decision = gate.evaluateCompatibility(candidates, [...peers, ...candidates], peers);
    const peerErrors = new Set(peers.flatMap((peer) => (peer.errors ?? []).map((error) => `${peer.id}: ${error}`)));
    // The model only reports a peer's errors when it reads or writes; one with
    // neither (a stand-in for an image main does not name) is undecided here.
    for (const peer of peers)
      if (peer.errors?.length && !peer.reads && !peer.writes)
        for (const message of peer.errors) inconclusive.push({ kind: "unresolved", app: peer.id, environment, message: first(message) });
    for (const failure of decision.failures) {
      const unknown = UNKNOWN_BASELINE.exec(failure)?.groups;
      if (peerErrors.has(failure) || unknown) {
        inconclusive.push({ kind: "unresolved", app: unknown?.app ?? failure.split(":")[0], environment, message: first(unknown?.message ?? failure.slice(failure.indexOf(":") + 2)) });
        continue;
      }
      const [groups, kind] = MESSAGES.map(([pattern, name]) => [pattern.exec(failure)?.groups, name]).find(([match]) => match) ?? [undefined, "incompatible"];
      const app = groups?.app ?? own[0].id;
      const entry = own.find((item) => item.id === app) ?? own[0];
      const candidate = candidates.find((item) => item.id === entry.id);
      const role = kind === "reader-missing" || kind === "no-reader" ? "writes" : "reads";
      const { location, source } = groups ? locate(entry, candidate, groups.marker, role) : { location: "pnpm-lock.yaml" };
      findings.push({
        kind, environment, app, location, key: `${environment}/${kind}/${groups ? [app, groups.marker, groups.peer].filter(Boolean).join("/") : failure}`,
        ...(groups?.marker && { marker: groups.marker }), ...(groups?.peer && { peer: groups.peer }),
        ...(groups?.image && { peerCommit: commitOf(groups.image) }), ...(source && { source }),
        ...(!groups && { message: first(failure) }),
      });
      if (kind === "reader-missing" || kind === "no-reader") unmet.push({ type: "payload-read", environment, marker: groups.marker, ...(groups.peer && { app: groups.peer }) });
    }
  }
  return { findings, inconclusive, unmet };
}

export function aerialPayload({ inventory = readInventory, gate = loadGate } = {}) {
  return {
    id: "aerial-payload",
    title: "Aerial messages",
    mode: "hint",
    // Merged code can reach production at any time, so a merge looks at both.
    environments: { staging: ["staging", "production"], production: ["production"] },
    // The services the gate inventories; application-manifest PRs run the gate itself.
    async applies(repo) {
      if (repo.manifest) return false;
      try {
        return (await inventory()).entries.some((entry) => entry.repository === repo.repository);
      } catch {
        // Undecided, not skipped: the check then says it could not read the gate.
        return true;
      }
    },

    async evaluate(ctx) {
      let loaded;
      try {
        loaded = await gate();
        return await evaluatePayload({ ...loaded, repository: ctx.repository, commit: ctx.commit, environments: ctx.environments });
      } catch (error) {
        return { inconclusive: [{ kind: "gate-unavailable", location: `application-manifest/${INVENTORY}`, message: first(error.message) }] };
      }
    },

    guidance: {
      "reader-missing": (finding) => ({
        problem: `${finding.app} would emit \`${finding.marker}\`, which ${finding.peer} running in ${finding.environment} (\`${short(finding.peerCommit)}\`) cannot read`,
        action: `Release a ${finding.peer} that reads \`${finding.marker}\` to ${finding.environment} first, or keep emitting the previous marker`,
      }),
      "writer-unsupported": (finding) => ({
        problem: `${finding.app} cannot read \`${finding.marker}\`, which ${finding.peer} running in ${finding.environment} (\`${short(finding.peerCommit)}\`) emits`,
        action: `Upgrade ${finding.source ? `\`${finding.source}\`` : "the reader package"} to a version that reads \`${finding.marker}\``,
      }),
      "no-reader": (finding) => ({
        problem: `${finding.app} would emit \`${finding.marker}\`, which nothing running in ${finding.environment} reads`,
        action: `Release a reader of \`${finding.marker}\` to ${finding.environment} first`,
      }),
      "read-dropped": (finding) => ({
        problem: `${finding.app} stops reading \`${finding.marker}\`, which its image in ${finding.environment} (\`${short(finding.peerCommit)}\`) reads; stored payloads may still carry it`,
        action: `Keep reading \`${finding.marker}\` until no stored payload carries it`,
      }),
      incompatible: (finding) => ({
        problem: `${finding.environment}: ${finding.message}`,
        action: "See payload-versioning/README.md in application-manifest for what the payload gate requires",
      }),
      unresolved: (finding) => ({
        problem: `Cannot tell what ${finding.app} reads or writes in ${finding.environment}: ${finding.message}`,
        action: "Run the check again; if it persists, fix the lockfile pin or schema declaration it names",
      }),
      "gate-unavailable": (finding) => ({
        problem: `Cannot run the payload gate from application-manifest: ${finding.message}`,
        action: "Run the check again; if it keeps failing, check that the Compat App can read application-manifest",
      }),
    },
  };
}

export default aerialPayload();
