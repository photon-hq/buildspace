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
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const TOOL_VERSION = `proto-usage/1 typescript@${ts.version}`;
export const MANIFEST_PATH = "dist/proto-usage.json";
const FORMAT = 1;

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);
const TEST_FILE = /(^|\/)(test|tests|__tests__|__mocks__)\/|\.(test|spec)\.[cm]?tsx?$/;
const INFRA = /^(@connectrpc|@bufbuild|@restatedev|@types)\/|^typescript$/;
const ENV = /^[A-Z][A-Z0-9_]*$/;
const MAX_DEPTH = 24;

const posix = (path) => path.split(sep).join("/");
/** JSON with keys sorted at every level, so equal entries have equal keys. */
const keyOf = (value) => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);

/** Every directory under `root` with a package.json and a tsconfig, dependencies first. */
export function findProjects(root) {
  const projects = new Map();
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const has = (name) => entries.some((entry) => entry.isFile() && entry.name === name);
    if (has("package.json") && (has("tsconfig.build.json") || has("tsconfig.json"))) {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
      projects.set(pkg.name ?? dir, { dir, deps });
    }
    for (const entry of entries)
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(join(dir, entry.name));
  };
  walk(root);
  const ordered = [];
  const visit = (name, path = []) => {
    const project = projects.get(name);
    if (!project || ordered.includes(project.dir) || path.includes(name)) return;
    for (const dep of project.deps) visit(dep, [...path, name]);
    ordered.push(project.dir);
  };
  for (const name of [...projects.keys()].sort()) visit(name);
  return ordered;
}

/**
 * The nearest directory at or above `file` holding a named package.json: the
 * package's name, version, and the commit it was built from when its release
 * recorded one.
 */
const packageCache = new Map();
function packageOf(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (packageCache.has(dir)) return packageCache.get(dir);
    const path = join(dir, "package.json");
    const pkg = existsSync(path) && JSON.parse(readFileSync(path, "utf8"));
    if (pkg?.name) {
      const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      const found = {
        dir, name: pkg.name, version: pkg.version ?? "0.0.0",
        ...(pkg.gitHead && repository && { source: { repository, gitHead: pkg.gitHead } }),
      };
      packageCache.set(dir, found);
      return found;
    }
    if (dirname(dir) === dir) return null;
  }
}

/** The real directory of package `name` as Node finds it from `fromDir`. */
function installed(fromDir, name) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", name, "package.json"))) return realpathSync(join(dir, "node_modules", name));
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The source file behind an import of a workspace package whose types point
 * at a build output that is not there (`exports: { "./call": { types:
 * "./dist/call.d.ts" } }` before `tsc` ran): the same path under the
 * package's rootDir, as a `.ts` file. The checkout is analyzed unbuilt.
 */
function unbuiltSource(specifier, fromDir) {
  const parts = specifier.split("/");
  const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  const pkgDir = name && !specifier.startsWith(".") && installed(fromDir, name);
  if (!pkgDir || pkgDir.includes(`${sep}node_modules${sep}`)) return null;
  const json = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const subpath = ["."].concat(parts.slice(name.split("/").length)).join("/");
  const pick = (target) => typeof target === "string" ? target : target && (pick(target.types) ?? pick(target.import) ?? pick(target.default));
  const target = pick(typeof json.exports === "object" && !Array.isArray(json.exports) && Object.keys(json.exports).some((key) => key.startsWith("."))
    ? json.exports[subpath] : subpath === "." ? json.exports ?? json.types ?? json.typings : undefined);
  const config = target && ["tsconfig.build.json", "tsconfig.json"].map((file) => join(pkgDir, file)).find(existsSync);
  const options = config && ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })?.options;
  if (!options?.outDir) return null;
  const built = relative(options.outDir, join(pkgDir, target)).replace(/(\.d)?\.[cm]?[jt]s$/, "");
  if (built.startsWith("..")) return null;
  const file = [".ts", ".tsx", `${sep}index.ts`].map((ext) => join(options.rootDir ?? join(pkgDir, "src"), built + ext)).find(existsSync);
  return file ? { resolvedFileName: realpathSync(file), extension: file.endsWith(".tsx") ? ts.Extension.Tsx : ts.Extension.Ts, isExternalLibraryImport: false } : null;
}

function loadProgram(dir) {
  const config = ["tsconfig.build.json", "tsconfig.json"].map((name) => join(dir, name)).find(existsSync);
  const problems = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => problems.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")),
  });
  if (!parsed) return { problems };
  const rootNames = parsed.fileNames.filter((file) => !TEST_FILE.test(posix(relative(dir, file))));
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(dir, host.getCanonicalFileName, options);
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions, file) => literals.map((literal) => {
    const found = ts.resolveModuleName(literal.text, containingFile, compilerOptions, host, cache, redirected, ts.getModeForUsageLocation(file, literal, compilerOptions));
    if (found.resolvedModule) return found;
    const source = unbuiltSource(literal.text, dirname(containingFile));
    return source ? { resolvedModule: source } : found;
  });
  const program = ts.createProgram({ rootNames, options, host, projectReferences: parsed.projectReferences });
  return { program, problems };
}

/** What a `@generated from` comment says about a declaration of generated code. */
const tagCache = new WeakMap();
function tagOf(decl) {
  if (tagCache.has(decl)) return tagCache.get(decl);
  const sf = decl.getSourceFile();
  const node = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
  const leading = sf.text.slice(node.getFullStart(), node.getStart(sf));
  const match = leading.match(/@generated from (rpc|field:|enum value:|message|enum|service) ([^\n]*?)\s*(\*\/|\n)/);
  const tag = match ? { kind: match[1].replace(":", ""), text: match[2].trim() } : null;
  tagCache.set(decl, tag);
  return tag;
}
const ancestorTag = (decl, kind) => {
  for (let node = decl.parent; node; node = node.parent) if (tagOf(node)?.kind === kind) return tagOf(node).text;
  return null;
};
const isGeneratedFile = (sf) => sf.text.includes("@generated from ") || sf.text.includes("@generated by protoc-gen");

