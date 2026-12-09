// The framework's sample check (ENG-5019): every commit an environment runs of
// this repository's apps must be in the checked commit. One that is not is
// usually a hotfix that never reached main, and releasing this commit drops it.
// It stays a hint: a rollback to the previous Freight never contains the commit
// it removes. A real compatibility check is what becomes required.
import { manifestPath } from "../running.mjs";

const short = (sha) => sha.slice(0, 7);

export default {
  id: "running-commit",
  title: "Running commit",
  mode: "hint",
  // main reaches production next, so a merge already looks at production.
  environments: { staging: ["staging", "production"], production: ["production"] },
  applies: (repo) => repo.apps.length > 0,

  async evaluate(ctx) {
    const findings = [];
    const inconclusive = [];
    const unmet = [];
    for (const app of ctx.apps) {
      for (const environment of ctx.environments) {
        if (!ctx.deployments[environment]?.[app]) continue;
        const { commits, previousUnknown } = await ctx.runningCommits(environment, app);
        const location = `application-manifest/${manifestPath(environment, app)}`;
        // A rollout ArgoCD has not confirmed may still run a commit we could not read.
        if (previousUnknown) inconclusive.push({ kind: "history-unavailable", app, environment, sha: commits[0], location });
        for (const sha of commits) {
          const where = { app, environment, sha, location };
          if (!(await ctx.hasCommit(sha))) inconclusive.push({ kind: "commit-unavailable", ...where });
          else if (!(await ctx.isAncestor(sha, ctx.commit))) {
            findings.push({ kind: "not-contained", key: `${environment}/${app}@${sha}`, ...where });
            unmet.push({ type: "contains", repository: ctx.repository, branch: ctx.branch, commit: sha });
          }
        }
      }
    }
    return { findings, inconclusive, unmet };
  },

  guidance: {
    "not-contained": (finding, ctx) => ({
      problem: `${finding.environment} runs ${finding.app} at \`${short(finding.sha)}\`, which ${ctx.pr ? "this pull request" : "this commit"} does not contain`,
      action: `Merge the branch holding \`${short(finding.sha)}\` (usually a hotfix) into ${ctx.branch} first; releasing without it drops that change`,
    }),
    "commit-unavailable": (finding) => ({
      problem: `${finding.environment} runs ${finding.app} at \`${short(finding.sha)}\`, which no branch of this repository holds`,
      action: "Push the branch that holds it, or correct deployment-ref.yaml in application-manifest",
    }),
    "history-unavailable": (finding) => ({
      problem: `${finding.environment} may still run ${finding.app} at the commit declared before \`${short(finding.sha)}\`, but its history in application-manifest could not be read`,
      action: "Run the check again; if it keeps failing, check that the Compat App can read application-manifest",
    }),
  },
};
