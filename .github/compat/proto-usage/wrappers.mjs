// Packages this one builds on: what a wrapper's manifest says its members use,
// and a gap for a wrapper released without one.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { closure, isGeneratedFile, isMemberName, memberKey, memberNameOf, nameText, ownerOf } from "./members.mjs";
import { installed, packageOf, posix } from "./projects.mjs";
import { FORMAT, keyOf, MANIFEST_PATH } from "./report.mjs";
import { asBindingOrigin, passesUndefined, restateEntry } from "./trace.mjs";

export const INFRA = /^(@connectrpc|@bufbuild|@restatedev|@types)\/|^typescript$/;
export const RESTATE = /\/@restatedev\//;

const realCache = new Map();
export const real = (file) => realCache.get(file) ?? realCache.set(file, realpathSync(file)).get(file);

/**
 * The names an import takes from its module, or "*" for the module object:
 * `import { a }`, `export { a } from`, and `const { a } = require(...)` or
 * `await import(...)` name theirs.
 */
function importedNames(n) {
  const named = (elements) => elements.map((element) => nameText(element.propertyName ?? element.name));
  if (ts.isImportDeclaration(n)) {
    const bindings = n.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) && !n.importClause.name ? named(bindings.elements) : ["*"];
  }
  if (ts.isExportDeclaration(n)) return n.exportClause && ts.isNamedExports(n.exportClause) ? named(n.exportClause.elements) : ["*"];
  const value = ts.isAwaitExpression(n.parent) ? n.parent : n;
  const pattern = ts.isVariableDeclaration(value.parent) && value.parent.initializer === value && value.parent.name;
  return pattern && ts.isObjectBindingPattern(pattern) && pattern.elements.every((element) => !element.dotDotDotToken) ? named(pattern.elements) : ["*"];
}

