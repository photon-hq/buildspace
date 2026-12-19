import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { CHECKS } from "./checks/index.mjs";
import { callAllowlist } from "./checks/call-allowlist.mjs";
import runningCommit from "./checks/running-commit.mjs";
import {
  annotations, checkContext, collect, groupFindings, isBlocking, MARKER, plan, publishComment, renderComment, runCheck, startsComment, summaryText,
} from "./compat.mjs";
import { readDeployments } from "../package-consumers/consumers.mjs";
import { exempts, parseConfig } from "./config.mjs";
import { deploymentsIn } from "./manifest.mjs";
import { ARGO, confirmed, deployedDigestsMatch, HISTORY, runningCommits } from "./running.mjs";

const MANIFEST = "repos/photon-hq/application-manifest";
const REPO = "photon-hq/svc";
const digest = (n) => String(n).repeat(64).slice(0, 64);
const ref = (repository, sha, digits) => JSON.stringify({ deployment: { repoURL: `https://github.com/${repository}`, ref: sha, images: [`ecr/x@sha256:${digest(digits)}`] } });

/** An api(path) that answers from a table; a function value is called, an Error thrown. */
function fakeApi(table) {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    const value = table[path];
    if (value instanceof Error) throw value;
    return typeof value === "function" ? value() : value;
  };
  api.calls = calls;
  return api;
}

/**
 * A repository with main (A, B), a hotfix H off A that main lacks, and a
 * change P on B. Production runs H, staging runs B (not yet confirmed, A before it).
 */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "compat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = promisify(execFile);
  const git = async (...args) => (await run("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args])).stdout;
  const commit = async (message) => {
    await git("commit", "-q", "--allow-empty", "-m", message);
    return (await git("rev-parse", "HEAD")).trim();
  };
  await git("init", "-q", "-b", "main");
  await writeFile(join(dir, "app.ts"), "export {};\n");
  await git("add", ".");
  const A = await commit("A");
  const B = await commit("B");
  await git("checkout", "-q", "-b", "hotfix", A);
  const H = await commit("H");
  await git("checkout", "-q", "main");
  await git("checkout", "-q", "-b", "change");
  const P = await commit("P");
  const table = {
    [`${MANIFEST}/contents/clusters/photon-production-usw2?ref=main`]: [{ type: "dir", name: "svc" }, { type: "dir", name: "other" }, { type: "file", name: "x" }],
    [`${MANIFEST}/contents/clusters/photon-staging-usw2?ref=main`]: [{ type: "dir", name: "svc" }],
    [`${MANIFEST}/contents/clusters/photon-production-usw2/svc/deployment-ref.yaml?ref=main`]: ref(REPO, H, 1),
    [`${MANIFEST}/contents/clusters/photon-production-usw2/other/deployment-ref.yaml?ref=main`]: ref("photon-hq/other", "f".repeat(40), 9),
    [`${MANIFEST}/contents/clusters/photon-staging-usw2/svc/deployment-ref.yaml?ref=main`]: ref(REPO, B, 2),
    // Production: ArgoCD confirmed H with its image.
    [`repos/${REPO}/deployments?sha=${H}&environment=production-usw2%2Fsvc&per_page=100`]: [{ id: 1, creator: { login: ARGO } }],
    [`repos/${REPO}/deployments/1/statuses?per_page=100`]: [{ creator: { login: ARGO }, state: "success", description: `Deployed ecr/x@sha256:${digest(1)}` }],
    // Staging: B is rolling out; A ran before it.
    [`repos/${REPO}/deployments?sha=${B}&environment=staging%2Fsvc&per_page=100`]: [],
    [`${MANIFEST}/commits?sha=main&path=clusters%2Fphoton-staging-usw2%2Fsvc%2Fdeployment-ref.yaml&per_page=${HISTORY}`]: [{ sha: "m2" }, { sha: "m1" }],
    [`${MANIFEST}/contents/clusters/photon-staging-usw2/svc/deployment-ref.yaml?ref=m1`]: ref(REPO, A, 3),
  };
  return { dir, git, table, A, B, H, P };
}

// What a table declares as deployed; the plan itself reads a checkout of application-manifest.
const declared = (table) => () => readDeployments(fakeApi(table));

// The framework's tests run the sample check alone; each check tests itself.
const planFor = (f, overrides = {}) => plan({
  api: fakeApi(f.table), git: f.git, repository: REPO, target: "staging", commit: f.P, head: f.P,
  base: f.B, branch: "main", pr: 7, checks: [runningCommit], deployments: declared(f.table), ...overrides,
});

test("plan awaits an applies that has to read something, and tells it the repository", async (t) => {
  const f = await fixture(t);
  const asked = [];
  const reading = (id, answer) => ({ id, title: id, mode: "hint", guidance: {}, evaluate: async () => ({}),
    applies: async (repo) => { asked.push(repo.repository); return answer; } });
  const context = await planFor(f, { checks: [runningCommit, reading("reads-yes", true), reading("reads-no", false)] });
  assert.deepEqual(context.checks.map((entry) => entry.id), ["running-commit", "reads-yes"]);
  assert.deepEqual(context.skipped.map((entry) => entry.id), ["reads-no"]);
  assert.deepEqual(asked, [REPO, REPO]);
});

test("Argo's status confirms a deployment only when every listed digest belongs to it", () => {
  assert.equal(deployedDigestsMatch(`Deployed ecr/x@sha256:${digest(1)}`, [digest(1)]), true);
  assert.equal(deployedDigestsMatch(`Deployed ${digest(1).slice(0, 12)}, ${digest(2).slice(0, 12)}`, [digest(1)]), false);
  assert.equal(deployedDigestsMatch("Deployed", [digest(1)]), false);
  assert.equal(deployedDigestsMatch(undefined, [digest(1)]), false);
});

test("production's receipts are Oregon ArgoCD's production-usw2/<service>; staging's stay staging/<service>", async () => {
  const asked = [];
  const api = async (path) => {
    asked.push(path);
    return path.includes("/statuses") ? [{ creator: { login: ARGO }, state: "success", description: `Deployed ecr/x@sha256:${digest(1)}` }] : [{ id: 1, creator: { login: ARGO } }];
  };
  const deployment = { repository: REPO, ref: "a".repeat(40), digests: [digest(1)] };
  assert.equal(await confirmed(api, "production", "svc", deployment), true);
  assert.equal(await confirmed(api, "staging", "svc", deployment), true);
  assert.deepEqual(asked.filter((path) => path.includes("environment=")).map((path) => new URLSearchParams(path.split("?")[1]).get("environment")),
    ["production-usw2/svc", "staging/svc"]);
});

test("a confirmed deployment runs its commit; until then the previous one counts too", async (t) => {
  const f = await fixture(t);
  const api = fakeApi(f.table);
  assert.deepEqual(await runningCommits(api, "production", "svc", { repository: REPO, ref: f.H, digests: [digest(1)] }),
    { commits: [f.H], confirmation: "confirmed" });
  assert.deepEqual(await runningCommits(api, "staging", "svc", { repository: REPO, ref: f.B, digests: [digest(2)] }),
    { commits: [f.B, f.A], confirmation: "unconfirmed" });
  // A success that lists another image is not this deployment.
  assert.deepEqual(await runningCommits(api, "production", "svc", { repository: REPO, ref: f.H, digests: [digest(5)] }),
    { commits: [f.H], confirmation: "unconfirmed" });
  const unreadable = fakeApi({ ...f.table, [`repos/${REPO}/deployments?sha=${f.H}&environment=production-usw2%2Fsvc&per_page=100`]: new Error("HTTP 403") });
  assert.equal((await runningCommits(unreadable, "production", "svc", { repository: REPO, ref: f.H, digests: [digest(1)] })).confirmation, "unknown");
  // Unreadable history: the declared commit is still checked.
  const noHistory = fakeApi({ ...f.table, [`${MANIFEST}/commits?sha=main&path=clusters%2Fphoton-staging-usw2%2Fsvc%2Fdeployment-ref.yaml&per_page=${HISTORY}`]: new Error("HTTP 502") });
  assert.deepEqual(await runningCommits(noHistory, "staging", "svc", { repository: REPO, ref: f.B, digests: [digest(2)] }),
    { commits: [f.B], confirmation: "unknown", previousUnknown: true });
});

test("an unreadable history during a rollout is undecided, and blocks a promotion when required", async (t) => {
  const f = await fixture(t);
  // Production declares B; ArgoCD has not confirmed it, and the history fails.
  const table = { ...f.table, [`${MANIFEST}/contents/clusters/photon-production-usw2/svc/deployment-ref.yaml?ref=main`]: ref(REPO, f.B, 1) };
  table[`repos/${REPO}/deployments?sha=${f.B}&environment=production-usw2%2Fsvc&per_page=100`] = [];
  table[`${MANIFEST}/commits?sha=main&path=clusters%2Fphoton-production-usw2%2Fsvc%2Fdeployment-ref.yaml&per_page=${HISTORY}`] = new Error("HTTP 502");
  const context = await plan({ api: fakeApi(table), git: f.git, repository: REPO, target: "production", commit: f.B, branch: "main", deployments: declared(table) });
  const result = await runCheck({ ...runningCommit, mode: "required" }, context, { api: fakeApi(table), git: f.git });
  assert.deepEqual([result.status, result.blocking], ["inconclusive", true]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.environment, finding.sha]), [["history-unavailable", "production", f.B]]);
  assert.match(result.inconclusive[0].problem, /history in application-manifest could not be read/);
  // An exemption waives a known failure, never data that could not be read.
  const blanket = { ...context.config, exemptions: [{ check: "running-commit", reason: "Known" }] };
  const exempted = await runCheck({ ...runningCommit, mode: "required" }, { ...context, config: blanket }, { api: fakeApi(table), git: f.git });
  assert.deepEqual([exempted.status, exempted.blocking, exempted.exempted], ["inconclusive", true, []]);
});

