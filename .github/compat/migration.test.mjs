import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { imageCommit, migration } from "./checks/migration.mjs";
import { renderComment } from "./compat.mjs";
import { migrationRemovals } from "./migration/sql.mjs";

const SAFE = ". This vouches for the DROP alone: the `allow-unsafe-migration` label waives every Squawk rule";

/** git over commits given as { sha: { path: content } }, with `parents` of merge commits; null content is listed but cannot be read. */
function repository(commits, parents = {}) {
  const blob = (text) => createHash("sha1").update(text ?? "unreadable").digest("hex");
  return async (...args) => {
    if (args[0] === "ls-tree") return Object.entries(commits[args[3]]).map(([path, text]) => `100644 blob ${blob(text)}\t${path}\0`).join("");
    if (args[0] === "show") {
      const [sha, path] = args[1].split(/:(.*)/);
      const text = commits[sha]?.[path];
      if (text === undefined || text === null) throw new Error(`no ${args[1]}`);
      return text;
    }
    if (args[0] === "rev-list") return `${[args[4], ...(parents[args[4]] ?? [])].join(" ")}\n`;
    if (args[0] === "cat-file") return commits[args[2].replace("^{commit}", "")] ? "" : Promise.reject(new Error("missing"));
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

const workload = (name, { version, image = "registry/app@sha256:aa", images = [image] } = {}) => ({
  kind: "Deployment", metadata: { name, namespace: "app", labels: version ? { "app.kubernetes.io/version": version } : {} },
  spec: { template: { metadata: { labels: { "photon.codes/callback-revision": "x" } }, spec: { containers: images.map((each, index) => ({ name: `c${index}`, image: each })) } } },
});

/**
 * A check context: `running` maps an environment to its declared commits;
 * `revisions` to its retained Restate revision workloads, or to a Map of each app's render.
 */
function context({ git, commit, base, head, running, revisions = {}, digests = [], isAncestor = async () => true, apps = ["app"] }) {
  const environments = Object.keys(running);
  const check = migration({ render: async (_, environment) => revisions[environment] instanceof Map ? revisions[environment] : new Map([["app", revisions[environment] ?? []]]) });
  const ctx = {
    commit, base, head, apps, environments, git, isAncestor,
    deployments: Object.fromEntries(environments.map((environment) => [environment, Object.fromEntries(apps.map((app) => [app, { ref: running[environment][0], digests }]))])),
    runningCommits: async (environment) => ({ commits: running[environment] }),
    hasCommit: (sha) => git("cat-file", "-e", `${sha}^{commit}`).then(() => true, () => false),
  };
  return check.evaluate(ctx);
}

const journal = (...tags) => JSON.stringify({ version: "7", dialect: "postgresql", entries: tags.map((tag, idx) => ({ idx, tag })) });
const snapshot = (tables, enums = {}, version = "7") => JSON.stringify({ version, dialect: "postgresql", tables, enums });
const users = (...columns) => ({ "public.users": { name: "users", schema: "", columns: Object.fromEntries(columns.map((name) => [name, { name, type: "text" }])) } });
const db = "db/migrations";
const commit = (tags, files, snapshots) => ({
  [`${db}/meta/_journal.json`]: journal(...tags),
  ...Object.fromEntries(tags.map((tag) => [`${db}/${tag}.sql`, files[tag] ?? "SELECT 1;"])),
  ...Object.fromEntries(Object.entries(snapshots).map(([prefix, text]) => [`${db}/meta/${prefix}_snapshot.json`, text])),
});


// An enum contract promoted with its expand: 0001 turns a text column into an enum, 0002 rebuilds it without 'retired'.
const state = (type) => ({ "public.orders": { name: "orders", schema: "", columns: { id: { name: "id", type: "text" }, state: { name: "state", type, ...(type === "text" ? {} : { typeSchema: "public" }) } } } });
const lineState = (...values) => ({ "public.order_state": { name: "order_state", schema: "public", values } });
const enumTags = ["0000_init", "0001_expand", "0002_contract"];
const enumFiles = {
  "0001_expand": `CREATE TYPE "public"."order_state" AS ENUM('pending', 'retired', 'active');`,
  "0002_contract": `UPDATE "orders" SET "state" = 'active' WHERE "state" = 'retired';--> statement-breakpoint
ALTER TYPE "public"."order_state" RENAME TO "order_state_old";--> statement-breakpoint
CREATE TYPE "public"."order_state" AS ENUM('pending', 'active');--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "state" SET DATA TYPE "public"."order_state" USING "state"::text::"public"."order_state";--> statement-breakpoint
DROP TYPE "public"."order_state_old";`,
};
const enumSnapshots = {
  "0000": snapshot(state("text")),
  "0001": snapshot(state("order_state"), lineState("pending", "retired", "active")),
  "0002": snapshot(state("order_state"), lineState("pending", "active")),
};
const enumRepo = repository({
  text: commit(enumTags.slice(0, 1), enumFiles, enumSnapshots),
  expand: commit(enumTags.slice(0, 2), enumFiles, enumSnapshots),
  contract: commit(enumTags, enumFiles, enumSnapshots),
});

test("an enum contract promoted with its expand fails: production still keeps the column as text holding the value", async () => {
  const result = await context({ git: enumRepo, commit: "contract", running: { production: ["text"] } });
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "still-used");
  assert.equal(finding.migration, "0002_contract");
  assert.equal(finding.object, "order_state 'retired'");
  assert.equal(finding.location, `${db}/0002_contract.sql:3`);
  assert.deepEqual(finding.users.map((user) => [user.environment, user.sha]), [["production", "text"]]);
  // 0001 only adds the enum: nothing to report.
  assert.deepEqual(result.inconclusive, []);
  assert.deepEqual(result.passed, []);
});

test("the enum contract alone still fails: the expand's schema has the value, since the schema change came with the DROP", async () => {
  const result = await context({ git: enumRepo, commit: "contract", running: { production: ["expand"] } });
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.object]), [["still-used", "order_state 'retired'"]]);
});

