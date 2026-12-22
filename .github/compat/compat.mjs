// The compat framework (ENG-5019): plan which checks apply to a repository, run
// one check, and report every check's result in one pull request comment.
// .github/workflows/compat.yml runs `plan`, then `check <id>` once per
// applicable check in parallel jobs, then `report`.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { github } from "../package-consumers/consumers.mjs";
import { CHECKS } from "./checks/index.mjs";
import { CONFIG_PATH, expired, exempts, parseConfig } from "./config.mjs";
import { checkoutManifest, deploymentsIn } from "./manifest.mjs";
import { MANIFEST, runningCommits } from "./running.mjs";

const exec = promisify(execFile);
export const MARKER = "<!-- compat -->";
const LIMIT = 60_000;
const short = (sha) => (sha ?? "").slice(0, 7);
const raw = "application/vnd.github.raw+json";

/** What to do about what the framework itself, rather than a check, could not decide. */
export const FRAMEWORK_GUIDANCE = {
  "error": (finding) => ({
    problem: `The check failed: ${finding.message}`,
    action: "Re-run the job; if it fails again, the check needs a fix in photon-hq/buildspace",
  }),
  "no-guidance": (finding) => ({
    problem: `The check reported \`${finding.kind}\` without saying what it means`,
    action: "Add guidance for it to the check in photon-hq/buildspace (.github/compat/checks)",
  }),
  "no-result": () => ({
    problem: "The check's job ended without a result",
    action: "Open the job's log; re-run it if it was cancelled or timed out",
  }),
  "config-invalid": (finding) => ({ problem: finding.message, action: `Fix ${CONFIG_PATH}; no check runs until it is valid` }),
  "manifest-unreadable": (finding) => ({
    problem: `Cannot read application-manifest: ${finding.message}`,
    action: "Re-run; if it fails again, check that the COMPAT_APP_CLIENT_ID variable and COMPAT_APP_PRIVATE_KEY secret are visible to this repository",
  }),
  "app-unknown": (finding) => ({
    problem: finding.owner
      ? `${finding.app} runs in ${finding.environment} from ${finding.owner}, not from this repository`
      : `${finding.environment} runs no service named ${finding.app}`,
    action: "Check the app the release preflight passes: the service's directory under clusters/<environment>/ in application-manifest",
  }),
  "plan-failed": () => ({
    problem: "The plan job left no result, so no check ran",
    action: "Open the Plan job's log; check that the COMPAT_APP_CLIENT_ID variable and COMPAT_APP_PRIVATE_KEY secret are visible to this repository",
  }),
};

