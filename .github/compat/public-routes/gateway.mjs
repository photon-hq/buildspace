// Where a request goes at the edge (ENG-5854): Traefik's IngressRoutes as
// application-manifest renders them, and authorizer's policy.yaml for the
// routes Traefik forwards to the authorizer.
import { parseYaml } from "../../blocks/check-production-dependencies/lockfiles.mjs";

// The gateway's chains: every `ops/guarded-*` Middleware runs the
// authorizer's forwardAuth, `ops/public-*` does not.
export const guarded = (rule) => rule.middlewares.some((middleware) => middleware.namespace === "ops" && middleware.name?.startsWith("guarded-"));

const ARG = /`([^`]*)`|"((?:[^"\\]|\\.)*)"/g;
const TOKEN = /\s*(&&|\|\||!|\(|\)|[A-Za-z]+\((?:\s*(?:`[^`]*`|"(?:[^"\\]|\\.)*")\s*,?)*\s*\))/y;

/** A regexp of Go's syntax as JavaScript runs it, or undefined when it has no JavaScript equivalent. */
const regexp = (source) => { try { return new RegExp(source); } catch { return undefined; } };

/**
 * A Traefik v3 rule as a function of a request { host, method, path }: true,
 * false, or null when it depends on what a sample request lacks (headers,
 * query, client address) or the rule cannot be read.
 */
export function compileRule(rule) {
  const compiled = parse(rule);
  return Object.assign((req) => compiled.test(req), { hosts: compiled.hosts });
}

/** { test, hosts }: hosts are those of the Host matchers no `!` negates, where the rule listens. */
function parse(rule) {
  const undecided = { test: () => null, hosts: [] };
  const hosts = [];
  const tokens = [];
  let end = 0;
  for (let match; (TOKEN.lastIndex = end, match = TOKEN.exec(rule)); end = TOKEN.lastIndex) tokens.push(match[1]);
  if (rule.slice(end).trim()) return undecided;
  const leaf = (token, negated) => {
    const kind = token.slice(0, token.indexOf("("));
    const args = [...token.matchAll(ARG)].map((arg) => arg[1] ?? arg[2]);
    const pattern = kind.endsWith("Regexp") ? regexp(args[0]) : undefined;
    if (kind === "Host" && !negated) hosts.push(...args);
    switch (kind) {
      case "Host": return (req) => args.some((host) => host.toLowerCase() === req.host.toLowerCase());
      case "Method": return (req) => args.includes(req.method);
      case "Path": return (req) => args.includes(req.path);
      case "PathPrefix": return (req) => args.some((prefix) => req.path.startsWith(prefix));
      case "HostRegexp": return pattern ? (req) => pattern.test(req.host) : () => null;
      case "PathRegexp": return pattern ? (req) => pattern.test(req.path) : () => null;
      default: return () => null;
    }
  };
  const and = (a, b) => (a === false || b === false ? false : a === null || b === null ? null : true);
  const or = (a, b) => (a === true || b === true ? true : a === null || b === null ? null : false);
  let i = 0;
  const primary = (negated) => {
    const token = tokens[i++];
    if (token === "!") { const inner = primary(!negated); return (req) => { const value = inner(req); return value === null ? null : !value; }; }
    if (token === "(") { const inner = either(negated); i++; return inner; }
    if (!token || /^(&&|\|\||\))$/.test(token)) return () => null;
    return leaf(token, negated);
  };
  const both = (negated) => {
    let left = primary(negated);
    while (tokens[i] === "&&") { i++; const [a, b] = [left, primary(negated)]; left = (req) => and(a(req), b(req)); }
    return left;
  };
  const either = (negated) => {
    let left = both(negated);
    while (tokens[i] === "||") { i++; const [a, b] = [left, both(negated)]; left = (req) => or(a(req), b(req)); }
    return left;
  };
  const test = either(false);
  return i === tokens.length ? { test, hosts } : undecided;
}

/**
 * The edge of a rendered environment (Map<app, objects | { error }>): every
 * IngressRoute rule, highest priority first, each with the app whose Service
 * it sends to (not the app that declares it), and the stripPrefix Middlewares.
 */