test("until a deployment is confirmed, every commit declared since the last confirmed one counts", async () => {
  const [X1, X2, X3, X0] = ["1", "2", "3", "0"].map((n) => n.repeat(40));
  const path = "clusters/photon-production-usw2/svc/deployment-ref.yaml";
  const history = `${MANIFEST}/commits?sha=main&path=${encodeURIComponent(path)}&per_page=${HISTORY}`;
  // X1 was confirmed, then X2 and X3 were declared and neither confirmed.
  const table = {
    [history]: [{ sha: "m3" }, { sha: "m2" }, { sha: "m1" }, { sha: "m0" }],
    [`${MANIFEST}/contents/${path}?ref=m2`]: ref(REPO, X2, 2),
    [`${MANIFEST}/contents/${path}?ref=m1`]: ref(REPO, X1, 1),
    [`${MANIFEST}/contents/${path}?ref=m0`]: ref(REPO, X0, 4),
    [`repos/${REPO}/deployments?sha=${X1}&environment=production-usw2%2Fsvc&per_page=100`]: [{ id: 1, creator: { login: ARGO } }],
    [`repos/${REPO}/deployments/1/statuses?per_page=100`]: [{ creator: { login: ARGO }, state: "success", description: `Deployed ecr/x@sha256:${digest(1)}` }],
  };
  const api = fakeApi(table);
  assert.deepEqual(await runningCommits(api, "production", "svc", { repository: REPO, ref: X3, digests: [digest(3)] }),
    { commits: [X3, X2, X1], confirmation: "unconfirmed" });
  assert.ok(!api.calls.some((call) => call.endsWith("ref=m0")), "stops at the confirmed deployment");
  // No confirmed deployment in the last HISTORY changes: an older commit may still run.
  const long = { ...table, [history]: Array.from({ length: HISTORY }, () => ({ sha: "m2" })) };
  assert.deepEqual(await runningCommits(fakeApi(long), "production", "svc", { repository: REPO, ref: X3, digests: [digest(3)] }),
    { commits: [X3, X2], confirmation: "unknown", previousUnknown: true });
  // An earlier deployment from another repository is not ours to read.
  const moved = { ...table, [`${MANIFEST}/contents/${path}?ref=m2`]: ref("photon-hq/old", X2, 2) };
  assert.deepEqual(await runningCommits(fakeApi(moved), "production", "svc", { repository: REPO, ref: X3, digests: [digest(3)] }),
    { commits: [X3], confirmation: "unknown", previousUnknown: true });
});

