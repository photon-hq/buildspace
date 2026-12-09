// Packages this one builds on: what a wrapper's manifest says its members use,
// and a gap for a wrapper released without one.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { closure, isGeneratedFile, memberKey, memberNameOf, isMemberName, ownerOf } from "./members.mjs";
import { installed, packageOf, posix } from "./projects.mjs";
import { FORMAT, keyOf, MANIFEST_PATH } from "./report.mjs";
import { asBindingOrigin, restateEntry } from "./trace.mjs";

export const INFRA = /^(@connectrpc|@bufbuild|@restatedev|@types)\/|^typescript$/;
export const RESTATE = /\/@restatedev\//;

const realCache = new Map();
export const real = (file) => realCache.get(file) ?? realCache.set(file, realpathSync(file)).get(file);

/**
 * A package whose JavaScript makes a Connect client, uses Restate, or
 * imports a package that does. Read from the JavaScript, as its types may
 * not show it; importing `ConnectError` alone does not count.
 */
function callsServices(pkgDir, cache, path = []) {
  if (cache.has(pkgDir)) return cache.get(pkgDir);
  if (path.includes(pkgDir)) return false;
  const imports = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== "node_modules") walk(join(dir, entry.name));
      else if (/\.[cm]?js$/.test(entry.name)) {
        const sf = ts.createSourceFile(entry.name, readFileSync(join(dir, entry.name), "utf8"), ts.ScriptTarget.Latest);
        const visit = (n) => {
          const specifier = (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) ? n.moduleSpecifier
            : ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) ? n.arguments[0] : null;
          if (specifier && ts.isStringLiteralLike(specifier)) {
            const named = ts.isImportDeclaration(n) && n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)
              ? n.importClause.namedBindings.elements.map((element) => (element.propertyName ?? element.name).text) : ["*"];
            imports.set(specifier.text, [...(imports.get(specifier.text) ?? []), ...named]);
          }
          ts.forEachChild(n, visit);
        };
        visit(sf);
      }
    }
  };
  walk(pkgDir);
  const calls = [...imports].some(([specifier, named]) => {
    if (specifier === "@connectrpc/connect") return named.some((name) => name === "*" || /^create(Promise|Callback)?Client$/.test(name));
    if (/^@restatedev\/restate-sdk(-clients|-cloudflare-workers)?$/.test(specifier)) return true;
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const dir = !specifier.startsWith(".") && !INFRA.test(name) && installed(pkgDir, name);
    return !!dir && callsServices(dir, cache, [...path, pkgDir]);
  });
  cache.set(pkgDir, calls);
  return calls;
}

/**
 * The foreign-package side of one project's analysis. `ctx` gives the
 * program, the project, the workspace's manifests, `record`, `site` and the
 * tracer; `satisfied` collects the deferred entries a call here fills.
 */
