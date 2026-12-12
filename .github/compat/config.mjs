// A repository's check configuration, .github/compat.yaml (ENG-5019). The file
// is optional; the framework checks its shape, and each check reads the parts
// it uses. Its JSON Schema is compat.schema.json.
import { matchesGlob } from "node:path";
import { parseYaml } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { checkRule } from "./config-check/fakes.mjs";
import { repositoryPath } from "./config-check/images.mjs";

export const CONFIG_PATH = ".github/compat.yaml";
const EMPTY = { version: 1, apps: {}, wrappers: [], fakes: {}, exemptions: [], unanalyzed: [] };
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

// A calendar date: 2027-02-31 is not one.
const date = (value) => DATE.test(value) && new Date(`${value}T00:00:00Z`).getUTCDate() === Number(value.slice(8));
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry);

/**
 * Parse and check the config. `apps` are the repository's own apps (the
 * application-manifest services it deploys) and `checks` the known check ids.
 * Returns the config, or throws an Error naming the first field that is wrong.
 */
export function parseConfig(text, { apps, checks }) {
  if (!text) return structuredClone(EMPTY);
  let config;
  try {
    config = parseYaml(text);
  } catch (error) {
    throw new Error(`${CONFIG_PATH} is not valid YAML: ${error.message.split("\n")[0]}`);
  }
  config ??= {};
  const fail = (field, problem) => { throw new Error(`${CONFIG_PATH}: ${field} ${problem}`); };
  if (!object(config)) fail("the file", "must be a mapping");
  for (const key of Object.keys(config))
    if (!["version", "apps", "wrappers", "fakes", "exemptions", "unanalyzed"].includes(key)) fail(key, "is not a known field");
  if (config.version !== 1) fail("version", "must be 1");
  const parsed = { version: 1, apps: config.apps ?? {}, wrappers: config.wrappers ?? [], fakes: config.fakes ?? {}, exemptions: config.exemptions ?? [], unanalyzed: config.unanalyzed ?? [] };
  if (!object(parsed.apps)) fail("apps", "must be a mapping of app names");
  for (const [name, app] of Object.entries(parsed.apps)) {
    if (!apps.includes(name)) fail(`apps.${name}`, `is not an app this repository deploys (${apps.join(", ") || "none"})`);
    if (app === null) { parsed.apps[name] = {}; continue; }
    if (!object(app)) fail(`apps.${name}`, "must be a mapping");
    for (const key of Object.keys(app))
      if (!["workloads", "roles", "images"].includes(key)) fail(`apps.${name}.${key}`, "is not a known field");
    for (const key of ["workloads", "roles", "images"])
      if (app[key] !== undefined && !object(app[key])) fail(`apps.${name}.${key}`, "must be a mapping");
    for (const [workload, entry] of Object.entries(app.workloads ?? {}))
      if (!object(entry) || Object.keys(entry).some((key) => key !== "role") || (entry.role !== undefined && typeof entry.role !== "string"))
        fail(`apps.${name}.workloads.${workload}`, "must be a mapping with an optional role");
    for (const [role, entry] of Object.entries(app.roles ?? {}))
      if (!object(entry) || Object.keys(entry).some((key) => key !== "paths") || !strings(entry.paths))
        fail(`apps.${name}.roles.${role}.paths`, "must be a list of path globs");
    for (const [image, dockerfile] of Object.entries(app.images ?? {}))
      try {
        repositoryPath(dockerfile);
      } catch {
        fail(`apps.${name}.images.${image}`, "must be the path, inside the repository, of the Dockerfile that builds it");
      }
  }
  if (!strings(parsed.wrappers)) fail("wrappers", "must be a list of package names");
  if (!strings(parsed.unanalyzed) || parsed.unanalyzed.some((name) => !/^[\w.-]+\/[\w.-]+$/.test(name)))
    fail("unanalyzed", "must be a list of owner/name repositories");
  if (!object(parsed.fakes)) fail("fakes", "must be a mapping of variable names to fake-value rules");
  for (const [name, rule] of Object.entries(parsed.fakes)) {
    try {
      checkRule(name, rule);
    } catch (error) {
      throw new Error(`${CONFIG_PATH}: ${error.message}`);
    }
  }
  if (!Array.isArray(parsed.exemptions)) fail("exemptions", "must be a list");
  parsed.exemptions.forEach((exemption, index) => {
    const at = `exemptions[${index}]`;
    if (!object(exemption)) fail(at, "must be a mapping");
    for (const key of Object.keys(exemption))
      if (!["check", "key", "location", "app", "reason", "expires"].includes(key)) fail(`${at}.${key}`, "is not a known field");
    if (!checks.includes(exemption.check)) fail(`${at}.check`, `must be one of ${checks.join(", ")}`);
    if (typeof exemption.reason !== "string" || !exemption.reason.trim()) fail(`${at}.reason`, "is required: say why the finding is wrong");
    for (const key of ["key", "location", "app"])
      if (exemption[key] !== undefined && typeof exemption[key] !== "string") fail(`${at}.${key}`, "must be a string");
    // YAML reads an unquoted date as a Date.
    if (exemption.expires instanceof Date) exemption.expires = exemption.expires.toISOString().slice(0, 10);
    if (exemption.expires !== undefined && !date(exemption.expires)) fail(`${at}.expires`, "must be a date, YYYY-MM-DD");
  });
  return parsed;
}

const locationPath = (location = "") => location.replace(/:\d+(?::\d+)?$/, "");

/** Whether an exemption covers a finding of a check. */
export function exempts(exemption, checkId, finding) {
  if (exemption.check !== checkId) return false;
  if (exemption.key !== undefined && exemption.key !== finding.key) return false;
  if (exemption.app !== undefined && exemption.app !== finding.app) return false;
  if (exemption.location !== undefined && !matchesGlob(locationPath(finding.location), exemption.location)) return false;
  return true;
}

export const expired = (exemption, today) => exemption.expires !== undefined && exemption.expires < today;
