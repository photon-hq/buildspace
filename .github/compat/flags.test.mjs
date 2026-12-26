import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import check from "./checks/flag-declarations.mjs";
import { plan, runCheck } from "./compat.mjs";
import { flagsAt } from "./flags.mjs";

const IMPORT = 'import { defineFlag } from "@photon-hq/example/define";\n';
const read = (files) => flagsAt({ files: Object.keys(files), read: async (path) => files[path] });
const flag = (fields) => `export const f = defineFlag({ key: "area-feature", owner: "team", description: "d", defaultValue: false, ${fields} });\n`;

test("a named import called with literals is read, with a variant type, assertions and quoted names", async () => {
  const { flags, unreadable } = await read({
    "src/a.ts": `${IMPORT}${flag('expires: "2027-01-31", requires: ["example-org/example#1", `example-org/example#2`]')}`,
    "src/b.ts": `import { type FlagDefinition, defineFlag, evaluateFlag } from "@photon-hq/example/define";
      const text = "d";
      evaluateFlag(client, defineFlag<"x" | "y">({ "key": "b-flag" as const, owner: ("team"), description: text, defaultValue: pick("x") }));`,
  });
  assert.deepEqual(unreadable, []);
  assert.deepEqual(flags, [
    { key: "area-feature", owner: "team", expires: "2027-01-31", requires: ["example-org/example#1", "example-org/example#2"], file: "src/a.ts", line: 2 },
    { key: "b-flag", owner: "team", requires: [], file: "src/b.ts", line: 3 },
  ]);
});

test("types and the module's other names declare nothing", async () => {
  assert.deepEqual(await read({
    "src/types.ts": `import type { FlagDefinition } from "@photon-hq/example/define";
      export { evaluateFlag } from "@photon-hq/example/define";
      type Module = typeof import("@photon-hq/example/define");`,
    "src/typeof.ts": `${IMPORT}type Define = typeof defineFlag;`,
  }), { flags: [], unreadable: [] });
});

test("a declaration that is not literal is unreadable, with the field, the flag and the line", async () => {
  const missed = async (text) => (await read({ "src/a.ts": IMPORT + text })).unreadable.map(({ kind, field, key, line }) => [kind, field, key, line]);
  for (const [field, text] of [
    ["expires", "expires: SOON"],
    ["expires", "expires: `${year}-01-31`"],
    ["expires", "expires"],
    ["requires", "requires: MORE"],
    ["requires", "requires: [...more]"],
    ["requires", "requires: ['example-org/example#1', other]"],
  ]) assert.deepEqual(await missed(flag(text)), [["flag-not-literal", field, "area-feature", 2]], text);
  assert.deepEqual(await missed('defineFlag({ key: KEY, owner: "team" });'), [["flag-not-literal", "key", undefined, 2]]);
  for (const text of ["...common", '["expires"]: "2027-01-31"']) assert.deepEqual(await missed(flag(text)), [["flag-not-object", undefined, "area-feature", 2]], text);
  assert.deepEqual(await missed("defineFlag(spec);"), [["flag-not-object", undefined, undefined, 2]]);
});

test("any other use of defineFlag or its module is unreadable, never silently missed", async () => {
  const from = '"@photon-hq/example/define"';
  for (const text of [
    `${IMPORT}specs.map(defineFlag);`,
    `${IMPORT}const define = defineFlag;`,
    `${IMPORT}export { defineFlag };`,
    `import { defineFlag as declare } from ${from};\ndeclare({ key: "a-flag" });`,
    `import * as flags from ${from};\nconst { evaluateFlag } = flags;`,
    `import flags from ${from};`,
    `import flags = require(${from});`,
    `export * from ${from};`,
    `export * as flags from ${from};`,
    `export { defineFlag } from ${from};`,
    `const flags = await import(${from});`,
  ]) {
    const { flags, unreadable } = await read({ "src/a.ts": text });
    assert.deepEqual([flags, unreadable.map(({ kind }) => kind)], [[], ["flag-not-direct"]], text);
  }
});

/** A repository holding `files` in one commit, planned with this check alone. */
async function planned(t, files, target = "staging") {
  const dir = await mkdtemp(join(tmpdir(), "flags-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args) => (await promisify(execFile)("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args])).stdout;
  await git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  await git("add", ".");
  await git("commit", "-q", "-m", "A");
  const commit = (await git("rev-parse", "HEAD")).trim();
  const context = await plan({ git, repository: "example-org/example", target, commit, pr: 7, checks: [check], deployments: async () => ({}) });
  return { context, git };
}

test("it applies to a repository that names the module, on a pull request only", async (t) => {
  const files = { "src/flags.ts": `${IMPORT}${flag("")}` };
  const ids = ({ context }) => [context.checks.length, context.skipped.length, context.problems.length];
  assert.deepEqual(ids(await planned(t, files)), [1, 0, 0]);
  assert.deepEqual(ids(await planned(t, files, "production")), [0, 1, 0]);
  // Only a TypeScript file that is not a test counts.
  assert.deepEqual(ids(await planned(t, { "README.md": IMPORT, "src/a.ts": "export {};\n", "src/a.test.ts": IMPORT, "test/b.ts": IMPORT })), [0, 1, 0]);
});

test("a flag passes on the day it expires and fails the day after; an exemption waives it", async (t) => {
  const { context, git } = await planned(t, { "src/flags.ts": `${IMPORT}${flag('expires: "2027-01-31"')}` });
  const on = (today, config = context.config) =>
    runCheck({ ...check, evaluate: (ctx) => check.evaluate(ctx, today) }, { ...context, config }, { git, store: null, today });
  assert.equal((await on("2027-01-31")).status, "pass");
  const late = await on("2027-02-01");
  assert.equal(late.status, "fail");
  assert.equal(late.blocking, false);
  assert.deepEqual(late.findings.map(({ kind, key, location }) => [kind, key, location]), [["flag-expired", "area-feature", "src/flags.ts:2"]]);
  assert.match(late.findings[0].problem, /`area-feature` \(owner: team\) expired on 2027-01-31/);
  const exemptions = [{ check: check.id, key: "area-feature", reason: "Removed next week", expires: "2027-02-08" }];
  assert.equal((await on("2027-02-01", { ...context.config, exemptions })).status, "pass");
});

test("each finding names the flag and what to write instead", async (t) => {
  const { context, git } = await planned(t, { "src/flags.ts": `${IMPORT}${flag("expires: SOON, ...common")}specs.map(defineFlag);` });
  const { findings } = await runCheck(check, context, { git, store: null });
  assert.deepEqual(findings.map(({ kind, location }) => [kind, location]), [
    ["flag-not-literal", "src/flags.ts:2"], ["flag-not-object", "src/flags.ts:2"], ["flag-not-direct", "src/flags.ts:3"],
  ]);
  assert.match(findings[0].problem, /`expires` of `area-feature`/);
  assert.match(findings[0].action, /leave it out/);
});
