// Who may call what in an environment (ENG-5853): Istio ambient's
// AuthorizationPolicy evaluation over the rendered manifest. A call goes
// through the Service's waypoint when it has one (L7: paths, methods), then
// through ztunnel at the destination Pod (L4 only), where the mesh-wide
// default deny (istio-system, in infra-tf) means some ALLOW must match.
//
// Every match is three-valued: true, false, or null when it depends on what
// the manifest cannot tell (ipBlocks, JWTs, `when` conditions, path templates).
import { podTemplate } from "./manifest.mjs";

const and = (...values) => values.includes(false) ? false : values.includes(null) ? null : true;
const or = (values) => values.includes(true) ? true : values.includes(null) ? null : false;

/** Istio string match: exact, "prefix*", "*suffix" or "*". */
export function matchString(pattern, value) {
  if (pattern.includes("{")) return null;
  if (pattern === "*") return value !== undefined;
  if (value === undefined) return false;
  if (pattern.endsWith("*")) return value.startsWith(pattern.slice(0, -1));
  if (pattern.startsWith("*")) return value.endsWith(pattern.slice(1));
  return pattern === value;
}

const any = (patterns, values) => or(patterns.flatMap((pattern) => values.map((value) => matchString(String(pattern), value))));
const not = (value) => value === null ? null : !value;

/** Whether a `from.source` matches the caller. */
function matchSource(source, { principal }) {
  const namespace = /^cluster\.local\/ns\/([^/]+)\//.exec(principal ?? "")?.[1];
  const checks = [];
  if (source.principals) checks.push(any(source.principals, [principal]));
  if (source.notPrincipals) checks.push(not(any(source.notPrincipals, [principal])));
  if (source.namespaces) checks.push(any(source.namespaces, [namespace]));
  if (source.notNamespaces) checks.push(not(any(source.notNamespaces, [namespace])));
  for (const key of ["ipBlocks", "notIpBlocks", "remoteIpBlocks", "notRemoteIpBlocks", "requestPrincipals", "notRequestPrincipals"])
    if (source[key]) checks.push(null);
  return and(...checks);
}

const L7 = ["paths", "notPaths", "methods", "notMethods", "hosts", "notHosts"];

/** Whether a `to.operation` matches the request; ztunnel (l4) sees no L7 field. */
function matchOperation(operation, request, { l4, action }) {
  const checks = [];
  if (operation.ports) checks.push(any(operation.ports, request.ports));
  if (operation.notPorts) checks.push(not(any(operation.notPorts, request.ports)));
  if (l4) {
    // ztunnel fails safe: an ALLOW rule it cannot fully check never matches,
    // and a DENY rule applies without its L7 part.
    if (L7.some((key) => operation[key])) return action === "ALLOW" ? false : and(...checks);
    return and(...checks);
  }
  if (operation.paths) checks.push(any(operation.paths, [request.path]));
  if (operation.notPaths) checks.push(not(any(operation.notPaths, [request.path])));
  if (operation.methods) checks.push(any(operation.methods, [request.method]));
  if (operation.notMethods) checks.push(not(any(operation.notMethods, [request.method])));
  if (operation.hosts || operation.notHosts) checks.push(null);
  return and(...checks);
}

function matchRule(rule, request, mode) {
  const from = rule.from?.length ? or(rule.from.map((entry) => matchSource(entry.source ?? {}, request))) : true;
  const to = rule.to?.length ? or(rule.to.map((entry) => matchOperation(entry.operation ?? {}, request, mode))) : true;
  const when = rule.when?.length ? null : true;
  return and(from, to, when);
}

/**
 * Istio's decision over the policies that apply at one hop. `allowAlways`
 * says an ALLOW policy applies even if none is listed (the mesh default deny).
 * Returns { decision: "allow" | "deny" | "unknown", policy? }.
 */
export function decide(policies, request, { l4 = false, allowAlways = false } = {}) {
  let denyUnknown;
  for (const policy of policies.filter((entry) => entry.spec?.action === "DENY")) {
    const match = or((policy.spec.rules ?? []).map((rule) => matchRule(rule, request, { l4, action: "DENY" })));
    if (match === true) return { decision: "deny", policy: policy.metadata.name };
    if (match === null) denyUnknown ??= policy.metadata.name;
  }
  const allows = policies.filter((entry) => (entry.spec?.action ?? "ALLOW") === "ALLOW");
  let allowed = !allows.length && !allowAlways ? { decision: "allow" } : undefined;
  let allowUnknown;
  for (const policy of allows) {
    if (allowed) break;
    const match = or((policy.spec?.rules ?? []).map((rule) => matchRule(rule, request, { l4, action: "ALLOW" })));
    if (match === true) allowed = { decision: "allow", policy: policy.metadata.name };
    if (match === null) allowUnknown ??= policy.metadata.name;
  }
  // No ALLOW can match: denied, whatever an undecided DENY says.
  if (!allowed && !allowUnknown) return { decision: "deny" };
  if (denyUnknown) return { decision: "unknown", policy: denyUnknown };
  return allowed ?? { decision: "unknown", policy: allowUnknown };
}

const labelsMatch = (selector = {}, labels = {}) => Object.entries(selector).every(([key, value]) => labels[key] === value);