test("the pull request that added the contract fails against both environments", async () => {
  const result = await context({ git: enumRepo, commit: "contract", base: "expand", running: { staging: ["expand"], production: ["text"] } });
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.findings[0].users.map((user) => user.environment), ["staging", "production"]);
});

// A column dropped in two steps: 0001 removes it from the schema and only relaxes, 0002 drops it.
const OLD = "c0".repeat(20);
const sessions = (...columns) => ({ "public.sessions": { name: "sessions", schema: "", columns: Object.fromEntries(columns.map((name) => [name, { name, type: "text" }])) } });
const dropTags = ["0000_init", "0001_relax", "0002_drop"];
const dropFiles = { "0001_relax": `ALTER TABLE "sessions" ALTER COLUMN "legacy_token" DROP NOT NULL;`, "0002_drop": `-- the schema stopped using it in 0001\nALTER TABLE "sessions" DROP COLUMN "legacy_token";` };
const dropSnapshots = { "0000": snapshot(sessions("id", "legacy_token")), "0001": snapshot(sessions("id")), "0002": snapshot(sessions("id")) };
const dropRepo = repository({
  [OLD]: commit(dropTags.slice(0, 1), dropFiles, dropSnapshots),
  relaxed: commit(dropTags.slice(0, 2), dropFiles, dropSnapshots),
  dropped: commit(dropTags, dropFiles, dropSnapshots),
});

test("a column DROP passes once the release that dropped it from the schema runs, and says so", async () => {
  const result = await context({ git: dropRepo, commit: "dropped", running: { production: ["relaxed"] } });
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.passed.map((entry) => entry.note), [`no running version uses \`sessions.legacy_token\` (production \`relaxed\`)${SAFE}`]);
  assert.equal(result.passed[0].location, `${db}/0002_drop.sql:2`);
});

test("a column DROP fails while a release before the relaxing one runs", async () => {
  const result = await context({ git: dropRepo, commit: "dropped", running: { production: [OLD] } });
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.migration, finding.object]),
    [["still-used", "0002_drop", "sessions.legacy_token"]]);
  assert.deepEqual(result.unmet, [{ type: "not-running", environment: "production", app: "app", commit: OLD }]);
});

test("a retained Restate revision counts as a running version", async () => {
  const result = await context({ git: dropRepo, commit: "dropped", running: { production: ["relaxed"] }, revisions: { production: [workload("app-service-abc", { version: OLD })] } });
  assert.deepEqual(result.findings[0].users.map((user) => [user.sha, user.revision]), [[OLD, "app-service-abc"]]);
});

