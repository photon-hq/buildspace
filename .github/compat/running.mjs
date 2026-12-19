// Which commits of a service run in an environment, from M1's data: the commit
// application-manifest declares in deployment-ref.yaml, confirmed by the GitHub
// Deployment ArgoCD writes in the source repository (ENG-5019).
import { ENVIRONMENTS, parseDeploymentRef } from "../package-consumers/consumers.mjs";

export const MANIFEST = "photon-hq/application-manifest";
export const ARGO = "argocd-photon[bot]";
export const ROOTS = Object.fromEntries(ENVIRONMENTS);

// The environment ArgoCD names its GitHub Deployments after: Oregon's names
// production's `production-usw2/<service>` (M1, application-manifest
// scripts/release-record/model.mjs `receiptEnvironment`).
export const RECEIPT_ENVIRONMENTS = { production: "production-usw2", staging: "staging" };

export const manifestPath = (environment, service) => `${ROOTS[environment]}/${service}/deployment-ref.yaml`;

// Copied from application-manifest scripts/release-record/model.mjs (M1).
// Argo's deployment status reads "Deployed <list>": full repo@sha256:<64 hex>
// entries, or (photon-deployed-build-v2) 12-hex prefixes. Every listed digest
// must belong to the new version; images only a hook Job runs are never listed.
export function deployedDigestsMatch(description, digests) {
  const listed = /^Deployed\s+(.+)$/u.exec(description?.trim() ?? "")?.[1].split(",").map((entry) => entry.trim()) ?? [];
  const hexes = listed.map((entry) => /sha256:([0-9a-f]{64})$/u.exec(entry)?.[1] ?? (/^[0-9a-f]{12}$/u.test(entry) ? entry : undefined));
  return hexes.length > 0 && hexes.every((hex) => hex && digests.some((digest) => digest.startsWith(hex)));
}

/** Whether ArgoCD reported the declared commit deployed with its images. */
export async function confirmed(api, environment, service, deployment) {
  const receipt = `${RECEIPT_ENVIRONMENTS[environment] ?? environment}/${service}`;
  const query = `sha=${deployment.ref}&environment=${encodeURIComponent(receipt)}&per_page=100`;
  for (const entry of (await api(`repos/${deployment.repository}/deployments?${query}`)) ?? []) {
    if (entry.creator?.login !== ARGO) continue;
    const statuses = (await api(`repos/${deployment.repository}/deployments/${entry.id}/statuses?per_page=100`)) ?? [];
    if (statuses.some((status) => status.creator?.login === ARGO && status.state === "success" && deployedDigestsMatch(status.description, deployment.digests)))
      return true;
  }
  return false;
}

/** How many changes of deployment-ref.yaml to look back for a confirmed deployment. */
export const HISTORY = 20;

/**
 * The commits a service may run: { commits, confirmation, previousUnknown? }.
 * A confirmed deployment runs its declared commit. Until ArgoCD confirms it,
 * every commit declared since the last confirmed deployment may still run, that
 * one included: A confirmed, then B and C declared, may run C, B or A.
 * `confirmation` is the declared commit's: "confirmed", "unconfirmed", or
 * "unknown" when its Deployment or the history could not be read.
 * `previousUnknown` means a commit that may still run is missing from
 * `commits`: the history was unreadable, its last HISTORY changes held no
 * confirmed deployment, or an earlier one came from another repository.
 * `remember(entry, ask)` may answer for `ask` from what an earlier run learned.
 */
export async function runningCommits(api, environment, service, deployment, remember = (entry, ask) => ask()) {
  // An unreadable Deployment counts as unconfirmed: it can only add commits. What `remember`
  // itself throws is not GitHub's answer, and reaches the caller.
  const isConfirmed = (entry) => remember(entry, () => confirmed(api, environment, service, entry).catch(() => undefined));
  const latest = await isConfirmed(deployment);
  if (latest) return { commits: [deployment.ref], confirmation: "confirmed" };
  const confirmation = latest === false ? "unconfirmed" : "unknown";
  const commits = [deployment.ref];
  const unknown = { commits, confirmation: "unknown", previousUnknown: true };
  const path = manifestPath(environment, service);
  try {
    const history = (await api(`repos/${MANIFEST}/commits?sha=main&path=${encodeURIComponent(path)}&per_page=${HISTORY}`)) ?? [];
    for (const { sha } of history.slice(1)) {
      const before = parseDeploymentRef(await api(`repos/${MANIFEST}/contents/${path}?ref=${sha}`, "application/vnd.github.raw+json"));
      if (before?.repository !== deployment.repository) return unknown;
      if (!commits.includes(before.ref)) commits.push(before.ref);
      if (await isConfirmed(before)) return { commits, confirmation };
    }
    // The whole history was read: nothing ran before its first deployment.
    return history.length < HISTORY ? { commits, confirmation } : unknown;
  } catch {
    return unknown;
  }
}

/**
 * The usage list of every commit `app` may run in `environment`, for a check
 * that reports only what a change adds. Undefined when one of them is unknown
 * or cannot be read: then nothing is known to have been there before.
 */
export async function runningUsage(ctx, usageOf, environment, app) {
  const running = await ctx.runningCommits(environment, app).catch(() => ({ previousUnknown: true }));
  if (running.previousUnknown) return undefined;
  const lists = [];
  for (const sha of running.commits) {
    try {
      lists.push(await usageOf(ctx, ctx.deployments[environment][app].repository, sha));
    } catch (error) {
      console.log(`::notice::${environment}/${app} runs ${sha.slice(0, 7)}, whose usage list cannot be read, so every result is reported (${error.message.split("\n")[0]})`);
      return undefined;
    }
  }
  return lists;
}

/** What every one of `sets` holds; nothing when there is none. */
export const inAll = (sets) => sets.length ? sets.reduce((all, set) => new Set([...all].filter((key) => set.has(key)))) : new Set();