test("the config is optional, and a wrong field is named", () => {
  const known = { apps: ["svc"], checks: ["running-commit"] };
  assert.deepEqual(parseConfig("", known), { version: 1, apps: {}, wrappers: [], fakes: {}, exemptions: [], unanalyzed: [] });
  const config = parseConfig(`
version: 1
apps:
  svc:
    workloads: { svc-api: { role: api }, svc-worker: { role: worker } }
    roles: { worker: { paths: ["src/worker/**"] } }
wrappers: ["@photon-hq/svc-plugin"]
exemptions:
  - { check: running-commit, key: "production/svc@abc", reason: "Rolled back by hand", expires: "2027-01-31" }
`, known);
  assert.equal(config.apps.svc.workloads["svc-worker"].role, "worker");
  assert.equal(config.exemptions[0].expires, "2027-01-31");
  assert.deepEqual(parseConfig("version: 1\nunanalyzed: [example-org/go-service]", known).unanalyzed, ["example-org/go-service"]);
  for (const [text, message] of [
    ["version: 2", /version must be 1/],
    ["version: 1\napps: { ghost: {} }", /apps\.ghost is not an app this repository deploys \(svc\)/],
    ["version: 1\nexemptions: [{ check: running-commit }]", /exemptions\[0\]\.reason is required/],
    ["version: 1\nexemptions: [{ check: nope, reason: x }]", /exemptions\[0\]\.check must be one of running-commit/],
    ["version: 1\nexemptions: [{ check: running-commit, reason: x, expires: soon }]", /expires must be a date/],
    ["version: 1\napps: { svc: { roles: { worker: { paths: src } } } }", /roles\.worker\.paths must be a list/],
    ["version: 1\nextra: true", /extra is not a known field/],
    ["version: 1\nunanalyzed: [go-service]", /unanalyzed must be a list of owner\/name repositories/],
    ["version: 1\napps: { svc: { workloads: [] } }", /apps\.svc\.workloads must be a mapping/],
    ["version: 1\napps: { svc: { workloads: { svc-api: { role: api, port: 1 } } } }", /workloads\.svc-api must be a mapping with an optional role/],
    ["version: 1\nexemptions: [{ check: running-commit, reason: x, expires: 2027-02-31 }]", /expires must be a date/],
    ["version: 1\n  bad: [", /not valid YAML/],
  ]) assert.throws(() => parseConfig(text, known), message);
});

test("an exemption narrows by key, app and location glob", () => {
  const finding = { key: "k", app: "svc", location: "src/a/b.ts:12" };
  assert.equal(exempts({ check: "c", reason: "r" }, "c", finding), true);
  assert.equal(exempts({ check: "c", reason: "r" }, "d", finding), false);
  assert.equal(exempts({ check: "c", key: "other", reason: "r" }, "c", finding), false);
  assert.equal(exempts({ check: "c", app: "svc", location: "src/**", reason: "r" }, "c", finding), true);
  assert.equal(exempts({ check: "c", location: "test/**", reason: "r" }, "c", finding), false);
});

test("the plan finds the repository's apps and the checks that apply", async (t) => {
  const f = await fixture(t);
  const context = await planFor(f);
  assert.deepEqual(context.apps, ["svc"]);
  assert.deepEqual(context.checks, [{ id: "running-commit", title: "Running commit", required: false }]);
  assert.deepEqual(context.problems, []);
  assert.equal(context.deployments.production.other.repository, "photon-hq/other");
  // A repository no service deploys from skips the check.
  const library = await planFor(f, { repository: "photon-hq/library" });
  assert.deepEqual([library.checks, library.skipped.map((check) => check.id)], [[], ["running-commit"]]);
  // An application-manifest pull request checks the call allowlist the other way.
  const manifest = await planFor(f, { repository: "photon-hq/application-manifest", checks: [runningCommit, callAllowlist()] });
  assert.deepEqual([manifest.manifest, manifest.checks.map((check) => check.id)], [{ base: f.B, head: f.P }, ["call-allowlist"]]);
  // release-preflight checks one app, and says so when the target does not run it from this repository.
  assert.deepEqual((await planFor(f, { app: "svc", target: "production" })).apps, ["svc"]);
  for (const [app, owner, message] of [["ghost", undefined, /production runs no service named ghost/], ["other", "photon-hq/other", /other runs in production from photon-hq\/other/]]) {
    const context = await planFor(f, { app, target: "production" });
    assert.deepEqual([context.apps, context.checks, context.problems], [[], [], [{ kind: "app-unknown", app, environment: "production", owner }]]);
    const record = collect(context, [], { target: "production" });
    assert.match(record.problems[0].problem, message);
    assert.match(renderComment(record), /Check the app the release preflight passes/);
    // Blocks once a check is required, like any problem on a promotion.
    assert.equal(collect(context, [], { target: "production", checks: [{ mode: "required" }] }).blocking, true);
  }
});

test("what is deployed is read from a checkout of application-manifest, the same answer as a request per service", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "manifest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sha = (n) => String(n).repeat(40);
  const files = {
    "clusters/photon-production-usw2/svc/deployment-ref.yaml": ref(REPO, sha(1), 1),
    "clusters/photon-staging-usw2/svc/deployment-ref.yaml": ref(REPO, sha(2), 2),
    "clusters/photon-staging-usw2/other/deployment-ref.yaml": ref("photon-hq/other", sha(3), 3),
    // A placeholder, a directory with no deployment and a file beside the services are not deployments.
    "clusters/photon-staging-usw2/soon/deployment-ref.yaml": "deployment: {}\n",
    "clusters/photon-staging-usw2/shared/kustomization.yaml": "resources: []\n",
    "clusters/photon-staging-usw2/README.md": "x\n",
  };
  const table = {};
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
    const [root, name] = [path.split("/").slice(0, 2).join("/"), path.split("/")[2]];
    (table[`${MANIFEST}/contents/${root}?ref=main`] ??= []).push({ type: path.split("/").length > 3 ? "dir" : "file", name });
    if (path.endsWith("deployment-ref.yaml")) table[`${MANIFEST}/contents/${path}?ref=main`] = text;
  }
  const found = await deploymentsIn(dir);
  assert.deepEqual(found, await readDeployments(fakeApi(table)));
  assert.deepEqual([Object.keys(found.production), Object.keys(found.staging)], [["svc"], ["other", "svc"]]);
  assert.deepEqual(found.staging.svc, { repository: REPO, ref: sha(2), digests: [digest(2)] });
  // An environment that is not there is an error, never "nothing is deployed".
  await rm(join(dir, "clusters/photon-production-usw2"), { recursive: true });
  await assert.rejects(deploymentsIn(dir), /ENOENT/);
});