test("editing or removing an applied migration fails; against the base on a pull request, the running commit on a promotion", async () => {
  const old = commit(["0000_a", "0001_b"], { "0000_a": "CREATE TABLE users (id int);" }, { "0001": snapshot(users("id")) });
  const now = commit(["0000_a"], { "0000_a": "CREATE TABLE users (id bigint);" }, { "0000": snapshot(users("id")) });
  const git = repository({ base: old, head: now });
  const pull = await context({ git, commit: "head", base: "base", running: { staging: ["base"] } });
  assert.deepEqual(pull.findings.map((finding) => [finding.kind, finding.location, finding.removed]),
    [["migration-edited", `${db}/0000_a.sql`, false], ["migration-edited", `${db}/0001_b.sql`, true]]);
  const promotion = await context({ git, commit: "head", running: { production: ["base"] } });
  assert.deepEqual(promotion.findings.map((finding) => finding.against), [[{ environment: "production", sha: "base" }], [{ environment: "production", sha: "base" }]]);
});

test("changing an applied journal entry's `when` counts as an edit: drizzle-orm would run it again", async () => {
  const old = commit(["0000_a"], {}, { "0000": snapshot(users("id")) });
  const now = { ...old, [`${db}/meta/_journal.json`]: JSON.stringify({ version: "7", dialect: "postgresql", entries: [{ idx: 0, tag: "0000_a", when: 2 }] }) };
  const result = await context({ git: repository({ old, now }), commit: "now", base: "old", running: { production: ["old"] } });
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.location, finding.removed]), [["migration-edited", `${db}/0000_a.sql`, false]]);
});

// Migrations as [tag, when], and what a pull request adding them to `base` reports.
const dated = (...entries) => ({
  ...commit(entries.map(([tag]) => tag), {}, {}),
  [`${db}/meta/_journal.json`]: JSON.stringify({ version: "7", dialect: "postgresql", entries: entries.map(([tag, when], idx) => ({ idx, tag, when })) }),
});
const skipped = (result) => result.findings.map((finding) => [finding.kind, finding.migration, finding.latest]);

test("a migration a pull request adds must be newer than every one the base has", async () => {
  const base = dated(["0000_init", 10], ["0001_users", 30]);
  const add = async (when) => skipped(await context({
    git: repository({ base, now: dated(["0000_init", 10], ["0001_users", 30], ["0002_orders", when]) }), commit: "now", base: "base", running: { staging: ["base"] },
  }));
  assert.deepEqual(await add(20), [["migration-skipped", "0002_orders", "0001_users"]]);
  assert.deepEqual(await add(30), [["migration-skipped", "0002_orders", "0001_users"]]);
  assert.deepEqual(await add(40), []);
});

test("a new migrations folder has nothing to be older than, and a promotion does not report the order", async () => {
  const now = dated(["0000_init", 10], ["0001_users", 30], ["0002_orders", 20]);
  const added = await context({ git: repository({ base: {}, now }), commit: "now", base: "base", running: { staging: ["base"] } });
  assert.deepEqual(added.findings, []);
  const promotion = await context({ git: repository({ old: dated(["0000_init", 10], ["0001_users", 30]), now }), commit: "now", running: { production: ["old"] } });
  assert.deepEqual(promotion.findings, []);
});

test("the base is the merge commit's first parent, not the event's older one", async () => {
  const commits = {
    stale: dated(["0000_init", 10]),
    main: dated(["0000_init", 10], ["0001_users", 30]),
    merge: dated(["0000_init", 10], ["0001_users", 30], ["0002_orders", 20]),
  };
  const pull = (parents) => context({ git: repository(commits, { merge: parents }), commit: "merge", base: "stale", head: "head", running: { staging: ["stale"] } });
  assert.deepEqual(skipped(await pull(["main", "head"])), [["migration-skipped", "0002_orders", "0001_users"]]);
  // A merge commit that is not this pull request's own keeps the event's base.
  assert.deepEqual(skipped(await pull(["main", "other"])), []);
});