/** A manifest's graph as consumers read it: entries, and members whose uses index them. */
const validManifest = (manifest) => Array.isArray(manifest.entries) && manifest.entries.every((entry) => entry && typeof entry.type === "string") &&
  !!manifest.nodes && typeof manifest.nodes === "object" && !Array.isArray(manifest.nodes) &&
  Object.values(manifest.nodes).every((node) => node && Array.isArray(node.uses) && Array.isArray(node.refs) &&
    node.uses.every((index) => Number.isInteger(index) && index >= 0 && index < manifest.entries.length) &&
    [...node.refs, ...(node.aliases ?? [])].every((key) => typeof key === "string") && (node.aliases === undefined || Array.isArray(node.aliases)));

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
        const sf = ts.createSourceFile(entry.name, readFileSync(join(dir, entry.name), "utf8"), ts.ScriptTarget.Latest, true);
        const visit = (n) => {
          const specifier = (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) ? n.moduleSpecifier
            : ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) ? n.arguments[0] : null;
          if (specifier && ts.isStringLiteralLike(specifier)) imports.set(specifier.text, [...(imports.get(specifier.text) ?? []), ...importedNames(n)]);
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
  const { program, checker, project, manifests, record, site, trace, transportOrigins, satisfied, isOwnDecl, sources, calleeDecl, aliased } = ctx;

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
  /** A package's manifest; `{ unsupported }` for another format, `{ invalid }` for one that cannot be read; null for none. */
  function manifestFor(pkg) {
    if (manifests.has(pkg.dir)) return manifests.get(pkg.dir);
    if (!manifestCache.has(pkg.dir)) {
      let manifest = null;
      let text;
      try { text = readFileSync(join(pkg.dir, MANIFEST_PATH), "utf8"); } catch { /* released without one */ }
      if (text !== undefined) {
        try {
          const parsed = JSON.parse(text);
          // A list stamped for another version (one left in a build output) is not this version's.
          manifest = parsed?.format !== FORMAT ? { unsupported: parsed?.format ?? null }
            : validManifest(parsed) && parsed.package === `${pkg.name}@${pkg.version}` ? parsed : { invalid: true };
        } catch {
          manifest = { invalid: true };
        }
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
      return !!declared && !!(awaited.flags & ts.TypeFlags.Object) && !real(declared.getSourceFile().fileName).startsWith(pkg.dir + "/");
    }
    return isValueUse(id) && !ts.isFunctionDeclaration(decl);
  }
  /** A package whose members a manifest describes, other than this project and infrastructure. */
  const wrapperPackage = (decl) => {
    const pkg = packageOf(real(decl.getSourceFile().fileName));
    return pkg?.name && !INFRA.test(pkg.name) && pkg.dir !== project.dir ? pkg : undefined;
  };

  // ---- a value of another package that stays in this project's own code ----
  //
  // Handed on whole, a value may have any member run. When every place it
  // reaches here only calls members of its package, those calls are recorded
  // where they happen and the value adds nothing. It is followed through
  // variables, fields of object literals (with the path of fields it sits at),
  // parameters of this project's functions, and what those functions return.
  // Anything else (a list, code we cannot read, a cast, a spread of the value
  // itself, a dynamic key, a function handed on as a value, a module handed on
  // whole) keeps every member. Decided after the walk, once all names are known.
  // ponytail: a published package keeps every member, and so does an export of
  // a module nothing here imports: a runtime may take it.

  const pending = [];
  const LOGICAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
  const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InstanceOfKeyword]);
  const skipWrappers = (n) => {
    let at = n;
    while (ts.isParenthesizedExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isAwaitExpression(at.parent)) at = at.parent;
    return at;
  };

  // Every identifier by name, the modules imported by name, and those handed on as one object.
  let byName;
  const imported = new Set();
  const whole = new Set();
  function index() {
    if (byName) return;
    byName = new Map();
    const moduleOf = (specifier) => specifier && checker.getSymbolAtLocation(specifier)?.declarations?.[0]?.getSourceFile();
    const visit = (n) => {
      if (ts.isIdentifier(n)) (byName.get(n.text) ?? byName.set(n.text, []).get(n.text)).push(n);
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
        const target = moduleOf(n.moduleSpecifier);
        const bindings = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
        if (target) imported.add(target);
        // `import * as m`, `export *`, `export * as m`: every export rides along unseen.
        if (target && (ts.isExportDeclaration(n) ? !bindings || ts.isNamespaceExport(bindings) : bindings && ts.isNamespaceImport(bindings))) whole.add(target);
      }
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const target = moduleOf(n.arguments[0]);
        if (target) whole.add(target);
      }
      ts.forEachChild(n, visit);
    };
    for (const sf of sources) visit(sf);
  }
  const meanings = new Map();
  /** Every identifier in this project's sources that means `decl`. */
  function meaning(decl) {
    index();
    if (!meanings.has(decl)) {
      meanings.set(decl, (byName.get(decl.name.text) ?? []).filter((n) => {
        if (n === decl.name) return false;
        const symbol = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
          ? checker.getShorthandAssignmentValueSymbol(n.parent) : aliased(checker.getSymbolAtLocation(n));
        return !!symbol?.declarations?.includes(decl);
      }));
    }
    return meanings.get(decl);
  }
  /** Where a variable, parameter or function is used, or null when it may be taken where no name shows it. */
  function usesOf(decl) {
    if (!decl?.name || !ts.isIdentifier(decl.name) || !isOwnDecl(decl)) return null;
    index();
    const statement = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const file = decl.getSourceFile();
    if (exported && (!imported.has(file) || whole.has(file))) return null;
    const uses = [];
    for (const name of meaning(decl)) {
      const p = name.parent;
      // A type, an import of the same name (its uses are found with the rest), or a write: not the value.
      if (ts.isTypeQueryNode(p) || (ts.isImportSpecifier(p) && !p.propertyName)) continue;
      if (ts.isBinaryExpression(p) && p.left === name && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) continue;
      if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isExportAssignment(p)) return null;
      uses.push(name);
    }
    return uses;
  }
  /** The calls of a function, or null when the function itself is handed on. */
  function callsOf(fn) {
    const decl = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) && fn.parent.initializer === fn ? fn.parent : null;
    const calls = [];
    for (const name of usesOf(decl) ?? [null]) {
      const at = name && skipWrappers(name);
      if (!at || !ts.isCallExpression(at.parent) || at.parent.expression !== at) return null;
      calls.push(at.parent);
    }
    return calls;
  }

  /** Whether the value of `expr`, at `path` of its fields, only has members of `pkg` called on it here. */
  function confined(expr, path, pkg, state) {
    if (--state.budget < 0) return false;
    const key = `${expr.pos}:${expr.getSourceFile().fileName}:${path.join(".")}`;
    if (state.seen.has(key)) return true;
    state.seen.add(key);
    const at = skipWrappers(expr);
    const p = at.parent;
    const next = (to, at = path) => confined(to, at, pkg, state);
    if (ts.isPropertyAccessExpression(p) && p.expression === at) {
      // Another field holds another value.
      if (path.length) return nameText(p.name) !== path[0] || next(p, path.slice(1));
      const decls = checker.getSymbolAtLocation(p.name)?.declarations ?? [];
      return decls.length > 0 && decls.every((d) => real(d.getSourceFile().fileName).startsWith(pkg.dir + "/"));
    }
    if (ts.isVariableDeclaration(p) && p.initializer === at) return bound(p, path, pkg, state);
    if ((ts.isPropertyAssignment(p) && p.initializer === at) || (ts.isShorthandPropertyAssignment(p) && p.name === at)) {
      return !ts.isComputedPropertyName(p.name) && next(p.parent, [nameText(p.name), ...path]);
    }
    // Copied field by field into another object: the fields keep their names.
    if (ts.isSpreadAssignment(p)) return path.length > 0 && next(p.parent);
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== at) {
      const param = calleeDecl(p)?.body && calleeDecl(p).parameters[p.arguments.indexOf(at)];
      return !!param && !param.dotDotDotToken && bound(param, path, pkg, state);
    }
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === at)) {
      const fn = ts.isArrowFunction(p) ? p : ts.findAncestor(p, ts.isFunctionLike);
      return !!fn?.body && !!callsOf(fn)?.every((call) => next(call));
    }
    // `x && y` is y whenever x is an object; `x || y` and `x ?? y` may be x.
    if (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind)) return (p.left === at && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) || next(p);
    return onlyTested(p, at);
  }
  /** Read without being handed on: dropped, tested or compared. */
  const onlyTested = (p, at) =>
    ts.isExpressionStatement(p) || ts.isTypeOfExpression(p) ||
    (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) ||
    (ts.isBinaryExpression(p) && COMPARISONS.has(p.operatorToken.kind)) ||
    ((ts.isIfStatement(p) || ts.isWhileStatement(p)) && p.expression === at);
  /** A value held by a variable or parameter: each use of its name, or the field a destructuring takes. */
  function bound(decl, path, pkg, state) {
    if (ts.isIdentifier(decl.name)) return !!usesOf(decl)?.every((use) => confined(use, path, pkg, state));
    // Destructuring the value itself would take its members unseen; a field other than the one held is another value.
    if (!ts.isObjectBindingPattern(decl.name) || !path.length) return false;
    return decl.name.elements.every((element) => {
      const key = element.propertyName ?? element.name;
      if (element.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteral(key))) return false;
      return key.text !== path[0] || bound(element, path.slice(1), pkg, state);
    });
  }

  /** Settle the values handed on as a whole: what they run is known now that every name has been walked. */
  function finish() {
    for (const { id, decl, pkg } of pending) {
      const value = isMemberName(id) ? id.parent : id;
      useMembers(id, decl, pkg, !confined(value, [], pkg, { budget: 20_000, seen: new Set() }));
    }
  }

  const reported = new Set();
  /** A name `id` that means `decl` of another package: what its manifest says that member uses, or a gap. */
  function foreignUse(id, decl) {
    const pkg = wrapperPackage(decl);
    if (!pkg) return;
    const manifest = manifestFor(pkg);
    const name = `${pkg.name}@${pkg.version}`;
    const owner = ownerOf(id);
    if (!manifest?.nodes) {
      // On every member that reaches it, so a consumer of any one of them inherits the gap.
      if (isWrapper(pkg.dir) && !reported.has(`${name} ${owner}`)) {
        reported.add(`${name} ${owner}`);
        const gap = !manifest ? "manifest-missing" : manifest.invalid ? "manifest-invalid" : "manifest-unsupported";
        // The installed version and, when its release recorded it, the commit to analyze in its place.
        record(owner, { type: "gap", gap, package: name, ...(pkg.source && { source: pkg.source }) }, site(id));
      }
      return;
    }
    const deep = escapes(id, decl, pkg);
    if (deep && !isCallee(id) && !project.published) pending.push({ id, decl, pkg });
    else useMembers(id, decl, pkg, deep);
  }
  /** What the manifest says `decl` uses, at `id`: the member alone, or `deep`, everything it holds. */
  function useMembers(id, decl, pkg, deep) {
    const manifest = manifestFor(pkg);
    const owner = ownerOf(id);
    const name = `${pkg.name}@${pkg.version}`;
    const member = memberKey(decl);
    const { called, members } = closure(manifest.nodes, member, deep);
    const via = `${name}#${member}`;
    const call = isCallee(id);
    for (const key of members) {
      for (const index of manifest.nodes[key].uses) {
        const entry = manifest.entries[index];
        const param = deferredParam(entry);
        if (!param) { record(owner, entry, site(id, via)); continue; }
        // Not called here: this use leaves it for others to fill, whatever a call elsewhere passes.
        if (!call || !called.has(param.member)) { record(owner, { ...entry, unfilled: true }, site(id, via)); continue; }
        // The member is called right here: its arguments say what it binds to, or its default when left out.
        satisfied.add(keyOf(entry));
        resolveDeferred(owner, entry, call.arguments?.[param.index], param, site(id, via));
      }
    }
  }

  // ---- entries whose value a caller supplies ----

  const deferredParam = (entry) => entry.origin?.param ?? entry.serviceFrom?.param ?? null;
  function resolveDeferred(owner, entry, arg, { path, defaults }, at) {
    const omitted = passesUndefined(arg) && defaults;
    if (entry.type === "binding") {
      const origins = omitted ? defaults : entry.origin.expect === "transport" ? transportOrigins(arg, path) : trace(arg, path);
      for (const origin of origins) record(origin.owner ?? owner, { ...entry, origin: asBindingOrigin(origin) }, at);
    } else if (entry.type === "restate") {
      for (const origin of omitted ? defaults : trace(arg, path)) record(origin.owner ?? owner, restateEntry(entry, origin), at);
    }
  }

  return { foreignUse, finish, manifestFor, isValueUse, filesOf };
}