export function edge(rendered) {
  const owners = new Map();
  const strips = new Map();
  const declared = [];
  for (const [app, objects] of rendered) {
    if (!Array.isArray(objects)) continue;
    for (const object of objects) {
      const id = `${object.metadata?.namespace}/${object.metadata?.name}`;
      if (object.kind === "Service") owners.set(id, app);
      else if (object.kind === "Middleware" && object.spec?.stripPrefix) strips.set(id, object.spec.stripPrefix.prefixes ?? []);
      else if (object.kind === "IngressRoute")
        for (const route of object.spec?.routes ?? []) {
          if (route.kind !== "Rule" || typeof route.match !== "string") continue;
          const match = route.match.trim();
          declared.push({
            ingress: object.metadata?.name, namespace: object.metadata?.namespace, match,
            // Traefik's default priority (unset or 0) is the rule's length.
            priority: route.priority || match.length, test: compileRule(match),
            middlewares: route.middlewares ?? [], services: route.services ?? [],
          });
        }
    }
  }
  const rules = declared.map((rule) => {
    const stripOf = (middleware) => strips.get(`${middleware.namespace ?? rule.namespace}/${middleware.name}`);
    const firstGuard = rule.middlewares.findIndex((middleware) => guarded({ middlewares: [middleware] }));
    return {
      ...rule,
      app: rule.services.map((service) => owners.get(`${service.namespace ?? rule.namespace}/${service.name}`)).find(Boolean),
      strip: rule.middlewares.flatMap((middleware) => stripOf(middleware) ?? []),
      // Middlewares run in order: the authorizer sees the path only the strips before its guard changed.
      guardStrips: firstGuard < 0 ? [] : rule.middlewares.slice(0, firstGuard).map(stripOf).filter(Boolean),
    };
  }).sort((a, b) => b.priority - a.priority);
  // TypeID prefixes the routes' patterns ask for: what a sample path segment tries.
  const prefixes = [...new Set(rules.flatMap((rule) => rule.match.match(/pho_[a-z]+_/g) ?? []))].sort();
  return { rules, prefixes };
}

/** The path a rule's guard sends the authorizer for a request path: each earlier stripPrefix removes its first matching prefix. */
export const authorizerPath = (rule, path) => rule.guardStrips.reduce((current, prefixes) => {
  const prefix = prefixes.find((entry) => current.startsWith(entry));
  return prefix === undefined ? current : `/${current.slice(prefix.length).replace(/^\//, "")}`;
}, path);

/** Where an app's rules listen: { host, prefix } with the prefix Traefik strips before the app sees the path. */
export function entrances({ rules }, app) {
  const found = new Map();
  for (const rule of rules.filter((entry) => entry.app === app))
    for (const host of rule.test.hosts) for (const prefix of rule.strip.length ? rule.strip : [""]) found.set(`${host}${prefix}`, { host, prefix });
  return [...found.values()];
}

/** The rule Traefik picks for a request: { rule }, { undecided: rule } when a higher rule may match, or {}. */
export function pick({ rules }, req) {
  for (const rule of rules) {
    const value = rule.test(req);
    if (value === true) return { rule };
    if (value === null) return { undecided: rule };
  }
  return {};
}

/**
 * Concrete paths for a Hono path: each `:param` tries "0" and a TypeID or 64-hex ID for each prefix; `*` is "x".
 * ponytail: every combination, so 4 params × 9 values is 6561 paths; past `limit` the rest take "0".
 * Pick values by the segment before a param if a route ever has more.
 */
export function samples(path, prefixes, limit = 20000) {
  const values = ["0", ...prefixes.flatMap((prefix) => [`${prefix}${"0".repeat(26)}`, `${prefix}${"0".repeat(64)}`])];
  // Hono reads a parameter only at a segment's start: `members:batchGet` is literal.
  const PARAM = /(?<=\/):[A-Za-z_][A-Za-z0-9_]*(\{[^}]*\})?\??/;
  let paths = [path.replace(/\*/g, "x")];
  while (PARAM.test(paths[0]) && paths.length < limit) paths = paths.flatMap((current) => values.map((value) => current.replace(PARAM, value)));
  return Object.assign(paths.slice(0, limit).map((current) => current.replace(new RegExp(PARAM.source, "g"), "0")), { truncated: paths.length > limit || PARAM.test(paths[0]) });
}

/** authorizer's policy.yaml routes: [{ name, methods: "any" | [...], path, subtree, except }]. */
export const policyRoutes = (text) => (parseYaml(text)?.routes ?? []).map((route) => ({ name: route.name, ...route.match }));

const segments = (path) => path.split("/").filter(Boolean);
/** How far `path` is below `template` ({x} is one segment), or -1 when it is not. */
const depthUnder = (path, template) => {
  const [have, want] = [segments(path), segments(template)];
  if (have.length < want.length) return -1;
  return want.every((segment, i) => (segment.startsWith("{") ? Boolean(have[i]) : have[i] === segment)) ? have.length - want.length : -1;
};

/**
 * The policy route that admits a request; none means 403, the authorizer denies by default.
 * Only methods and paths: a route limited to some `subjects` (say, signed-in accounts) still
 * answers 403 to the others, and this check does not see it.
 */
export const admits = (routes, { method, path }) => routes.find((route) => {
  if (route.methods !== "any" && !route.methods?.includes(method)) return false;
  const depth = depthUnder(path, route.path);
  if (depth < 0 || (depth > 0 && !route.subtree)) return false;
  return !(route.except ?? []).some((except) => depthUnder(path, except) >= 0);
});
