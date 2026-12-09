// Which commits of a service run in an environment, from M1's data: the commit
// application-manifest declares in deployment-ref.yaml, confirmed by the GitHub
// Deployment ArgoCD writes in the source repository (ENG-5019).
import { ENVIRONMENTS, parseDeploymentRef } from "../package-consumers/consumers.mjs";

export const MANIFEST = "photon-hq/application-manifest";
export const ARGO = "argocd-photon[bot]";
export const ROOTS = Object.fromEntries(ENVIRONMENTS);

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
  const query = `sha=${deployment.ref}&environment=${encodeURIComponent(`${environment}/${service}`)}&per_page=100`;
  for (const entry of (await api(`repos/${deployment.repository}/deployments?${query}`)) ?? []) {
    if (entry.creator?.login !== ARGO) continue;
    const statuses = (await api(`repos/${deployment.repository}/deployments/${entry.id}/statuses?per_page=100`)) ?? [];
    if (statuses.some((status) => status.creator?.login === ARGO && status.state === "success" && deployedDigestsMatch(status.description, deployment.digests)))
      return true;
  }
  return false;
}

/** The commit deployment-ref.yaml declared before its latest change, if it came from the same repository. */
export async function previousRef(api, environment, service, deployment) {
  const path = manifestPath(environment, service);
  const commits = (await api(`repos/${MANIFEST}/commits?sha=main&path=${encodeURIComponent(path)}&per_page=2`)) ?? [];
  if (commits.length < 2) return undefined;
  const before = parseDeploymentRef(await api(`repos/${MANIFEST}/contents/${path}?ref=${commits[1].sha}`, "application/vnd.github.raw+json"));
  return before?.repository === deployment.repository && before.ref !== deployment.ref ? before.ref : undefined;
}

/**
 * The commits a service runs: { commits, confirmation }. A confirmed deployment
 * runs its declared commit. Until ArgoCD confirms it (a rollout in progress, or
 * one that failed) the previous commit may still run, so both count.
 * `confirmation` is "confirmed", "unconfirmed", or "unknown" when the
 * Deployment or the previous commit could not be read; `previousUnknown` marks
 * the latter, where a commit that may still run is missing from `commits`.
 */
export async function runningCommits(api, environment, service, deployment) {
  let confirmation;
  try {
    confirmation = (await confirmed(api, environment, service, deployment)) ? "confirmed" : "unconfirmed";
  } catch {
    confirmation = "unknown";
  }
  if (confirmation === "confirmed") return { commits: [deployment.ref], confirmation };
  // An unreadable history leaves the previous commit unknown; the declared one is still checked.
  try {
    const previous = await previousRef(api, environment, service, deployment);
    return { commits: previous ? [deployment.ref, previous] : [deployment.ref], confirmation };
  } catch {
    return { commits: [deployment.ref], confirmation: "unknown", previousUnknown: true };
  }
}
