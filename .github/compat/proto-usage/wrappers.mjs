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
  const { program, checker, project, manifests, record, site, trace, transportOrigins, satisfied, isOwnDecl, sources, aliased } = ctx;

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
  function escapes(id, decl, pkg, call) {
    if (call) {
      const returned = checker.getTypeAtLocation(call);
      const awaited = checker.getAwaitedType(returned) ?? returned;
      const declared = (awaited.getSymbol() ?? awaited.aliasSymbol)?.declarations?.[0];
      return !!declared && !!(awaited.flags & ts.TypeFlags.Object) && !real(declared.getSourceFile().fileName).startsWith(pkg.dir + "/");
    }
    if (!isValueUse(id) || ts.isFunctionDeclaration(decl)) return false;
    if (project.published) return true;
    index();
    const state = { budget: 20_000, seen: new Map() };
    // Destructured into a name of its own: followed there.
    if (ts.isBindingElement(id.parent)) return !bound(id.parent, [], checker.getTypeAtLocation(id.parent), state);
    const value = isMemberName(id) ? id.parent : id;
    return !confined(value, [], checker.getTypeAtLocation(value), state);
  }

  // ---- a value of another package that stays in this project's own code ----
  //
  // Handed on whole, a value may have any member run. It is narrowed to the
  // members called on it only when every place it reaches is one of a few
  // shapes: a call of its own member; a variable, or a destructuring of its
  // fields; a field of an object literal none of whose fields may read it as
  // `this` (with the path of fields it sits at); an argument of a function the
  // callee names directly (a declaration never reassigned, a `const` function
  // or a class); the return of such a function; a condition, `&&`, `||`, `??`,
  // `await` or a test. Any other place keeps every member.
  // ponytail: a published package keeps every member, and so does an export of
  // a module nothing here imports: a runtime may take it.

  const LOGICAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
  // Not `instanceof`: it hands the value to `Symbol.hasInstance`.
  const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
  const skipWrappers = (n) => {
    let at = n;
    while (ts.isParenthesizedExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isAwaitExpression(at.parent)) at = at.parent;
    return at;
  };

  // Every identifier by the declaration it means (through imports and renames),
  // the modules imported, and those handed on as one object.
  let byDecl;
  const imported = new Set();
  const whole = new Set();
  const readsArguments = new Set();
  function index() {
    if (byDecl) return;
    byDecl = new Map();
    const moduleOf = (specifier) => specifier && checker.getSymbolAtLocation(specifier)?.declarations?.[0]?.getSourceFile();
    const visit = (n) => {
      if (ts.isIdentifier(n)) {
        const symbol = aliased(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
          ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n));
        if (symbol && checker.isArgumentsSymbol(symbol)) {
          // Arrows capture the enclosing function's arguments.
          readsArguments.add(ts.findAncestor(n, (node) => ts.isFunctionLike(node) && !ts.isArrowFunction(node)));
        }
        for (const decl of symbol?.declarations ?? []) if (decl.name !== n) (byDecl.get(decl) ?? byDecl.set(decl, []).get(decl)).push(n);
      }
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
        const target = moduleOf(n.moduleSpecifier);
        const bindings = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
        // `import type` and `export type` are erased: they take nothing at run time.
        const erased = (ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly) ||
          (!!bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) && !n.importClause?.name &&
            bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly));
        if (target && !erased) imported.add(target);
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
  /**
   * Where a variable, parameter or function is used, or null when that cannot
   * be shown: none is found, or it may be taken where no name shows it.
   */
  function usesOf(decl) {
    if (!decl?.name || !ts.isIdentifier(decl.name) || !isOwnDecl(decl)) return null;
    const file = decl.getSourceFile();
    if (ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Export && (!imported.has(file) || whole.has(file))) return null;
    const uses = [];
    for (const name of byDecl.get(decl) ?? []) {
      const p = name.parent;
      // An import (its uses are found with the rest), a type, or a write: not the value.
      if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isTypeQueryNode(p)) continue;
      if (ts.isBinaryExpression(p) && p.left === name && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) continue;
      if (ts.isExportSpecifier(p) || ts.isExportAssignment(p)) return null;
      uses.push(name);
    }
    return uses.length ? uses : null;
  }
  /** The calls of a function, or null when the function itself is handed on. */
  function callsOf(fn) {
    const decl = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) && fn.parent.initializer === fn ? fn.parent : null;
    const calls = [];
    for (const name of usesOf(decl) ?? []) {
      const at = skipWrappers(name);
      if (!ts.isCallExpression(at.parent) || at.parent.expression !== at) return null;
      calls.push(at.parent);
    }
    return calls.length ? calls : null;
  }
  /** The one body a call runs: its callee names a function declared here and never reassigned, a `const` function, or a class. */
  const bodyOf = (call) => {
    const callee = ts.skipParentheses(call.expression);
    const decls = ts.isIdentifier(callee) ? aliased(checker.getSymbolAtLocation(callee))?.declarations ?? [] : [];
    const [decl] = decls;
    if (decls.length && decls.every(ts.isFunctionDeclaration)) {
      const body = decls.find((d) => d.body);
      return body && !(byDecl.get(decl) ?? []).some((n) => ts.isBinaryExpression(n.parent) && n.parent.left === n) ? body : null;
    }
    if (decls.length !== 1) return null;
    if (ts.isVariableDeclaration(decl) && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) {
      const fn = decl.initializer && ts.skipParentheses(decl.initializer);
      return fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ? fn : null;
    }
    if (ts.isClassDeclaration(decl) && ts.isNewExpression(call)) return decl.members.find((m) => ts.isConstructorDeclaration(m) && m.body) ?? null;
    return null;
  };
  // Called through the object it sits in, a function other than an arrow may read that object as `this`.
  const mayReadThis = (type) => (type.isUnion() ? type.types : [type]).some((t) => t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) ||
    t.getCallSignatures().some((sig) => sig.thisParameter || !sig.declaration || !(ts.isArrowFunction(sig.declaration) || ts.isFunctionTypeNode(sig.declaration))));
  /** An object literal none of whose fields can read it: no getter, setter or method, and no field that may be such a function. */
  const plain = (literal) => literal.properties.every((q) => {
    if (ts.isSpreadAssignment(q)) return !checker.getTypeAtLocation(q.expression).getProperties().some((prop) => mayReadThis(checker.getTypeOfSymbolAtLocation(prop, q)));
    return (ts.isPropertyAssignment(q) || ts.isShorthandPropertyAssignment(q)) && !mayReadThis(checker.getTypeAtLocation(q.name));
  });

  /** Whether the value of `expr`, at `path` of its fields, only has members of its `type` called on it here. */
  function confined(expr, path, type, state) {
    if (--state.budget < 0) return false;
    const paths = state.seen.get(expr) ?? state.seen.set(expr, new Set()).get(expr);
    if (paths.has(path.join("."))) return true;
    paths.add(path.join("."));
    const at = skipWrappers(expr);
    const p = at.parent;
    const next = (to, fields = path) => confined(to, fields, type, state);
    const member = memberNameOf(p);
    if (member && p.expression === at) {
      // Another field holds another value.
      if (path.length) return member.text !== path[0] || next(p, path.slice(1));
      // Its own member, as its type declares it: one of another type here is another function.
      const decls = checker.getSymbolAtLocation(member)?.declarations ?? [];
      const own = type.getProperty(member.text)?.declarations ?? [];
      return decls.length > 0 && decls.every((d) => own.includes(d));
    }
    if (ts.isVariableDeclaration(p) && p.initializer === at) return bound(p, path, type, state);
    if ((ts.isPropertyAssignment(p) && p.initializer === at) || (ts.isShorthandPropertyAssignment(p) && p.name === at)) {
      return !ts.isComputedPropertyName(p.name) && plain(p.parent) && next(p.parent, [nameText(p.name), ...path]);
    }
    // Copied field by field into another object: the fields keep their names.
    if (ts.isSpreadAssignment(p)) return path.length > 0 && plain(p.parent) && next(p.parent);
    // Either branch is the value of the whole.
    if (ts.isConditionalExpression(p) && p.condition !== at) return next(p);
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== at) {
      const position = p.arguments.indexOf(at);
      // A preceding spread may consume any number of parameters.
      if (p.arguments.slice(0, position).some(ts.isSpreadElement)) return false;
      const body = bodyOf(p);
      const params = body ? body.parameters.filter((param) => !(ts.isIdentifier(param.name) && param.name.text === "this")) : [];
      const param = params[position];
      return !!param && !param.dotDotDotToken && bound(param, path, type, state);
    }
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === at)) {
      const fn = ts.isArrowFunction(p) ? p : ts.findAncestor(p, ts.isFunctionLike);
      // An async function's value is in a Promise until awaited; a generator's is not what it returns.
      const async = !!(ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Async);
      return !!fn?.body && !fn.asteriskToken && !!callsOf(fn)?.every((call) => (!async || ts.isAwaitExpression(ts.walkUpParenthesizedExpressions(call.parent))) && next(call));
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
    ((ts.isIfStatement(p) || ts.isWhileStatement(p)) && p.expression === at) ||
    (ts.isConditionalExpression(p) && p.condition === at);
  /** A value held by a variable or parameter: each use of its name, or the field a destructuring takes. */
  function bound(decl, path, type, state) {
    if (ts.isParameter(decl)) {
      // Kept on the instance (`constructor(private x)`), or read through `arguments`: not followed.
      if (ts.isParameterPropertyDeclaration(decl, decl.parent) || readsArguments.has(decl.parent)) return false;
    }
    if (ts.isIdentifier(decl.name)) return !!usesOf(decl)?.every((use) => confined(use, path, type, state));
    if (!ts.isObjectBindingPattern(decl.name)) return false;
    return decl.name.elements.every((element) => {
      const key = element.propertyName ?? element.name;
      if (element.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteral(key))) return false;
      // A field other than the one held is another value.
      if (path.length) return key.text !== path[0] || bound(element, path.slice(1), type, state);
      // Taken from the value itself: a member of its own, followed as a value of the member's type.
      const prop = type.getProperty(key.text);
      return !!prop && bound(element, [], checker.getTypeOfSymbolAtLocation(prop, element), state);
    });
  }

  const reported = new Set();
  /** A name `id` that means `decl` of another package: what its manifest says that member uses, or a gap. */
  function foreignUse(id, decl) {
    // A package whose members a manifest describes, other than this project and infrastructure.
    const pkg = packageOf(real(decl.getSourceFile().fileName));
    if (!pkg?.name || INFRA.test(pkg.name) || pkg.dir === project.dir) return;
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
    const call = isCallee(id);
    const deep = escapes(id, decl, pkg, call);
    const member = memberKey(decl);
    const { called, members } = closure(manifest.nodes, member, deep);
    const via = `${name}#${member}`;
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

  return { foreignUse, manifestFor, isValueUse, filesOf };
}