/** An environment's mesh: Services, namespaces, policies and pod templates of every rendered app. */
export function meshIndex(rendered) {
  const index = { services: new Map(), namespaces: new Map(), policies: [], pods: [], failed: [] };
  for (const [app, objects] of rendered) {
    if (!Array.isArray(objects)) { index.failed.push(app); continue; }
    for (const object of objects) {
      const namespace = object.metadata?.namespace;
      if (object.kind === "Service") index.services.set(`${namespace}/${object.metadata.name}`, object);
      else if (object.kind === "Namespace") index.namespaces.set(object.metadata.name, object);
      else if (object.kind === "AuthorizationPolicy") index.policies.push(object);
      else {
        const template = podTemplate(object);
        if (template?.spec?.containers) index.pods.push({ namespace, labels: template.metadata?.labels ?? {}, containers: template.spec.containers });
      }
    }
  }
  return index;
}

const CLUSTER = /^([a-z0-9-]+)\.([a-z0-9-]+)(?:\.svc(?:\.cluster\.local)?)?$/;

/**
 * The Service a URL names, seen from `namespace`: { service, port } when it
 * exists, { external: true } outside the cluster, or { missing } with why.
 */
export function resolveUrl(index, url, namespace) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { missing: "not a URL" };
  }
  const host = parsed.hostname;
  const match = CLUSTER.exec(host);
  // "name.ns" only counts as a Service name when ns is a namespace here; else it is a domain.
  const internal = match && (host.includes(".svc") || index.namespaces.has(match[2]) || [...index.services.keys()].some((key) => key.startsWith(`${match[2]}/`)));
  const single = /^[a-z0-9-]+$/.test(host) && host !== "localhost";
  if (!internal && !single) return { external: true };
  const key = internal ? `${match[2]}/${match[1]}` : `${namespace}/${host}`;
  const service = index.services.get(key);
  if (!service) return { missing: `no Service ${key}`, key };
  const number = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const port = service.spec?.ports?.find((entry) => entry.port === number);
  if (!port) return { missing: `Service ${key} has no port ${number}`, key };
  return { service, key, port };
}

/** The numbers a Service port reaches on its pods: the port itself, and its targetPort. */
function portCandidates(service, port, pods) {
  const ports = new Set([String(port.port)]);
  if (typeof port.targetPort === "number") ports.add(String(port.targetPort));
  else if (port.targetPort) {
    for (const pod of pods) for (const container of pod.containers)
      for (const entry of container.ports ?? []) if (entry.name === port.targetPort) ports.add(String(entry.containerPort));
  } else ports.add(String(port.port));
  return [...ports];
}

/** The waypoint a Service's traffic goes through, from its labels or its namespace's: { namespace, name } or undefined. */
function waypointOf(index, service) {
  const own = service.metadata.labels ?? {};
  const namespaceLabels = index.namespaces.get(service.metadata.namespace)?.metadata?.labels ?? {};
  const name = own["istio.io/use-waypoint"] ?? namespaceLabels["istio.io/use-waypoint"];
  if (!name || name === "none") return undefined;
  const namespace = own["istio.io/use-waypoint-namespace"] ?? namespaceLabels["istio.io/use-waypoint-namespace"] ?? service.metadata.namespace;
  return { namespace, name };
}

const targets = (policy, kind, name) => (policy.spec?.targetRefs ?? (policy.spec?.targetRef ? [policy.spec.targetRef] : []))
  .some((ref) => ref.kind === kind && ref.name === name);

/**
 * Whether `principal` may call `path` on the Service `resolved` points at:
 * { decision, hop, policy? }. The hop says where it was decided: "waypoint"
 * or "pod".
 */
export function authorize(index, resolved, { principal, path, method = "POST" }) {
  const { service, port } = resolved;
  const namespace = service.metadata.namespace;
  const pods = index.pods.filter((pod) => pod.namespace === namespace && service.spec?.selector && labelsMatch(service.spec.selector, pod.labels));
  const ports = portCandidates(service, port, pods);
  const waypoint = waypointOf(index, service);
  let caller = principal;
  if (waypoint) {
    const policies = index.policies.filter((policy) => policy.metadata.namespace === namespace
      && (targets(policy, "Service", service.metadata.name) || (waypoint.namespace === namespace && targets(policy, "Gateway", waypoint.name))));
    const result = decide(policies, { principal, path, method, ports });
    // The ALLOW policies that would have to list the call: where a fix goes.
    const allows = policies.filter((policy) => (policy.spec?.action ?? "ALLOW") === "ALLOW").map((policy) => policy.metadata.name);
    if (result.decision !== "allow") return { ...result, hop: "waypoint", allows };
    caller = `cluster.local/ns/${waypoint.namespace}/sa/${waypoint.name}`;
  }
  if (!pods.length) return { decision: "unknown", hop: "pod", reason: `no workload in the manifest backs Service ${namespace}/${service.metadata.name}` };
  // Every pod behind the Service must let the call in.
  const results = pods.map((pod) => decide(index.policies.filter((policy) => policy.metadata.namespace === namespace
    && !policy.spec?.targetRefs && !policy.spec?.targetRef
    && (!policy.spec?.selector || labelsMatch(policy.spec.selector.matchLabels, pod.labels))), { principal: caller, path, method, ports }, { l4: true, allowAlways: true }));
  const worst = results.find((result) => result.decision === "deny") ?? results.find((result) => result.decision === "unknown") ?? results[0];
  return { ...worst, hop: "pod" };
}

/** The objects that decide calls into a Service: for telling whether a change can affect a caller. */
export function serviceFacts(index, key) {
  const service = index.services.get(key);
  if (!service) return null;
  const namespace = service.metadata.namespace;
  return {
    service: { labels: service.metadata.labels, spec: service.spec },
    namespace: index.namespaces.get(namespace)?.metadata?.labels,
    policies: index.policies.filter((policy) => policy.metadata.namespace === namespace).map((policy) => ({ name: policy.metadata.name, spec: policy.spec })),
    pods: index.pods.filter((pod) => pod.namespace === namespace).map((pod) => pod.labels),
  };
}
