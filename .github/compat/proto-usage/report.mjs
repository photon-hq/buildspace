// What an analysis is written as: a package's member graph (its manifest) and
// a repository's usage list.
import ts from "typescript";

export const TOOL_VERSION = `proto-usage/1 typescript@${ts.version}`;
export const MANIFEST_PATH = "dist/proto-usage.json";
export const FORMAT = 1;

/** Code-unit order, the same under every locale. */
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** JSON with keys sorted at every level, so equal entries have equal keys. */
export const keyOf = (value) => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => compare(a, b))) : v);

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

const bySite = (a, b) => compare(a.file, b.file) || a.line - b.line || compare(a.via ?? "", b.via ?? "");
const sameSite = (a, b) => a.file === b.file && a.line === b.line && a.via === b.via;

const ORDER = ["gap", "rpc", "service", "serviceEnv", "namespaced", "handler", "message", "field", "enum", "value", "package", "module", "sdk"];
const byEntry = (a, b) => {
  for (const name of ORDER) {
    const order = compare(String(a[name] ?? ""), String(b[name] ?? ""));
    if (order) return order;
  }
  return compare(keyOf({ ...a, sites: 0 }), keyOf({ ...b, sites: 0 }));
};
const uniqueSites = (sites) => sites.sort(bySite).filter((s, i, list) => i === 0 || !sameSite(s, list[i - 1]));

/**
 * One repository's usage list, from the analyses of its projects, in the
 * order they were analyzed. A package a later project here depends on counts
 * through that project's use of it, as a published one would: what it holds
 * that nothing uses is left out. One no later project depends on, such as
 * the last of a cycle, counts as it is.
 */
export function report(analyses) {
  const used = new Set();
  const before = new Set();
  for (const analysis of analyses) {
    for (const dep of analysis.project.deps) if (before.has(dep)) used.add(dep);
    before.add(analysis.project.name);
  }
  const all = new Map();
  const satisfied = new Set(analyses.flatMap((analysis) => [...analysis.satisfied]));
  for (const analysis of analyses) {
    if (used.has(analysis.project.name)) continue;
    for (const node of Object.values(analysis.nodes))
      for (const [key, sites] of node.uses) {
        if (!all.has(key)) all.set(key, []);
        all.get(key).push(...sites);
      }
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
    const { type, unfilled: _, ...entry } = JSON.parse(key);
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
