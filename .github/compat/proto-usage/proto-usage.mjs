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
import ts from "typescript";
import { analyzeProject, failedAnalysis } from "./analyze.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dependencyNames, findProjects, forgetPackages } from "./projects.mjs";
import { manifestOf, report } from "./report.mjs";

export { closure } from "./members.mjs";
export { TOOL_VERSION } from "./report.mjs";

/**
 * Analyze every TypeScript project of a checkout, its own packages before the
 * projects that use them. A project whose analysis throws is a gap of its own.
 */
export function analyzeCheckout(root) {
  forgetPackages();
  const manifests = new Map();
  const dirs = findProjects(root);
  // A package another project here depends on is used in ways its own analysis does not see.
  const used = new Set(dirs.flatMap((dir) => {
    try {
      return dependencyNames(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
    } catch {
      return []; // Its own analysis reports it.
    }
  }));
  return dirs.map((dir) => {
    let analysis;
    try {
      analysis = analyzeProject(dir, { root, manifests, used });
    } catch (error) {
      return failedAnalysis(dir, root, error);
    }
    manifests.set(analysis.project.dir, manifestOf(analysis));
    return analysis;
  });
}

/** A checkout's usage list: what the compat checks read. ENG-5853 caches it by commit and TOOL_VERSION. */
export const extractUsage = (root) => report(analyzeCheckout(root));

/**
 * The usage list each package of a checkout publishes, by package name. One
 * that uses no other service's API ships an empty list: a consumer can then
 * tell "uses nothing" from a release that predates usage lists. A project that
 * could not be analyzed has none, and `warn` hears why.
 */
export function packageManifests(root, { warn = () => {} } = {}) {
  const lists = new Map();
  for (const analysis of analyzeCheckout(root)) {
    if (analysis.failed) warn(`${analysis.project.name} could not be analyzed, so it has no usage list: ${analysis.failed}`);
    else lists.set(analysis.project.name, manifestOf(analysis));
  }
  return lists;
}

/**
 * Whether a script does nothing when it runs: no statement but an empty
 * `export {}`, which is all a build of types alone leaves in JavaScript.
 */
export function runsNothing(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest).statements.every((statement) =>
    ts.isExportDeclaration(statement) && !statement.moduleSpecifier && !!statement.exportClause &&
    ts.isNamedExports(statement.exportClause) && statement.exportClause.elements.length === 0);
}

/** The usage list of a package that uses and provides nothing. */
export const emptyManifest = (name, version) => manifestOf({ project: { name, version }, entries: new Map(), nodes: {} });

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, dir] = process.argv.slice(2);
  if (command === "repo" && dir) console.log(JSON.stringify(extractUsage(dir), null, 2));
  else if (command === "manifests" && dir) console.log(JSON.stringify(Object.fromEntries(packageManifests(dir)), null, 2));
  else {
    console.error("Usage: proto-usage.mjs repo <checkout> | manifests <checkout>");
    process.exit(2);
  }
}