test("a running schema is its last snapshot, as drizzle-kit reads it; none at all is undecided, never safe", async () => {
  const drop = commit(["0000_a", "0001_custom", "0002_b"], { "0002_b": "ALTER TABLE users DROP COLUMN legacy;" }, { "0000": snapshot(users("id", "legacy")), "0002": snapshot(users("id")) });
  // A hand-written 0001 without a snapshot: the schema is still 0000's, which has the column.
  const custom = commit(["0000_a", "0001_custom"], {}, { "0000": snapshot(users("id", "legacy")) });
  const used = await context({ git: repository({ custom, drop }), commit: "drop", running: { production: ["custom"] } });
  assert.deepEqual(used.findings.map((finding) => [finding.kind, finding.object]), [["still-used", "users.legacy"]]);
  const bare = commit(["0000_a", "0001_custom"], {}, {});
  const unknown = await context({ git: repository({ bare, drop }), commit: "drop", running: { production: ["bare"] } });
  assert.deepEqual([unknown.findings, unknown.passed, unknown.inconclusive.map((finding) => [finding.kind, finding.sha])], [[], [], [["snapshot-unreadable", "bare"]]]);
});

test("a value the expand step already dropped from the schema still counts for a running version that keeps the column as text", async () => {
  const enums = (...values) => ({ "public.s": { name: "s", schema: "public", values } });
  const typed = { "public.t": { name: "t", schema: "", columns: { s: { name: "s", type: "s", typeSchema: "public" } } } };
  const text = { "public.t": { name: "t", schema: "", columns: { s: { name: "s", type: "text" } } } };
  const tags = ["0000_a", "0001_expand", "0002_contract"];
  const files = { "0002_contract": `ALTER TABLE "t" ALTER COLUMN "s" SET DATA TYPE text;\nDROP TYPE "public"."s";\nCREATE TYPE "public"."s" AS ENUM('b');\nALTER TABLE "t" ALTER COLUMN "s" SET DATA TYPE "public"."s" USING "s"::"public"."s";` };
  // 0001 drops 'a' from the drizzle schema only; the database type keeps it until 0002.
  const snapshots = { "0000": snapshot(typed, enums("a", "b")), "0001": snapshot(typed, enums("b")), "0002": snapshot(typed, enums("b")) };
  const now = commit(tags, files, snapshots);
  const writer = commit(["0000_a"], {}, { "0000": snapshot(text, enums("a", "b")) });
  const used = await context({ git: repository({ now, writer }), commit: "now", running: { production: ["writer"] } });
  assert.deepEqual(used.findings.map((finding) => [finding.kind, finding.object]), [["still-used", "s 'a'"]]);
  const expanded = commit(tags.slice(0, 2), {}, snapshots);
  const safe = await context({ git: repository({ now, expanded }), commit: "now", running: { production: ["expanded"] } });
  assert.deepEqual([safe.findings, safe.passed.map((entry) => entry.note)], [[], [`no running version uses \`s\`'s removed values (production \`expande\`)${SAFE}`]]);
});

test("a DROP no running version has passes; one built at run time is undecided; one that does not parse is undecided", async () => {
  const old = commit(["0000_a"], {}, { "0000": snapshot(users("id")) });
  const files = { "0001_b": "ALTER TABLE users DROP COLUMN legacy;", "0002_c": "DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;", "0003_d": "DROP TABLE;" };
  const now = commit(["0000_a", "0001_b", "0002_c", "0003_d"], files, { "0003": snapshot(users("id")) });
  const result = await context({ git: repository({ old, now }), commit: "now", running: { production: ["old"] } });
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.passed.map((entry) => entry.note), [`no running version uses \`users.legacy\` (production \`old\`)${SAFE}`]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.location]),
    [["dynamic-sql", `${db}/0002_c.sql:1`], ["parse-failed", `${db}/0003_d.sql`]]);
});

test("a retained revision whose image names no known commit is undecided", async () => {
  const old = commit(["0000_a"], {}, { "0000": snapshot(users("id", "legacy")) });
  const now = commit(["0000_a", "0001_b"], { "0001_b": "ALTER TABLE users DROP COLUMN legacy;" }, { "0001": snapshot(users("id")) });
  const result = await context({ git: repository({ old, now }), commit: "now", running: { production: ["now"] }, revisions: { production: [workload("app-old")] } });
  // production already applied 0001; nothing new, so revisions are not even read.
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [], passed: [] });
  const promoted = await context({ git: repository({ old, now }), commit: "now", running: { production: ["old"] }, revisions: { production: [workload("app-old")] } });
  assert.deepEqual(promoted.inconclusive.map((finding) => [finding.kind, finding.revision]), [["revision-unknown", "app-old"]]);
  assert.equal(promoted.findings[0].object, "users.legacy");
  // With a revision unread, a DROP nothing read uses is not called safe.
  const safe = commit(["0000_a"], {}, { "0000": snapshot(users("id")) });
  const unread = await context({ git: repository({ safe, now }), commit: "now", running: { production: ["safe"] }, revisions: { production: [workload("app-old")] } });
  assert.deepEqual([unread.findings, unread.passed, unread.inconclusive.map((finding) => finding.kind)], [[], [], ["revision-unknown"]]);
});

