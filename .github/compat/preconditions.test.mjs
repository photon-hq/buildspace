import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { MAIN_ONLY } from "../package-consumers/consumers.mjs";
import { evaluate, parseCondition, parseFlagRequires, parseRequires, renderTable } from "./preconditions.mjs";

const run = promisify(execFile);
const SOURCE = "photon-hq/app#7";
const brief = (results) => results.map(({ status, detail }) => `${status}: ${detail}`);

/** What evaluate() needs, for services given as { environment: { service: [repository, ...running commits] } }. */
function options(environment, running, rest = {}) {
  const deployments = { production: {}, staging: {} };
  for (const [at, services] of Object.entries(running))
    for (const [service, [repository, ref]] of Object.entries(services)) deployments[at][service] = { repository, ref };
  const { unknown = [], ...given } = rest;
  return {
    environment, source: SOURCE, ...given,
    ctx: { repository: "photon-hq/app", deployments, runningCommits: async (at, service) =>
      ({ commits: running[at][service].slice(1), ...(unknown.includes(service) && { previousUnknown: true }) }) },
  };
}

test("each form is read from its own line", () => {
  const body = [
    "Requires: photon-hq/svc#320",
    "- Requires: `@photon-hq/some-contract>=7.1.0`",
    "* Requires[prod]: flag some-flag on\r",
    "Requires: applied photon-hq/infra#12",
    "Requires: confirm @some-login “both routes answer”",
    "This Requires: nothing",
    "Required: photon-hq/svc#1",
  ].join("\n");
  const both = ["staging", "production"];
  assert.deepEqual(parseRequires(body), [
    { environments: both, form: "pull-request", text: "photon-hq/svc#320", repository: "photon-hq/svc", number: "320" },
    { environments: both, form: "package", text: "@photon-hq/some-contract>=7.1.0", name: "@photon-hq/some-contract", minimum: "7.1.0" },
    { environments: ["production"], form: "flag", text: "flag some-flag on", flag: "some-flag" },
    { environments: both, form: "applied", text: "applied photon-hq/infra#12", repository: "photon-hq/infra", number: "12" },
    { environments: both, form: "confirm", text: "confirm @some-login “both routes answer”", login: "some-login", what: "both routes answer" },
  ]);
  assert.deepEqual(parseRequires(null), []);
});

test("code blocks and comments state nothing, and inline code hides nothing", () => {
  const body = [
    "```", "Requires: photon-hq/svc#1", "```",
    "~~~md", "Requires: photon-hq/svc#2", "```", "~~~",
    "<!-- Requires: photon-hq/svc#3", "Requires: photon-hq/svc#4 -->",
    "The marker `<!--` opens a comment.",
    "Requires: photon-hq/svc#5",
    "```", "Requires: photon-hq/svc#6",
  ].join("\n");
  assert.deepEqual(parseRequires(body).map(({ text }) => text), ["photon-hq/svc#5"]);
});

test("a line that does not parse is reported with the form it was meant to be", () => {
  const written = (text) => { const { form, detail } = parseCondition(text); return `${form}: ${detail}`; };
  const pr = "invalid: Write it as `photon-hq/repo#123`";
  for (const text of ["https://github.com/photon-hq/svc/pull/320", "svc#320", "photon-hq/svc#320 first", "other/svc#320", "photon-hq/svc#0", ""]) assert.equal(written(text), pr);
  for (const text of ["@photon-hq/x@1.2.3", "@photon-hq/x>=1.2", "@photon-hq/x>=v1.2.3", "@other/x>=1.2.3"]) assert.equal(written(text), "invalid: Write it as `@photon-hq/name>=1.2.3`");
  for (const text of ["flag some-flag", "flag svc/some-flag on"]) assert.equal(written(text), "invalid: Write it as `flag my-flag-key on`");
  assert.equal(written("applied infra#12"), "invalid: Write it as `applied photon-hq/repo#123`");
  for (const text of ["confirm @a", 'confirm @a " "', "confirm a \"x\""]) assert.equal(written(text), 'invalid: Write it as `confirm @login "what to confirm"`');
  for (const line of ["Requires[staging]: photon-hq/svc#1", "Requires[prod] photon-hq/svc#1", "Requires[prod: photon-hq/svc#1"])
    assert.deepEqual(parseRequires(line), [{ environments: ["staging", "production"], form: "invalid", text: line, detail: "Write `Requires:`, or `Requires[prod]:` for production only" }]);
});

test("a flag's list takes the same forms, except a confirmation", () => {
  assert.deepEqual(parseFlagRequires(["photon-hq/svc#1", 'confirm @a "x"']).map(({ form }) => form), ["pull-request", "invalid"]);
});

