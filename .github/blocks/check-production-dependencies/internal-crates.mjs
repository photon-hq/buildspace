import { join } from "node:path/posix";
import semver from "semver";

// Internal crates have no registry: Cargo fetches them from the owner's GitHub
// repositories, and a crate's release is a vX.Y.Z tag of its repository. A pin
// to a full commit SHA is merged code once that commit is on the repository's
// default branch, which covers a repository that publishes no release tags.
export const INTERNAL_OWNER = "photon-hq";
const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}$/;
const EXACT_STABLE = /^=(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const REPOSITORY = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const TABLES = [
  "dependencies",
  "dev-dependencies",
  "dev_dependencies",
  "build-dependencies",
  "build_dependencies",
];
const stable = (version) => {
  const parsed = typeof version === "string" ? semver.parse(version) : null;
  return (
    parsed !== null &&
    parsed.prerelease.length === 0 &&
    version.startsWith(parsed.version)
  );
};

/** The internal repository a Cargo git URL names, as lower-case owner/name. */
export function internalRepository(git) {
  let url;
  try {
    url = new URL(String(git));
  } catch {
    return null;
  }
  if (!/^(?:www\.)?github\.com$/i.test(url.hostname)) return null;
  const [owner, name = ""] = url.pathname.split("/").filter(Boolean);
  if (owner?.toLowerCase() !== INTERNAL_OWNER) return null;
  return `${INTERNAL_OWNER}/${name.replace(/\.git$/i, "").toLowerCase()}`;
}

const reference = ({ rev, branch, tag }) =>
  rev != null
    ? `rev ${rev}`
    : branch != null
      ? `branch ${branch}`
      : tag != null
        ? `tag ${tag}`
        : "its default branch";

// Cargo.lock: git+https://github.com/<owner>/<name>?tag=v1.2.3#<resolved commit>
function lockedSource(source) {
  if (typeof source !== "string" || !source.startsWith("git+")) return null;
  const repository = internalRepository(source.slice(4));
  if (!repository) return null;
  const url = new URL(source.slice(4));
  const pin = Object.fromEntries(url.searchParams);
  return {
    repository,
    tag: pin.rev == null && pin.branch == null ? pin.tag : undefined,
    rev: pin.tag == null && pin.branch == null ? pin.rev : undefined,
    reference: reference(pin),
    commit: url.hash.slice(1),
  };
}

/**
 * Audit the internal crates Cargo.lock resolves, transitive ones included, and
 * the pins the workspace's own manifests declare for them.
 */
export function inspectCrates({ lockfile, manifests }) {
  const errors = new Set();
  const crates = [];
  const local = new Set();
  if (![3, 4].includes(lockfile?.version) || !Array.isArray(lockfile.package))
    errors.add("Expected a Cargo.lock of version 3 or 4");
  for (const entry of Array.isArray(lockfile?.package) ? lockfile.package : []) {
    // A package without a source is this commit's own code: a workspace member
    // or a path dependency. Its dependencies are audited through its manifest.
    if (entry.source === undefined) {
      local.add(entry.name);
      continue;
    }
    const source = lockedSource(entry.source);
    if (!source) continue;
    const row = {
      name: entry.name,
      version: entry.version,
      ...source,
      production: null,
      reason: "Release not verified",
    };
    if (!stable(row.version)) {
      row.production = false;
      row.reason = "Not an exact stable version";
      errors.add(
        `${row.name}@${row.version}: must be an exact stable production version`
      );
    }
    // Cargo.lock records a full rev pin as ?rev=<sha>#<sha>.
    const committed = COMMIT.test(row.rev ?? "") && row.rev === row.commit;
    if (!RELEASE_TAG.test(row.tag ?? "") && !committed) {
      row.production = false;
      row.reason = "Not a release tag or commit";
      errors.add(
        `${row.name}@${row.version}: Cargo.lock resolves ${row.repository} at ${row.reference}, not a release tag vX.Y.Z or a full commit SHA`
      );
    }
    crates.push(row);
  }

  const byName = new Map();
  for (const [path, manifest] of Object.entries(manifests)) {
    const name = manifest?.package?.name;
    if (typeof name !== "string") continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push([path, manifest]);
  }
  const inherited = manifests["."]?.workspace?.dependencies ?? {};
  for (const name of local) {
    if (!byName.has(name))
      errors.add(`${name}: Cargo.lock package has no Cargo.toml in the source`);
    for (const [path, manifest] of byName.get(name) ?? []) {
      for (const section of [manifest, ...Object.values(manifest.target ?? {})]) {
        for (const table of TABLES) {
          for (const [key, declared] of Object.entries(section?.[table] ?? {})) {
            let dependency =
              typeof declared === "string" ? { version: declared } : declared;
            if (dependency?.workspace === true) {
              const base = inherited[key];
              dependency = {
                ...(typeof base === "string" ? { version: base } : base),
                ...dependency,
              };
            }
            const repository = internalRepository(dependency?.git);
            if (!repository) continue;
            const crate = dependency.package ?? key;
            const subject = `${join(path, "Cargo.toml")}: ${crate}`;
            const pinned =
              RELEASE_TAG.test(dependency.tag ?? "") &&
              dependency.rev === undefined &&
              dependency.branch === undefined;
            // The commit fixes the code, so a commit pin needs no version.
            const committed =
              COMMIT.test(dependency.rev ?? "") &&
              dependency.tag === undefined &&
              dependency.branch === undefined;
            if (committed) {
              if (
                !crates.some(
                  (row) =>
                    row.name === crate &&
                    row.repository === repository &&
                    row.rev === dependency.rev
                )
              )
                errors.add(
                  `${subject} at rev ${dependency.rev} has no matching Cargo.lock package`
                );
              continue;
            }
            const exact = EXACT_STABLE.test(dependency.version ?? "");
            if (!pinned)
              errors.add(
                `${subject} must pin a release tag vX.Y.Z or a full commit SHA of ${repository}, not ${reference(dependency)}`
              );
            if (!exact)
              errors.add(
                `${subject} must require an exact stable version (=X.Y.Z), not ${dependency.version ?? "any version"}`
              );
            if (
              pinned &&
              exact &&
              !crates.some(
                (row) =>
                  row.name === crate &&
                  row.repository === repository &&
                  row.tag === dependency.tag &&
                  `=${row.version}` === dependency.version
              )
            )
              errors.add(
                `${subject} ${dependency.version} at ${dependency.tag} has no matching Cargo.lock package`
              );
          }
        }
      }
    }
  }
  return { errors: [...errors].sort(), crates };
}

function repositoryReader(repository) {
  const token = process.env.CRATES_TOKEN;
  if (!token)
    throw new Error("CRATES_TOKEN is required to read internal crate repositories");
  return (path, accept = "application/vnd.github+json") =>
    fetch(
      `${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${repository}${path}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept,
          "x-github-api-version": "2022-11-28",
        },
        // A renamed repository redirects; the pin must name the current one.
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      }
    );
}

// GitHub also answers 404 for a private repository the token cannot read.
const unreadable = (response) =>
  new Error(
    `repository returned HTTP ${response.status}; the token must be able to read its contents`
  );

/**
 * The release a tag names, or null when the repository has none: whether it is
 * a draft or prerelease, and the commit its tag points at. Throws when the
 * repository cannot be read, so a missing permission never reads as unreleased.
 */
export async function fetchCrateRelease(repository, tag) {
  if (!REPOSITORY.test(repository) || !RELEASE_TAG.test(tag))
    throw new Error(`Not an internal crate release: ${repository} ${tag}`);
  const get = repositoryReader(repository);
  const release = await get(`/releases/tags/${tag}`);
  if (release.status === 404) {
    const visible = await get("");
    if (visible.ok) return null;
    throw unreadable(visible);
  }
  if (!release.ok)
    throw new Error(`release ${tag} returned HTTP ${release.status}`);
  const { draft, prerelease } = await release.json();
  const commit = await get(
    `/commits/refs/tags/${tag}`,
    "application/vnd.github.sha"
  );
  if (!commit.ok) throw new Error(`tag ${tag} returned HTTP ${commit.status}`);
  return { draft, prerelease, commit: (await commit.text()).trim() };
}

/**
 * Whether a commit is on its repository's default branch, and that branch's
 * name. Throws when the repository cannot be read, so a missing permission
 * never reads as unmerged.
 */
export async function fetchCrateCommit(repository, commit) {
  if (!REPOSITORY.test(repository) || !COMMIT.test(commit))
    throw new Error(`Not an internal crate commit: ${repository} ${commit}`);
  const get = repositoryReader(repository);
  const visible = await get("");
  if (!visible.ok) throw unreadable(visible);
  const { default_branch: branch } = await visible.json();
  // The commit is on the branch when the branch is identical to it or ahead
  // of it, which the comparison reports as the commit being behind.
  const comparison = await get(
    `/compare/${encodeURIComponent(branch)}...${commit}?per_page=1`
  );
  // A commit the repository does not have is not on its default branch.
  if (comparison.status === 404) return { branch, merged: false };
  if (!comparison.ok)
    throw new Error(`comparing ${commit} with ${branch} returned HTTP ${comparison.status}`);
  const { status } = await comparison.json();
  return { branch, merged: status === "identical" || status === "behind" };
}

/**
 * Return a full report even when some pins or lookups fail. Without a release
 * loader, as in a pull request check, a release tag pin passes unverified; a
 * commit pin is always checked against its repository's default branch.
 */
export async function auditCrates(
  cargo,
  loadRelease = fetchCrateRelease,
  loadCommit = fetchCrateCommit
) {
  const inspected = inspectCrates(cargo);
  const errors = new Set(inspected.errors);
  // One lookup per release or commit, shared by every crate resolved from it.
  const releases = new Map();
  const commits = new Map();
  await Promise.all(
    inspected.crates
      .filter((row) => row.production === null)
      .map(async (row) => {
        if (row.rev) {
          const key = `${row.repository} ${row.commit}`;
          if (!commits.has(key))
            commits.set(key, loadCommit(row.repository, row.commit));
          try {
            const { branch, merged } = await commits.get(key);
            row.production = merged;
            row.reason = merged ? "Commit on the default branch" : "Commit not merged";
            if (!merged)
              errors.add(
                `${row.name}@${row.version}: ${row.repository} commit ${row.commit} is not on its default branch ${branch}`
              );
          } catch (error) {
            row.reason = "Commit lookup failed";
            errors.add(`${row.repository}: ${error.message}`);
          }
          return;
        }
        if (!loadRelease) {
          Object.assign(row, { production: true, reason: "Release tag" });
          return;
        }
        const key = `${row.repository} ${row.tag}`;
        if (!releases.has(key))
          releases.set(key, loadRelease(row.repository, row.tag));
        try {
          const release = await releases.get(key);
          const [reason, finding] = !release
            ? ["Not released", `${row.repository} has no release ${row.tag}`]
            : release.draft || release.prerelease
              ? [
                  "Not a production release",
                  `${row.repository} release ${row.tag} is a draft or prerelease`,
                ]
              : release.commit !== row.commit
                ? [
                    "Release tag is at another commit",
                    `${row.repository} tag ${row.tag} is at ${release.commit}, but Cargo.lock resolved ${row.commit}`,
                  ]
                : ["Production release"];
          row.production = !finding;
          row.reason = reason;
          if (finding) errors.add(`${row.name}@${row.version}: ${finding}`);
        } catch (error) {
          row.reason = "Release lookup failed";
          errors.add(`${row.repository}: ${error.message}`);
        }
      })
  );
  const crates = inspected.crates
    .map(({ tag, rev, commit, ...row }) => row)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.version.localeCompare(b.version) ||
        a.repository.localeCompare(b.repository) ||
        a.reference.localeCompare(b.reference)
    );
  return { crates, errors: [...errors].sort() };
}
