// Preconditions (ENG-5028): what must be in place before a change is merged or
// promoted, stated as `Requires:` lines in its pull request or as a flag's
// `requires` list, and evaluated against what an environment runs now. Whether
// a result blocks is the caller's decision.
//
// Each result has a `status`: "met", "unmet", "unknown" when what decides it
// cannot be read (never "met"), or "invalid" when the condition itself is wrong.
import { semver } from "../blocks/check-production-dependencies/lockfiles.mjs";
import { MAIN_ONLY, pool, repositoryUses, watcher } from "../package-consumers/consumers.mjs";

const short = (sha) => sha.slice(0, 7);
const firstLine = (error) => error.message.split("\n")[0];

const PULL_REQUEST = String.raw`(?<repository>photon-hq/[A-Za-z0-9._-]+)#(?<number>[1-9]\d*)`;
// `like` picks the form a condition was meant to be, `write` shows how to write it. The last one is the fallback.
const FORMS = [
  { form: "applied", like: /^applied\b/i, pattern: new RegExp(`^applied\\s+${PULL_REQUEST}$`), write: "applied photon-hq/repo#123" },
  // The key as `defineFlag` accepts it.
  { form: "flag", like: /^flag\b/i, pattern: /^flag\s+(?<flag>[a-z0-9]+(?:-[a-z0-9]+)+)\s+on$/, write: "flag my-flag-key on" },
  { form: "confirm", like: /^confirm\b/i, pattern: /^confirm\s+@(?<login>[A-Za-z0-9_-]+)\s+["“]\s*(?<what>[^\s"“”][^"“”]*)["”]$/, write: 'confirm @login "what to confirm"' },
  { form: "package", like: /^["']?@/, pattern: /^(?<name>@photon-hq\/[a-z0-9._-]+)\s*>=\s*(?<minimum>\S+)$/, write: "@photon-hq/name>=1.2.3" },
  { form: "pull-request", pattern: new RegExp(`^${PULL_REQUEST}$`), write: "photon-hq/repo#123" },
];
const invalid = (text, detail) => ({ form: "invalid", text, detail });

/** One condition: what follows `Requires:`. */
export function parseCondition(raw) {
  const text = raw.trim().replace(/^`(.*)`$/, "$1").trim();
  const { form, pattern, write } = FORMS.find(({ like }) => like?.test(text)) ?? FORMS.at(-1);
  const fields = pattern.exec(text)?.groups;
  if (!fields || (fields.minimum && semver.valid(fields.minimum) !== fields.minimum)) return invalid(text, `Write it as \`${write}\``);
  return { form, text, ...fields };
}

/** The conditions of a flag's `requires` list. Nobody can tick a box there, so `confirm` is not one. */
export const parseFlagRequires = (entries) => entries.map(parseCondition).map((condition) =>
  condition.form === "confirm" ? invalid(condition.text, "A flag cannot require a confirmation; state it in a pull request") : condition);

// Fenced code and HTML comments, open ones to the end. Inline code is matched so that a `<!--` in it opens no comment.
const HIDDEN = /^[ \t]*(?:[-*+][ \t]+)?(`{3,}|~{3,})[^`\n]*\n(?:[\s\S]*?^[ \t]*\1[`~]*[ \t]*$|[\s\S]*)|<!--(?:[\s\S]*?-->|[\s\S]*)|`[^`\n]+`/gm;

/** The conditions a pull request's body states, each with the `environments` it is evaluated in. */
export function parseRequires(body) {
  const shown = (body ?? "").replace(/\r\n?/g, "\n").replace(HIDDEN, (match, fence) => fence || match.startsWith("<!--") ? "" : match);
  return [...shown.matchAll(/^[ \t]*(?:[-*+][ \t]+)?(Requires[:[].*)$/gm)].map(([, line]) => {
    const [, production, text] = /^Requires(\[prod\])?:(.*)$/.exec(line) ?? [];
    return {
      environments: production ? ["production"] : ["staging", "production"],
      ...(text === undefined ? invalid(line.trim(), "Write `Requires:`, or `Requires[prod]:` for production only") : parseCondition(text)),
    };
  });
}

/** Every commit from `base` to `sha`, oldest first, and whether `sha` contains `base`. */
async function commitsBetween(api, repository, base, sha) {
  const commits = [];
  for (let page = 1; ; page++) {
    const part = await api(`repos/${repository}/compare/${base}...${sha}?per_page=100&page=${page}`);
    if (!part) throw new Error("the commit cannot be read");
    commits.push(...part.commits);
    if (commits.length >= part.total_commits) return { contained: ["ahead", "identical"].includes(part.status), commits };
    // A revert may be among the missing ones.
    if (!part.commits.length) throw new Error("GitHub did not list every commit");
  }
}

/**
 * Where in `commits` a hotfix finished cherry-picking the pull request, by the
 * records `git cherry-pick -x` leaves: of its merge commit, or of every commit
 * on its branch. Undefined when none is there; throws when only some are.
 */
async function pickedAt(api, { repository, number }, pull, commits) {
  const picked = new Map(commits.flatMap(({ commit }, index) =>
    [...commit.message.matchAll(/\(cherry picked from commit ([0-9a-f]{40})\)/g)].map(([, sha]) => [sha, index])));
  if (!picked.size || picked.has(pull.merge_commit_sha)) return picked.get(pull.merge_commit_sha);
  const all = (await api(`repos/${repository}/pulls/${number}/commits?per_page=100`)) ?? [];
  const own = all.filter(({ parents }) => parents.length < 2);
  if (all.length === pull.commits && !own.some(({ sha }) => picked.has(sha))) return undefined;
  const found = await Promise.all(own.map(async ({ sha }) => {
    if (picked.has(sha)) return picked.get(sha);
    // A commit from the pull request this one was stacked on arrives with that one's merge commit.
    const others = (await api(`repos/${repository}/commits/${sha}/pulls`)) ?? [];
    return others.filter((other) => other.merged_at && other.number !== pull.number).map((other) => picked.get(other.merge_commit_sha)).find((index) => index !== undefined);
  }));
  if (all.length !== pull.commits || found.includes(undefined)) throw new Error("only some of its commits are recorded as cherry-picked");
  return Math.max(...found);
}

/** The commit that took a change out, if one did: a revert does, and a revert of that revert puts it back. */
function revertedBy(commits, repository, shas, number) {
  let out;
  for (const { sha, commit: { message } } of commits) {
    const reverts = [...message.matchAll(/^[^\w\n]*This reverts commit ([0-9a-f]{7,40})/gm)].some(([, reverted]) => shas.some((known) => known.startsWith(reverted)))
      || [...message.matchAll(/^[^\w\n]*(?:This )?reverts (\S*)#(\d+)/gim)].some(([, where, reverted]) => reverted === number && ["", repository].includes(where));
    if (!reverts) continue;
    out = out ? undefined : sha;
    shas = [sha];
    number = /\(#(\d+)\)$/.exec(message.split("\n")[0])?.[1];
  }
  return out;
}

/** Why commit `sha` runs without the pull request; undefined when it has it. */
async function lacks(api, condition, pull, sha) {
  const { contained, commits } = await commitsBetween(api, condition.repository, pull.merge_commit_sha, sha);
  const at = contained ? undefined : await pickedAt(api, condition, pull, commits);
  if (!contained && at === undefined) return "without it";
  const reverted = revertedBy(commits.slice(contained ? 0 : at + 1), condition.repository, [pull.merge_commit_sha, ...(contained ? [] : [commits[at].sha])], condition.number);
  return reverted && `where \`${short(reverted)}\` reverted it`;
}

const decide = ({ against, unsure, met }) =>
  against.length ? { status: "unmet", detail: against.join("; ") } : unsure.length ? { status: "unknown", detail: unsure.join("; ") } : { status: "met", detail: met };

async function pullRequest(condition, { environment, ctx, api, source }) {
  const { text, repository, number } = condition;
  if (text === source) return { status: "invalid", detail: "A pull request cannot require itself" };
  if (MAIN_ONLY.includes(repository.split("/")[1])) return { status: "unknown", detail: `Which commit of ${repository} runs is not recorded` };
  const from = (services) => Object.keys(services ?? {}).filter((service) => services[service].repository === repository);
  if (!Object.values(ctx.deployments).some((services) => from(services).length))
    return { status: "invalid", detail: `No service runs from ${repository}. For a package, write \`@photon-hq/name>=1.2.3\`` };
  const services = from(ctx.deployments[environment]);
  if (!services.length)
    return { status: "unmet", detail: `${environment} runs no service from ${repository}${environment === "staging" ? "; write `Requires[prod]:` if only production does" : ""}` };

  const pull = await api(`repos/${repository}/pulls/${number}`);
  if (!pull) return { status: "unknown", detail: "It does not exist, or the Compat App cannot read it" };
  // Neither of two that require each other can go first.
  const mutual = source && parseRequires(pull.body).some((other) => other.text === source) ? "; it requires this pull request too, so split one of them" : "";
  if (!pull.merged_at) return { status: "unmet", detail: `${pull.state === "closed" ? "Closed without merging" : "Not merged yet"}${mutual}` };

  const against = [];
  const unsure = [];
  const runs = [];
  const answers = new Map();
  for (const service of services) {
    const { commits, previousUnknown } = await ctx.runningCommits(environment, service);
    if (previousUnknown) unsure.push(`${service} may still run an earlier commit that cannot be read`);
    for (const sha of commits) {
      if (!answers.has(sha)) answers.set(sha, await lacks(api, condition, pull, sha).then((why) => ({ why }), (error) => ({ error: firstLine(error) })));
      const { why, error } = answers.get(sha);
      if (error) unsure.push(`${service} runs \`${short(sha)}\`: ${error}`);
      else if (why) against.push(`${service} runs \`${short(sha)}\` ${why}`);
      else runs.push(`${service} runs \`${short(sha)}\``);
    }
  }
  if (against.length) against[against.length - 1] += mutual || `. Release it to ${environment} first`;
  return decide({ against, unsure, met: runs.join("; ") });
}

/**
 * Who may use the packages `names`: every service but the repository's own,
 * which would otherwise wait for its own upgrade. `here` marks those of
 * `environment`; the others only tell a package nobody uses from a wrong name.
 */
async function packageUsers(names, { environment, ctx, open }) {
  const deployed = Object.entries(ctx.deployments).flatMap(([at, services]) =>
    Object.entries(services).map(([service, { repository, ref }]) => ({ service, repository, here: at === environment, commits: [ref] })));
  const users = [...deployed, ...MAIN_ONLY.map((service) => ({ service, repository: `photon-hq/${service}`, commits: [], untracked: true }))]
    .filter(({ repository }) => repository !== ctx.repository);
  await pool(users.filter(({ here }) => here), 8, async (user) => Object.assign(user, await ctx.runningCommits(environment, user.service)));
  const read = new Map();
  await pool([...Map.groupBy(users, ({ repository }) => repository)], 8, async ([repository, list]) => read.set(repository,
    await repositoryUses(open, repository, [...new Set(list.flatMap(({ commits }) => commits))], watcher(names.map((name) => ({ kind: "npm", name }))))
      .catch((error) => ({ error: firstLine(error) }))));
  return users.map((user) => ({ ...user, usesAt: (sha) => {
    const repo = read.get(user.repository);
    return repo.error ? repo : repo.uses.get(sha ?? repo.head);
  } }));
}

async function packageVersion({ name, minimum }, { environment, users }) {
  const against = [];
  const unsure = [];
  const runs = [];
  const unread = new Set();
  let known = false;
  for (const { service, here, untracked, commits, previousUnknown, usesAt } of await users()) {
    if (here && previousUnknown) unsure.push(`${service} may still run an earlier commit that cannot be read`);
    for (const sha of untracked ? [undefined] : commits) {
      // Without `uses` the commit, or its repository, was not read, or it has no lockfile that can be.
      const { uses } = usesAt(sha);
      if (!uses) {
        if (here || untracked) unread.add(service);
        continue;
      }
      const versions = [...(uses.get(name)?.keys() ?? [])];
      if (versions.length) known = true;
      if (untracked && versions.length) unsure.push(`${service} uses it, and which commit it runs is not recorded`);
      if (!here) continue;
      for (const version of versions) {
        const says = `${service} runs ${version}`;
        (!semver.valid(version) ? unsure : semver.lt(version, minimum) ? against : runs).push(says);
      }
    }
  }
  if (unread.size) unsure.push(`The lockfiles of ${[...unread].join(", ")} cannot be read`);
  if (!unsure.length && !known) unsure.push("No running service uses it; check the name");
  return decide({ against: [...new Set(against)], unsure: [...new Set(unsure)], met: [...new Set(runs)].join("; ") || `No service in ${environment} uses it` });
}

const notYet = (detail) => () => ({ status: "unknown", detail });
const EVALUATE = {
  "invalid": ({ detail }) => ({ status: "invalid", detail }),
  "pull-request": pullRequest,
  "package": packageVersion,
  "applied": notYet("Whether infrastructure is applied cannot be checked yet"),
  "flag": notYet("Whether a flag is on cannot be checked yet"),
  "confirm": notYet("Confirmations cannot be checked yet"),
};

/**
 * Evaluate the conditions that count in `environment`, each on its own: one
 * that cannot be decided says nothing about the others. Only what runs already
 * counts, so two pull requests of one promotion do not meet each other's.
 * `ctx` is compat.mjs's checkContext(...), `api` is github(token), `open` is
 * gitRepositories(root, token), and `source` the pull request stating them, as
 * `photon-hq/repo#123`.
 */
export async function evaluate(conditions, { environment, ctx, api, open, source }) {
  const due = conditions.filter(({ environments }) => !environments || environments.includes(environment));
  let users;
  const data = {
    environment, ctx, api, source,
    // One pass over every service's lockfiles answers all the package conditions.
    users: () => users ??= packageUsers(due.filter(({ form }) => form === "package").map(({ name }) => name), { environment, ctx, open }),
  };
  return Promise.all(due.map(async (condition) => {
    try {
      return { ...condition, ...(await EVALUATE[condition.form](condition, data)) };
    } catch (error) {
      return { ...condition, status: "unknown", detail: `Cannot be read: ${firstLine(error)}` };
    }
  }));
}

const MARKS = { met: "✓", unmet: "✗", unknown: "?", invalid: "✗" };
const LABELS = { unmet: "not met", unknown: "unknown", invalid: "invalid" };
const cell = (value) => value.replace(/\|/g, "\\|").replace(/\s+/g, " ");

/** The results as a Markdown table; empty without any. */
export function renderTable(results, environment) {
  if (!results.length) return "";
  const counts = Object.entries(LABELS).map(([status, label]) => [results.filter((result) => result.status === status).length, label]).filter(([count]) => count);
  return [
    `**Preconditions: ${counts.map(([count, label]) => `${count} ${label}`).join(", ") || "all met"}**`,
    "",
    `| Condition (${environment}) | Status |`,
    "| --- | --- |",
    // In code, a login in a condition notifies nobody.
    ...results.map(({ text, status, detail }) => `| \`${cell(text.replace(/`/g, "'"))}\` | ${MARKS[status]} ${cell(detail)} |`),
  ].join("\n");
}