test("the plan turns an unreadable manifest or a wrong config into a problem, never a throw", async (t) => {
  const f = await fixture(t);
  // A failed fetch names its cause on stderr.
  const failed = Object.assign(new Error("Command failed: git fetch"), { stderr: "fatal: unable to access the repository\nmore\n" });
  const unreadable = await plan({ api: fakeApi({}), git: f.git, repository: REPO, target: "staging", commit: f.P, deployments: async () => { throw failed; } });
  assert.deepEqual(unreadable.problems, [{ kind: "manifest-unreadable", message: "fatal: unable to access the repository" }]);
  assert.deepEqual(unreadable.checks, []);
  await f.git("checkout", "-q", f.P);
  await mkdir(join(f.dir, ".github"), { recursive: true });
  await writeFile(join(f.dir, ".github/compat.yaml"), "version: 3\n");
  await f.git("add", ".github/compat.yaml");
  await f.git("commit", "-qm", "bad config");
  const bad = (await f.git("rev-parse", "HEAD")).trim();
  const invalid = await planFor(f, { commit: bad });
  assert.deepEqual([invalid.problems[0].kind, invalid.checks], ["config-invalid", []]);
});

test("an exemption the base did not have is marked as added by this change", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.dir, ".github"), { recursive: true });
  const write = async (exemptions) => {
    await writeFile(join(f.dir, ".github/compat.yaml"), `version: 1\nexemptions:\n${exemptions.map((reason) => `  - { check: running-commit, reason: ${reason} }`).join("\n")}\n`);
    await f.git("add", ".github/compat.yaml");
    await f.git("commit", "-qm", "config");
    return (await f.git("rev-parse", "HEAD")).trim();
  };
  const base = await write(["old"]);
  const head = await write(["old", "new"]);
  const context = await planFor(f, { commit: head, base });
  assert.deepEqual(context.config.exemptions.map((entry) => [entry.reason, Boolean(entry.added)]), [["old", false], ["new", true]]);
});

test("an unanalyzed repository the base did not list is named in the comment", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.dir, ".github"), { recursive: true });
  const write = async (names) => {
    await writeFile(join(f.dir, ".github/compat.yaml"), `version: 1\nunanalyzed: [${names.join(", ")}]\n`);
    await f.git("add", ".github/compat.yaml");
    await f.git("commit", "-qm", "config");
    return (await f.git("rev-parse", "HEAD")).trim();
  };
  const base = await write(["example-org/old"]);
  const head = await write(["example-org/old", "example-org/new"]);
  const context = await planFor(f, { commit: head, base });
  assert.deepEqual(context.config.unanalyzedAdded, ["example-org/new"]);
  const record = collect(context, [], { target: "staging" });
  assert.deepEqual(record.unanalyzedAdded, ["example-org/new"]);
  assert.match(renderComment(record), /Listed as unanalyzed in this change[\s\S]*- `example-org\/new`/);
  assert.doesNotMatch(renderComment(record), /example-org\/old/);
  // Without a base (a promotion) nothing is new.
  assert.equal((await planFor(f, { commit: head, base: undefined })).config.unanalyzedAdded, undefined);
});

test("the sample check finds a running commit the change does not contain", async (t) => {
  const f = await fixture(t);
  const context = await planFor(f);
  const result = await runCheck(runningCommit, context, { api: fakeApi(f.table), git: f.git });
  assert.equal(result.status, "fail");
  assert.equal(result.blocking, false, "a hint never blocks");
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "not-contained");
  assert.equal(finding.location, "application-manifest/clusters/photon-production-usw2/svc/deployment-ref.yaml");
  assert.match(finding.problem, new RegExp(`production runs svc at \`${f.H.slice(0, 7)}\`, which this pull request does not contain`));
  assert.match(finding.action, /into main first/);
  assert.deepEqual(result.unmet, [{ type: "contains", repository: REPO, branch: "main", commit: f.H }]);
  assert.deepEqual(result.running.map(({ environment, commits, confirmation }) => [environment, commits, confirmation]).sort(),
    [["production", [f.H], "confirmed"], ["staging", [f.B, f.A], "unconfirmed"]]);
});

test("a promotion looks at production alone, and a commit the clone lacks is undecided", async (t) => {
  const f = await fixture(t);
  const missing = "e".repeat(40);
  const table = { ...f.table, [`${MANIFEST}/contents/clusters/photon-production-usw2/svc/deployment-ref.yaml?ref=main`]: ref(REPO, missing, 1) };
  table[`repos/${REPO}/deployments?sha=${missing}&environment=production-usw2%2Fsvc&per_page=100`] = [];
  table[`${MANIFEST}/commits?sha=main&path=clusters%2Fphoton-production-usw2%2Fsvc%2Fdeployment-ref.yaml&per_page=${HISTORY}`] = [{ sha: "m1" }];
  const context = await plan({ api: fakeApi(table), git: f.git, repository: REPO, target: "production", commit: f.B, branch: "main", deployments: declared(table) });
  const result = await runCheck(runningCommit, context, { api: fakeApi(table), git: f.git });
  assert.equal(result.status, "inconclusive");
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.environment]), [["commit-unavailable", "production"]]);
  assert.deepEqual(result.running.map((entry) => entry.environment), ["production"]);
});

test("blocking: required checks only, and undecided results only before a promotion", () => {
  assert.equal(isBlocking("hint", "fail", "production"), false);
  assert.equal(isBlocking("required", "fail", "staging"), true);
  assert.equal(isBlocking("required", "inconclusive", "staging"), false);
  assert.equal(isBlocking("required", "inconclusive", "production"), true);
  assert.equal(isBlocking("required", "pass", "production"), false);
});