// ---- member keys: the dotted path of names from a top-level declaration ----

const NAMED = new Set([
  ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ShorthandPropertyAssignment, ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.MethodSignature, ts.SyntaxKind.PropertySignature, ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor, ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration, ts.SyntaxKind.TypeAliasDeclaration, ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.EnumDeclaration,
]);
const isTopLevel = (node) => {
  const statement = ts.isVariableDeclaration(node) ? node.parent.parent : node;
  return ts.isSourceFile(statement.parent) || ts.isModuleBlock(statement.parent);
};
const nameText = (name) => !name ? "default" : ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name) ? name.text : "[computed]";

/** "createBillingClient.subscriptions.create" for the `create` member of what createBillingClient returns. */
function memberKey(decl) {
  const names = [];
  for (let node = decl; node && !ts.isSourceFile(node); node = node.parent) {
    if (ts.isExportAssignment(node)) names.push("default");
    else if (NAMED.has(node.kind)) {
      // A local is named only when it is a unit of its own: a function inside a function.
      const local = (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && !isTopLevel(node);
      if (!local || isHead(node)) names.push(nameText(node.name));
    }
  }
  return names.reverse().join(".") || "(module)";
}

const rpcPath = (tag) => `/${tag.text.slice(0, tag.text.lastIndexOf("."))}/${tag.text.slice(tag.text.lastIndexOf(".") + 1)}`;
const isFunctionLike = (node) => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
const names = (node) => !!node && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node));
/** The name of a member access: `name` in `x.name` and in `x["name"]`, which mean the same member. */
const memberNameOf = (access) => ts.isPropertyAccessExpression(access) ? access.name
  : ts.isElementAccessExpression(access) && ts.isStringLiteralLike(access.argumentExpression) ? access.argumentExpression : null;
const isMemberName = (n) => !!n.parent && memberNameOf(n.parent) === n;
/** An object handed to a call, `run({ send: () => ... })`: the call runs its functions, as part of the caller. */
function inArgument(literal) {
  let at = literal;
  while (at.parent && (ts.isObjectLiteralExpression(at.parent) || ts.isArrayLiteralExpression(at.parent) || ts.isPropertyAssignment(at.parent) ||
    ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isSatisfiesExpression(at.parent))) at = at.parent;
  return !!at.parent && (ts.isCallExpression(at.parent) || ts.isNewExpression(at.parent)) && !!at.parent.arguments?.includes(at);
}

/**
 * A unit that runs only when reached: a top-level declaration, a function
 * inside a function, or a member that is a function or names one
 * (`{ get: fetchEntitlements }`). Anything else runs with the unit around it.
 */
function isHead(node) {
  if (ts.isExportAssignment(node)) return ts.isSourceFile(node.parent);
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return true;
  if (ts.isVariableDeclaration(node)) return isTopLevel(node) || isFunctionLike(node.initializer);
  if (node.parent && ts.isObjectLiteralExpression(node.parent) && inArgument(node.parent)) return false;
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isShorthandPropertyAssignment(node)) return true;
  if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) return isFunctionLike(node.initializer) || names(node.initializer);
  return false;
}
function headOf(node) {
  for (let at = node.parent; at && !ts.isSourceFile(at); at = at.parent) if (isHead(at)) return at;
  return null;
}
const ownerOf = (node) => { const head = headOf(node); return head ? memberKey(head) : "(module)"; };

/**
 * Close a member graph `{ [key]: { uses: [entry index], refs: [key] } }` from
 * `key`. Deep takes every member under the key too: what a value handed to
 * code we cannot see may reach. A key no member matches takes the deepest
 * member that does, deep, so a missed name over-reports rather than drops.
 */
export function closure(nodes, key, deep) {
  const start = [];
  const under = (prefix) => Object.keys(nodes).filter((name) => name === prefix || name.startsWith(`${prefix}.`));
  if (nodes[key] && !deep) start.push(key);
  else {
    let prefix = key;
    while (prefix && !under(prefix).length) prefix = prefix.includes(".") ? prefix.slice(0, prefix.lastIndexOf(".")) : "";
    start.push(...(prefix ? under(prefix) : []));
  }
  // An interface member is the same function as the members implementing it.
  const sameAs = (names) => {
    for (let i = 0; i < names.length; i++)
      for (const alias of nodes[names[i]]?.aliases ?? [])
        for (const name of nodes[alias] ? [alias] : deep ? under(alias) : []) if (!names.includes(name)) names.push(name);
    return names;
  };
  sameAs(start);
  // The members that are the function a call runs, whose parameters its arguments fill.
  const called = new Set(sameAs(nodes[key] ? [key] : []));
  if (nodes["(module)"]) start.push("(module)");
  const seen = new Set();
  const queue = [...start];
  while (queue.length) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const ref of nodes[name]?.refs ?? []) {
      if (ref.endsWith(".*")) queue.push(...under(ref.slice(0, -2)));
      else queue.push(...(nodes[ref] ? [ref] : under(ref)));
    }
    // An interface member implemented by an object, not a function (`subscriptions: { create }`), is reached member by member.
    for (const alias of nodes[name]?.aliases ?? []) if (nodes[alias] || deep) queue.push(...(nodes[alias] ? [alias] : under(alias)));
  }
  return { called, members: seen };
}

// ---- the analysis of one project ----

/**
 * Analyze the TypeScript project at `dir` (a package.json and a tsconfig).
 * `manifests` maps a package directory to its manifest, for the repository's
 * own packages analyzed before this one. Sites are relative to `root`.
 */