test("a retained revision's commit comes from its image tag or a digest deployment-ref declares", () => {
  const sha = "a".repeat(40);
  assert.equal(imageCommit(`registry/app:sha-${sha}`), sha);
  assert.equal(imageCommit(`registry/app:main-${sha}`), sha);
  assert.equal(imageCommit("registry/app@sha256:ff", { ref: sha, digests: ["ff"] }), sha);
  assert.equal(imageCommit("registry/app@sha256:ee", { ref: sha, digests: ["ff"] }), undefined);
  assert.equal(imageCommit("registry/app:v1.2.0"), undefined);
});

test("drizzle-kit's enum rebuilds read as the new values, not a rename and a drop", async () => {
  const renamed = await migrationRemovals(`ALTER TYPE "public"."s" RENAME TO "s_old";--> statement-breakpoint
CREATE TYPE "public"."s" AS ENUM('b', 'c');--> statement-breakpoint
ALTER TABLE "t" ALTER COLUMN "s" SET DATA TYPE "public"."s" USING "s"::text::"public"."s";--> statement-breakpoint
DROP TYPE "public"."s_old";`);
  assert.deepEqual(renamed, [{ op: "enum", type: "public.s", values: ["b", "c"], line: 2 }]);
  const dropped = await migrationRemovals(`ALTER TABLE "t" ALTER COLUMN "s" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."s";--> statement-breakpoint
CREATE TYPE "public"."s" AS ENUM('b');`);
  assert.deepEqual(dropped, [{ op: "enum", type: "public.s", values: ["b"], line: 3 }]);
  // Dropping the recreated type after a rebuild still removes it.
  const gone = await migrationRemovals(`ALTER TYPE "s" RENAME TO "s_old";\nCREATE TYPE "s" AS ENUM('a');\nDROP TYPE "s_old";\nDROP TYPE "s";`);
  assert.deepEqual(gone, [{ op: "enum", type: "public.s", values: ["a"], line: 2 }, { op: "drop-type", type: "public.s", line: 4 }]);
  // A new enum removes nothing; dropping one does.
  assert.deepEqual(await migrationRemovals(`CREATE TYPE "s" AS ENUM('a');\nDROP TYPE "other";`), [{ op: "drop-type", type: "public.other", line: 2 }]);
});

test("removals inside DO blocks and multi-object DROPs are found, on the line their statement starts", async () => {
  const found = await migrationRemovals(`-- leading comment
ALTER TABLE "a" DROP COLUMN "x", DROP COLUMN IF EXISTS y;--> statement-breakpoint
DROP TABLE IF EXISTS "s"."b", c;
DO $$ BEGIN
  ALTER TABLE d DROP COLUMN z;
END $$;`);
  assert.deepEqual(found, [
    { op: "drop-column", table: "public.a", column: "x", line: 2 },
    { op: "drop-column", table: "public.a", column: "y", line: 2 },
    { op: "drop-table", table: "s.b", line: 3 },
    { op: "drop-table", table: "public.c", line: 3 },
    { op: "drop-column", table: "public.d", column: "z", line: 4 },
  ]);
});

test("the comment lists what a check confirmed safe", () => {
  const comment = renderComment({
    target: "staging", head: "f".repeat(40), problems: [], checks: [{
      id: "migration", title: "Migration", mode: "hint", status: "pass", findings: [], inconclusive: [],
      passed: [{ location: "db/0002_drop.sql:5", note: "no running version uses `t.c` (production `abc1234`)" }],
    }],
  });
  assert.match(comment, /Checked and safe:\n\n- Migration `db\/0002_drop.sql:5`: no running version uses `t.c` \(production `abc1234`\)/);
});

