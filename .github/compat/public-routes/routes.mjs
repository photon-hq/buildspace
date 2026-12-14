// The HTTP routes a repository's Hono apps declare (ENG-5854), read from the
// source's syntax alone: nothing is installed or run. A BFF declares them as
// chains on `createRouter()` with literal or constant paths, mounted with
// `.route("/prefix", createXRoutes(...))`; these are followed across modules.
// What the reading cannot follow (a router passed in as a parameter, a
// computed path) is returned as unresolved, with its location.
import { createRequire } from "node:module";
import { dirname, join, normalize } from "node:path";

// The check job installs this directory's package.json.
const ts = createRequire(import.meta.url)("typescript");

const METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "all", "on"]);
const SKIPPED = /(^|\/)(node_modules|dist|build|test|tests|__tests__|__mocks__|e2e|fixtures|scripts)\//;

/** Whether a repository path is source a deployed app may run. */
export const isSource = (path) => /\.(ts|tsx|mts|cts)$/.test(path) && !/\.d\.[mc]?ts$/.test(path)
  && !/\.(test|spec)\.[mc]?tsx?$/.test(path) && !SKIPPED.test(path);

const unwrap = (node) => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isAwaitExpression(node))) node = node.expression;
  return node;
};

const isCreation = (node) =>
  (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["createRouter", "createApp"].includes(node.expression.text))
  || (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Hono");

const isBasePath = (node) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "basePath";

/** Whether a binding name (an identifier, or a destructuring pattern) binds `name`. */
const binds = (binding, name) => (ts.isIdentifier(binding) ? binding.text === name
  : (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding))
    && binding.elements.some((element) => !ts.isOmittedExpression(element) && binds(element.name, name)));

/** A handler argument: what tells a Hono registration from an HTTP client's `.get(url, options)`. */
const isHandler = (node) => node && (ts.isSpreadElement(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node));

/** `/a/` + `/b` → `/a/b`: a mount's trailing slash is none, a route's own one stays (Hono is strict by default). */
export const joinPath = (prefix, path) => {
  const joined = `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`.replace(/(.)\/+$/, "$1");
  return path.length > 1 && path.endsWith("/") ? `${joined}/` : joined;
};

/** Hono serves `/a/:b?` as `/a` and `/a/:b`. */
const optional = (path) => (/\/:[^/]+\?$/.test(path) ? [path.replace(/\/:[^/]+\?$/, "") || "/", path.replace(/\?$/, "")] : [path]);

/** A `const` binding: a `let` or `var` may hold another value by the time a route registers. */
const isConst = (declaration) => ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent)
  && Boolean(declaration.parent.flags & ts.NodeFlags.Const);

/**
 * `files`: Map<path, text>. Returns { apps: [{ location, routes: [{ method, path, location }] }], unresolved: [{ location, reason, app? }] }.
 * An app is a `createApp()` or `new Hono()` no other router mounts; `app` on
 * an unresolved entry is the app it belongs to, when known.
 */
