// Usage list (ENG-5852): which RPCs, message fields, enum values and Restate
// handlers a repository's TypeScript uses and provides, and which env var each
// client's URL comes from. The compat checks (ENG-5019) read it.
//
// It resolves names with the TypeScript type checker and keeps those whose
// declaration carries protobuf-es's `@generated from` comment. Each released
// package ships the same analysis as dist/proto-usage.json (empty when it uses
// nothing), per exported member, so a service inherits only what it
// references, at the version it installed. A wrapper released without one is
// a manifest-missing gap naming that version and its source commit: unknown,
// never "uses nothing".
//
// projects.mjs finds and loads projects, analyze.mjs runs one project's passes
// (trace.mjs, uses.mjs, wrappers.mjs over members.mjs), report.mjs writes.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { analyzeProject } from "./analyze.mjs";
import { findProjects } from "./projects.mjs";
import { manifestOf, report } from "./report.mjs";

export { analyzeProject } from "./analyze.mjs";
export { closure } from "./members.mjs";
export { findProjects } from "./projects.mjs";
export { MANIFEST_PATH, manifestOf, report, TOOL_VERSION } from "./report.mjs";

/** Analyze every TypeScript project of a checkout, its own packages before the projects that use them. */
export function analyzeCheckout(root) {
  const manifests = new Map();
  return findProjects(root).map((dir) => {
    const analysis = analyzeProject(dir, { root, manifests });
    manifests.set(analysis.project.dir, manifestOf(analysis));
    return analysis;
  });
}

/** A checkout's usage list: what the compat checks read, cached per commit and TOOL_VERSION. */
export const extractUsage = (root) => report(analyzeCheckout(root));

/**
 * The usage list each package of a checkout publishes, by package name. One
 * that uses no other service's API ships an empty list: a consumer can then
 * tell "uses nothing" from a release that predates usage lists.
 */
export const packageManifests = (root) => new Map(analyzeCheckout(root).map((analysis) => [analysis.project.name, manifestOf(analysis)]));

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, dir] = process.argv.slice(2);
  if (command === "repo" && dir) console.log(JSON.stringify(extractUsage(dir), null, 2));
  else if (command === "manifests" && dir) console.log(JSON.stringify(Object.fromEntries(packageManifests(dir)), null, 2));
  else {
    console.error("Usage: proto-usage.mjs repo <checkout> | manifests <checkout>");
    process.exit(2);
  }
}
