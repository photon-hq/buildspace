// The analysis of one project: load it, index its values, walk its uses,
// and note the imports nothing can be seen through.
import { readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { isGeneratedFile, memberNameOf } from "./members.mjs";
import { dependencyNames, loadProgram, packageOf, posix, TEST_FILE } from "./projects.mjs";
import { keyOf } from "./report.mjs";
import { createTracer, indexValues } from "./trace.mjs";
import { walkUses } from "./uses.mjs";
import { createWrappers } from "./wrappers.mjs";

/**
 * Analyze the TypeScript project at `dir` (a package.json and a tsconfig).
 * `manifests` maps a package directory to its manifest, for the repository's
 * own packages analyzed before this one. Sites are relative to `root`.
 */
export function analyzeProject(projectDir, { root = projectDir, manifests = new Map(), used = new Set() } = {}) {
  // TypeScript names files by the path it was given; compare real paths throughout.
  const dir = realpathSync(projectDir);
  const realRoot = realpathSync(root);
  const project = packageOf(join(dir, "package.json"));
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  project.deps = dependencyNames(manifest);
  // Others may use what a published package exports, or one a project here depends on, in ways this analysis does not see.
  project.published = !manifest.private || used.has(manifest.name);
  const graph = memberGraph();
  const result = () => ({ project, nodes: graph.nodes, entries: graph.entries, satisfied: graph.satisfied });

  const { program, problems } = loadProgram(dir);
  if (!program) {
    graph.record("(module)", { type: "gap", gap: "tsconfig-unreadable", detail: problems.join("; ") }, { file: posix(relative(realRoot, dir)), line: 0 });
    return result();
  }
  const ctx = programContext({ program, dir, realRoot, project, manifests, ...graph });
  Object.assign(ctx, indexValues(ctx));
  Object.assign(ctx, createTracer(ctx));
  walkUses(ctx, createWrappers(ctx));
  unresolvedImports(ctx);
  return result();
}

/**
 * A project whose analysis threw: a gap where its use would be, and no
 * manifest. The other projects of the checkout are analyzed as before.
 */
export function failedAnalysis(projectDir, root, error) {
  const graph = memberGraph();
  const file = posix(relative(realpathSync(root), realpathSync(projectDir)));
  const detail = String(error?.message ?? error);
  graph.record("(module)", { type: "gap", gap: "analysis-failed", project: file, detail }, { file, line: 0 });
  return { project: { dir: projectDir, name: file, deps: [] }, failed: detail, nodes: graph.nodes, entries: graph.entries, satisfied: graph.satisfied };
}

/** Members, each with the entries it uses (and where), the members it reaches and the ones it implements. */
function memberGraph() {
  // No inherited keys: a member may be called `toString`.
  const nodes = Object.create(null);
  const entries = new Map();
  const satisfied = new Set();
  const node = (key) => (nodes[key] ??= { uses: new Map(), refs: new Set(), aliases: new Set() });
  const record = (owner, entry, site) => {
    const key = keyOf(entry);
    entries.set(key, entry);
    const uses = node(owner).uses;
    if (!uses.has(key)) uses.set(key, []);
    if (site) uses.get(key).push(site);
  };
  return { nodes, entries, satisfied, node, record };
}

/** What every pass reads of one loaded program: its own sources, sites, and how names and calls resolve. */
function programContext(base) {
  const { program, dir, realRoot } = base;
  const checker = program.getTypeChecker();
  // A workspace package's source reached through an import is that package's, not ours.
  const isOwn = (sf) => !sf.isDeclarationFile && sf.fileName.startsWith(dir + "/") && !sf.fileName.includes("/node_modules/") && packageOf(sf.fileName)?.dir === dir;
  const sources = program.getSourceFiles().filter((sf) => isOwn(sf) && !isGeneratedFile(sf) && !TEST_FILE.test(posix(relative(dir, sf.fileName))));
  const ownFile = new Set(sources.map((sf) => sf.fileName));
  const calleeDecl = (call) => checker.getResolvedSignature(call)?.declaration;
  return {
    ...base,
    checker,
    sources,
    isOwnDecl: (decl) => ownFile.has(decl.getSourceFile().fileName),
    site: (n, via) => {
      const sf = n.getSourceFile();
      return { file: posix(relative(realRoot, sf.fileName)), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, ...(via && { via }) };
    },
    sdkOf: (decl) => {
      const file = decl.getSourceFile().fileName;
      const pkg = packageOf(file);
      return pkg?.name ? `${pkg.name}@${pkg.version}` : `local:${posix(relative(dir, file))}`;
    },
    aliased: (symbol) => symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
    inPackage: (decl, pattern) => pattern.test(posix(decl.getSourceFile().fileName)),
    calleeDecl,
    calleeName: (call) => {
      const decl = calleeDecl(call);
      return decl?.name && ts.isIdentifier(decl.name) ? decl.name.text : memberNameOf(call.expression) ? memberNameOf(call.expression).text : ts.isIdentifier(call.expression) ? call.expression.text : null;
    },
  };
}

/** Imports that resolve to nothing leave their names typed `any`: nothing below them can be seen. */
function unresolvedImports({ program, checker, sources, record, site }) {
  for (const sf of sources) {
    for (const statement of sf.statements) {
      const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteralLike(specifier) || /\.(css|json|svg|png|txt|md)$/.test(specifier.text)) continue;
      if (!checker.getSymbolAtLocation(specifier) && !program.getResolvedModule?.(sf, specifier.text, undefined)?.resolvedModule)
        record("(module)", { type: "gap", gap: "module-unresolved", module: specifier.text }, site(specifier));
    }
  }
}