export function extractRoutes(files) {
  const sources = new Map([...files].map(([path, text]) =>
    [path, ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)]));

  const resolveModule = (from, specifier) => {
    if (!specifier.startsWith(".")) return undefined;
    const base = normalize(join(dirname(from), specifier));
    const stem = base.replace(/\.[mc]?jsx?$/, "");
    return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}/index.ts`].find((path) => sources.has(path));
  };
  // Per module: its top-level declarations and what it imports or re-exports, by local name.
  const modules = new Map();
  for (const [path, source] of sources) {
    const declarations = new Map();
    const imports = new Map();
    const stars = [];
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings;
        const file = resolveModule(path, statement.moduleSpecifier.text);
        if (bindings && ts.isNamedImports(bindings))
          for (const element of bindings.elements) imports.set(element.name.text, { file, name: (element.propertyName ?? element.name).text });
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
        const file = resolveModule(path, statement.moduleSpecifier.text);
        if (!statement.exportClause) stars.push(file);
        else if (ts.isNamedExports(statement.exportClause))
          for (const element of statement.exportClause.elements) imports.set(element.name.text, { file, name: (element.propertyName ?? element.name).text });
      } else if (ts.isFunctionDeclaration(statement) && statement.name) declarations.set(statement.name.text, statement);
      else if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (ts.isIdentifier(declaration.name)) declarations.set(declaration.name.text, declaration);
    }
    modules.set(path, { declarations, imports, stars });
  }

  const exported = (file, name, depth = 0) => {
    const module = file && depth < 8 ? modules.get(file) : undefined;
    if (!module) return undefined;
    if (module.declarations.has(name)) return module.declarations.get(name);
    const entry = module.imports.get(name);
    if (entry) return exported(entry.file, entry.name, depth + 1);
    for (const star of module.stars) {
      const found = exported(star, name, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  /** The declaration an identifier names: enclosing blocks, then its module's imports. A parameter is none. */
  const declarationOf = (identifier) => {
    const name = identifier.text;
    for (let node = identifier.parent; node; node = node.parent) {
      if (ts.isFunctionLike(node) && node.parameters.some((parameter) => binds(parameter.name, name))) return undefined;
      if (!ts.isBlock(node) && !ts.isSourceFile(node)) continue;
      for (const statement of node.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
        if (ts.isVariableStatement(statement))
          for (const declaration of statement.declarationList.declarations)
            if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
      }
    }
    const entry = modules.get(identifier.getSourceFile().fileName).imports.get(name);
    return entry ? exported(entry.file, entry.name) : undefined;
  };
  const returnsOf = (declaration) => {
    let fn = declaration && ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : declaration;
    if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const found = [];
    const visit = (node) => {
      if (ts.isReturnStatement(node)) { if (node.expression) found.push(node.expression); }
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return found;
  };

  // The router creation an expression's value comes from: through method chains, variables and factory calls.
  const creations = new Map();
  const creationOf = (expression, depth = 0) => {
    const node = unwrap(expression);
    if (!node || depth > 40) return undefined;
    if (creations.has(node)) return creations.get(node);
    creations.set(node, undefined);
    let found;
    // `.basePath(prefix)` is a router of its own, mounted on its receiver (below).
    if (isCreation(node) || isBasePath(node)) found = node;
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) found = creationOf(node.expression.expression, depth + 1);
    else if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      if (declaration && ts.isVariableDeclaration(declaration)) found = creationOf(declaration.initializer, depth + 1);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      for (const returned of returnsOf(declarationOf(node.expression))) if ((found = creationOf(returned, depth + 1))) break;
    }
    creations.set(node, found);
    return found;
  };
  // A string a path argument always holds: literals, constants, constant object properties, templates of those.
  const stringOf = (expression, depth = 0) => {
    const node = unwrap(expression);
    if (!node || depth > 12) return undefined;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      return declaration && isConst(declaration) ? stringOf(declaration.initializer, depth + 1) : undefined;
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const declaration = declarationOf(node.expression);
      const object = declaration && isConst(declaration) ? unwrap(declaration.initializer) : undefined;
      const property = object && ts.isObjectLiteralExpression(object)
        && object.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText() === node.name.text);
      return property ? stringOf(property.initializer, depth + 1) : undefined;
    }
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        const value = stringOf(span.expression, depth + 1);
        if (value === undefined) return undefined;
        text += value + span.literal.text;
      }
      return text;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [left, right] = [stringOf(node.left, depth + 1), stringOf(node.right, depth + 1)];
      return left === undefined || right === undefined ? undefined : left + right;
    }
    return undefined;
  };
  const strings = (expression) => {
    const node = unwrap(expression);
    if (node && ts.isArrayLiteralExpression(node)) {
      const values = node.elements.map((element) => stringOf(element));
      return values.includes(undefined) ? undefined : values;
    }
    const value = stringOf(node);
    return value === undefined ? undefined : [value];
  };
  const locate = (node) => {
    const source = node.getSourceFile();
    return `${source.fileName}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  };

  const routers = new Map();
  const router = (creation) => {
    if (!routers.has(creation))
      routers.set(creation, { app: !ts.isCallExpression(creation) || creation.expression.text !== "createRouter", location: locate(creation), routes: [], mounts: [], unresolved: [], mounted: false });
    return routers.get(creation);
  };
  const loose = [];
  for (const source of sources.values()) {
    const visit = (node) => {
      if (isCreation(node)) router(node);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const name = node.expression.name.text;
        const args = node.arguments;
        // A chained call starts where its chain does: point at the method's name.
        const at = locate(node.expression.name);
        if ((name === "route" && args.length === 2) || (name === "basePath" && args.length === 1)) {
          const creation = creationOf(node.expression.expression);
          const prefix = stringOf(args[0]);
          // A basePath app shares its root's route table: mounting it mounts the root's routes, base paths included.
          let mounted = name === "basePath" ? node : creationOf(args[1]);
          for (let up; name === "route" && mounted && isBasePath(mounted) && (up = creationOf(mounted.expression.expression));) mounted = up;
          if (creation && mounted && prefix !== undefined) {
            router(creation).mounts.push({ prefix, router: mounted });
            router(mounted).mounted = true;
          } else if (creation) router(creation).unresolved.push({ location: at, reason: prefix === undefined ? "mount prefix is not a constant" : "mounted router not found" });
        } else if (METHODS.has(name)) {
          const [methodArg, pathArg, ...rest] = name === "on" ? args : [undefined, ...args];
          const creation = rest.length ? creationOf(node.expression.expression) : undefined;
          // Two or more arguments after the path and no options object: middleware and a named handler, not an HTTP client.
          const handlers = isHandler(rest.at(-1)) || (rest.length >= 2 && !rest.some((arg) => ts.isObjectLiteralExpression(arg)));
          if (creation || handlers) {
            const paths = strings(pathArg);
            const methods = name === "on" ? strings(methodArg)?.map((method) => method.toUpperCase()) : [name.toUpperCase()];
            if (creation && paths && methods)
              for (const method of methods) for (const path of paths) router(creation).routes.push({ method, path, location: at });
            else if (creation) router(creation).unresolved.push({ location: at, reason: `path \`${pathArg?.getText()}\` is not a constant` });
            else if (paths?.[0]?.startsWith("/")) loose.push({ location: at, reason: "registered on a router the reading cannot follow (a parameter or another package's app)" });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  const apps = [];
  const unresolved = [...loose];
  for (const [creation, entry] of routers) {
    if (!entry.app || entry.mounted) continue;
    const routes = [];
    // The routers on the current mount path, to stop cycles; one router mounted twice is walked under both prefixes.
    const path = new Set();
    const walk = (current, prefix) => {
      if (path.has(current)) return;
      path.add(current);
      const node = routers.get(current);
      for (const route of node.routes) for (const path of optional(joinPath(prefix, route.path))) routes.push({ ...route, path });
      for (const issue of node.unresolved) unresolved.push({ ...issue, app: entry.location });
      for (const mount of node.mounts) walk(mount.router, joinPath(prefix, mount.prefix));
      path.delete(current);
    };
    walk(creation, "");
    apps.push({ location: entry.location, routes });
  }
  return { apps, unresolved };
}