export function analyzeProject(projectDir, { root = projectDir, manifests = new Map() } = {}) {
  // TypeScript names files by the path it was given; compare real paths throughout.
  const dir = realpathSync(projectDir);
  const realRoot = realpathSync(root);
  const project = packageOf(join(dir, "package.json"));
  const json = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  project.deps = Object.keys({ ...json.dependencies, ...json.devDependencies, ...json.peerDependencies, ...json.optionalDependencies });
  const nodes = {};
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
  const result = () => ({ project, nodes, entries, satisfied });

  const { program, problems } = loadProgram(dir);
  if (!program) {
    record("(module)", { type: "gap", gap: "tsconfig-unreadable", detail: problems.join("; ") }, { file: posix(relative(realRoot, dir)), line: 0 });
    return result();
  }
  const checker = program.getTypeChecker();
  const realDir = dir;
  // A workspace package's source reached through an import is that package's, not ours.
  const isOwn = (sf) => !sf.isDeclarationFile && sf.fileName.startsWith(realDir + "/") && !sf.fileName.includes("/node_modules/") && packageOf(sf.fileName)?.dir === realDir;
  const sources = program.getSourceFiles().filter((sf) => isOwn(sf) && !isGeneratedFile(sf) && !TEST_FILE.test(posix(relative(realDir, sf.fileName))));
  const ownFile = new Set(sources.map((sf) => sf.fileName));
  const isOwnDecl = (decl) => ownFile.has(decl.getSourceFile().fileName);
  const site = (n, via) => {
    const sf = n.getSourceFile();
    return { file: posix(relative(realRoot, sf.fileName)), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, ...(via && { via }) };
  };
  const sdkOf = (decl) => {
    const file = decl.getSourceFile().fileName;
    const pkg = packageOf(file);
    return pkg?.name ? `${pkg.name}@${pkg.version}` : `local:${posix(relative(realDir, file))}`;
  };
  const aliased = (symbol) => symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const inPackage = (decl, pattern) => pattern.test(posix(decl.getSourceFile().fileName));
  const RESTATE = /\/@restatedev\//;
  const CONNECT = /\/@connectrpc\//;
  const calleeDecl = (call) => checker.getResolvedSignature(call)?.declaration;
  const calleeName = (call) => {
    const decl = calleeDecl(call);
    return decl?.name && ts.isIdentifier(decl.name) ? decl.name.text : memberNameOf(call.expression) ? memberNameOf(call.expression).text : ts.isIdentifier(call.expression) ? call.expression.text : null;
  };

  // Indexes for tracing values backwards: who calls a function, and what is
  // written to a property (object literals typed by an interface, assignments).
  const callers = new Map();
  const writes = new Map();
  const propertyKey = (symbol) => symbol && (symbol.links?.target ?? symbol.target ?? symbol);
  const addWrite = (symbol, expr) => {
    const key = propertyKey(symbol);
    if (!key) return;
    if (!writes.has(key)) writes.set(key, []);
    writes.get(key).push(expr);
  };
  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const decl = calleeDecl(n);
        if (decl) {
          if (!callers.has(decl)) callers.set(decl, []);
          callers.get(decl).push(n);
        }
      }
      if (ts.isObjectLiteralExpression(n)) {
        const contextual = checker.getContextualType(n);
        for (const p of n.properties) {
          if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) || !p.name || ts.isComputedPropertyName(p.name)) continue;
          const property = contextual && checker.getPropertyOfType(contextual.getNonNullableType(), nameText(p.name));
          if (property) addWrite(property, ts.isPropertyAssignment(p) ? p.initializer : p.name);
        }
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && memberNameOf(n.left))
        addWrite(checker.getSymbolAtLocation(memberNameOf(n.left)), n.right);
      if (ts.isPropertyDeclaration(n) && n.initializer) addWrite(checker.getSymbolAtLocation(n.name), n.initializer);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  /**
   * Where a value comes from: `{ env }`, `{ literal }`, `{ pattern }` (a
   * template with `*` for what is unknown), `{ call }` when `stop(call)`
   * accepts a call, `{ param: { member, index, path } }` for a parameter of a
   * member nothing here calls, or `{ unresolved }`. `path` reads properties of
   * the value first: tracing `x` with ["baseUrl"] means `x.baseUrl`.
   */
  function trace(expr, path = [], stop, depth = 0, seen = new Set(), env = new Map()) {
    const unresolved = [{ unresolved: expr ? site(expr) : true }];
    if (!expr || depth > MAX_DEPTH) return unresolved;
    const visitKey = `${expr.pos}:${expr.end}:${expr.getSourceFile().fileName}:${path.join(".")}:${[...env.values()].map((call) => call.pos).join(",")}`;
    if (seen.has(visitKey)) return [];
    seen.add(visitKey);
    // `env` binds a function entered from one call to that call: helper(url) traced
    // from helper("a") does not see what helper("b") passes.
    const again = (next, nextPath = path, nextEnv = env) => trace(next, nextPath, stop, depth + 1, seen, nextEnv);
    again.env = env;
    const fromType = literalsOfType(expr, path);
    if (fromType) return fromType;
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) ||
      ts.isSatisfiesExpression(expr) || ts.isAwaitExpression(expr) || ts.isTypeAssertionExpression(expr)) return again(expr.expression);
    if (ts.isStringLiteralLike(expr) && !path.length) return [{ literal: expr.text }];
    // No value: nothing is called with it.
    if (expr.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(expr) && expr.text === "undefined") || ts.isVoidExpression(expr)) return [];
    if ((ts.isTemplateExpression(expr) || (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken)) && !path.length)
      return concatenation(expr, again);
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return [...again(expr.left), ...again(expr.right)];
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) return again(expr.right);
    }
    if (ts.isConditionalExpression(expr)) return [...again(expr.whenTrue), ...again(expr.whenFalse)];
    if (ts.isIdentifier(expr) || expr.kind === ts.SyntaxKind.ThisKeyword) return traceSymbol(expr, path, again);
    if (ts.isPropertyAccessExpression(expr) || (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression))) {
      const name = ts.isPropertyAccessExpression(expr) ? expr.name.text : expr.argumentExpression.text;
      if (!path.length && ENV.test(name)) return [{ env: name }];
      const through = again(expr.expression, [name, ...path]);
      if (!through.some((origin) => origin.unresolved)) return through;
      const written = writes.get(propertyKey(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr.argumentExpression)));
      return written?.length ? written.flatMap((value) => again(value)) : through;
    }
    if (ts.isObjectLiteralExpression(expr) && path.length) {
      const [first, ...rest] = path;
      const property = expr.properties.find((p) => p.name && nameText(p.name) === first);
      if (property && ts.isPropertyAssignment(property)) return again(property.initializer, rest);
      if (property && ts.isShorthandPropertyAssignment(property)) return traceSymbol(property.name, rest, again);
      if (property) return unresolved;
      // Not there: undefined, unless a spread brings it.
      return expr.properties.filter(ts.isSpreadAssignment).flatMap((spread) => again(spread.expression, path));
    }
    if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "URL" &&
      (!path.length || ["href", "origin", "toString"].includes(path[0]))) return again(expr.arguments?.[0], []);
    if (ts.isCallExpression(expr)) {
      if (stop?.(expr) && !path.length) return [{ call: expr, env }];
      const callee = expr.expression;
      const method = memberNameOf(callee)?.text ?? null;
      const [first] = expr.arguments;
      if (!path.length && first && ts.isStringLiteralLike(first) && ENV.test(first.text) && expr.arguments.length === 1) return [{ env: first.text }];
      if (/^(safe)?[pP]arse(Async)?$/.test(method ?? "") && first)
        return again(first, method.startsWith("safe") && path[0] === "data" ? path.slice(1) : path);
      if (!path.length && ["toString", "trim", "replace", "replaceAll", "toLowerCase"].includes(method)) return again(callee.expression, []);
      if (!path.length && ts.isIdentifier(callee) && callee.text === "String" && first) return again(first, []);
      const namer = restateNamer(expr);
      if (namer) return namer;
      const decl = calleeDecl(expr);
      if (decl && isOwnDecl(decl) && decl.body) return returnsOf(decl).flatMap((value) => again(value, path, new Map(env).set(decl, expr)));
      if (decl && path.length) {
        // Code we cannot read: assume it passes a named option through, as
        // Restate's service({ name }) and createWorkflow(name, config) do.
        // ponytail: a pass-through guess; a manifest for the callee would replace it.
        if (first && ts.isObjectLiteralExpression(first) && first.properties.some((p) => p.name && nameText(p.name) === path[0])) return again(first, path);
        const index = decl.parameters?.findIndex((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === path[0]);
        if (index >= 0 && expr.arguments[index]) return again(expr.arguments[index], path.slice(1));
      }
    }
    return unresolved;
  }

  function concatenation(expr, again) {
    const parts = [];
    const add = (part) => {
      const found = again(part, []);
      parts.push(found.length === 1 && "literal" in found[0] ? found[0].literal : "*");
      return found.filter((origin) => origin.env);
    };
    let envs = [];
    if (ts.isTemplateExpression(expr)) {
      parts.push(expr.head.text);
      for (const span of expr.templateSpans) { envs = envs.concat(add(span.expression)); parts.push(span.literal.text); }
    } else {
      envs = envs.concat(add(expr.left), add(expr.right));
    }
    const pattern = parts.join("");
    return [...envs, pattern.includes("*") ? { pattern } : { literal: pattern }];
  }

  /** The string literals a value's type already names, if it names only those. */
  function literalsOfType(expr, path) {
    let type = checker.getTypeAtLocation(expr);
    for (const name of path) {
      const property = type && checker.getPropertyOfType(type.getNonNullableType(), name);
      type = property && checker.getTypeOfSymbolAtLocation(property, expr);
      if (!type) return null;
    }
    const parts = type.isUnion() ? type.types : [type];
    if (!parts.length || !parts.every((part) => part.isStringLiteral() || part.flags & ts.TypeFlags.TemplateLiteral)) return null;
    return parts.map((part) => part.isStringLiteral() ? { literal: part.value } : { pattern: templateText(part) });
  }
  const templateText = (type) => type.texts.reduce((text, part, i) => text + part + (i < type.types.length ? "*" : ""), "");

  function returnsOf(decl) {
    if (!ts.isBlock(decl.body)) return [decl.body];
    const found = [];
    const visit = (n) => {
      if (ts.isReturnStatement(n) && n.expression) found.push(n.expression);
      if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
    };
    ts.forEachChild(decl.body, visit);
    return found;
  }

  function traceSymbol(id, path, again) {
    let symbol = id.kind === ts.SyntaxKind.ThisKeyword ? null : aliased(checker.getSymbolAtLocation(id));
    if (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id) symbol = checker.getShorthandAssignmentValueSymbol(id.parent) ?? symbol;
    const decls = symbol?.declarations ?? [];
    if (!decls.length) return [{ unresolved: site(id) }];
    return decls.flatMap((decl) => {
      if (ts.isVariableDeclaration(decl)) return decl.initializer ? again(decl.initializer, path) : [{ unresolved: site(id) }];
      if (ts.isBindingElement(decl)) return bindingOrigin(decl, path, again);
      if (ts.isParameter(decl)) return parameterOrigin(decl, path, again);
      if (ts.isPropertyAssignment(decl)) return again(decl.initializer, path);
      if (ts.isShorthandPropertyAssignment(decl)) return traceSymbol(decl.name, path, again);
      if (ts.isEnumMember(decl) && decl.initializer) return again(decl.initializer, path);
      if (ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl)) return [{ unresolved: site(id) }];
      const written = writes.get(propertyKey(symbol));
      return written?.length ? written.flatMap((value) => again(value, path)) : [{ unresolved: site(id) }];
    });
  }

  /** `const { a: { b } } = value` traces b as value.a.b; a parameter's pattern traces the arguments. */
  function bindingOrigin(element, path, again) {
    const names = [];
    let at = element;
    while (ts.isBindingElement(at)) {
      if (ts.isObjectBindingPattern(at.parent)) names.unshift(nameText(at.propertyName ?? at.name));
      else return [{ unresolved: site(element) }];
      at = at.parent.parent;
    }
    if (ts.isVariableDeclaration(at) && at.initializer) return again(at.initializer, [...names, ...path]);
    if (ts.isParameter(at)) return parameterOrigin(at, [...names, ...path], again);
    return [{ unresolved: site(element) }];
  }

  function parameterOrigin(parameter, path, again) {
    const fn = parameter.parent;
    const index = fn.parameters.indexOf(parameter);
    const bound = again.env.get(fn);
    const calls = bound ? [bound] : callers.get(fn) ?? [];
    // What a caller passes is that caller's: its member is where the value is chosen.
    // A missing argument is undefined; one a spread may supply is unknown.
    const argument = (call) => call.arguments?.[index] ? again(call.arguments[index], path)
      : call.arguments?.some(ts.isSpreadElement) ? [{ unresolved: site(call) }] : [];
    const here = calls.flatMap((call) => argument(call)
      .map((origin) => origin.owner ? origin : { ...origin, owner: ownerOf(call) }));
    // A member another package may call: its callers there fill the parameter too. `called` marks
    // one this code also calls, so no caller elsewhere leaves it unknown.
    const head = ts.isConstructorDeclaration(fn) ? fn.parent : isHead(fn) ? fn : isHead(fn.parent) ? fn.parent : null;
    if (head && !bound) return [...here, { param: { member: memberKey(head), index, path, ...(calls.length && { called: true }) } }];
    // A callback handed to a call, such as items.map((item) => ...): what it receives is the caller's business.
    return calls.length ? here : [{ unresolved: site(parameter) }];
  }

  /** createRestateServiceNamer(ns)(name) names `${ns}-${name}`. */
  function restateNamer(call) {
    const producers = trace(call.expression, [], (inner) => calleeName(inner) === "createRestateServiceNamer");
    if (!producers.some((origin) => origin.call)) return null;
    return trace(call.arguments[0]).map((origin) => "literal" in origin ? { pattern: `*-${origin.literal}` } : origin);
  }

  // ---- what the code uses ----

  const isMessageType = (type) => !!type && (type.isUnion() ? type.types : [type]).some((part) => part.getProperty?.("$typeName"));
  const messagesOfType = (type) => (type.isUnion() ? type.types : [type]).flatMap((part) => {
    const property = part.getProperty?.("$typeName");
    const name = property && checker.getTypeOfSymbol(property);
    return name?.isStringLiteral() ? [{ message: name.value, sdk: sdkOf(property.declarations[0]) }] : [];
  });
  const wholeMessage = (expr) => {
    for (const { message, sdk } of messagesOfType(checker.getTypeAtLocation(expr)))
      record(ownerOf(expr), { type: "message", message, sdk, whole: true }, site(expr));
  };
  /** `x[key]` with a key only known at run time: any member of x may be read, any method called. */
  const dynamicMember = (access) => {
    const type = checker.getTypeAtLocation(access.expression);
    if (isMessageType(type)) return wholeMessage(access.expression);
    for (const property of type.getNonNullableType().getProperties()) {
      for (const decl of property.declarations ?? []) {
        const tag = tagOf(decl);
        if (tag?.kind === "rpc") record(ownerOf(access), { type: "rpc", rpc: rpcPath(tag), sdk: sdkOf(decl) }, site(access));
      }
    }
  };
  const inTypePosition = (id) => {
    let at = id;
    while (ts.isQualifiedName(at.parent) || (ts.isPropertyAccessExpression(at.parent) && ts.isExpressionWithTypeArguments(at.parent.parent))) at = at.parent;
    return ts.isTypeNode(at.parent) || ts.isExpressionWithTypeArguments(at.parent) || ts.isImportSpecifier(at.parent) ||
      ts.isExportSpecifier(at.parent) || ts.isImportClause(at.parent) || ts.isNamespaceImport(at.parent) || ts.isImportEqualsDeclaration(at.parent);
  };
  const isWrite = (id) => {
    const p = id.parent;
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name === id) return true;
    return isMemberName(id) && ts.isBinaryExpression(p.parent) && p.parent.left === p &&
      p.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  };
  /** The property symbol a name means: object-literal keys and destructuring by their type, other names directly. */
  const resolveName = (id) => {
    const p = id.parent;
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === id && ts.isObjectLiteralExpression(p.parent)) {
      const contextual = checker.getContextualType(p.parent);
      if (!contextual) return null;
      for (const part of contextual.isUnion() ? contextual.types : [contextual]) {
        const property = checker.getPropertyOfType(part.getNonNullableType(), id.text);
        if (property) return property;
      }
      return null;
    }
    if (ts.isBindingElement(p) && (p.propertyName ?? p.name) === id && ts.isObjectBindingPattern(p.parent))
      return checker.getPropertyOfType(checker.getTypeAtLocation(p.parent), id.text) ?? null;
    return aliased(checker.getSymbolAtLocation(id)) ?? null;
  };

  function generatedUse(id, decls) {
    const owner = ownerOf(id);
    const ambiguous = decls.length > 1;
    const p = id.parent;
    for (const decl of decls) {
      const tag = tagOf(decl);
      const sdk = sdkOf(decl);
      if (tag.kind === "rpc") {
        const rpc = rpcPath(tag);
        if (p.name === id && p.parent && ts.isObjectLiteralExpression(p.parent)) record(owner, { type: "implements", rpc, sdk }, site(id));
        else if (isMemberName(id) || ts.isBindingElement(p)) record(owner, { type: "rpc", rpc, sdk }, site(id));
      } else if (tag.kind === "field") {
        const [, field, number] = tag.text.match(/(\w+) = (\d+);/) ?? [];
        record(owner, {
          type: "field", message: ancestorTag(decl, "message"), field, number: Number(number),
          access: isWrite(id) ? "write" : "read", sdk, ...(ambiguous && { ambiguous: true }),
        }, site(id));
      } else if (tag.kind === "enum value") {
        const [, value, number] = tag.text.match(/(\w+) = (-?\d+);/) ?? [];
        record(owner, { type: "enum", enum: ancestorTag(decl, "enum"), value, number: Number(number), sdk }, site(id));
      } else if (tag.kind === "message") {
        record(owner, { type: "message", message: tag.text, sdk }, site(id));
      }
    }
  }

  // ---- packages this one builds on ----

  const wrapperCache = new Map();
  const realCache = new Map();
  const real = (file) => realCache.get(file) ?? realCache.set(file, realpathSync(file)).get(file);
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
  /**
   * A package whose JavaScript makes a Connect client, uses Restate, or
   * imports a package that does. Read from the JavaScript, as its types may
   * not show it; importing `ConnectError` alone does not count.
   */
  const callsCache = new Map();
  function callsServices(pkgDir, path = []) {
    if (callsCache.has(pkgDir)) return callsCache.get(pkgDir);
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
      return !!dir && callsServices(dir, [...path, pkgDir]);
    });
    callsCache.set(pkgDir, calls);
    return calls;
  }
  /**
   * A package (not generated code) with code that builds on generated code,
   * Restate, or another such package, or that depends on a client to call
   * services: what it does is invisible without its manifest, even when its
   * declarations show no generated type (`send(id: string): Promise<string>`).
   */
  function isWrapper(pkgDir, path = []) {
    if (wrapperCache.has(pkgDir)) return wrapperCache.get(pkgDir);
    if (path.includes(pkgDir)) return false;
    let wraps = !path.length && filesOf(pkgDir).some((sf) => !isGeneratedFile(sf) && hasBehavior(sf)) && callsServices(pkgDir);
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

  const asBindingOrigin = ({ owner: _, ...origin }) => origin.param ? { param: origin.param, expect: origin.expect ?? "url" } : origin.unresolved ? { unresolved: true } : origin;
  function transportOrigins(expr, path = []) {
    const isTransport = (call) => { const decl = calleeDecl(call); return !!decl && inPackage(decl, CONNECT) && /^create\w*Transport$/.test(calleeName(call) ?? ""); };
    return trace(expr, path, isTransport).flatMap((origin) => {
      if (!origin.call) return [origin.param ? { ...origin, expect: "transport" } : origin];
      if (calleeName(origin.call) === "createRouterTransport") return [{ inProcess: true }];
      return trace(origin.call.arguments[0], ["baseUrl"], undefined, 0, new Set(), origin.env).map((url) => url.owner || !origin.owner ? url : { ...url, owner: origin.owner });
    });
  }

  function restateEntry(base, origin) {
    const { serviceFrom: _, ...entry } = base;
    if ("literal" in origin) return { ...entry, service: origin.literal };
    if (origin.pattern?.startsWith("*-") && !origin.pattern.slice(2).includes("*")) return { ...entry, service: origin.pattern.slice(2), namespaced: true };
    if (origin.param) return { ...entry, service: null, serviceFrom: { param: origin.param } };
    // Named by deployment config: whoever resolves bindings resolves this too.
    if (origin.env) return { ...entry, service: null, serviceEnv: origin.env };
    return { ...entry, service: null };
  }

  // ---- the walk ----

  const RESTATE_CLIENT = /^(object|service|workflow)(Send)?Client$/;
  const DEFINITIONS = { ServiceDefinition: "service", VirtualObjectDefinition: "object", WorkflowDefinition: "workflow" };
  const restateDefinition = (type) => {
    const alias = type?.aliasSymbol;
    const decl = alias?.declarations?.[0];
    return alias && DEFINITIONS[alias.name] && decl && inPackage(decl, RESTATE) ? { kind: DEFINITIONS[alias.name], args: type.aliasTypeArguments ?? [] } : null;
  };

  function handleCall(call) {
    const decl = calleeDecl(call);
    const owner = ownerOf(call);
    const callee = call.expression;
    const name = calleeName(call);
    const foreign = decl && !isOwnDecl(decl);

    // gRPC clients and where their transport's baseUrl comes from.
    if (foreign && inPackage(decl, CONNECT) && /^create(Promise|Callback)?Client$/.test(name ?? "") && call.arguments.length >= 2) {
      const service = aliased(checker.getSymbolAtLocation(call.arguments[0]))?.declarations?.map(tagOf).find((tag) => tag?.kind === "service");
      if (service) for (const origin of transportOrigins(call.arguments[1])) record(origin.owner ?? owner, { type: "binding", service: service.text, origin: asBindingOrigin(origin) }, site(call));
    }
    // Restate ingress.
    if (foreign && inPackage(decl, RESTATE) && name === "connect" && call.arguments[0]) {
      for (const origin of trace(call.arguments[0], ["url"])) record(origin.owner ?? owner, { type: "binding", service: "restate", origin: asBindingOrigin(origin) }, site(call));
    }
    // Restate definitions this code serves.
    const definition = foreign && restateDefinition(checker.getTypeAtLocation(call));
    if (definition) {
      const [nameType, handlersType] = definition.args;
      const handlers = handlersType ? checker.getPropertiesOfType(handlersType).map((p) => p.name).sort() : [];
      const names = nameType?.isStringLiteral() ? [{ literal: nameType.value }] : nameType && nameType.flags & ts.TypeFlags.TemplateLiteral
        ? [{ pattern: templateText(nameType) }]
        : call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0]) ? trace(call.arguments[0], ["name"]) : trace(call.arguments[0]);
      // A name the caller passes in: the caller's own call is a definition too, with its name.
      for (const origin of names.filter((origin) => !origin.param)) {
        const { handler: _, ...entry } = restateEntry({ type: "defines", kind: definition.kind, handlers }, origin);
        record(origin.owner ?? owner, entry, site(call));
      }
    }
    // Restate calls: client.handler(...) on a client from ctx/ingress.objectClient(definition, key).
    if (memberNameOf(callee) && decl && inPackage(decl, RESTATE)) {
      const receiverType = checker.getTypeAtLocation(callee.expression).getNonNullableType();
      const typeName = (receiverType.aliasSymbol ?? receiverType.getSymbol())?.name ?? "";
      if (/Client$/.test(typeName)) restateCall(owner, call, callee);
      const method = memberNameOf(callee).text;
      if (/^generic(Call|Send)$/.test(method) && call.arguments[0]) {
        const entry = { type: "restate", handler: null, kind: "generic", ...(method === "genericSend" && { send: true }) };
        const handlers = trace(call.arguments[0], ["method"]).map((origin) => origin.literal ?? null);
        for (const handler of handlers)
          for (const origin of trace(call.arguments[0], ["service"])) record(origin.owner ?? owner, restateEntry({ ...entry, handler }, origin), site(call));
      }
    }
    // A message handed whole to code that is not generated, not ours and has no manifest may read any field.
    if (decl && !isOwnDecl(decl) && !tagOf(decl)) {
      const sf = decl.getSourceFile();
      const lib = program.isSourceFileDefaultLibrary(sf);
      const pkg = lib ? null : packageOf(real(sf.fileName));
      const opaque = lib ? ["stringify", "structuredClone", "assign"].includes(name) : !manifestFor(pkg ?? { dir: "" }) && !/\/@bufbuild\/protobuf\//.test(posix(sf.fileName)) || ["toJson", "toBinary", "toJsonString", "equals", "clone"].includes(name);
      if (opaque) for (const arg of call.arguments) if (isMessageType(checker.getTypeAtLocation(arg))) wholeMessage(arg);
    }
  }

  function restateCall(owner, call, callee) {
    const handlerName = memberNameOf(callee).text;
    if (/^generic(Call|Send)$/.test(handlerName)) return;
    const clientCalls = trace(callee.expression, [], (inner) => RESTATE_CLIENT.test(calleeName(inner) ?? "") && !!calleeDecl(inner) && inPackage(calleeDecl(inner), RESTATE));
    for (const origin of clientCalls) {
      const handler = /^workflow(Submit|Attach|Output)$/.test(handlerName) ? "run" : handlerName;
      if (!origin.call) {
        record(owner, { type: "restate", service: null, handler, kind: "unknown" }, site(call));
        continue;
      }
      const clientName = calleeName(origin.call);
      const kind = clientName.replace(/(Send)?Client$/, "");
      const entry = { type: "restate", handler, kind, ...(clientName.includes("Send") && { send: true }) };
      for (const service of trace(origin.call.arguments[0], ["name"], undefined, 0, new Set(), origin.env)) record(service.owner ?? origin.owner ?? owner, restateEntry(entry, service), site(call));
    }
  }

  const isKey = (id) => (ts.isPropertyAssignment(id.parent) || ts.isShorthandPropertyAssignment(id.parent) || ts.isMethodDeclaration(id.parent) ||
    ts.isPropertyDeclaration(id.parent) || ts.isGetAccessor(id.parent) || ts.isSetAccessor(id.parent)) && id.parent.name === id;
  /** A name that means a declaration of this package (an edge of the member graph) or of a package with a manifest. */
  function reference(id, symbol) {
    const decl = aliased(symbol)?.declarations?.[0];
    if (!decl || decl.name === id || ts.isParameter(decl) || ts.isBindingElement(decl)) return;
    const sf = decl.getSourceFile();
    if (isOwnDecl(decl)) {
      const target = isHead(decl) ? memberKey(decl) : ts.isVariableDeclaration(decl) && !isTopLevel(decl) ? null : memberKey(decl);
      const owner = ownerOf(id);
      // A deep ref ("key.*") takes the members too: an object of handlers handed on as a value.
      if (target && target !== owner) node(owner).refs.add(isValueUse(id) ? `${target}.*` : target);
    } else if (!program.isSourceFileDefaultLibrary(sf) && !isGeneratedFile(sf)) foreignUse(id, decl);
  }

  for (const sf of sources) {
    const visit = (n) => {
      if ((ts.isIdentifier(n) || (ts.isStringLiteralLike(n) && isMemberName(n))) && !inTypePosition(n)) {
        const symbol = resolveName(n);
        const generated = (symbol?.declarations ?? []).filter((decl) => tagOf(decl));
        if (generated.length) generatedUse(n, generated);
        else if (!isKey(n)) reference(n, symbol);
        // `{ handler }` is a key and a reference to `handler` at once.
        if (ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n) reference(n, checker.getShorthandAssignmentValueSymbol(n.parent));
      }
      if (ts.isCallExpression(n)) handleCall(n);
      if ((ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) && isMessageType(checker.getTypeAtLocation(n.expression))) wholeMessage(n.expression);
      if (ts.isElementAccessExpression(n) && !memberNameOf(n) && !ts.isNumericLiteral(n.argumentExpression)) dynamicMember(n);
      // An object literal implementing an interface declared here: the interface member reaches the implementation.
      if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && ts.isObjectLiteralExpression(n.parent) &&
        !inArgument(n.parent) && n.name && !ts.isComputedPropertyName(n.name)) {
        const contextual = checker.getContextualType(n.parent);
        const property = contextual && checker.getPropertyOfType(contextual.getNonNullableType(), nameText(n.name));
        for (const decl of property?.declarations ?? []) {
          if (!isOwnDecl(decl) || decl === n) continue;
          const from = memberKey(decl);
          const to = memberKey(n);
          if (from !== to) node(from).aliases.add(to);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // Imports that resolve to nothing leave their names typed `any`: nothing below them can be seen.
  for (const sf of sources) {
    for (const statement of sf.statements) {
      const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteralLike(specifier) || /\.(css|json|svg|png|txt|md)$/.test(specifier.text)) continue;
      if (!checker.getSymbolAtLocation(specifier) && !program.getResolvedModule?.(sf, specifier.text, undefined)?.resolvedModule)
        record("(module)", { type: "gap", gap: "module-unresolved", module: specifier.text }, site(specifier));
    }
  }
  return result();
}

// ---- outputs ----

/** The member graph a package ships as dist/proto-usage.json. */
export function manifestOf(analysis) {
  const keys = [...analysis.entries.keys()].sort();
  const index = new Map(keys.map((key, i) => [key, i]));
  const nodes = {};
  for (const name of Object.keys(analysis.nodes).sort()) {
    const { uses, refs, aliases } = analysis.nodes[name];
    nodes[name] = {
      uses: [...uses.keys()].map((key) => index.get(key)).sort((a, b) => a - b),
      refs: [...refs].sort(),
      ...(aliases.size && { aliases: [...aliases].sort() }),
    };
  }
  return {
    format: FORMAT,
    tool: TOOL_VERSION,
    package: `${analysis.project.name}@${analysis.project.version}`,
    entries: keys.map((key) => analysis.entries.get(key)),
    nodes,
  };
}

const bySite = (a, b) => a.file.localeCompare(b.file) || a.line - b.line || (a.via ?? "").localeCompare(b.via ?? "");
const sameSite = (a, b) => a.file === b.file && a.line === b.line && a.via === b.via;

const ORDER = ["gap", "rpc", "service", "serviceEnv", "namespaced", "handler", "message", "field", "enum", "value", "package", "module", "sdk"];
const byEntry = (a, b) => {
  for (const name of ORDER) {
    const order = String(a[name] ?? "").localeCompare(String(b[name] ?? ""));
    if (order) return order;
  }
  return keyOf({ ...a, sites: 0 }).localeCompare(keyOf({ ...b, sites: 0 }));
};
const uniqueSites = (sites) => sites.sort(bySite).filter((s, i, list) => i === 0 || !sameSite(s, list[i - 1]));

/**
 * One repository's usage list, from the analyses of its projects. A package
 * another project here depends on counts through that project's use of it,
 * as a published one would: what it holds that nothing uses is left out.
 */
export function report(analyses) {
  const used = new Set(analyses.flatMap((analysis) => analysis.project.deps));
  const all = new Map();
  const satisfied = new Set(analyses.flatMap((analysis) => [...analysis.satisfied]));
  for (const analysis of analyses) {
    if (used.has(analysis.project.name)) continue;
    for (const { uses } of Object.values(analysis.nodes))
      for (const [key, sites] of uses) all.set(key, [...(all.get(key) ?? []), ...sites]);
  }
  const out = {
    format: FORMAT, tool: TOOL_VERSION,
    uses: { rpcs: [], messages: [], fields: [], enums: [], restate: [] },
    provides: { rpcs: [], restate: [] },
    bindings: [],
    gaps: [],
  };
  const fields = new Map();
  for (const [key, rawSites] of all) {
    const { type, ...entry } = JSON.parse(key);
    const sites = uniqueSites(rawSites);
    const deferred = entry.origin?.param ?? entry.serviceFrom?.param;
    if (deferred) {
      // A parameter nothing here fills: the member is unused, or called where we cannot see.
      if (!deferred.called && !satisfied.has(key))
        out.gaps.push({ gap: type === "binding" ? "binding-from-caller" : "restate-service-from-caller", ...entry, sites });
      continue;
    }
    if (type === "rpc") out.uses.rpcs.push({ ...entry, sites });
    else if (type === "message") out.uses.messages.push({ ...entry, sites });
    else if (type === "enum") out.uses.enums.push({ ...entry, sites });
    else if (type === "field") {
      const { access, ...field } = entry;
      const fieldKey = keyOf(field);
      if (!fields.has(fieldKey)) {
        fields.set(fieldKey, { ...field, access: [], sites: [] });
        out.uses.fields.push(fields.get(fieldKey));
      }
      const merged = fields.get(fieldKey);
      merged.access = [...new Set([...merged.access, access])].sort();
      merged.sites = uniqueSites([...merged.sites, ...sites]);
    } else if (type === "restate") {
      if (entry.service === null && !entry.serviceEnv) out.gaps.push({ gap: "restate-service-unresolved", ...entry, sites });
      else out.uses.restate.push({ ...entry, sites });
    } else if (type === "implements") out.provides.rpcs.push({ ...entry, sites });
    else if (type === "defines") {
      if (entry.service === null && !entry.serviceEnv) out.gaps.push({ gap: "restate-definition-unresolved", ...entry, sites });
      else out.provides.restate.push({ ...entry, sites });
    } else if (type === "binding") {
      if (entry.origin.unresolved) out.gaps.push({ gap: "binding-unresolved", service: entry.service, sites });
      else out.bindings.push({ ...entry, sites });
    } else if (type === "gap") out.gaps.push({ ...entry, sites });
  }
  for (const list of [...Object.values(out.uses), ...Object.values(out.provides), out.bindings, out.gaps]) list.sort(byEntry);
  return out;
}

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
