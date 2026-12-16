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
  // itself, a dynamic key, a function handed on as a value) keeps every member. Decided after
  // the walk, once all names are known.
  // ponytail: a published package keeps every member, and a value returned to
  // a runtime through an export is not followed: who uses those is not seen.

  const pending = [];
  const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InstanceOfKeyword]);
  const skipWrappers = (n) => {
    let at = n;
    while (ts.isParenthesizedExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isAwaitExpression(at.parent)) at = at.parent;
    return at;
  };
  let byName;
  const imported = new Set();
  const usesCache = new Map();
  /** Every name in this project's sources that means `decl`. */
  function usesOf(decl) {
    if (!usesCache.has(decl)) usesCache.set(decl, namesMeaning(decl));
    return usesCache.get(decl);
  }
  function namesMeaning(decl) {
    if (!byName) {
      byName = new Map();
      const visit = (n) => {
        if (ts.isIdentifier(n)) (byName.get(n.text) ?? byName.set(n.text, []).get(n.text)).push(n);
        const specifier = (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier;
        const target = specifier && checker.getSymbolAtLocation(specifier)?.declarations?.[0]?.getSourceFile();
        if (target) imported.add(target);
        ts.forEachChild(n, visit);
      };
      for (const sf of sources) visit(sf);
    }
    return (byName.get(decl.name.text) ?? []).filter((n) => {
      if (n === decl.name) return false;
      const symbol = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
        ? checker.getShorthandAssignmentValueSymbol(n.parent) : aliased(checker.getSymbolAtLocation(n));
      return !!symbol?.declarations?.includes(decl);
    });
  }
  /** Each use of a variable, parameter or function name, or null when one hands it on in a way not followed. */
  function namesOf(decl) {
    if (!decl?.name || !ts.isIdentifier(decl.name) || !isOwnDecl(decl)) return null;
    const uses = [];
    const names = usesOf(decl);
    // Exported from a module nothing here imports: what runs it may take the export.
    const statement = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && !imported.has(decl.getSourceFile())) return null;
    for (const name of names) {
      if (ts.isTypeQueryNode(name.parent)) continue;
      // `import { name }` brings uses of the same name, found with the rest.
      if (ts.isImportSpecifier(name.parent) && !name.parent.propertyName) continue;
      if (ts.isImportSpecifier(name.parent) || ts.isExportSpecifier(name.parent) || ts.isExportAssignment(name.parent)) return null;
      // Written to: what is written is its own value.
      if (ts.isBinaryExpression(name.parent) && name.parent.left === name && name.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) continue;
      uses.push(name);
    }
    return uses;
  }
  /** Where a function's result goes: its calls, or null when the function is handed on as a value. */
  function callsOf(fn) {
    const decl = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) && fn.parent.initializer === fn ? fn.parent : null;
    const names = namesOf(decl);
    if (!names) return null;
    const calls = [];
    for (const name of names) {
      const at = skipWrappers(name);
      if (!ts.isCallExpression(at.parent) || at.parent.expression !== at) return null;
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
    const all = (list) => !!list && list.every((next) => confined(next, path, pkg, state));
    /** Stored in a variable or parameter: its uses, or the fields a destructuring takes. */
    const bound = (decl, name, at) => {
      if (ts.isIdentifier(name)) return all(namesOf(decl));
      // Destructured: the value's own members would leave unseen; a field other than the one held is another value.
      if (!ts.isObjectBindingPattern(name) || !at.length) return false;
      return name.elements.every((element) => {
        const key = element.propertyName ?? element.name;
        if (element.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteral(key))) return false;
        return key.text !== at[0] || boundTo(element, at.slice(1));
      });
    };
    const boundTo = (decl, at) => {
      if (ts.isIdentifier(decl.name)) return !!namesOf(decl)?.every((next) => confined(next, at, pkg, state));
      return bound(decl, decl.name, at);
    };
    if (ts.isPropertyAccessExpression(p) && p.expression === at) {
      if (!path.length) {
        const decls = checker.getSymbolAtLocation(p.name)?.declarations ?? [];
        return decls.length > 0 && decls.every((d) => real(d.getSourceFile().fileName).startsWith(pkg.dir + "/"));
      }
      // Another field holds another value.
      return nameText(p.name) !== path[0] || confined(p, path.slice(1), pkg, state);
    }
    if (ts.isVariableDeclaration(p) && p.initializer === at) return boundTo(p, path);
    if ((ts.isPropertyAssignment(p) && p.initializer === at) || (ts.isShorthandPropertyAssignment(p) && p.name === at)) {
      return !ts.isComputedPropertyName(p.name) && confined(p.parent, [nameText(p.name), ...path], pkg, state);
    }
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== at) {
      const callee = calleeDecl(p);
      const param = callee?.body && callee.parameters[p.arguments.indexOf(at)];
      return !!param && !param.dotDotDotToken && boundTo(param, path);
    }
    // Copied field by field into another object: the fields keep their names.
    if (ts.isSpreadAssignment(p) && path.length) return confined(p.parent, path, pkg, state);
    // Tested, not handed on: `!x`, `typeof x`, `x === undefined`, `if (x)`.
    if ((ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) || ts.isTypeOfExpression(p)) return true;
    if (ts.isBinaryExpression(p) && COMPARISONS.has(p.operatorToken.kind)) return true;
    if ((ts.isIfStatement(p) || ts.isWhileStatement(p)) && p.expression === at) return true;
    if (ts.isConditionalExpression(p) && p.condition === at) return true;
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === at)) {
      const fn = ts.isArrowFunction(p) ? p : ts.findAncestor(p, ts.isFunctionLike);
      return !!fn?.body && all(callsOf(fn));
    }
    // `x && y` is y whenever x is an object; `x || y` and `x ?? y` may be x.
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && p.left === at) return true;
    if (ts.isBinaryExpression(p) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) return confined(p, path, pkg, state);
    // Evaluated and dropped.
    return ts.isExpressionStatement(p);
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
