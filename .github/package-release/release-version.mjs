import { execFileSync } from "node:child_process";
import semver from "semver";

const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[a-f0-9]{40}$/;
const HEADER = /^(?<type>[A-Za-z]+)(?:\([^()\r\n]*\))?(?<breaking>!)?: \S/;
const REVERT = /^Revert "/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE: /m;
const RELEASE_AS = /^Release-As:[ \t]*(\S*)[ \t]*$/gim;
const LEVELS = ["none", "patch", "minor", "major"];
const PAGE = 50;
const LISTED = 200;

const run = (command, args) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/**
 * The release a change asks for, read from its Conventional Commits header and
 * footers: a breaking change is major, a feature minor, anything else a patch.
 * `Release-As: X.Y.Z` asks for at least that version.
 */
export function classify({ title, body = "" }) {
  const header = HEADER.exec(title);
  const breaking = Boolean(header?.groups.breaking) || BREAKING_FOOTER.test(body ?? "");
  return {
    level: breaking ? "major" : header?.groups.type.toLowerCase() === "feat" ? "minor" : "patch",
    conventional: Boolean(header) || REVERT.test(title),
    releaseAs: [...(body ?? "").matchAll(RELEASE_AS)].map(([, version]) => version.replace(/^v/, "")),
  };
}

/**
 * Whether two copies of a pull request ask for the same release and produce
 * the same pull request comment: edits that leave the version and warnings
 * alone, such as a bot appending a footer or summary to the description,
 * count as the same.
 */
export function sameReleaseMetadata(left, right) {
  const before = classify(left);
  const after = classify(right);
  return (
    before.level === after.level &&
    before.conventional === after.conventional &&
    (before.conventional || left.title === right.title) &&
    before.releaseAs.length === after.releaseAs.length &&
    before.releaseAs.every((version, index) => version === after.releaseAs[index])
  );
}

const describe = (change) => (change.number ? `#${change.number}` : change.sha.slice(0, 12));
const higher = (left, right) => LEVELS.indexOf(left) > LEVELS.indexOf(right);

/**
 * The part of a version that a change of `level` raises: below 1.0.0, a
 * breaking change raises the minor, and `Release-As: 1.0.0` leaves 0.x.
 */
export function releaseLevel(version, level) {
  return level === "major" && semver.major(version) === 0 ? "minor" : level;
}

/**
 * The next version of a release line: its latest release raised by the largest
 * level among the changes since, and then to any higher Release-As. A line with
 * no release yet starts at 0.1.0; one with no change since its release keeps it.
 */
export function nextVersion(base, changes) {
  const level = changes.reduce((top, { level }) => (higher(level, top) ? level : top), "none");
  let version = !base ? "0.1.0" : level === "none" ? base : semver.inc(base, releaseLevel(base, level));
  const warnings = [];
  for (const change of changes) {
    if (!change.conventional)
      warnings.push(`${describe(change)} "${change.title}" is not a Conventional Commit; it counts as a patch`);
    for (const requested of change.releaseAs) {
      if (!STABLE.test(requested)) warnings.push(`${describe(change)} asks for Release-As ${requested}, which is not X.Y.Z; ignored`);
      else if (base && !semver.gt(requested, base))
        warnings.push(`${describe(change)} asks for Release-As ${requested}, which is not newer than ${base}; ignored`);
      else if (semver.gt(requested, version)) version = requested;
    }
  }
  return { version, level, warnings };
}

/** The version a release tag under a prefix names, such as 1.4.0 for v1.4.0 under `v`. */
export function tagVersion(tag, prefix) {
  const version = tag.startsWith(prefix) ? tag.slice(prefix.length) : "";
  if (!STABLE.test(version)) throw new Error(`${tag} is not a release tag under ${prefix}`);
  return version;
}

/** The highest stable release tag under a prefix, such as v1.4.0 for `v`. */
export function latestReleaseTag(tags, prefix) {
  return tags
    .filter((tag) => tag.startsWith(prefix) && STABLE.test(tag.slice(prefix.length)))
    .sort((left, right) => semver.rcompare(left.slice(prefix.length), right.slice(prefix.length)))[0];
}

/**
 * The merged pull request behind each commit on the branch, looked up in pages
 * of commits. A squash or merge commit is the pull request's merge commit; a
 * rebased commit belongs to the pull request that merged it.
 */
