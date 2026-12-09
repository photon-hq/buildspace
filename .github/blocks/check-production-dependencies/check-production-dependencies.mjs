import { execFile } from "node:child_process";
import { access, appendFile, glob, readFile, writeFile } from "node:fs/promises";
import { dirname, join, matchesGlob, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import semver from "semver";
import { auditCrates, fetchCrateRelease } from "./internal-crates.mjs";
import { fetchPackageMetadata, INTERNAL_PREFIX } from "./internal-packages.mjs";
import { parsePnpmLockfile, parseToml, parseYaml as parse } from "./lockfiles.mjs";

const exec = promisify(execFile);
const FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const internal = (name) => name.startsWith(INTERNAL_PREFIX);
// pnpm names a peer resolved to a link: target in a snapshot key by a
// filename-safe token of the link path, not by "link:<path>": leading dots are
// dropped and each run of reserved characters, "/" included, becomes one "+"
// ("packages/kit" is "packages+kit"). This mirrors pnpm's
// link_path_to_peer_version. The token is lossy: "../packages/kit" encodes the
// same way, so a token alone never proves a link stays inside the workspace.
export const peerLinkToken = (path) => {
  let token = "";
  let plus = true;
  for (const character of path.replace(/^\.+/, "")) {
    if (!/[\p{Cc}"*+/:<>?\\|]/u.test(character)) {
      token += character;
      plus = false;
    } else if (!plus) {
      token += "+";
      plus = true;
    }
  }
  return token.replace(/[+.]+$/, "") || (path ? "+" : "");
};
const baseVersion = (version) => String(version ?? "").split("(")[0];
const exactStable = (version) => {
  const parsed = typeof version === "string" ? semver.parse(version) : null;
  return (
    parsed !== null &&
    parsed.prerelease.length === 0 &&
    `${parsed.version}${parsed.build.length ? `+${parsed.build.join(".")}` : ""}` ===
      version
  );
};
// Carets, tildes and X-ranges end below X.Y.Z-0, which admits no prerelease.
const stableRange = (range) =>
  typeof range === "string" &&
  semver.validRange(range) !== null &&
  new semver.Range(range).set
    .flat()
    .every(
      ({ operator, semver: bound }) =>
        !bound.prerelease?.length ||
        (operator === "<" && bound.prerelease.join(".") === "0")
    );

// Read a ref directly from Git: never check out or rewrite the caller's files.
export async function readProductionInputs(root, ref) {
  const git = async (...args) =>
    (await exec("git", args, { cwd: root, maxBuffer: 16 * 1024 * 1024 }))
      .stdout;
  const source = ref
    ? (
        await git(
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${ref}^{commit}`
        )
      ).trim()
    : "working tree";
  const read = ref
    ? (path) => git("show", `${source}:${path}`)
    : (path) => readFile(join(root, path), "utf8");
  const tree = ref
    ? (await git("ls-tree", "-rz", "--name-only", source)).split("\0")
    : null;
  const exists = (path) =>
    tree
      ? tree.includes(path)
      : access(join(root, path)).then(
          () => true,
          () => false
        );
  const inputs = { source };
  if (await exists("pnpm-workspace.yaml"))
    Object.assign(inputs, await readPnpmInputs(root, read, tree));
  if ((await exists("Cargo.toml")) || (await exists("Cargo.lock")))
    inputs.cargo = await readCargoInputs(root, read, tree);
  if (!inputs.workspace && !inputs.cargo)
    throw new Error(
      `${source} has neither a pnpm workspace nor a Cargo workspace to check`
    );
  return inputs;
}

async function readPnpmInputs(root, read, tree) {
  const workspace = parse(await read("pnpm-workspace.yaml"));
  const patterns = workspace.packages ?? [];
  const included = (path) =>
    patterns.some(
      (pattern) => !pattern.startsWith("!") && matchesGlob(path, pattern)
    ) &&
    !patterns.some(
      (pattern) =>
        pattern.startsWith("!") && matchesGlob(path, pattern.slice(1))
    );
  let paths;
  if (tree) {
    paths = tree.filter(
      (path) => path.endsWith("/package.json") && included(dirname(path))
    );
  } else {
    paths = [];
    for (const pattern of patterns.filter((entry) => !entry.startsWith("!"))) {
      for await (const path of glob(`${pattern}/package.json`, {
        cwd: root,
        exclude: ["**/node_modules/**", "**/.git/**"],
      })) {
        if (included(dirname(path))) paths.push(path);
      }
    }
  }
  const manifests = Object.fromEntries(
    await Promise.all(
      [...new Set(["package.json", ...paths])].map(async (path) => [
        dirname(path),
        JSON.parse(await read(path)),
      ])
    )
  );
  return {
    workspace,
    manifests,
    ...parsePnpmLockfile(await read("pnpm-lock.yaml")),
  };
}

// The root Cargo.lock names the workspace's own packages; their manifests are
// found by package name, so every Cargo.toml of the commit is read.
async function readCargoInputs(root, read, tree) {
  const required = async (path) => {
    try {
      return parseToml(await read(path));
    } catch (error) {
      throw new Error(
        `A Cargo workspace needs a committed root ${path}: ${error.message}`
      );
    }
  };
  const manifests = { ".": await required("Cargo.toml") };
  const lockfile = await required("Cargo.lock");
  const paths = tree
    ? tree.filter((path) => path.endsWith("/Cargo.toml"))
    : await Array.fromAsync(
        glob("**/Cargo.toml", {
          cwd: root,
          exclude: ["**/node_modules/**", "**/.git/**", "**/target/**"],
        })
      );
  for (const path of paths.filter((entry) => entry !== "Cargo.toml")) {
    try {
      manifests[dirname(path)] = parseToml(await read(path));
    } catch {
      // Not a manifest Cargo could have built; a package Cargo.lock names
      // still needs a readable one.
    }
  }
  return { lockfile, manifests };
}

/** Audit the declared pins and the entire resolved internal dependency graph. */
export function inspectProductionDependencies(inputs) {
  const result = inspectPnpmGraph(inputs);
  // Audit every document's graph: toolchain transitive pins must not hide an
  // internal prerelease simply because they are not application importers.
  const toolchains = inputs.toolchainLockfiles?.length ? inputs.toolchainLockfiles :
    inputs.workspace.configDependencies ? [{ lockfileVersion: "9.0", importers: {}, packages: {}, snapshots: {} }] : [];
  for (const lockfile of toolchains) {
    const audit = inspectPnpmGraph({ workspace: inputs.workspace, manifests: {}, lockfile, toolchain: true });
    result.errors.push(...audit.errors);
    for (const [name, versions] of audit.versions) {
      if (!result.versions.has(name)) result.versions.set(name, new Set());
      for (const version of versions) result.versions.get(name).add(version);
    }
  }
  result.errors = [...new Set(result.errors)].sort();
  return result;
}

function inspectPnpmGraph({
  workspace,
  manifests,
  lockfile,
  toolchain = false,
}) {
  const errors = new Set();
  const versions = new Map();
  const localPackages = new Map();
  for (const [path, manifest] of Object.entries(manifests)) {
    if (localPackages.has(manifest.name))
      errors.add(`Duplicate workspace package: ${manifest.name}`);
    localPackages.set(manifest.name, path);
  }
  const localLink = (name, version, from) =>
    typeof version === "string" &&
    version.startsWith("link:") &&
    localPackages.get(name) === normalize(join(from, version.slice(5)));

  const add = (name, version) => {
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(String(version ?? "missing"));
    if (!exactStable(version)) {
      errors.add(
        `${name}@${version}: must be pinned to an exact stable production version`
      );
    }
  };
  const catalogs = { default: workspace.catalog ?? {}, ...workspace.catalogs };
  const pin = (name, value) => {
    const version =
      typeof value === "string" && value.startsWith("catalog:")
        ? catalogs[value.slice(8) || "default"]?.[name]
        : value;
    add(name, version);
    return version;
  };
  const rejectAlias = (name, value) => {
    if (!internal(name) && /^(?:npm:)?@photon-hq\//.test(String(value))) {
      const target = /^(?:npm:)?(@photon-hq\/[^@()/\s]+)(?:@(.+))?$/.exec(
        String(value)
      );
      if (target) add(target[1], baseVersion(target[2] || "latest"));
      errors.add(
        `${name}: internal package aliases are not supported; use the @photon-hq package name`
      );
    }
  };
  const resolved = (name, value) => {
    rejectAlias(name, value);
    if (!internal(name)) return;
    const version = baseVersion(value);
    add(name, version);
    if (
      !lockfile.packages?.[`${name}@${version}`] ||
      !lockfile.snapshots?.[`${name}@${value}`]
    ) {
      errors.add(
        `${name}@${value}: missing lockfile package or snapshot record`
      );
    }
  };
  if (
    String(lockfile.lockfileVersion) !== "9.0" ||
    !lockfile.importers ||
    !lockfile.packages ||
    !lockfile.snapshots
  ) {
    errors.add(
      "Expected a complete pnpm v9 lockfile (importers, packages, and snapshots)"
    );
  }
  for (const catalog of Object.values(catalogs)) {
    for (const [name, version] of Object.entries(catalog)) {
      rejectAlias(name, version);
      if (internal(name)) add(name, version);
    }
  }
  for (const [catalogName, catalog] of Object.entries(
    lockfile.catalogs ?? {}
  )) {
    for (const [name, entry] of Object.entries(catalog)) {
      rejectAlias(name, entry.version);
      if (!internal(name)) continue;
      add(name, baseVersion(entry.version));
      if (
        entry.specifier !== catalogs[catalogName]?.[name] ||
        baseVersion(entry.version) !== catalogs[catalogName]?.[name]
      ) {
        errors.add(
          `${name}: lockfile catalog ${catalogName} does not match the declared pin`
        );
      }
    }
  }
  if (toolchain) {
    for (const [name, value] of Object.entries(workspace.configDependencies ?? {})) {
      rejectAlias(name, value);
      if (!internal(name)) continue;
      const version = pin(name, value);
      const entry = lockfile.importers?.["."]?.configDependencies?.[name];
      if (!entry || entry.specifier !== value || baseVersion(entry.version) !== version)
        errors.add(`${name}: toolchain config dependency does not match its workspace declaration`);
    }
  }
  for (const [path, manifest] of Object.entries(manifests)) {
    for (const field of FIELDS) {
      for (const [name, value] of Object.entries(manifest[field] ?? {})) {
        rejectAlias(name, value);
        if (!internal(name)) continue;
        const importer = lockfile.importers?.[path];
        // pnpm installs workspace peer dependencies as dependencies/devDependencies.
        const entry =
          field === "peerDependencies"
            ? (importer?.dependencies?.[name] ??
              importer?.devDependencies?.[name] ??
              importer?.optionalDependencies?.[name])
            : importer?.[field]?.[name];
        if (
          String(value).startsWith("workspace:") &&
          entry?.specifier === value &&
          localLink(name, entry.version, path)
        ) continue;
        // A peer range is what consumers may install. This workspace builds
        // with the version it locked, which the importer audit below pins.
        if (field === "peerDependencies" && stableRange(value)) {
          if (!entry || !semver.satisfies(baseVersion(entry.version), value))
            errors.add(
              `${path}: ${name} lockfile importer ${entry?.version ?? "missing"} does not satisfy the peer range ${value}`
            );
          continue;
        }
        const version = pin(name, value);
        if (
          !entry ||
          baseVersion(entry.version) !== version ||
          entry.specifier !== value
        ) {
          errors.add(
            `${path}: ${name} lockfile importer does not match ${value} (${version})`
          );
        }
        if (String(value).startsWith("catalog:")) {
          const catalogName = value.slice(8) || "default";
          if (!lockfile.catalogs?.[catalogName]?.[name])
            errors.add(`${name}: missing lockfile catalog ${catalogName}`);
        }
      }
    }
  }
  for (const [path, importer] of Object.entries(lockfile.importers ?? {})) {
    const fields = toolchain ? ["configDependencies", "packageManagerDependencies"] : FIELDS;
    for (const field of fields) {
      for (const [name, entry] of Object.entries(importer[field] ?? {})) {
        if (toolchain && internal(name)) pin(name, entry.specifier);
        if (!localLink(name, entry.version, path)) resolved(name, entry.version);
        if (
          !toolchain && internal(name) &&
          !FIELDS.some((key) => manifests[path]?.[key]?.[name])
        ) {
          errors.add(
            `${path}: ${name} lockfile importer has no manifest declaration`
          );
        }
      }
    }
  }
  // A peer token names the workspace package only when the lockfile also links
  // that package to its own workspace directory. Every link edge is audited
  // below, so a link outside the workspace still fails on its own edge. A token
  // that reads as a version is ambiguous with a registry peer and stays audited.
  const linkedPeers = new Set();
  for (const entry of Object.values(lockfile.snapshots ?? {})) {
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, value] of Object.entries(entry?.[field] ?? {})) {
        if (!internal(name) || !localLink(name, value, ".")) continue;
        const token = peerLinkToken(localPackages.get(name));
        if (semver.valid(token) === null) linkedPeers.add(`${name}@${token}`);
      }
    }
  }
  for (const section of ["packages", "snapshots"]) {
    for (const [key, entry] of Object.entries(lockfile[section] ?? {})) {
      // Include peer contexts, including internal peers of third-party packages.
      // A peer resolved to a workspace package is that source package, like a
      // workspace: dependency; lockfile links are relative to the root.
      for (const match of key.matchAll(/(@photon-hq\/[^@()/\s]+)@([^()]+)/g)) {
        if (localLink(match[1], match[2], ".")) continue;
        // Only a peer context may carry a token; a record's own identity is
        // always a registry version.
        if (key[match.index - 1] === "(" && linkedPeers.has(`${match[1]}@${match[2]}`))
          continue;
        add(match[1], match[2]);
        if (!lockfile.packages?.[`${match[1]}@${match[2]}`])
          errors.add(
            `${match[1]}@${match[2]}: missing lockfile package record`
          );
      }
      if (section === "snapshots") {
        for (const field of ["dependencies", "optionalDependencies"]) {
          for (const [name, value] of Object.entries(entry[field] ?? {}))
            if (!localLink(name, value, ".")) resolved(name, value);
        }
      }
    }
  }
  return { errors: [...errors].sort(), versions };
}

/**
 * Return a full report even when some pins or lookups fail. Each ecosystem the
 * source has is audited: its pnpm workspace, its Cargo workspace, or both.
 */
export async function auditProductionDependencies(
  inputs,
  loadMetadata = fetchPackageMetadata,
  loadRelease = fetchCrateRelease
) {
  const errors = [];
  const report = { source: inputs.source };
  if (inputs.workspace) {
    const audit = await auditPackages(inputs, loadMetadata);
    report.packages = audit.packages;
    errors.push(...audit.errors);
  }
  if (inputs.cargo) {
    const audit = await auditCrates(inputs.cargo, loadRelease);
    report.crates = audit.crates;
    errors.push(...audit.errors);
  }
  if (!inputs.workspace && !inputs.cargo)
    errors.push("No pnpm workspace or Cargo workspace to check");
  return { ...report, errors: errors.sort() };
}

async function auditPackages(inputs, loadMetadata) {
  const { errors, versions } = inspectProductionDependencies(inputs);
  const packages = [...versions]
    .flatMap(([name, pins]) =>
      [...pins].map((version) => ({
        name,
        version,
        production: exactStable(version) ? null : false,
        reason: exactStable(version)
          ? "Publication not verified"
          : "Not an exact stable version",
      }))
    )
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
    );
  // Verify stable rows even when other packages are on staging, so the PR
  // table reports each package independently without ever selecting new pins.
  await Promise.all(
    [...versions.keys()].map(async (name) => {
      const rows = packages.filter(
        (entry) => entry.name === name && entry.production === null
      );
      if (!rows.length) return;
      try {
        const metadata = await loadMetadata(name);
        for (const row of rows) {
          const release = metadata.versions?.[row.version];
          row.production = Boolean(release && !release.deprecated);
          row.reason = !release
            ? "Not published"
            : release.deprecated
              ? "Deprecated"
              : "Published stable version";
          if (!row.production)
            errors.push(
              `${name}@${row.version}: exact version is ${release ? "deprecated" : "not published"}`
            );
        }
      } catch (error) {
        for (const row of rows) row.reason = "Registry lookup failed";
        errors.push(`${name}: ${error.message}`);
      }
    })
  );
  return { packages, errors };
}

export async function checkProductionDependencies(
  inputs,
  loadMetadata = fetchPackageMetadata,
  loadRelease = fetchCrateRelease
) {
  const report = await auditProductionDependencies(
    inputs,
    loadMetadata,
    loadRelease
  );
  if (report.errors.length)
    throw new Error(
      `Production dependency check failed:\n${report.errors.map((error) => `- ${error}`).join("\n")}\nPublish and review compatible stable pins and their lockfile before releasing.`
    );
  return [...(report.packages ?? []), ...(report.crates ?? [])]
    .map(({ name, version }) => `${name}@${version}`)
    .sort();
}

// Escape data before putting it in a Markdown table or comment. Package metadata
// must not inject rows, HTML, or user mentions into the bot's report.
const markdown = (value) =>
  String(value).replace(
    /[&<>|`*_[\]@\r\n\\]/g,
    (character) => `&#${character.charCodeAt(0)};`
  );

const verdict = (production) =>
  production === true
    ? "✅ Yes"
    : production === false
      ? "❌ No"
      : "❓ Unknown";

export function renderProductionReport({ source, packages, crates, errors }) {
  // A source that could not be read has no inventory; say so in the npm table.
  const tables = [];
  if (packages || !crates)
    tables.push(
      "| Internal package | Version | Prod? | Reason |",
      "| --- | --- | --- | --- |",
      ...(packages ?? []).map(
        ({ name, version, production, reason }) =>
          `| ${markdown(name)} | ${markdown(version)} | ${verdict(production)} | ${markdown(reason)} |`
      ),
      "",
      ...(packages?.length ? [] : ["No package inventory is available.", ""]),
      "Prod means the exact version is stable, published, and not deprecated. Includes direct and transitive `@photon-hq/*` dependencies. Unknown means registry status could not be verified.",
      ""
    );
  if (crates)
    tables.push(
      "| Internal crate | Version | Source | Prod? | Reason |",
      "| --- | --- | --- | --- | --- |",
      ...crates.map(
        ({ name, version, repository, reference, production, reason }) =>
          `| ${markdown(name)} | ${markdown(version)} | ${markdown(`${repository} ${reference}`)} | ${verdict(production)} | ${markdown(reason)} |`
      ),
      "",
      ...(crates.length ? [] : ["Cargo.lock resolves no internal crates.", ""]),
      "Prod means Cargo.lock resolves the crate at an exact stable version from a `vX.Y.Z` release tag of its repository, and that tag is a published release at the resolved commit. Includes direct and transitive crates fetched from the owner's GitHub repositories. Unknown means the release could not be verified.",
      ""
    );
  return [
    "## Production dependencies",
    "",
    `Source: ${markdown(source)}`,
    "",
    errors.length
      ? "**Production dependency check failed.**"
      : "**Production dependency check passed.**",
    "",
    ...tables,
    ...(errors.length
      ? [
          "### Findings",
          "",
          ...errors.map((error) => `- ${markdown(error)}`),
          "",
          "Review these findings against the current dependency policy.",
          "",
        ]
      : []),
  ].join("\n");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { values } = parseArgs({
      options: { ref: { type: "string" }, "report-file": { type: "string" } },
    });
    let report;
    try {
      const inputs = await readProductionInputs(process.cwd(), values.ref);
      report = await auditProductionDependencies(inputs);
    } catch (error) {
      report = {
        source: values.ref || "working tree",
        packages: [],
        errors: [error.message],
      };
    }
    const body = renderProductionReport(report);
    console.info(body);
    if (values["report-file"]) await writeFile(values["report-file"], body);
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, body);
    if (report.errors.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