test("a required check that fails blocks; a thrown error is undecided; exemptions apply until they expire", async (t) => {
  const f = await fixture(t);
  const context = await planFor(f);
  const required = { ...runningCommit, mode: "required" };
  assert.equal((await runCheck(required, context, { api: fakeApi(f.table), git: f.git })).blocking, true);
  const throwing = { ...required, evaluate: async () => { throw new Error("boom\nstack"); } };
  const thrown = await runCheck(throwing, { ...context, target: "production" }, { api: fakeApi(f.table), git: f.git });
  assert.deepEqual([thrown.status, thrown.blocking, thrown.inconclusive[0].problem], ["inconclusive", true, "The check failed: boom"]);
  const unknown = await runCheck({ ...runningCommit, evaluate: async () => ({ findings: [{ kind: "odd" }] }) }, context, { api: fakeApi(f.table), git: f.git });
  assert.match(unknown.findings[0].problem, /reported `odd` without saying what it means/);
  const exemption = { check: "running-commit", key: `production/svc@${f.H}`, reason: "Hotfix is being reverted", added: true };
  const exempted = await runCheck(required, { ...context, config: { ...context.config, exemptions: [exemption] } }, { api: fakeApi(f.table), git: f.git, today: "2026-12-09" });
  assert.deepEqual([exempted.status, exempted.blocking, exempted.exempted[0].reason, exempted.exempted[0].added], ["pass", false, "Hotfix is being reverted", true]);
  // A blanket exemption never hides a crash.
  const blanket = { ...context.config, exemptions: [{ check: "running-commit", reason: "Known" }] };
  const crashed = await runCheck(throwing, { ...context, target: "production", config: blanket }, { api: fakeApi(f.table), git: f.git });
  assert.deepEqual([crashed.status, crashed.blocking, crashed.exempted], ["inconclusive", true, []]);
  const stale = await runCheck(required, { ...context, config: { ...context.config, exemptions: [{ ...exemption, expires: "2026-12-01" }] } }, { api: fakeApi(f.table), git: f.git, today: "2026-12-09" });
  assert.equal(stale.status, "fail");
});

test("ctx.cached computes once per repository commit and kind", async () => {
  const ctx = checkContext({ config: { exemptions: [] }, deployments: {}, target: "staging" }, runningCommit, { api: fakeApi({}), git: async () => "" });
  const sha = "5".repeat(40);
  let runs = 0;
  const compute = async () => ++runs;
  await assert.rejects(ctx.cached("flaky@1", { repository: "r", sha }, async () => { throw new Error("502"); }));
  assert.equal(await ctx.cached("flaky@1", { repository: "r", sha }, async () => "retried"), "retried");
  assert.deepEqual(await Promise.all([
    ctx.cached("proto-usage@1", { repository: "r", sha }, compute),
    ctx.cached("proto-usage@1", { repository: "r", sha }, compute),
    ctx.cached("proto-usage@2", { repository: "r", sha }, compute),
  ]), [1, 1, 2]);
});

test("a confirmed deployment is asked of GitHub once for every job; one not confirmed yet is asked again", async (t) => {
  const f = await fixture(t);
  const stored = new Map();
  const store = { get: async (key) => stored.get(key), put: async (key, value) => { stored.set(key, value); } };
  const deployments = await declared(f.table)();
  const context = { repository: "photon-hq/application-manifest", deployments, config: { exemptions: [] }, target: "staging" };
  const job = (api, overrides = {}) => checkContext({ ...context, ...overrides }, runningCommit, { api, git: f.git, store });
  const first = fakeApi(f.table);
  assert.deepEqual(await job(first).runningCommits("production", "svc"), { commits: [f.H], confirmation: "confirmed" });
  assert.equal(first.calls.length, 2);
  assert.deepEqual([...stored.values()], [{ confirmed: true }]);
  assert.match([...stored.keys()][0], new RegExp(`^compat/v1/confirmed%401%2Fproduction%2Fsvc%2F[0-9a-f]{16}/photon-hq/svc/${f.H}\\.json$`));
  // The next job asks nothing, even with GitHub out of reach.
  const later = fakeApi({});
  assert.deepEqual(await job(later).runningCommits("production", "svc"), { commits: [f.H], confirmation: "confirmed" });
  assert.deepEqual(later.calls, []);
  // Other images of the same commit are another deployment.
  const rebuilt = { ...deployments, production: { svc: { ...deployments.production.svc, digests: [digest(8)] } } };
  const again = fakeApi({});
  assert.equal((await job(again, { deployments: rebuilt }).runningCommits("production", "svc")).confirmation, "unconfirmed");
  assert.ok(again.calls.length > 0);
  // Staging's B is not confirmed yet: nothing is stored, so its confirmation is seen when it comes.
  assert.deepEqual((await job(fakeApi(f.table)).runningCommits("staging", "svc")).commits, [f.B, f.A]);
  assert.equal(stored.size, 1);
  const confirmedNow = fakeApi({ ...f.table,
    [`repos/${REPO}/deployments?sha=${f.B}&environment=staging%2Fsvc&per_page=100`]: [{ id: 2, creator: { login: ARGO } }],
    [`repos/${REPO}/deployments/2/statuses?per_page=100`]: [{ creator: { login: ARGO }, state: "success", description: `Deployed ecr/x@sha256:${digest(2)}` }],
  });
  assert.deepEqual(await job(confirmedNow).runningCommits("staging", "svc"), { commits: [f.B], confirmation: "confirmed" });
  assert.equal(stored.size, 2);
  // A write that failed is not "unconfirmed": the producer must count it, as for a usage list.
  const broken = { get: async () => undefined, put: async () => { throw new Error("Compat cache write failed: AccessDenied"); } };
  await assert.rejects(checkContext(context, runningCommit, { api: fakeApi(f.table), git: f.git, store: broken }).runningCommits("production", "svc"), /AccessDenied/);
  // GitHub out of reach is still only unknown, and stores nothing.
  const offline = async () => { throw new Error("offline"); };
  const unreachable = await job(offline, { deployments: rebuilt }).runningCommits("production", "svc");
  assert.deepEqual(unreachable, { commits: [f.H], confirmation: "unknown", previousUnknown: true });
  assert.equal(stored.size, 2);
  // Without a store every job asks, as before.
  const plain = fakeApi(f.table);
  await checkContext(context, runningCommit, { api: plain, git: f.git, store: undefined }).runningCommits("production", "svc");
  assert.equal(plain.calls.length, 2);
});

