// Every compat check, in the order the comment lists them. A check is
//
//   {
//     id, title,
//     mode: "hint" | "required",   // rollout state, set here and nowhere else
//     environments?: { staging: [...], production: [...] },  // default: the target alone
//     applies(repo) -> boolean | Promise<boolean>,  // repo: { repository, target, commit, git, apps, config, paths, manifest }; false lists it as skipped
//     prepare?(ctx) -> json,       // runs in plan; its answer is ctx.prepared (and the jobs' input)
//     evaluate(ctx) -> { findings, inconclusive, unmet, passed?, existing? },
//     guidance: { <kind>: (finding, ctx) => ({ problem, action }) },
//   }
//
// evaluate runs in a job that never runs the pull request's code; see README.
// A finding is { kind, location, key?, app?, environment?, ...data }: guidance
// turns it into the comment's problem and what to do, so every kind a check
// emits needs an entry. `inconclusive` holds findings of the same shape for
// what the check could not decide. `unmet` holds machine-readable conditions
// that would change the result, { type, ...fields }, for M4 to re-run on.
// `passed`, optional, holds what the check confirmed safe, { location, note,
// key? }: the comment lists it under "Checked and safe". `existing`,
// optional, holds findings the commit the environment runs has too: they are
// not this change's, so the comment only counts them.
import aerialPayload from "./aerial-payload.mjs";
import callAllowlist from "./call-allowlist.mjs";
import config from "./config.mjs";
import flagDeclarations from "./flag-declarations.mjs";
import migration from "./migration.mjs";
import protoCompat from "./proto-compat.mjs";
import providerReadiness from "./provider-readiness.mjs";
import publicRoutes from "./public-routes.mjs";
import runningCommit from "./running-commit.mjs";

export const CHECKS = [runningCommit, config, callAllowlist, providerReadiness, protoCompat, aerialPayload, migration, publicRoutes, flagDeclarations];