/**
 * photon-hq/svc with pull request 1 (one commit) and pull request 2, stacked on it, both squashed
 * onto main, and an API that answers from the repository itself.
 */
async function service(t) {
  const dir = await mkdtemp(join(tmpdir(), "preconditions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args) => (await run("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args])).stdout.trim();
  const commit = async (message) => {
    await git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  await git("init", "-q", "-b", "main");
  const base = await commit("base");
  await git("checkout", "-q", "-b", "two");
  const one = await commit("one");
  const two = await commit("two");
  const more = await commit("two, continued");
  await git("checkout", "-q", "main");
  const merged = { 1: await commit("One (#1)"), 2: await commit("Two (#2)") };
  const pulls = {
    1: { number: 1, state: "closed", merged_at: "2026-01-01", merge_commit_sha: merged[1], commits: 1 },
    2: { number: 2, state: "closed", merged_at: "2026-01-02", merge_commit_sha: merged[2], commits: 3 },
    3: { number: 3, state: "open", merged_at: null, body: `Requires: ${SOURCE}` },
    4: { number: 4, state: "closed", merged_at: null },
  };
  const own = { 1: [one], 2: [one, two, more] };
  const api = async (path) => {
    const [, pull, commits] = /^repos\/photon-hq\/svc\/pulls\/(\d+)(\/commits)?/.exec(path) ?? [];
    if (commits) return own[pull].map((sha) => ({ sha, parents: [{}] }));
    if (pull) return pulls[pull];
    const [, listed] = /\/commits\/(\w+)\/pulls$/.exec(path) ?? [];
    if (listed) return Object.values(pulls).filter(({ number }) => own[number]?.includes(listed));
    const [, from, to, page] = /\/compare\/(\w+)\.\.\.(\w+)\?per_page=100&page=(\d+)$/.exec(path);
    const found = (await git("log", "--reverse", "--format=%H%n%B%x00", `${from}..${to}`)).split("\0").map((entry) => entry.trim()).filter(Boolean);
    const behind = await git("rev-list", "--count", `${to}..${from}`) !== "0";
    return {
      status: behind ? (found.length ? "diverged" : "behind") : found.length ? "ahead" : "identical", total_commits: found.length,
      commits: found.slice((page - 1) * 100, page * 100).map((entry) => ({ sha: entry.slice(0, 40), commit: { message: entry.slice(41) } })),
    };
  };
  const hotfix = async (...messages) => {
    await git("checkout", "-q", "--detach", base);
    let sha;
    for (const message of messages) sha = await commit(message);
    await git("checkout", "-q", "main");
    return sha;
  };
  const check = async (body, commits, rest = {}) => brief(await evaluate(parseRequires(body), options("production",
    { production: { svc: ["photon-hq/svc", ...[commits].flat()], ...rest.also } }, { api, unknown: rest.unknown })));
  return { git, commit, api, base, one, two, more, merged, hotfix, check };
}
const picked = (sha) => `(cherry picked from commit ${sha})`;
const s = (sha) => `\`${sha.slice(0, 7)}\``;

test("a pull request is met when every commit that may run contains it", async (t) => {
  const f = await service(t);
  const requires = "Requires: photon-hq/svc#1";
  assert.deepEqual(await f.check(requires, f.merged[1]), [`met: svc runs ${s(f.merged[1])}`]);
  assert.deepEqual(await f.check(requires, f.merged[2]), [`met: svc runs ${s(f.merged[2])}`]);
  assert.deepEqual(await f.check(requires, f.base), [`unmet: svc runs ${s(f.base)} without it. Release it to production first`]);
  // A rollout not confirmed yet may still run the commit before it, or one nobody can name.
  assert.deepEqual(await f.check(requires, [f.merged[1], f.base]), [`unmet: svc runs ${s(f.base)} without it. Release it to production first`]);
  assert.deepEqual(await f.check(requires, f.merged[1], { unknown: ["svc"] }), ["unknown: svc may still run an earlier commit that cannot be read"]);
  // Every service of the repository, not only one.
  assert.deepEqual(await f.check(requires, f.merged[1], { also: { "svc-worker": ["photon-hq/svc", f.base] } }), [`unmet: svc-worker runs ${s(f.base)} without it. Release it to production first`]);
  assert.deepEqual(await f.check(requires, f.merged[1], { also: { "svc-worker": ["photon-hq/svc", "f".repeat(40)] } }).then(([line]) => line.split(":")[0]), "unknown");
});

test("two pull requests of one promotion do not meet each other's conditions", async (t) => {
  const f = await service(t);
  // Both are on main; production still runs the commit before them.
  assert.deepEqual((await f.check("Requires: photon-hq/svc#1\nRequires: photon-hq/svc#2", f.base)).map((line) => line.split(":")[0]), ["unmet", "unmet"]);
});