test("the report blocks on a missing plan only when a promotion has required checks", () => {
  assert.equal(collect(undefined, [], { target: "production", checks: [{ mode: "hint" }] }).blocking, false);
  assert.equal(collect(undefined, [], { target: "production", checks: [{ mode: "required" }] }).blocking, true);
  assert.equal(collect(undefined, [], { target: "staging", checks: [{ mode: "required" }] }).blocking, false);
  const lost = collect({ repository: REPO, target: "production", head: "a".repeat(40), problems: [], skipped: [], checks: [{ id: "x", title: "X", required: true }] }, [], { target: "production" });
  assert.deepEqual([lost.blocking, lost.checks[0].inconclusive[0].kind], [true, "no-result"]);
  assert.match(renderComment(lost), /1 to fix before promoting[\s\S]*Undecided: The check's job ended without a result/);
  // A required check's broken job failed the run; the record agrees on a pull request too.
  assert.equal(collect({ ...lost, target: "staging", problems: [], skipped: [], checks: [{ id: "x", title: "X", required: true }] }, [], { target: "staging" }).blocking, true);
  // An invalid config skips every check, so it blocks a pull request once a check is required.
  const invalid = { repository: REPO, target: "staging", head: "a".repeat(40), problems: [{ kind: "config-invalid", message: "bad" }], skipped: [], checks: [] };
  assert.equal(collect(invalid, [], { target: "staging", checks: [{ mode: "required" }] }).blocking, true);
  assert.equal(collect(invalid, [], { target: "staging", checks: [{ mode: "hint" }] }).blocking, false);
  assert.equal(collect({ ...invalid, problems: [{ kind: "manifest-unreadable", message: "x" }] }, [], { target: "staging", checks: [{ mode: "required" }] }).blocking, false);
});

test("every check is in the schema, and every guidance entry says what to do", () => {
  const schema = JSON.parse(readFileSync(new URL("./compat.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.properties.exemptions.items.properties.check.enum, CHECKS.map((check) => check.id));
  const ctx = { pr: 7, branch: "main" };
  for (const check of CHECKS) {
    assert.match(check.id, /^[a-z][a-z-]*$/);
    assert.ok(["hint", "required"].includes(check.mode), check.id);
    for (const [kind, guide] of Object.entries(check.guidance)) {
      const { problem, action } = guide({ kind, environment: "staging", app: "svc", sha: "a".repeat(40) }, ctx);
      assert.ok(problem && action, `${check.id} ${kind}`);
    }
  }
});

test("annotations go on this repository's files only, escaped", () => {
  const result = { title: "Call allowlist", blocking: false, findings: [{ location: "src/a,b.ts:230", problem: "100% wrong\nreally", action: "Fix" }], inconclusive: [{ location: "application-manifest/x.yaml", problem: "p", action: "a" }] };
  assert.deepEqual(annotations(result, (path) => path === "src/a,b.ts"),
    ["::warning file=src/a%2Cb.ts,line=230,title=Compat%3A Call allowlist::100%25 wrong%0Areally. Fix."]);
});

/** Comments on one pull request, through publishComment's api and write. */
function commentStore(initial = []) {
  const comments = [...initial];
  let next = 100;
  return {
    comments,
    api: async (path) => /issues\/\d+\/comments\?per_page=100&page=1$/.test(path) ? comments : [],
    write: async (method, path, { body }) => {
      if (method === "POST") comments.push({ id: next++, user: { login: "github-actions[bot]" }, body });
      else comments.find((comment) => path.endsWith(`/${comment.id}`)).body = body;
    },
  };
}

test("a pull request is told when nothing could be checked, and a missing plan only updates a comment already there", () => {
  const context = { repository: REPO, target: "staging", commit: "a".repeat(40), head: "a".repeat(40), pr: 7, checks: [], skipped: [], config: {} };
  const unreadable = collect({ ...context, problems: [{ kind: "manifest-unreadable", message: "GitHub rate limit reached (HTTP 403); it resets at 11:55 UTC" }] }, [], { target: "staging" });
  assert.deepEqual([startsComment(unreadable), unreadable.blocking], [true, false]);
  assert.match(renderComment(unreadable), /^<!-- compat -->\n## Compatibility checks: not checked\n[\s\S]*### Compat\n\n- Cannot read application-manifest: GitHub rate limit reached \(HTTP 403\); it resets at 11:55 UTC\. Re-run;/);
  assert.equal(startsComment(collect({ ...context, problems: [] }, [], { target: "staging" })), false);
  assert.equal(startsComment(collect(undefined, [], { target: "staging" })), false);
});

test("one comment: created when there is something to say, updated in place, never another author's", async () => {
  const store = commentStore([{ id: 1, user: { login: "someone" }, body: `${MARKER}\nquoted` }]);
  const publish = (body, create) => publishComment({ ...store, repository: REPO, pr: 7, body, create });
  assert.equal(await publish(`${MARKER}\nall passed`, false), "none");
  assert.equal(await publish(`${MARKER}\nfirst`, true), "created");
  assert.equal(await publish(`${MARKER}\nsecond`, false), "updated");
  // Once nothing applies, the comment says so rather than going stale.
  const nothing = renderComment({ target: "staging", head: "a".repeat(40), problems: [], checks: [{ id: "x", title: "X", status: "skipped" }] });
  assert.match(nothing, /^<!-- compat -->\n## Compatibility checks: nothing to check\n\n<sub>Skipped \(nothing to check here\): X\. Head `aaaaaaa`, checked against staging\./);
  assert.equal(await publish(nothing, false), "updated");
  assert.equal(store.comments[1].body, nothing);
  assert.deepEqual(store.comments.map((comment) => comment.id), [1, 100]);
});

test("what the running commit shows too is counted, not listed, and does not fail the check", async (t) => {
  const f = await fixture(t);
  const check = { id: "x", title: "X", mode: "required", evaluate: async () => ({ findings: [], inconclusive: [], existing: [{ kind: "not-allowed", key: "k" }, { kind: "usage-gap", key: "g" }] }) };
  const context = { repository: REPO, target: "staging", commit: f.P, head: f.P, deployments: {}, config: { exemptions: [] } };
  const result = await runCheck(check, context, { api: fakeApi({}), git: f.git });
  assert.deepEqual([result.status, result.blocking, result.existing], ["pass", false, 2]);
  const comment = renderComment({ target: "staging", head: f.P, problems: [], checks: [result] });
  assert.match(comment, /^<!-- compat -->\n## Compatibility checks: passed\n/);
  assert.match(comment, /Not this change's: X has 2 results that the commit staging runs has too\./);
});

test("end to end: plan, run the sample check, report, then a push that merges the hotfix updates the same comment", async (t) => {
  const f = await fixture(t);
  const store = commentStore();
  const push = async (commit) => {
    const api = fakeApi(f.table);
    const context = await planFor(f, { commit, head: commit });
    // compat.yml runs each check in its own job; results reach the report as JSON files.
    const results = await Promise.all(context.checks.map(({ id }) =>
      runCheck(CHECKS.find((check) => check.id === id), JSON.parse(JSON.stringify(context)), { api, git: f.git })));
    const record = JSON.parse(JSON.stringify(collect(context, JSON.parse(JSON.stringify(results)), { target: "staging" })));
    const body = renderComment(record);
    return { record, body, published: await publishComment({ ...store, repository: REPO, pr: 7, body, create: startsComment(record) }) };
  };

  const first = await push(f.P);
  assert.equal(first.published, "created");
  assert.equal(first.record.blocking, false);
  assert.deepEqual(first.record.checks[0].unmet, [{ type: "contains", repository: REPO, branch: "main", commit: f.H }]);
  assert.ok(first.body.startsWith(`${MARKER}\n## Compatibility checks: passed, 1 not blocking yet`));
  assert.match(first.body, /Found 1 problem that doesn't block yet\.[\s\S]*1\. \*\*Fix the 1 Running commit finding\*\*[\s\S]*### Running commit\n\n- production runs svc[\s\S]*\(`application-manifest\/clusters\/photon-production-usw2\/svc\/deployment-ref\.yaml`\)/);
  assert.match(first.body, new RegExp(`<sub>Head \`${f.P.slice(0, 7)}\`, checked against staging\\. The run's summary lists every result\\.</sub>$`));
  // The commits each service runs are in the job summary, not the comment.
  assert.doesNotMatch(first.body, /Running:/);
  const summaryBody = renderComment(first.record, { full: true });
  assert.match(summaryBody, /\| Running commit \| `application-manifest\/clusters\/photon-production-usw2\/svc\/deployment-ref\.yaml` \| production runs svc/);
  assert.match(summaryBody, new RegExp(`Running: .*svc production \`${f.H.slice(0, 7)}\``));
  assert.match(summaryBody, new RegExp(`svc staging \`${f.B.slice(0, 7)}\` \\(deployment not confirmed, also \`${f.A.slice(0, 7)}\`\\)`));
  assert.match(summaryBody, new RegExp(`Checked \`${f.P.slice(0, 7)}\` against staging\\.$`));

  await f.git("checkout", "-q", "change");
  await f.git("merge", "-q", "--no-edit", "hotfix");
  const fixed = (await f.git("rev-parse", "HEAD")).trim();
  const second = await push(fixed);
  assert.equal(second.published, "updated");
  assert.deepEqual(second.record.checks.map((check) => [check.status, check.unmet]), [["pass", []]]);
  assert.match(second.body, /## Compatibility checks: passed\n\n<sub>Passed: Running commit\./);
  assert.equal(store.comments.length, 1);
  assert.equal(store.comments[0].body, second.body);
});

test("the command line can run produce, which imports this module back", async () => {
  const offline = "data:text/javascript,globalThis.fetch = async () => { throw new Error('offline'); };";
  const entry = fileURLToPath(new URL("./compat.mjs", import.meta.url));
  // Its first step fetches application-manifest: git is kept off the network too.
  const env = { ...process.env, COMPAT_CACHE_BUCKET: "bucket", COMPAT_CACHE_WRITE_ACCESS_KEY_ID: "key", GIT_ALLOW_PROTOCOL: "file" };
  const error = await promisify(execFile)(process.execPath, ["--import", offline, entry, "produce"], { env })
    .then(() => assert.fail("produce finished offline"), (error) => error);
  // Node exits with 13 when a top-level await never settles.
  assert.equal(error.code, 1);
  assert.match(error.stderr, /transport 'https' not allowed/);
});

test("the comment says what was found and what to do, groups findings that share a sentence, folds undecided ones, and keeps the summary whole", () => {
  const allow = callAllowlist().guidance["not-allowed"];
  const denied = ["Attach", "Create", "Grant"].map((rpc, n) => ({ kind: "not-allowed", location: `apps/service/rpc.ts:${n + 1}`,
    ...allow({ environment: "staging", service: "shop/shop-service", app: "shop", workload: "shop-api", principal: "cluster.local/ns/shop/sa/shop-api", rpc: `/shop.v1.ShopService/${rpc}`, policy: "deny-init", policyNamespace: "shop", cluster: "photon-staging-usw2" }) }));
  const fake = (workload) => ({ kind: "fake-rejected", location: "apps/service/env.ts:8", problem: `\`${workload}\` rejected the fake`, action: "Declare it under `fakes`",
    group: { key: "fake-rejected KEY", summary: "These workloads rejected the fake for `KEY`", item: workload } });
  const gap = (n) => ({ kind: "usage-gap", location: `apps/api/a${n}.ts`, problem: `gap ${n}`, action: "same" });
  const record = { target: "staging", head: "b".repeat(40), problems: [], checks: [
    { title: "Call allowlist", mode: "hint", status: "fail", findings: denied, inconclusive: [gap(1), gap(2), gap(3)] },
    { title: "Config", mode: "hint", status: "inconclusive", findings: [], inconclusive: ["svc", "svc-worker", "svc-direct"].map(fake) },
    { title: "Migration", mode: "hint", status: "pass", findings: [], inconclusive: [] },
  ] };
  const body = renderComment(record, { runUrl: "https://github.com/o/r/actions/runs/1" });
  assert.match(body, /^<!-- compat -->\n## Compatibility checks: passed, 9 not blocking yet\n\n> \*\*Not blocking yet\.\*\*/);
  assert.match(body, /Found 3 problems that don't block yet and 6 things the checks couldn't decide\./);
  assert.match(body, /\*\*What to do\*\*\n\n1\. \*\*Fix the 3 Call allowlist findings\*\*, under Call allowlist below\.\n2\. \*\*Look at what the checks couldn't decide\*\*/);
  // Three denials of one principal by one policy: one line that lists the RPCs and where they are called.
  assert.match(body, /### Call allowlist\n\n- staging `shop\/shop-service` does not allow shop's `shop-api` to call these RPCs of `shop\.v1\.ShopService`, denied by `deny-init`: `Attach`, `Create`, `Grant` \(`apps\/service\/rpc\.ts:1`, `apps\/service\/rpc\.ts:2`, `apps\/service\/rpc\.ts:3`\)\. Merge an application-manifest pull request first that adds them for `cluster\.local\/ns\/shop\/sa\/shop-api`/);
  assert.equal((body.match(/^- /gm) ?? []).length, 3);
  assert.match(body, /<details><summary>Couldn't decide \(6\)<\/summary>\n\n- \*\*Call allowlist\*\*: gap 1 \(and 2 more like it\) \(`apps\/api\/a1\.ts`, `apps\/api\/a2\.ts`, `apps\/api\/a3\.ts`\)\. same\.\n- \*\*Config\*\*: These workloads rejected the fake for `KEY`: `svc`, `svc-worker`, `svc-direct` \(`apps\/service\/env\.ts:8`\)\. Declare it under `fakes`\./);
  assert.match(body, /<sub>Passed: Migration\. Head `bbbbbbb`, checked against staging\. The \[run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\)'s summary lists every result\.<\/sub>$/);
  // The job summary keeps one row per result.
  assert.equal((renderComment(record, { full: true }).match(/^\| (Call allowlist|Config) \|/gm) ?? []).length, 9);
  // What blocks lists every location and merges only findings that share a sentence.
  const many = (n) => ({ kind: "x", location: `f${n}.ts`, problem: `p${n}`, action: "same" });
  assert.deepEqual(groupFindings([1, 2, 3].map(many), { merge: false }).map((group) => group.summary), ["p1", "p2", "p3"]);
  const blocking = { target: "production", head: "c".repeat(40), problems: [], checks: [{ title: "Calls", mode: "required", status: "fail", blocking: true, findings: [1, 2, 3].map(many), inconclusive: [] }] };
  const blocked = renderComment(blocking);
  assert.match(blocked, /## Compatibility checks: 3 to fix before promoting\n\nFound 3 problems to fix before promoting\.\n\n\*\*What to do\*\*\n\n1\. \*\*Fix the 3 Calls findings\*\* before promoting/);
  assert.doesNotMatch(blocked, /Not blocking yet/);
  assert.equal((blocked.match(/^- p\d/gm) ?? []).length, 3);
  // Only the comment is cut at GitHub's size limit.
  const long = { problems: [], checks: [{ title: "Calls", status: "passed", findings: Array.from({ length: 200 }, (_, n) => ({ location: `f${n}.ts`, problem: "x".repeat(500), action: `a${n}` })), inconclusive: [] }] };
  assert.match(renderComment(long), /Cut off at GitHub's comment size limit/);
  assert.doesNotMatch(renderComment(long, { full: true }), /Cut off/);
  // A job summary past GitHub's 1 MiB falls back to the comment.
  assert.equal(summaryText(long), renderComment(long, { full: true }));
  const huge = { problems: [], checks: [{ title: "Calls", status: "passed", findings: Array.from({ length: 2200 }, (_, n) => ({ location: `f${n}.ts`, problem: "x".repeat(500), action: `a${n}` })), inconclusive: [] }] };
  assert.match(summaryText(huge), /too large for a job summary/);
});

test("a grouped line keeps what tells its findings apart: whose running commit, which workload, which proto service, which manifest", () => {
  const guide = (check, kind) => CHECKS.find((entry) => entry.id === check).guidance[kind];
  const render = (title, findings) => renderComment({ target: "staging", head: "d".repeat(40), problems: [],
    checks: [{ title, mode: "hint", status: "fail", findings: findings.map((finding) => ({ ...finding, ...guide(finding.check, finding.kind)(finding, {}) })), inconclusive: [] }] });
  // Running commits' usage gaps have no location: the line names each app and commit.
  const gap = (app, sha) => ({ check: "call-allowlist", kind: "usage-gap", gap: "not-typescript", app, environment: "staging", sha });
  assert.match(render("Calls", [gap("shop", "a".repeat(40)), gap("search", "b".repeat(40))]), /not-typescript: `shop at aaaaaaa`, `search at bbbbbbb`/);
  // Two workloads sharing a principal, and one method name on two proto services, stay apart.
  const denied = (workload, rpc) => ({ check: "call-allowlist", kind: "not-allowed", environment: "staging", service: "shop/shop-service", app: "shop", workload, principal: "cluster.local/ns/shop/sa/shared", rpc, cluster: "c" });
  const calls = render("Calls", [denied("shop-api", "/a.v1.A/Get"), denied("shop-worker", "/a.v1.A/Get"), denied("shop-api", "/b.v1.B/Get")]);
  assert.equal((calls.match(/^- /gm) ?? []).length, 3);
  assert.match(calls, /`shop-worker` to call these RPCs of `a\.v1\.A`/);
  assert.match(calls, /`shop-api` to call these RPCs of `b\.v1\.B`/);
  // Workloads that fail alike are told to fix all of them, each manifest on its own line.
  const stops = (workload, manifest) => ({ check: "config", kind: "does-not-start", environment: "staging", workload, manifest, location: "src/env.ts:1", variables: [{ name: "KEY" }], message: "missing" });
  const config = render("Config", [stops("svc", "m/a.yaml"), stops("svc-worker", "m/a.yaml"), stops("other", "m/b.yaml")]);
  assert.match(config, /: `svc`, `svc-worker` \(`src\/env\.ts:1`\)\. Set `KEY` for them in application-manifest \(m\/a\.yaml\)/);
  assert.match(config, /: `other` \(`src\/env\.ts:1`\)\. Set `KEY` for them in application-manifest \(m\/b\.yaml\)/);
});

test("exemptions come before the findings, and a cut never leaves a fold open", () => {
  const long = { target: "staging", head: "e".repeat(40), problems: [], checks: [{ title: "Calls", status: "inconclusive",
    findings: [], exempted: [{ added: true, key: "k", reason: "why" }],
    inconclusive: Array.from({ length: 200 }, (_, n) => ({ location: `f${n}.ts`, problem: "x".repeat(500), action: `a${n}` })) }] };
  const body = renderComment(long);
  assert.ok(body.indexOf("Exemptions added in this change") < body.indexOf("<details>"));
  assert.match(body, /<\/details>\n\nCut off at GitHub's comment size limit/);
});