test("a rollback is no edit: on a promotion, a running commit the candidate does not contain is skipped", async () => {
  const newer = commit(["0000_a", "0001_b"], {}, { "0001": snapshot(users("id")) });
  const older = commit(["0000_a"], {}, { "0000": snapshot(users("id")) });
  const git = repository({ newer, older });
  const rollback = await context({ git, commit: "older", running: { production: ["newer"] }, isAncestor: async () => false });
  assert.deepEqual(rollback, { findings: [], inconclusive: [], unmet: [], passed: [] });
  const removed = await context({ git, commit: "older", running: { production: ["newer"] } });
  assert.deepEqual(removed.findings.map((finding) => [finding.kind, finding.removed]), [["migration-edited", true]]);
});

test("a snapshot of another drizzle-kit version is unreadable, and an enum array column is the enum", async () => {
  const now = commit(["0000_a", "0001_b"], { "0001_b": "ALTER TABLE users DROP COLUMN legacy;" }, { "0001": snapshot(users("id")) });
  const v6 = commit(["0000_a"], {}, { "0000": snapshot(users("id"), {}, "6") });
  const unknown = await context({ git: repository({ now, v6 }), commit: "now", running: { production: ["v6"] } });
  assert.deepEqual([unknown.findings, unknown.passed, unknown.inconclusive.map((finding) => [finding.kind, finding.sha])], [[], [], [["snapshot-unreadable", "v6"]]]);
  const tags = { "public.t": { name: "t", schema: "", columns: { tags: { name: "tags", type: "s[]", typeSchema: "public" } } } };
  const s = (...values) => ({ "public.s": { name: "s", schema: "public", values } });
  const files = { "0001_b": `ALTER TYPE "s" RENAME TO "s_old";\nCREATE TYPE "s" AS ENUM('b');\nDROP TYPE "s_old";` };
  const rebuilt = commit(["0000_a", "0001_b"], files, { "0000": snapshot(tags, s("a", "b")), "0001": snapshot(tags, s("b")) });
  const array = commit(["0000_a"], {}, { "0000": snapshot(tags, s("a", "b")) });
  const result = await context({ git: repository({ rebuilt, array }), commit: "rebuilt", running: { production: ["array"] } });
  assert.deepEqual(result.findings.map((finding) => finding.object), ["s 'a'"]);
});

test("a journal that does not parse leaves only that version undecided", async () => {
  const now = commit(["0000_a", "0001_b"], { "0001_b": "ALTER TABLE users DROP COLUMN legacy;" }, { "0001": snapshot(users("id")) });
  const broken = { ...commit(["0000_a"], {}, {}), [`${db}/meta/_journal.json`]: "{" };
  const old = commit(["0000_a"], {}, { "0000": snapshot(users("id", "legacy")) });
  const result = await context({ git: repository({ now, broken, old }), commit: "now", running: { staging: ["old"], production: ["broken"] } });
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.users.map((user) => user.sha)]), [["still-used", ["old"]]]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.sha]), [["snapshot-unreadable", "broken"]]);
});

test("a journal entry without a tag, a listed snapshot that cannot be read, and a version 7 snapshot without tables are unreadable", async () => {
  const now = commit(["0000_a", "0001_b"], { "0001_b": "ALTER TABLE users DROP COLUMN legacy;" }, { "0001": snapshot(users("id")) });
  const nullEntry = { ...commit(["0000_a"], {}, { "0000": snapshot(users("id")) }), [`${db}/meta/_journal.json`]: JSON.stringify({ dialect: "postgresql", entries: [null] }) };
  // 0001 has a snapshot that cannot be read; 0000's lacks the column, so falling back would call the DROP safe.
  const listed = commit(["0000_a", "0001_c"], {}, { "0000": snapshot(users("id")), "0001": null });
  const later = commit(["0000_a", "0001_c", "0002_b"], { "0002_b": "ALTER TABLE users DROP COLUMN legacy;" }, { "0002": snapshot(users("id")) });
  const partial = commit(["0000_a"], {}, { "0000": JSON.stringify({ version: "7", dialect: "postgresql" }) });
  for (const [sha, running, candidate] of [["nullEntry", nullEntry, now], ["listed", listed, later], ["partial", partial, now]]) {
    const result = await context({ git: repository({ now: candidate, [sha]: running }), commit: "now", running: { production: [sha] } });
    assert.deepEqual([result.findings, result.passed, result.inconclusive.map((finding) => [finding.kind, finding.sha])], [[], [], [["snapshot-unreadable", sha]]], sha);
  }
});