test("a hotfix has what its cherry-pick records name", async (t) => {
  const f = await service(t);
  const status = async (number, ...messages) => (await f.check(`Requires: photon-hq/svc#${number}`, await f.hotfix(...messages)))[0].split(" ").slice(0, 1)[0];
  assert.equal(await status(1, `fix\n\n${picked(f.merged[1])}`), "met:");
  assert.equal(await status(2, `fix\n\n${picked(f.merged[1])}`), "unmet:");
  // The branch's own commits, one of which came from the pull request it was stacked on.
  assert.equal(await status(2, `fix\n\n${picked(f.one)}\n${picked(f.two)}\n${picked(f.more)}`), "met:");
  assert.equal(await status(2, `one\n\n${picked(f.merged[1])}`, `two\n\n${picked(f.two)}\n\n${picked(f.more)}`), "met:");
  // Part of a pull request is not the pull request.
  const part = await f.hotfix(`two\n\n${picked(f.two)}`);
  assert.deepEqual(await f.check("Requires: photon-hq/svc#2", part), [`unknown: svc runs ${s(part)}: only some of its commits are recorded as cherry-picked`]);
  // A copy without a record proves nothing.
  assert.equal(await status(1, "One, copied by hand"), "unmet:");
});

test("a revert takes a pull request out, and reverting the revert puts it back", async (t) => {
  const f = await service(t);
  const requires = "Requires: photon-hq/svc#1";
  const reverted = await f.commit(`Revert "One (#1)" (#8)\n\nThis reverts commit ${f.merged[1].slice(0, 10)} (#1).`);
  // More commits than one page of the comparison holds.
  for (let i = 0; i < 100; i++) await f.git("commit", "-q", "--allow-empty", "-m", `c${i}`);
  const head = await f.commit("later");
  assert.deepEqual(await f.check(requires, head), [`unmet: svc runs ${s(head)} where ${s(reverted)} reverted it. Release it to production first`]);
  assert.match((await f.check("Requires: photon-hq/svc#2", head))[0], /^met/);
  assert.match((await f.check(requires, await f.commit("Reapply (#9)\n\nReverts photon-hq/svc#8")))[0], /^met/);
  const undone = await f.hotfix(`fix\n\n${picked(f.merged[1])}`, "Undo the fix\n\nReverts #1");
  assert.match((await f.check(requires, undone))[0], /^unmet: .* reverted it/);
  const again = await f.hotfix(`fix\n\n${picked(f.merged[1])}`, "Undo the fix\n\nReverts #1", `fix\n\n${picked(f.merged[1])}`);
  assert.match((await f.check(requires, again))[0], /^met/);
});

test("a pull request that cannot be running says why", async (t) => {
  const f = await service(t);
  const check = (body) => f.check(body, f.merged[2]);
  assert.deepEqual(await check("Requires: photon-hq/svc#3"), ["unmet: Not merged yet; it requires this pull request too, so split one of them"]);
  assert.deepEqual(await check("Requires: photon-hq/svc#4"), ["unmet: Closed without merging"]);
  assert.deepEqual(await check("Requires: photon-hq/svc#5"), ["unknown: It does not exist, or the Compat App cannot read it"]);
  assert.deepEqual(await check(`Requires: ${SOURCE}`), ["invalid: A pull request cannot require itself"]);
  assert.deepEqual(await check("Requires: photon-hq/library#1"), ["invalid: No service runs from photon-hq/library. For a package, write `@photon-hq/name>=1.2.3`"]);
  assert.deepEqual(await check(`Requires: photon-hq/${MAIN_ONLY[0]}#1`), [`unknown: Which commit of photon-hq/${MAIN_ONLY[0]} runs is not recorded`]);
  const forbidden = options("production", { production: { svc: ["photon-hq/svc", f.base] } }, { api: async () => { throw new Error("HTTP 403"); } });
  assert.deepEqual(brief(await evaluate(parseRequires("Requires: photon-hq/svc#1"), forbidden)), ["unknown: Cannot be read: HTTP 403"]);
  const productionOnly = options("staging", { production: { svc: ["photon-hq/svc", f.base] } }, { api: f.api });
  assert.deepEqual(brief(await evaluate(parseRequires("Requires: photon-hq/svc#1"), productionOnly)), ["unmet: staging runs no service from photon-hq/svc; write `Requires[prod]:` if only production does"]);
});