export function git(cwd = process.cwd()) {
  return async (...args) => (await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

const exemptionId = ({ check, key, location, app, reason, expires }) => JSON.stringify([check, key, location, app, reason, expires]);

/**
 * Decide which checks apply, and let each that has a `prepare(ctx)` say what
 * its later jobs need: its answer is `context.prepared[<id>]`, read by those
 * jobs and by the check as `ctx.prepared`. Never throws for what the
 * repository or application-manifest holds: those become `problems`, and no
 * check runs. On an application-manifest pull request `context.manifest` is
 * { base, head }, and checks see `repo.manifest` in `applies`.
 */
export async function plan({
  api, git, repository, target, commit, head = commit, base, branch, pr, app, checks = CHECKS,
  deployments = async () => deploymentsIn(await checkoutManifest({ repository, git }, "main")),
}) {
  const context = {
    version: 1, repository, target, commit, head, base: base || undefined, branch, pr: pr || undefined,
    apps: [], deployments: {}, config: parseConfig("", { apps: [], checks: [] }), problems: [], checks: [], skipped: [],
    // A change to application-manifest is checked against the services it configures.
    manifest: repository === MANIFEST && base ? { base, head: commit } : undefined,
  };
  try {
    context.deployments = await deployments();
  } catch (error) {
    // A failed fetch says why on stderr; its message is only the command.
    context.problems.push({ kind: "manifest-unreadable", message: String(error.stderr || error.message).trim().split("\n")[0] });
    return context;
  }
  const own = new Set();
  for (const services of Object.values(context.deployments))
    for (const [name, deployment] of Object.entries(services)) if (deployment.repository === repository) own.add(name);
  // A promotion of a named app must find it; checking none of it is not a pass.
  if (app && context.deployments[target]?.[app]?.repository !== repository) {
    context.problems.push({ kind: "app-unknown", app, environment: target, owner: context.deployments[target]?.[app]?.repository });
    return context;
  }
  const ids = checks.map((check) => check.id);
  const configAt = async (sha) => sha ? git("show", `${sha}:${CONFIG_PATH}`).catch(() => "") : "";
  try {
    context.config = parseConfig(await configAt(commit), { apps: [...own], checks: ids });
  } catch (error) {
    context.problems.push({ kind: "config-invalid", message: error.message });
    return context;
  }
  // An exemption or unanalyzed repository the base did not have is new in this change, and the comment says so.
  let baseConfig;
  try {
    baseConfig = parseConfig(await configAt(base), { apps: [...own], checks: ids });
  } catch {
    // The base's config was invalid: every entry is new.
  }
  const before = new Set((baseConfig?.exemptions ?? []).map(exemptionId));
  for (const exemption of context.config.exemptions) if (base && !before.has(exemptionId(exemption))) exemption.added = true;
  if (base) context.config.unanalyzedAdded = context.config.unanalyzed.filter((name) => !baseConfig?.unanalyzed.includes(name));
  context.apps = app ? [app] : [...own].sort();
  const paths = (await git("ls-tree", "-r", "--name-only", "-z", commit)).split("\0").filter(Boolean);
  for (const check of checks) {
    const entry = { id: check.id, title: check.title, required: check.mode === "required" };
    // `applies` may be async: one that reads the commit or application-manifest to decide.
    (await check.applies({ repository, target, commit, git, apps: context.apps, config: context.config, paths, manifest: context.manifest }) ? context.checks : context.skipped).push(entry);
  }
  for (const entry of context.checks) {
    const check = checks.find((candidate) => candidate.id === entry.id);
    if (!check.prepare) continue;
    context.prepared ??= {};
    try {
      context.prepared[check.id] = await check.prepare(checkContext(context, check, { api, git }));
    } catch (error) {
      // The check reports it: a broken preparation is undecided, not a pass.
      context.prepared[check.id] = { error: error.message.split("\n")[0] };
    }
  }
  return context;
}

/** compat/v1/<kind>@<tool version>/<owner>/<repo>/<sha>.json; entries never change once written. */
export const cacheKey = (kind, repository, sha) => {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a commit sha: ${sha}`);
  return `compat/v1/${encodeURIComponent(kind)}/${repository.split("/").map(encodeURIComponent).join("/")}/${sha}.json`;
};

/**
 * The S3 cache through the AWS CLI. Reads use the job's credentials (the
 * read role); writes use COMPAT_CACHE_WRITE_* (the write role, which only
 * compat.yml on buildspace's main can assume) and never replace an entry.
 * Without a bucket there is no store; a failed read or write only logs.
 * `writable` says whether this job may write.
 */
export function s3Store({ bucket = process.env.COMPAT_CACHE_BUCKET, env = process.env, run = exec, dir = env.RUNNER_TEMP ?? tmpdir(), log = console.log } = {}) {
  const write = env.COMPAT_CACHE_WRITE_ACCESS_KEY_ID && {
    ...env, AWS_ACCESS_KEY_ID: env.COMPAT_CACHE_WRITE_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: env.COMPAT_CACHE_WRITE_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN: env.COMPAT_CACHE_WRITE_SESSION_TOKEN,
  };
  // A job that assumed no role has no cache: it computes, rather than fail every read.
  if (!bucket || !(env.AWS_ACCESS_KEY_ID || write)) return undefined;
  const aws = (args, options) => run("aws", args, { ...options, timeout: 60_000 });
  const file = () => join(dir, `cache-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  return {
    writable: Boolean(write),
    async get(key) {
      const path = file();
      try {
        await aws(["s3api", "get-object", "--bucket", bucket, "--key", key, path], { env });
        return JSON.parse(await readFile(path, "utf8"));
      } catch (error) {
        if (!/NoSuchKey|Not Found|\(404\)/.test(`${error.stderr ?? ""}${error.message}`)) log(`::warning::Compat cache read of ${key} failed: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
        return undefined;
      } finally {
        await rm(path, { force: true });
      }
    },
    async put(key, value) {
      if (!write) return;
      const path = file();
      try {
        await writeFile(path, JSON.stringify(value));
        await aws(["s3api", "put-object", "--bucket", bucket, "--key", key, "--body", path, "--content-type", "application/json", "--if-none-match", "*"], { env: write });
      } catch (error) {
        // Already there: an entry for a commit never changes, so the first write stands.
        if (!/PreconditionFailed|ConditionalRequestConflict|\(412\)|\(409\)/.test(`${error.stderr ?? ""}${error.message}`))
          throw new Error(`Compat cache write of ${key} failed: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
      } finally {
        await rm(path, { force: true });
      }
    },
  };
}

/**
 * What a check sees: the plan, the running commits, and readers for other
 * repositories and the local clone. `prepared` is its own `prepare` answer,
 * `manifest` the application-manifest change, `collect` the directory where
 * jobs that ran code for it left their results, `store` the S3 cache.
 */
export function checkContext(context, check, { api, git, collect, store = s3Store() }) {
  const running = new Map();
  const cache = new Map();
  const looked = [];
  /**
   * Compute once per repository commit; `kind` names the tool and its
   * version. Kept in memory for the job and, with a store, in S3 for every
   * job. The checked commit's own result is never stored: it is the
   * caller's code, and only commits an environment runs are.
   */
  const cached = (kind, { repository, sha }, compute) => {
    const key = cacheKey(kind, repository, sha);
    if (!cache.has(key)) {
      const own = sha === context.commit || sha === context.head;
      cache.set(key, (async () => {
        const hit = await store?.get(key);
        if (hit !== undefined) return hit;
        const value = await compute();
        // An analysis that hit a passing failure is not what that commit is: never stored.
        if (!own && !value?.transient) await store?.put(key, value);
        return value;
      })().catch((error) => { cache.delete(key); throw error; }));
    }
    return cache.get(key);
  };
  // ArgoCD's confirmation of a deployment never changes, so GitHub is asked for it once, for
  // every job; a deployment not confirmed yet is asked about again. Two requests a service saved.
  // ponytail: one S3 read a service; a single index object if the reads get slow.
  const confirmedOnce = (environment, service) => async (entry, ask) => {
    const images = createHash("sha256").update([...entry.digests].sort().join(",")).digest("hex").slice(0, 16);
    const answer = await cached(`confirmed@1/${environment}/${service}/${images}`, { repository: entry.repository, sha: entry.ref },
      async () => { const confirmed = await ask(); return confirmed ? { confirmed } : { transient: true, confirmed }; });
    // Not confirmed (false) and no answer from GitHub (undefined) stay apart, and neither is stored.
    return answer.confirmed;
  };
  return {
    repository: context.repository, target: context.target, commit: context.commit, head: context.head,
    base: context.base, branch: context.branch, pr: context.pr, apps: context.apps,
    deployments: context.deployments, config: context.config,
    manifest: context.manifest, prepared: context.prepared?.[check.id], collect,
    environments: check.environments?.[context.target] ?? [context.target],
    looked,
    /** { commits, confirmation } for a service, read once per job. */
    runningCommits(environment, service) {
      const key = `${environment}/${service}`;
      if (!running.has(key)) {
        const deployment = context.deployments[environment]?.[service];
        if (!deployment) throw new Error(`${service} is not deployed in ${environment}`);
        running.set(key, runningCommits(api, environment, service, deployment, store && confirmedOnce(environment, service)).then((result) => {
          looked.push({ environment, service, ...result });
          return result;
        }, (error) => { running.delete(key); throw error; }));
      }
      return running.get(key);
    },
    cached,
    readFile: (repository, sha, path) =>
      api(`repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, raw),
    async listFiles(repository, sha) {
      const tree = await api(`repos/${repository}/git/trees/${sha}?recursive=1`);
      if (!tree) throw new Error(`cannot read ${repository}@${short(sha)}`);
      if (tree.truncated) throw new Error(`${repository}@${short(sha)} has too many files to list`);
      return tree.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path);
    },
    git,
    hasCommit: (sha) => git("cat-file", "-e", `${sha}^{commit}`).then(() => true, () => false),
    isAncestor: (ancestor, descendant) => git("merge-base", "--is-ancestor", ancestor, descendant)
      .then(() => true, (error) => error.code === 1 ? false : Promise.reject(error)),
  };
}

/** Run one check and decide what its result means for the target. */
export async function runCheck(check, context, { api, git, collect, store, today = new Date().toISOString().slice(0, 10) }) {
  const ctx = checkContext(context, check, { api, git, collect, ...(store !== undefined && { store }) });
  let outcome;
  try {
    outcome = await check.evaluate(ctx);
  } catch (error) {
    outcome = { inconclusive: [{ kind: "error", message: error.message.split("\n")[0] }] };
  }
  const describe = (finding) => {
    const guide = check.guidance?.[finding.kind] ?? FRAMEWORK_GUIDANCE[finding.kind];
    return { ...finding, ...(guide ? guide(finding, ctx) : FRAMEWORK_GUIDANCE["no-guidance"](finding)) };
  };
  const active = context.config.exemptions.filter((exemption) => !expired(exemption, today));
  const exempted = [];
  const keep = (list) => list.map(describe).filter((finding) => {
    // Only a failure the check itself describes can be exempted: never a crash, a missing result or unread data.
    const exemption = check.guidance?.[finding.kind] && active.find((entry) => exempts(entry, check.id, finding));
    if (exemption) exempted.push({ ...finding, reason: exemption.reason, added: Boolean(exemption.added) });
    return !exemption;
  });
  const findings = keep(outcome.findings ?? []);
  const inconclusive = (outcome.inconclusive ?? []).map(describe);
  const status = findings.length ? "fail" : inconclusive.length ? "inconclusive" : "pass";
  return {
    id: check.id, title: check.title, mode: check.mode, status,
    blocking: isBlocking(check.mode, status, context.target),
    findings, inconclusive, exempted, unmet: outcome.unmet ?? [], running: ctx.looked,
    // What the check confirmed safe, worth a reviewer's eye (e.g. a DROP no running version uses).
    ...(outcome.passed?.length && { passed: outcome.passed }),
    // What the commit the environment runs shows too: not this change's, so only counted.
    ...(outcome.existing?.length && { existing: outcome.existing.length }),
  };
}

/** A check blocks only once it is required; an undecided result blocks only a promotion. */
export const isBlocking = (mode, status, target) =>
  mode === "required" && (status === "fail" || (status === "inconclusive" && target === "production"));

/**
 * Put the plan and every check's result together. `context` is undefined when
 * the plan job left none. Returns the record M4 reads (compat-result.json).
 */
export function collect(context, results, { target, checks = CHECKS }) {
  const anyRequired = checks.some((check) => check.mode === "required");
  if (!context) {
    return { version: 1, target, blocking: target === "production" && anyRequired, problems: [{ kind: "plan-failed" }], checks: [] };
  }
  const byId = new Map(results.map((result) => [result.id, result]));
  const list = context.checks.map(({ id, title, required }) => byId.get(id) ?? {
    id, title, mode: required ? "required" : "hint", status: "inconclusive",
    // Its job failed, which fails the run when the check is required: the record says so too.
    blocking: required,
    findings: [], inconclusive: [{ kind: "no-result" }], exempted: [], unmet: [], running: [],
  });
  for (const result of list)
    result.inconclusive = result.inconclusive.map((finding) => finding.problem ? finding : { ...finding, ...FRAMEWORK_GUIDANCE[finding.kind](finding) });
  const problems = context.problems.map((problem) => ({ ...problem, ...FRAMEWORK_GUIDANCE[problem.kind](problem) }));
  return {
    version: 1, repository: context.repository, target: context.target, commit: context.commit, head: context.head,
    branch: context.branch, pr: context.pr,
    // An invalid config skips every check, so it blocks like a required check would.
    blocking: list.some((result) => result.blocking) || (anyRequired
      && problems.some((problem) => context.target === "production" || problem.kind === "config-invalid")),
    problems,
    ...(context.config?.unanalyzedAdded?.length && { unanalyzedAdded: context.config.unanalyzedAdded }),
    checks: [...list, ...context.skipped.map(({ id, title, required }) => ({ id, title, mode: required ? "required" : "hint", status: "skipped" }))],
  };
}

const cell = (value) => String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const code = (value) => value ? `\`${String(value).replace(/`/g, "'")}\`` : "—";

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const flat = (value) => String(value ?? "").replace(/\r?\n/g, " ").trim();
const withPeriod = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** `items` as code, the first `shown` of them, then how many more. */
const listed = (items, shown) => [...items.slice(0, shown).map(code), ...(items.length > shown ? [`and ${items.length - shown} more`] : [])].join(", ");

/**
 * One check's results as groups that share a sentence and an action: a
 * finding whose guidance gives a `group` joins the others with its key, and
 * lists only its own `item` and location; with `merge`, others that ask for
 * the same thing merge once there are three of them.
 */
export function groupFindings(findings, { merge = true } = {}) {
  const groups = new Map();
  for (const finding of findings) {
    const key = finding.group?.key ? `group\0${finding.group.key}` : `same\0${finding.kind}\0${finding.action}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(finding);
  }
  return [...groups.values()].flatMap((list) => {
    const [first] = list;
    if (!first.group?.key && (list.length < 3 || !merge)) return list.map((finding) => ({ summary: finding.problem, action: finding.action, items: [], locations: finding.location ? [finding.location] : [], count: 1 }));
    return [{
      summary: first.group?.summary ?? `${first.problem} (and ${list.length - 1} more like it)`,
      action: first.group?.action ?? first.action,
      items: [...new Set(list.map((finding) => finding.group?.item).filter(Boolean))],
      locations: first.group?.places === false ? [] : [...new Set(list.map((finding) => finding.location).filter(Boolean))],
      count: list.length,
    }];
  });
}

/** One group as a list item: what is wrong, what it covers and where, then what to do. */
const groupLine = (group, prefix = "", all = false) => {
  const items = group.items.length ? `: ${listed(group.items, all ? Infinity : 15)}` : "";
  const where = group.locations.length ? ` (${listed(group.locations, all ? Infinity : 3)})` : "";
  return `- ${prefix}${withPeriod(`${flat(group.summary)}${items}${where}`)} ${withPeriod(flat(group.action))}`;
};

/**
 * The pull request comment: a sentence on what was found, what to do, each
 * check's findings grouped, and what the checks could not decide folded;
 * `full`, the job summary, lists every result as a table row instead.
 */
export function renderComment(record, { full = false, runUrl } = {}) {
  if (full) return renderTable(record);
  const checks = record.checks.filter((check) => check.status !== "skipped");
  const before = record.target === "production" ? "promoting" : "merging";
  // Blocking or not, by check: the record's problems are the framework's own.
  const sections = [
    ...(record.problems.length ? [{ title: "Compat", blocking: record.blocking, findings: record.problems, undecided: [] }] : []),
    ...checks.map((check) => ({ title: check.title, blocking: Boolean(check.blocking), findings: check.findings ?? [], undecided: check.inconclusive ?? [] })),
  ];
  const toFix = sections.filter((section) => section.blocking).reduce((sum, section) => sum + section.findings.length + section.undecided.length, 0);
  const notYet = sections.filter((section) => !section.blocking).reduce((sum, section) => sum + section.findings.length, 0);
  const undecided = sections.filter((section) => !section.blocking).flatMap((section) => groupFindings(section.undecided).map((group) => ({ ...group, title: section.title })));
  const undecidedCount = sections.filter((section) => !section.blocking).reduce((sum, section) => sum + section.undecided.length, 0);
  // A problem of the framework's own means no check ran: that is not a pass.
  const headline = toFix ? `${toFix} to fix before ${before}` : record.problems.length ? "not checked" : notYet || undecidedCount ? `passed, ${notYet + undecidedCount} not blocking yet` : checks.length ? "passed" : "nothing to check";
  const lines = [MARKER, `## Compatibility checks: ${headline}`, ""];
  if ((notYet || undecidedCount) && !toFix && !checks.some((check) => check.mode === "required"))
    lines.push(`> **Not blocking yet.** These checks are new, so they only report. Nothing here blocks ${before}.`, "");
  const said = [
    toFix && `${plural(toFix, "problem")} to fix before ${before}`,
    notYet && `${plural(notYet, "problem")} that ${notYet === 1 ? "doesn't" : "don't"} block yet`,
    undecidedCount && `${plural(undecidedCount, "thing")} the checks couldn't decide`,
  ].filter(Boolean);
  if (said.length) lines.push(`Found ${said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said.at(-1)}` : said[0]}.`, "");
  const steps = [
    ...sections.filter((section) => section.blocking && section.findings.length + section.undecided.length)
      .map((section) => `**Fix the ${plural(section.findings.length + section.undecided.length, `${section.title} finding`)}** before ${before}, under ${section.title} below.`),
    ...sections.filter((section) => !section.blocking && section.findings.length)
      .map((section) => `**Fix the ${plural(section.findings.length, `${section.title} finding`)}**, under ${section.title} below.`),
    ...(undecidedCount ? [`**Look at what the checks couldn't decide**, under Couldn't decide below; an undecided result blocks only a promotion once its check is required.`] : []),
  ];
  if (steps.length) lines.push("**What to do**", "", ...steps.map((step, index) => `${index + 1}. ${step}`), "");
  // Before the findings, so a long comment is never cut there.
  lines.push(...exemptionLines(record, checks));
  for (const section of sections) {
    const marked = section.undecided.map((finding) => ({ ...finding, problem: `Undecided: ${finding.problem}`, ...(finding.group && { group: { ...finding.group, summary: `Undecided: ${finding.group.summary}` } }) }));
    const shown = section.blocking ? [...section.findings, ...marked] : section.findings;
    // What blocks lists every location, and merges only findings that share a sentence.
    if (shown.length) lines.push(`### ${section.title}`, "", ...groupFindings(shown, { merge: !section.blocking }).map((group) => groupLine(group, "", section.blocking)), "");
  }
  if (undecided.length) lines.push(`<details><summary>Couldn't decide (${undecidedCount})</summary>`, "", ...undecided.map((group) => groupLine(group, `**${group.title}**: `)), "", "</details>", "");
  const passed = checks.filter((check) => check.status === "pass").map((check) => check.title);
  const skipped = record.checks.filter((check) => check.status === "skipped").map((check) => check.title);
  const footer = [
    passed.length && `Passed: ${passed.join(", ")}.`,
    skipped.length && `Skipped (nothing to check here): ${skipped.join(", ")}.`,
    `Head ${code(short(record.head))}, checked against ${record.target}.`,
    runUrl ? `The [run](${runUrl})'s summary lists every result.` : "The run's summary lists every result.",
  ].filter(Boolean);
  let body = lines.join("\n").trimEnd();
  if (body.length > LIMIT) {
    body = body.slice(0, body.lastIndexOf("\n", LIMIT));
    // Close a cut fold, so the note and the footer stay in view.
    if (body.lastIndexOf("<details>") > body.lastIndexOf("</details>")) body += "\n\n</details>";
    body += "\n\nCut off at GitHub's comment size limit; the job summary has the rest.";
  }
  return `${body}\n\n<sub>${footer.join(" ")}</sub>`;
}

/** What exemptions, newly unanalyzed repositories and confirmed-safe changes say, for either rendering. */
function exemptionLines(record, checks) {
  const lines = [];
  const exempted = checks.flatMap((check) => (check.exempted ?? []).map((finding) => ({ ...finding, title: check.title })));
  const added = exempted.filter((finding) => finding.added);
  if (added.length) lines.push("**Exemptions added in this change** — review the reasons:", "",
    ...added.map((finding) => `- ${finding.title} ${code(finding.key ?? finding.location)}: ${cell(finding.reason)}`), "");
  // Compat stops reading a listed repository in this same run, so a new entry can hide what it calls.
  if (record.unanalyzedAdded?.length) lines.push("**Listed as unanalyzed in this change** — compat no longer reads them, so what they call is undecided:", "",
    ...record.unanalyzedAdded.map((name) => `- ${code(name)}`), "");
  const kept = exempted.length - added.length;
  if (kept) lines.push(`Exempted by ${CONFIG_PATH}: ${kept} finding${kept === 1 ? "" : "s"}.`, "");
  for (const check of checks.filter((entry) => entry.existing))
    lines.push(`Not this change's: ${check.title} has ${check.existing} result${check.existing === 1 ? "" : "s"} that the commit ${record.target} runs has too.`, "");
  const confirmed = checks.flatMap((check) => (check.passed ?? []).map((entry) => `- ${check.title} ${code(entry.location)}: ${cell(entry.note)}`));
  if (confirmed.length) lines.push("Checked and safe:", "", ...confirmed, "");
  return lines;
}

/** The job summary: every result as a row, and the commits each service runs. */
function renderTable(record) {
  const blocking = [];
  const notes = [];
  const undecided = [];
  for (const problem of record.problems) (record.blocking ? blocking : notes).push(["Compat", undefined, problem]);
  const checks = record.checks.filter((check) => check.status !== "skipped");
  for (const check of checks) {
    for (const finding of check.findings ?? []) (check.blocking ? blocking : notes).push([check.title, finding.location, finding]);
    for (const finding of check.inconclusive ?? [])
      (check.blocking ? blocking : undecided).push([check.title, finding.location, { ...finding, problem: `Undecided: ${finding.problem}` }]);
  }
  const table = (rows) => ["| Check | Location | Problem | What to do |", "| --- | --- | --- | --- |",
    ...rows.map(([title, location, { problem, action }]) => `| ${cell(title)} | ${cell(code(location))} | ${cell(problem)} | ${cell(action)} |`)];
  const before = record.target === "production" ? "promoting" : "merging";
  const waiting = notes.length + undecided.length;
  const headline = blocking.length ? `${blocking.length} to fix before ${before}`
    : waiting ? `passed, ${waiting} not blocking yet` : checks.length ? "passed" : "nothing to check";
  const lines = [MARKER, `### Compatibility checks: ${headline}`, ""];
  if (blocking.length) lines.push(...table(blocking), "");
  if (notes.length) lines.push(...table(notes), "");
  if (undecided.length) lines.push(...table(undecided), "");
  lines.push(...exemptionLines(record, checks));
  const passed = checks.filter((check) => check.status === "pass").map((check) => check.title);
  const skipped = record.checks.filter((check) => check.status === "skipped").map((check) => check.title);
  const summary = [passed.length && `Passed: ${passed.join(", ")}.`, skipped.length && `Skipped (nothing to check here): ${skipped.join(", ")}.`].filter(Boolean);
  if (summary.length) lines.push(summary.join(" "), "");
  const running = new Map();
  for (const check of checks)
    for (const entry of check.running ?? []) running.set(`${entry.service} ${entry.environment}`, entry);
  if (running.size) {
    const versions = [...running.values()].map(({ service, environment, commits, confirmation }) =>
      `${service} ${environment} ${code(short(commits[0]))}${confirmation === "confirmed" ? ""
        : ` (deployment ${confirmation === "unknown" ? "unreadable" : "not confirmed"}${commits[1] ? `, also ${code(short(commits[1]))}` : ""})`}`);
    lines.push(`Running: ${versions.join("; ")}.`, "");
  }
  return `${lines.join("\n").trimEnd()}\n\nChecked ${code(short(record.head))} against ${record.target}.`;
}

/** A GitHub API writer: write(method, path, body). */
export function githubWriter(token, fetchImpl = fetch) {
  return async (method, path, body) => {
    const response = await fetchImpl(`https://api.github.com/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
    return response.json();
  };
}

/**
 * Keep one comment on the pull request: update ours in place, create it only
 * when there is something to report, and never touch another author's.
 */
/**
 * Whether a pull request with no comment yet gets one: something blocks, a
 * check found or could not decide something, or nothing was checked because
 * the config is invalid or application-manifest could not be read. A plan
 * that left no result only updates a comment already there.
 */
export const startsComment = (record) => record.blocking
  || record.problems.some((problem) => ["config-invalid", "manifest-unreadable"].includes(problem.kind))
  || record.checks.some((check) => ["fail", "inconclusive"].includes(check.status) || check.exempted?.length);

export async function publishComment({ api, write, repository, pr, body, create }) {
  let ours;
  for (let page = 1; !ours; page++) {
    const comments = (await api(`repos/${repository}/issues/${pr}/comments?per_page=100&page=${page}`)) ?? [];
    ours = comments.find((comment) => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(MARKER));
    if (comments.length < 100) break;
  }
  if (ours) {
    if (ours.body !== body) await write("PATCH", `repos/${repository}/issues/comments/${ours.id}`, { body });
    return "updated";
  }
  if (!create) return "none";
  await write("POST", `repos/${repository}/issues/${pr}/comments`, { body });
  return "created";
}

// Workflow commands: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
const escapeData = (value) => String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (value) => escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** Annotations for findings in this repository's files, shown on the pull request's diff. */
export function annotations(result, exists = existsSync) {
  const lines = [];
  for (const finding of [...result.findings, ...result.inconclusive]) {
    const [, path, line] = /^(.+?)(?::(\d+))?(?::\d+)?$/.exec(finding.location ?? "") ?? [];
    if (!path || !exists(path)) continue;
    const level = result.blocking ? "error" : "warning";
    lines.push(`::${level} file=${escapeProperty(path)}${line ? `,line=${line}` : ""},title=${escapeProperty(`Compat: ${result.title}`)}::${escapeData(`${finding.problem}. ${finding.action}.`)}`);
  }
  return lines;
}

async function output(name, value) {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// GitHub drops a step summary over 1 MiB whole.
const SUMMARY_LIMIT = 1000 * 1024;

/** The full report when it fits a job summary, else the comment's grouped one. */
export function summaryText(record) {
  const full = renderComment(record, { full: true });
  if (Buffer.byteLength(full) <= SUMMARY_LIMIT) return full;
  return `${renderComment(record)}\n\nThe full report is too large for a job summary; every finding is in the compat-result artifact.`;
}

async function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY && text) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

async function main([command, id]) {
  const env = process.env;
  const dir = env.OUT;
  const api = github(env.GH_TOKEN);
  if (command === "plan") {
    const context = await plan({
      api, git: git(), repository: env.GITHUB_REPOSITORY, target: env.TARGET, commit: env.COMMIT, head: env.HEAD_SHA || env.COMMIT,
      base: env.BASE_SHA, branch: env.BRANCH, pr: Number(env.PR_NUMBER) || undefined, app: env.APP,
    });
    await writeFile(join(dir, "context.json"), `${JSON.stringify(context, null, 2)}\n`);
    console.log(`Checks: ${context.checks.map((check) => check.id).join(", ") || "none"}; skipped: ${context.skipped.map((check) => check.id).join(", ") || "none"}`);
    for (const problem of context.problems) console.log(`::warning::${escapeData(problem.message ?? problem.kind)}`);
    await output("checks", JSON.stringify(context.checks));
    // Config boot runs only when the config check listed something to boot.
    await output("config-boots", String(context.prepared?.config?.boots?.length ?? 0));
  } else if (command === "check") {
    const check = CHECKS.find((entry) => entry.id === id);
    if (!check) throw new Error(`Unknown check ${id}`);
    const context = JSON.parse(await readFile(join(dir, "context.json"), "utf8"));
    const result = await runCheck(check, context, { api, git: git(), collect: join(dir, "collect") });
    await writeFile(join(dir, `result-${id}.json`), `${JSON.stringify(result, null, 2)}\n`);
    for (const line of annotations(result)) console.log(line);
    await summary(summaryText(collect({ ...context, problems: [], checks: context.checks.filter((entry) => entry.id === id), skipped: [] }, [result], { target: context.target })));
    console.log(`${check.title}: ${result.status}${result.blocking ? " (blocking)" : ""}`);
    if (result.blocking) process.exitCode = 1;
  } else if (command === "report") {
    const files = existsSync(dir) ? await readdir(dir) : [];
    const context = files.includes("context.json") ? JSON.parse(await readFile(join(dir, "context.json"), "utf8")) : undefined;
    const results = await Promise.all(files.filter((name) => /^result-.+\.json$/.test(name)).map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8"))));
    const record = collect(context, results, { target: env.TARGET });
    await writeFile(join(dir, "compat-result.json"), `${JSON.stringify(record, null, 2)}\n`);
    const runUrl = env.GITHUB_RUN_ID && `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    const body = renderComment(record, { runUrl });
    await summary(summaryText(record));
    await output("blocking", String(record.blocking));
    const pr = context?.pr ?? (Number(env.PR_NUMBER) || undefined);
    if (pr && env.GH_TOKEN) {
      console.log(`Comment: ${await publishComment({ api, write: githubWriter(env.GH_TOKEN), repository: env.GITHUB_REPOSITORY, pr, body, create: startsComment(record) })}`);
    }
    console.log(body);
  } else if (command === "produce") {
    const store = s3Store();
    if (!store?.writable) throw new Error("produce needs COMPAT_CACHE_BUCKET and the cache's write role");
    const { produce } = await import("./produce.mjs");
    const { commits, failed } = await produce({ api, git: git(), store });
    console.log(`Running commits: ${commits}; not cached: ${failed}`);
    if (failed) process.exitCode = 1;
  } else {
    throw new Error("Usage: compat.mjs plan | check <id> | report | produce");
  }
}

// Not a top-level await: produce.mjs and usage.mjs import this module back, and
// an import of a module still awaiting its own top-level code waits forever.
if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