export function mergedPullRequests({ repository, shas, branch, exec = run }) {
  const [owner, name] = repository.split("/");
  const found = new Map();
  for (let start = 0; start < shas.length; start += PAGE) {
    const page = shas.slice(start, start + PAGE);
    const fields = page.map((sha, index) => {
      if (!SHA.test(sha)) throw new Error(`Invalid commit ${sha}`);
      return `c${index}: object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: 10) { nodes { number title body baseRefName mergedAt mergeCommit { oid } } } } }`;
    });
    const response = JSON.parse(
      exec("gh", [
        "api",
        "graphql",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-f",
        `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
      ])
    );
    page.forEach((sha, index) => {
      const merged = (response.data.repository[`c${index}`]?.associatedPullRequests.nodes ?? []).filter(
        (pull) => pull.mergedAt && pull.baseRefName === branch
      );
      const pull = merged.find((candidate) => candidate.mergeCommit?.oid === sha) ?? merged[0];
      if (pull) found.set(sha, pull);
    });
  }
  return found;
}

/**
 * The changes since a release line's latest release, oldest first: one per
 * merged pull request, read from its title and description, and one per commit
 * that reached the branch without one. Only first-parent commits that touch
 * `paths` count, so packages released separately from one repository, or
 * beside a service, are versioned by their own changes. A pull request's run
 * builds the merge commit GitHub tests it as, `head`; the `pending` pull
 * request stands for that commit, by its title and description, as it will
 * once merged.
 */
export function releaseChanges({ repository, prefix, paths = [], head, branch = "main", directory = ".", pending, exec = run }) {
  if (!SHA.test(head)) throw new Error("An exact source commit is required");
  const git = (...args) => exec("git", ["-C", directory, ...args]);
  const from = latestReleaseTag(git("tag", "--list", `${prefix}*`).split("\n").filter(Boolean), prefix);
  // An older commit, such as a re-run of a merge that a newer release already
  // includes, differs from that release, and a level check would count the
  // difference as a change. A pull request's run publishes nothing, and GitHub
  // may not have rebuilt its merge commit on the newest main yet.
  // The full ref, so no other ref of the same name stands in for the release.
  const release = from && `refs/tags/${from}`;
  if (from && !pending && !follows(git, release, head))
    throw new Error(`${head.slice(0, 12)} does not follow the latest release ${from}, so it cannot be released after it; release a newer commit of ${branch}`);
  const commits = git("log", "--first-parent", "--format=%H%x00%s%x00%b%x1e", from ? `${release}..${head}` : head, "--", ...paths)
    .split("\x1e")
    .map((entry) => entry.replace(/^\n/, ""))
    .filter(Boolean)
    .map((entry) => {
      const [sha, subject, body] = entry.split("\0");
      return { sha, subject, body };
    })
    .reverse();
  const pulls = mergedPullRequests({ repository, shas: commits.map(({ sha }) => sha), branch, exec });
  const counted = new Set();
  const changes = [];
  for (const { sha, subject, body } of commits) {
    const pull = pending && sha === head ? pending : pulls.get(sha);
    if (!pull) {
      changes.push({ sha, title: subject, ...classify({ title: subject, body }) });
      continue;
    }
    if (counted.has(pull.number)) continue;
    counted.add(pull.number);
    changes.push({ number: pull.number, title: pull.title, ...classify(pull) });
  }
  return { from, base: from?.slice(prefix.length), changes };
}

/** Whether `commit` is `release` or comes after it. */
function follows(git, release, commit) {
  try {
    git("merge-base", "--is-ancestor", release, commit);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

/**
 * The newest first-parent commit at or before `head` that touches `paths`, or
 * `head` itself when the whole repository counts. Packages record it as their
 * source: a build whose `paths` did not change records the same commit as the
 * build that released it, so unchanged packages stay byte-identical.
 */
export function sourceCommit({ head, paths = [], directory = ".", exec = run }) {
  if (!SHA.test(head)) throw new Error("An exact source commit is required");
  if (!paths.length) return head;
  const sha = exec("git", ["-C", directory, "log", "-1", "--first-parent", "--format=%H", head, "--", ...paths]).trim();
  if (!SHA.test(sha)) throw new Error(`No commit at or before ${head} touches ${paths.join(" ")}`);
  return sha;
}

/**
 * A build's version and the record of how it was reached, as the release
 * manifest and the release notes carry it. The newest changes are listed.
 */
export function releaseBump({ from, base, changes }) {
  const { version, level, warnings } = nextVersion(base, changes);
  return {
    version,
    from: from ?? null,
    level,
    total: changes.length,
    changes: changes.slice(-LISTED).map(({ number, sha, title, level }) => (number ? { number, title, level } : { sha, title, level })),
    warnings,
  };
}

/**
 * A bump raised to the level the caller's level-check script `required`,
 * which it records. The script can only raise the version the changes asked
 * for, and a warning says when it does. A higher level that leaves the version
 * as it is, such as a major below 1.0.0 after a feature, is still the bump's
 * level, since a changed crate moves by it. A raised bump records whether a
 * Release-As asked for more than its changes before the level was raised, so
 * the level never hides a Release-As nor passes for one. `base` is the latest
 * release's version.
 */
export function requireLevel(bump, required, base) {
  if (!required) return bump;
  if (!LEVELS.includes(required))
    throw new Error(`The level-check script reported "${String(required).slice(0, 40)}"; report none, patch, minor or major`);
  if (!higher(required, bump.level)) return { ...bump, required };
  const asked = { ...bump, releaseAsRaised: Boolean(base) && releaseAsRaised(bump, base) };
  const raised = base ? semver.inc(base, releaseLevel(base, required)) : bump.version;
  if (!semver.gt(raised, bump.version)) return { ...asked, level: required, required };
  return {
    ...asked,
    version: raised,
    level: required,
    warnings: [...bump.warnings, `The level check requires a ${required} release, more than the pull request titles ask for`],
    required,
  };
}

/**
 * Whether a Release-As raised a bump above what its changes ask for, from the
 * latest release at `base`: the line moves to it even when no file changed.
 */
export function releaseAsRaised(bump, base) {
  // A bump the level check raised settled it from the changes alone.
  if (typeof bump.releaseAsRaised === "boolean") return bump.releaseAsRaised;
  return bump.level !== "none" && semver.gt(bump.version, semver.inc(base, releaseLevel(base, bump.level)));
}

/**
 * A bump whose build packs the same files as the latest release, at `base`:
 * it keeps that release's version and releases nothing. Its changes still
 * count toward the next release.
 */
export function unchangedBump(bump, base) {
  if (!bump.from || !STABLE.test(base ?? "")) throw new Error("Only a build after a release can keep that release");
  return { ...bump, version: base, level: "none", unchanged: true };
}

/**
 * The part of the version a bump raised, and why when it is not its level: a
 * major change below 1.0.0 raises the minor. Only then does a major bump stay
 * at 0.x, since Release-As never lowers a version.
 */
function raisedPart(bump) {
  const level = releaseLevel(bump.version, bump.level);
  return { level, reason: level === bump.level ? "" : ": below 1.0.0, a major change raises the minor version" };
}

/** A bump as Markdown lines: the version, what it follows, and each change with the release it asks for. */
export function bumpNotes(bump, repository) {
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  const release = (tag) => `[\`${tag}\`](${server}/${repository}/releases/tag/${tag})`;
  const lines = [`### Version \`${bump.version}\``, ""];
  if (!bump.from) lines.push("The first release of this line.");
  else if (bump.unchanged)
    lines.push(`The packages hold the same files as ${release(bump.from)}, apart from the version, so nothing is released.${bump.changes.length ? " The changes since count toward the next release:" : ""}`);
  else if (bump.level === "none") lines.push(`No change since ${release(bump.from)} counts toward a new version.`);
  else {
    const { level, reason } = raisedPart(bump);
    lines.push(`A ${level} release after ${release(bump.from)}${reason}.${bump.changes.length ? " The changes since, with the release each asks for:" : ""}`);
  }
  if (bump.changes.length) lines.push("");
  for (const change of bump.changes) {
    const link = change.number
      ? `[#${change.number}](${server}/${repository}/pull/${change.number})`
      : `[\`${change.sha.slice(0, 12)}\`](${server}/${repository}/commit/${change.sha})`;
    lines.push(`- **${change.level}** ${change.title} (${link})`);
  }
  if (bump.total > bump.changes.length) lines.push(`- …and ${bump.total - bump.changes.length} earlier`);
  for (const warning of bump.warnings) lines.push("", "> [!WARNING]", `> ${warning}`);
  return lines;
}

/**
 * The pull request comment that says what merging pull request `number`
 * publishes, or null when merging publishes no new version: the line has a
 * release and no change counts toward another. A build whose packages hold
 * the files of the latest release says so, since its title still counts.
 */
export function versionComment({ bump, number, packages, repository, head }) {
  if (bump.from && bump.level === "none" && !bump.unchanged) return null;
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  const names = packages.map((name) => `\`${name}\``).join(", ");
  const release = bump.from && `[\`${bump.from}\`](${server}/${repository}/releases/tag/${bump.from})`;
  if (bump.unchanged)
    return [
      `Merging publishes nothing: ${names} would hold the same files as ${release}, apart from the version. This pull request still counts toward the next release.`,
      "",
      `<sub>Computed for ${head.slice(0, 12)}.</sub>`,
    ].join("\n");
  const counted = bump.changes.some((change) => change.number === number);
  const earlier = bump.total - (counted ? 1 : 0);
  const changes = (count) => (count === 1 ? "1 earlier change" : `${count} earlier changes`);
  const { level, reason } = raisedPart(bump);
  const after = release ? `a ${level} release after ${release}${reason}` : "the first release of this line";
  const lines = [];
  // Uncounted and with no earlier change, it publishes only because the level check asked.
  if (!counted && release)
    lines.push(
      `This pull request changes nothing that counts toward the version. Merging it still publishes ${names} **${bump.version}**${
        earlier > 0 ? `: ${changes(earlier)} merged since ${release} ${earlier === 1 ? "is" : "are"} not released yet` : `, ${after}`
      }.`
    );
  else {
    lines.push(`Merging publishes ${names} **${bump.version}**, ${after}.`);
    if (release && earlier > 0) lines.push("", `It also releases ${changes(earlier)} merged since then.`);
  }
  for (const warning of bump.warnings) lines.push("", "> [!WARNING]", `> ${warning}`);
  lines.push(
    "",
    `<sub>Computed for ${head.slice(0, 12)}. The pull request title sets the release: \`fix\` is a patch, \`feat\` a minor, \`!\` or a \`BREAKING CHANGE:\` footer a major, which is a minor below 1.0.0.${bump.required ? " The repository's level check can only raise it." : ""}</sub>`
  );
  return lines.join("\n");
}