test("an app that does not render leaves its own revisions unread and keeps the others' findings", async () => {
  const rendered = new Map([["one", [workload("one-old", { version: OLD })]], ["two", { error: "kustomize failed" }]]);
  const result = await context({ git: dropRepo, commit: "dropped", running: { production: ["relaxed"] }, apps: ["one", "two"], revisions: { production: rendered } });
  assert.deepEqual(result.findings[0].users.filter((user) => user.revision).map((user) => [user.app, user.sha]), [["one", OLD]]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.app]), [["revisions-unreadable", "two"]]);
});

test("a retained revision without a version label counts every container's commit, not the first", async () => {
  const sidecar = "d0".repeat(20);
  const revision = workload("app-old", { images: [`registry/sidecar:sha-${sidecar}`, `registry/app:sha-${OLD}`] });
  const result = await context({ git: dropRepo, commit: "dropped", running: { production: ["relaxed"] }, revisions: { production: [revision] } });
  assert.deepEqual(result.findings[0].users.map((user) => user.sha), [OLD]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.sha]), [["commit-unavailable", sidecar]]);
});

test("a running commit the candidate does not contain does not make an applied migration pending", async () => {
  const applied = commit(dropTags, dropFiles, dropSnapshots);
  const divergent = commit(dropTags.slice(0, 1), {}, dropSnapshots);
  const git = repository({ dropped: applied, applied, divergent });
  const result = await context({ git, commit: "dropped", running: { production: ["applied", "divergent"] }, isAncestor: async (sha) => sha !== "divergent" });
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [], passed: [] });
});

test("an unreadable enum snapshot does not decide an unrelated DROP, in either order", async () => {
  const s = { "public.s": { name: "s", schema: "public", values: ["a", "b"] } };
  const rebuild = `ALTER TYPE "s" RENAME TO "s_old";\nCREATE TYPE "s" AS ENUM('b');\nDROP TYPE "s_old";`;
  const drop = "ALTER TABLE users DROP COLUMN legacy;";
  const old = commit(["0000_a"], {}, { "0000": snapshot(users("id"), s) });
  for (const tags of [["0000_a", "0001_enum", "0002_drop"], ["0000_a", "0001_drop", "0002_enum"]]) {
    const enumPrefix = tags.find((tag) => tag.endsWith("_enum")).split("_")[0];
    const now = commit(tags, { [tags.find((tag) => tag.endsWith("_enum"))]: rebuild, [tags.find((tag) => tag.endsWith("_drop"))]: drop },
      { "0000": snapshot(users("id"), s), [enumPrefix]: snapshot(users("id"), s, "6") });
    const result = await context({ git: repository({ old, now }), commit: "now", running: { production: ["old"] } });
    assert.deepEqual(result.passed.map((entry) => entry.key), [`${db}/${tags.find((tag) => tag.endsWith("_drop"))}/users.legacy`], tags.join());
  }
});

test("a journaled migration whose SQL file is missing is undecided", async () => {
  const now = commit(["0000_a", "0001_b"], {}, { "0000": snapshot(users("id")) });
  delete now[`${db}/0001_b.sql`];
  const old = commit(["0000_a"], {}, { "0000": snapshot(users("id")) });
  const result = await context({ git: repository({ old, now }), commit: "now", running: { production: ["old"] } });
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.location]), [["sql-missing", `${db}/0001_b.sql`]]);
});

test("an unlabelled revision with an image that names no commit is undecided, even when another container's image does", async () => {
  const revision = workload("app-old", { images: [`registry/sidecar:sha-${"f".repeat(40)}`, "registry/app@sha256:ee"] });
  // The resolved image is a commit this repository has and that lacks the column: alone it would call the DROP safe.
  const git = repository({ ["f".repeat(40)]: commit(dropTags.slice(0, 2), dropFiles, dropSnapshots), relaxed: commit(dropTags.slice(0, 2), dropFiles, dropSnapshots), dropped: commit(dropTags, dropFiles, dropSnapshots) });
  const result = await context({ git, commit: "dropped", running: { production: ["relaxed"] }, revisions: { production: [revision] } });
  assert.deepEqual([result.passed, result.inconclusive.map((finding) => [finding.kind, finding.image])], [[], [["revision-unknown", "registry/app@sha256:ee"]]]);
});