const lockfile = (direct, transitive) => ({ "package.json": "{}", "pnpm-lock.yaml": JSON.stringify({
  lockfileVersion: "9.0",
  importers: { ".": { dependencies: { ...(direct && { "@photon-hq/contract": { specifier: direct, version: direct } }), adapter: { specifier: "1.0.0", version: "1.0.0" } } } },
  snapshots: { "adapter@1.0.0": transitive ? { dependencies: { "@photon-hq/contract": transitive } } : {}, ...(direct && { [`@photon-hq/contract@${direct}`]: {} }), ...(transitive && { [`@photon-hq/contract@${transitive}`]: {} }) },
}) });

test("a package is met when every service that uses it has the version", async () => {
  // Each repository's commits, by index; the last one is its main.
  const repositories = {
    api: [lockfile("7.0.1"), lockfile("7.1.0")],
    worker: [lockfile(undefined, "7.0.1"), lockfile(undefined, "7.2.0")],
    beta: [lockfile("7.1.0-staging.1")],
    tool: [lockfile()],
    bare: [{ "package.json": "{}" }],
    app: [lockfile("6.0.0")],
    ...Object.fromEntries(MAIN_ONLY.map((name) => [name, [lockfile()]])),
  };
  // As gitRepositories(...) answers: a blob's id is its text here.
  const open = async (repository) => {
    const commits = repositories[repository.replace("photon-hq/", "")];
    if (!commits) throw new Error("fatal: repository not found");
    return { head: String(commits.length - 1), failed: new Map(), files: async (sha) => new Map(Object.entries(commits[sha])), load: async () => {}, read: async (text) => text };
  };
  const at = (name, ...index) => [`photon-hq/${name}`, ...index.map(String)];
  const check = async (running, { version = "7.1.0", name = "contract", ...rest } = {}) =>
    brief(await evaluate(parseRequires(`Requires: @photon-hq/${name}>=${version}`), options("production", running, { open, ...rest })));

  // The repository's own service uses an older one: its upgrade is this change.
  const upgraded = { api: at("api", 1), worker: at("worker", 1), tool: at("tool", 0), app: at("app", 0) };
  assert.deepEqual(await check({ production: upgraded, staging: { api: at("api", 0) } }), ["met: api runs 7.1.0; worker runs 7.2.0"]);
  assert.deepEqual(await check({ production: { ...upgraded, worker: at("worker", 0) } }), ["unmet: worker runs 7.0.1"]);
  assert.deepEqual(await check({ production: { ...upgraded, api: at("api", 1, 0) } }), ["unmet: api runs 7.0.1"]);
  assert.deepEqual(await check({ production: { beta: at("beta", 0) } }), ["unmet: beta runs 7.1.0-staging.1"]);
  // What cannot be read may use it.
  assert.deepEqual(await check({ production: { ...upgraded, bare: at("bare", 0), gone: at("gone", 0) } }), ["unknown: The lockfiles of bare, gone cannot be read"]);
  assert.deepEqual(await check({ production: upgraded }, { unknown: ["tool"] }), ["unknown: tool may still run an earlier commit that cannot be read"]);
  // No user where it matters, one elsewhere; and none anywhere.
  assert.deepEqual(await check({ production: { tool: at("tool", 0) }, staging: { api: at("api", 0) } }), ["met: No service in production uses it"]);
  assert.deepEqual(await check({ production: upgraded }, { name: "contarct" }), ["unknown: No running service uses it; check the name"]);
  // One deployed without a record of its commit.
  repositories[MAIN_ONLY[0]] = [lockfile("7.1.0")];
  assert.deepEqual(await check({ production: upgraded }), [`unknown: ${MAIN_ONLY[0]} uses it, and which commit it runs is not recorded`]);
});

test("the table shows what counts in the environment, and notifies nobody", async () => {
  const conditions = parseRequires([
    "Requires: flag some-flag on", "Requires: applied photon-hq/infra#12", 'Requires: confirm @a "x | y"', "Requires[prod]: photon-hq/library#1", "Requires: nonsense",
  ].join("\n"));
  const results = await evaluate(conditions, options("staging", {}));
  assert.equal(renderTable(results, "staging"), [
    "**Preconditions: 3 unknown, 1 invalid**",
    "",
    "| Condition (staging) | Status |",
    "| --- | --- |",
    "| `flag some-flag on` | ? Whether a flag is on cannot be checked yet |",
    "| `applied photon-hq/infra#12` | ? Whether infrastructure is applied cannot be checked yet |",
    '| `confirm @a "x \\| y"` | ? Confirmations cannot be checked yet |',
    "| `nonsense` | ✗ Write it as `photon-hq/repo#123` |",
  ].join("\n"));
  assert.match(renderTable([{ text: "photon-hq/svc#1", status: "met", detail: "svc runs `abc`" }], "production"), /^\*\*Preconditions: all met\*\*/);
  assert.equal(renderTable([], "staging"), "");
});