export function createWrappers(ctx) {
  const { program, checker, project, manifests, record, site, trace, transportOrigins, satisfied } = ctx;

  let byPackage;
  const filesOf = (pkgDir) => {
    if (!byPackage) {
      byPackage = new Map();
      for (const sf of program.getSourceFiles()) {
        if (program.isSourceFileDefaultLibrary(sf)) continue;
        const dir = packageOf(real(sf.fileName))?.dir;
        if (!byPackage.has(dir)) byPackage.set(dir, []);
        byPackage.get(dir).push(sf);
      }
    }
    return byPackage.get(pkgDir) ?? [];
  };
  const callable = (type) => type.getCallSignatures().length > 0;
  /** Declares something that runs: a function, a class, or a value with methods. */
  const hasBehavior = (sf) => sf.statements.some((s) => ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) ||
    (ts.isVariableStatement(s) && s.declarationList.declarations.some((decl) => {
      const type = checker.getTypeAtLocation(decl.name);
      return callable(type) || type.getProperties().some((p) => p.valueDeclaration && callable(checker.getTypeOfSymbolAtLocation(p, decl.name)));
    })));

  const callsCache = new Map();
  const wrapperCache = new Map();
  /**
   * A package (not generated code) with code that builds on generated code,
   * Restate, or another such package, or that depends on a client to call
   * services: what it does is invisible without its manifest, even when its
   * declarations show no generated type (`send(id: string): Promise<string>`).
   */
  function isWrapper(pkgDir, path = []) {
    if (wrapperCache.has(pkgDir)) return wrapperCache.get(pkgDir);
    if (path.includes(pkgDir)) return false;
    let wraps = !path.length && filesOf(pkgDir).some((sf) => !isGeneratedFile(sf) && hasBehavior(sf)) && callsServices(pkgDir, callsCache);
    for (const sf of filesOf(pkgDir)) {
      if (wraps || isGeneratedFile(sf)) continue;
      if (!hasBehavior(sf)) continue;
      for (const statement of sf.statements) {
        const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier;
        const target = specifier && checker.getSymbolAtLocation(specifier)?.declarations?.[0]?.getSourceFile();
        if (!target || program.isSourceFileDefaultLibrary(target)) continue;
        const targetPkg = packageOf(real(target.fileName));
        if (isGeneratedFile(target) || RESTATE.test(posix(target.fileName)) ||
          (targetPkg?.name && targetPkg.dir !== pkgDir && !INFRA.test(targetPkg.name) && isWrapper(targetPkg.dir, [...path, pkgDir]))) wraps = true;
      }
    }
    if (!path.length || wraps) wrapperCache.set(pkgDir, wraps);
    return wraps;
  }
  const manifestCache = new Map();
  function manifestFor(pkg) {
    if (manifests.has(pkg.dir)) return manifests.get(pkg.dir);
    if (!manifestCache.has(pkg.dir)) {
      let manifest = null;
      try {
        manifest = JSON.parse(readFileSync(join(pkg.dir, MANIFEST_PATH), "utf8"));
        if (manifest.format !== FORMAT) manifest = { unsupported: manifest.format };
      } catch {
        manifest = null;
      }
      manifestCache.set(pkg.dir, manifest);
    }
    return manifestCache.get(pkg.dir);
  }

  const isCallee = (id) => {
    const target = isMemberName(id) ? id.parent : id;
    const call = target.parent;
    return (ts.isCallExpression(call) || ts.isNewExpression(call)) && call.expression === target ? call : null;
  };
  /** Used as a whole value, not called and not read a member of: its members may all run. */
  const isValueUse = (id) => {
    if (isCallee(id)) return false;
    if (memberNameOf(id.parent) && id.parent.expression === id) return false;
    return !(isMemberName(id) && memberNameOf(id.parent.parent) && id.parent.parent.expression === id.parent);
  };
  /** A value whose members code we cannot read will use: a plugin handed to a registry. */
  function escapes(id, decl, pkg) {
    const call = isCallee(id);
    if (call) {
      const returned = checker.getTypeAtLocation(call);
      const awaited = checker.getAwaitedType(returned) ?? returned;
      const declared = (awaited.getSymbol() ?? awaited.aliasSymbol)?.declarations?.[0];
      return !!declared && !!(awaited.flags & ts.TypeFlags.Object) && !declared.getSourceFile().fileName.startsWith(pkg.dir + "/");
    }
    return isValueUse(id) && !ts.isFunctionDeclaration(decl);
  }

  const reported = new Set();
  /** A name `id` that means `decl` of another package: what its manifest says that member uses, or a gap. */
  function foreignUse(id, decl) {
    const pkg = packageOf(real(decl.getSourceFile().fileName));
    if (!pkg?.name || INFRA.test(pkg.name) || pkg.dir === project.dir) return;
    const owner = ownerOf(id);
    const manifest = manifestFor(pkg);
    const name = `${pkg.name}@${pkg.version}`;
    if (!manifest || manifest.unsupported) {
      if (isWrapper(pkg.dir) && !reported.has(name)) {
        reported.add(name);
        // The installed version and, when its release recorded it, the commit to analyze in its place.
        record(owner, { type: "gap", gap: manifest ? "manifest-unsupported" : "manifest-missing", package: name, ...(pkg.source && { source: pkg.source }) }, site(id));
      }
      return;
    }
    const member = memberKey(decl);
    const { called, members } = closure(manifest.nodes, member, escapes(id, decl, pkg));
    const via = `${name}#${member}`;
    const call = isCallee(id);
    for (const key of members) {
      for (const index of manifest.nodes[key].uses) {
        const entry = manifest.entries[index];
        const param = deferredParam(entry);
        if (!param) { record(owner, entry, site(id, via)); continue; }
        if (!call || !called.has(param.member)) { record(owner, entry, site(id, via)); continue; }
        // The member is called right here: its arguments say what it binds to.
        satisfied.add(keyOf(entry));
        resolveDeferred(owner, entry, call.arguments?.[param.index], param.path, site(id, via));
      }
    }
  }

  // ---- entries whose value a caller supplies ----

  const deferredParam = (entry) => entry.origin?.param ?? entry.serviceFrom?.param ?? null;
  function resolveDeferred(owner, entry, arg, path, at) {
    if (entry.type === "binding") {
      const origins = entry.origin.expect === "transport" ? transportOrigins(arg, path) : trace(arg, path);
      for (const origin of origins) record(origin.owner ?? owner, { ...entry, origin: asBindingOrigin(origin) }, at);
    } else if (entry.type === "restate") {
      for (const origin of trace(arg, path)) record(origin.owner ?? owner, restateEntry(entry, origin), at);
    }
  }

  return { foreignUse, manifestFor, isValueUse, filesOf };
}
