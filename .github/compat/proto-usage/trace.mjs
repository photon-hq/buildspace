// Tracing a value back to where it comes from: an env var, a literal, a
// caller's argument. Client URLs and Restate service names are found this way.
import ts from "typescript";
import { isHead, memberKey, memberNameOf, nameText, ownerOf } from "./members.mjs";

export const ENV = /^[A-Z][A-Z0-9_]*$/;
export const CONNECT = /\/@connectrpc\//;
const MAX_DEPTH = 24;

/**
 * Indexes for tracing values backwards: who calls a function, and what is
 * written to a property (object literals typed by an interface, assignments).
 */
export function indexValues({ checker, sources, calleeDecl }) {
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
  return { callers, writes: (symbol) => writes.get(propertyKey(symbol)) };
}

/** An argument left out or passed as undefined: the parameter's default takes its place. */
export const passesUndefined = (arg) => !arg || (ts.isIdentifier(arg) && arg.text === "undefined") || ts.isVoidExpression(arg);

export const templateText = (type) => type.texts.reduce((text, part, i) => text + part + (i < type.types.length ? "*" : ""), "");

/**
 * The tracer of one program. `ctx` gives the checker, the indexes, `site`,
 * `isOwnDecl` and how a call's callee is found.
 */
export function createTracer(ctx) {
  const { checker, site, isOwnDecl, calleeDecl, calleeName, aliased, inPackage, callers, writes } = ctx;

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
    const visitKey = `${expr.pos}:${expr.end}:${expr.getSourceFile().fileName}:${path.join(".")}:${[...env.values()].map((call) => `${call.getSourceFile().fileName}@${call.pos}`).join(",")}`;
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
      const written = writes(checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expr) ? expr.name : expr.argumentExpression));
      return written?.length ? written.flatMap((value) => again(value)) : through;
    }
    if (ts.isObjectLiteralExpression(expr) && path.length) {
      // The last property of the name wins; a spread after it may override it, and one that must, does.
      const [first, ...rest] = path;
      const found = [];
      for (const p of [...expr.properties].reverse()) {
        if (ts.isSpreadAssignment(p)) {
          const type = checker.getTypeAtLocation(p.expression).getNonNullableType();
          const unknown = !!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
          const property = !unknown && checker.getPropertyOfType(type, first);
          if (!unknown && !property) continue;
          found.push(...again(p.expression, path));
          if (property && !(property.flags & ts.SymbolFlags.Optional)) return found;
        } else if (p.name && nameText(p.name) === first) {
          if (ts.isPropertyAssignment(p)) return [...found, ...again(p.initializer, rest)];
          if (ts.isShorthandPropertyAssignment(p)) return [...found, ...traceSymbol(p.name, rest, again)];
          return [...found, ...unresolved];
        }
      }
      // Not there: undefined, unless a spread brings it.
      return found;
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
      const written = writes(symbol);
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
    // A missing argument is the parameter's default, or undefined; one a spread may supply is unknown.
    const fallback = () => parameter.initializer ? again(parameter.initializer, path) : [];
    const argument = (call) => !passesUndefined(call.arguments?.[index]) ? again(call.arguments[index], path)
      : !call.arguments?.[index] && call.arguments?.some(ts.isSpreadElement) ? [{ unresolved: site(call) }] : fallback();
    const here = calls.flatMap((call) => argument(call)
      .map((origin) => origin.owner ? origin : { ...origin, owner: ownerOf(call) }));
    // A member another package may call: its callers there fill the parameter too. `called` marks
    // one this code also calls, so no caller elsewhere leaves it unknown. A caller there that
    // leaves the argument out gets the default, which only this code can read.
    const head = ts.isConstructorDeclaration(fn) ? fn.parent : isHead(fn) ? fn : isHead(fn.parent) ? fn.parent : null;
    if (head && !bound) {
      const defaults = fallback().filter((origin) => !origin.param).map(({ owner: _, ...origin }) => origin.unresolved ? { unresolved: true } : origin);
      return [...here, { param: { member: memberKey(head), index, path, ...(calls.length && { called: true }), ...(defaults.length && { defaults }) } }];
    }
    // A callback handed to a call, such as items.map((item) => ...): what it receives is the caller's business.
    return calls.length ? here : [{ unresolved: site(parameter) }];
  }

  /** createRestateServiceNamer(ns)(name) names `${ns}-${name}`. */
  function restateNamer(call) {
    const producers = trace(call.expression, [], (inner) => calleeName(inner) === "createRestateServiceNamer");
    if (!producers.some((origin) => origin.call)) return null;
    return trace(call.arguments[0]).map((origin) => "literal" in origin ? { pattern: `*-${origin.literal}` } : origin);
  }

  /** Where the baseUrl of a Connect transport comes from, or that it is in-process. */
  function transportOrigins(expr, path = []) {
    const isTransport = (call) => { const decl = calleeDecl(call); return !!decl && inPackage(decl, CONNECT) && /^create\w*Transport$/.test(calleeName(call) ?? ""); };
    return trace(expr, path, isTransport).flatMap((origin) => {
      if (!origin.call) return [origin.param ? { ...origin, expect: "transport" } : origin];
      if (calleeName(origin.call) === "createRouterTransport") return [{ inProcess: true }];
      return trace(origin.call.arguments[0], ["baseUrl"], undefined, 0, new Set(), origin.env).map((url) => url.owner || !origin.owner ? url : { ...url, owner: origin.owner });
    });
  }

  return { trace, transportOrigins };
}

/** An origin as a binding records it: a caller's parameter, unresolved, or where the URL comes from. */
export const asBindingOrigin = ({ owner: _, ...origin }) => origin.param ? { param: origin.param, expect: origin.expect ?? "url" } : origin.unresolved ? { unresolved: true } : origin;

/** A Restate entry named by `origin`: a literal, a namespaced name, a caller's parameter, or an env var. */
export function restateEntry(base, origin) {
  const { serviceFrom: _, ...entry } = base;
  if ("literal" in origin) return { ...entry, service: origin.literal };
  if (origin.pattern?.startsWith("*-") && !origin.pattern.slice(2).includes("*")) return { ...entry, service: origin.pattern.slice(2), namespaced: true };
  if (origin.param) return { ...entry, service: null, serviceFrom: { param: origin.param } };
  // Named by deployment config: whoever resolves bindings resolves this too.
  if (origin.env) return { ...entry, service: null, serviceEnv: origin.env };
  return { ...entry, service: null };
}
