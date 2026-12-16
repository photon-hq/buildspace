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
  const { program, checker, project, manifests, record, site, trace, transportOrigins, satisfied, isOwnDecl } = ctx;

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
  /** The symbol of an object type, awaited, and whether `pkg` declares it. */
  const typeIn = (type, pkg) => {
    const awaited = checker.getAwaitedType(type) ?? type;
    const symbol = awaited.getSymbol() ?? awaited.aliasSymbol;
    const declared = symbol?.declarations?.[0];
    if (!declared || !(awaited.flags & ts.TypeFlags.Object)) return { symbol };
    return { symbol, inside: real(declared.getSourceFile().fileName).startsWith(pkg.dir + "/") };
  };
  /** A value whose members code we cannot read will use: a plugin handed to a registry. */
  function escapes(id, decl, pkg) {
    const call = isCallee(id);
    if (call) return typeIn(checker.getTypeAtLocation(call), pkg).inside === false;
    if (!isValueUse(id) || ts.isFunctionDeclaration(decl)) return false;
    // A client of the package's own class or interface, in a slot typed as that client
    // (`subscriptions: billing.subscriptions`): the calls made on it resolve to its members
    // wherever they happen, and handing it to code we cannot read is caught there (handedOn).
    const value = isMemberName(id) ? id.parent : id;
    const own = typeIn(checker.getTypeAtLocation(value), pkg);
    if (!own.inside || !isClient(own.symbol)) return true;
    const held = checker.getContextualType(value);
    return !held || typeIn(held, pkg).symbol !== own.symbol;
  }
  const isClient = (symbol) => !!(symbol?.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface));
  /** A package whose members a manifest describes, other than this project and infrastructure. */
  const wrapperPackage = (decl) => {
    const pkg = packageOf(real(decl.getSourceFile().fileName));
    return pkg?.name && !INFRA.test(pkg.name) && pkg.dir !== project.dir ? pkg : undefined;
  };

  /**
   * `expr` handed to code we cannot read (an argument of a function without a body
   * here, or an element of a list): any member of a wrapper's client its type holds,
   * in its own fields up to three deep, may run.
   * ponytail: a client reaching unread code only through a module's exports is not seen.
   */
  function handedOn(expr) {
    const seen = new Set();
    const walk = (type, depth) => {
      if (depth < 0 || seen.has(type)) return;
      seen.add(type);
      if (type.isUnionOrIntersection()) return type.types.forEach((part) => walk(part, depth));
      if (!(type.flags & ts.TypeFlags.Object)) return;
      const symbol = type.getSymbol() ?? type.aliasSymbol;
      const decl = symbol?.declarations?.[0];
      if (!decl) return;
      // Promise<T>, T[], Map<K, V>: what they hold.
      if (program.isSourceFileDefaultLibrary(decl.getSourceFile())) {
        if (type.objectFlags & ts.ObjectFlags.Reference) for (const arg of checker.getTypeArguments(type)) walk(arg, depth);
        return;
      }
      if (isOwnDecl(decl)) {
        if (!callable(type)) for (const property of type.getProperties()) walk(checker.getTypeOfSymbol(property), depth - 1);
        return;
      }
      const pkg = isClient(symbol) && wrapperPackage(decl);
      if (pkg && manifestFor(pkg)?.nodes) useMembers(expr, decl, pkg, true);
    };
    walk(checker.getTypeAtLocation(expr), 3);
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
    useMembers(id, decl, pkg, escapes(id, decl, pkg));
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

  return { foreignUse, handedOn, manifestFor, isValueUse, filesOf };
}
