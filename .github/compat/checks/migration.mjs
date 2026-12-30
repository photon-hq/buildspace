// Migration check (ENG-5021): a migration may remove a table, column, type or
// enum value only when no version running in staging or production still has
// it in its drizzle schema; a migration already applied must not change; and
// one a pull request adds must be newer than the base's, or Drizzle skips it.
//
// The org-wide Squawk check (photon-hq/.github check-postgres-migrations.yml)
// bans every new DROP outright and is waived with the `allow-unsafe-migration`
// label. This check knows what runs, so it says when a DROP is safe, which is
// what the label needs, and fails when an older version still uses the object.
//
// Running versions are the commits deployment-ref.yaml declares (and, until
// ArgoCD confirms one, those before it) plus retained Restate revisions, which
// keep serving queued invocations on the new schema. Migrations are what
// meta/_journal.json lists, never every .sql file: merges leave files the
// journal does not run.
import { checkoutManifest, renderEnvironment, workloads } from "../manifest.mjs";
import { retained, revisionCommit } from "./call-allowlist.mjs";

const short = (sha) => (sha ?? "").slice(0, 7);
const bare = (name) => name.replace(/^public\./, "");
const JOURNAL = /^(?:(.*)\/)?meta\/_journal\.json$/;

/** The commit a retained revision's image names: its tag (as Kargo and the payload gate read it), or the digest a deployment-ref declared. */
export function imageCommit(image, deployment) {
  const tag = /:(?:main|master|sha)-([0-9a-f]{40})$/.exec(image ?? "")?.[1];
  if (tag) return tag;
  const digest = (image ?? "").split("@sha256:")[1];
  // ponytail: only the current deployment-ref's digests; walk its history if older pinned revisions come up undecided.
  return digest && deployment?.digests?.includes(digest) ? deployment.ref : undefined;
}

/** Reads a repository commit's drizzle PostgreSQL migrations, once each. */
function reader(ctx) {
  const trees = new Map();
  const files = new Map();
  const show = (sha, path) => {
    const key = `${sha}:${path}`;
    if (!files.has(key)) files.set(key, ctx.git("show", key).catch(() => undefined));
    return files.get(key);
  };
  return {
    /** Map<folder, { tags, when, blob, path, unreadable? }>; a folder is where the .sql files and meta/ are. */
    folders(sha) {
      if (!trees.has(sha)) trees.set(sha, (async () => {
        const blobs = new Map();
        for (const line of (await ctx.git("ls-tree", "-r", "-z", sha)).split("\0").filter(Boolean)) {
          const [info, path] = line.split("\t");
          blobs.set(path, info.split(" ")[2]);
        }
        const folders = new Map();
        for (const path of blobs.keys()) {
          const match = JOURNAL.exec(path);
          if (!match || path.split("/").includes("node_modules")) continue;
          const folder = match[1] ?? ".";
          const prefix = folder === "." ? "" : `${folder}/`;
          let journal;
          try {
            journal = JSON.parse(await show(sha, path));
            if (!Array.isArray(journal.entries) || !journal.entries.every((entry) => typeof entry?.tag === "string")) throw new Error("bad entries");
          } catch {
            // Only this commit's folder is undecided, not the whole check.
            folders.set(folder, { unreadable: true, tags: [], when: new Map(), blob: () => undefined, path: (file) => `${prefix}${file}` });
            continue;
          }
          if (journal.dialect !== "postgresql") continue;
          folders.set(folder, {
            tags: journal.entries.map((entry) => entry.tag),
            // drizzle-orm runs an entry whose `when` is past the last one the database applied, so `when` is part of what was applied.
            when: new Map(journal.entries.map((entry) => [entry.tag, entry.when])),
            blob: (file) => blobs.get(`${prefix}${file}`),
            path: (file) => `${prefix}${file}`,
          });
        }
        return folders;
      })());
      return trees.get(sha);
    },
    show,
    /**
     * The snapshot drizzle-kit wrote for `tag`, named after the tag's prefix;
     * undefined when it wrote none, null when one it wrote cannot be read. Keys
     * are version 7's (`public.<table>`): another version would never match, so it is unreadable.
     */
    async snapshot(sha, folder, tag) {
      const entry = (await this.folders(sha)).get(folder);
      if (!entry || !tag) return undefined;
      const file = `meta/${tag.split("_")[0]}_snapshot.json`;
      if (!entry.blob(file)) return undefined;
      const text = await show(sha, entry.path(file));
      if (text === undefined) return null;
      const object = (value) => value !== null && typeof value === "object";
      try {
        const snapshot = JSON.parse(text);
        return snapshot.version === "7" && object(snapshot.tables) && object(snapshot.enums) ? snapshot : null;
      } catch {
        return null;
      }
    },
    /**
     * The schema after `tag`: its snapshot, or the last one before it, as
     * drizzle-kit reads it (a hand-written migration may have none). undefined
     * when the commit has no such folder; null when no snapshot can be read.
     */
    async schema(sha, folder, tag) {
      const entry = (await this.folders(sha)).get(folder);
      if (!entry) return undefined;
      for (let index = entry.tags.indexOf(tag); index >= 0; index--) {
        const found = await this.snapshot(sha, folder, entry.tags[index]);
        if (found !== undefined) return found;
      }
      return null;
    },
    async latest(sha, folder) {
      const entry = (await this.folders(sha)).get(folder);
      return entry && this.schema(sha, folder, entry.tags.at(-1));
    },
    /**
     * Every value enum `type` had in the snapshots up to `tag`, back to where
     * it appeared. The expand step drops a value from the drizzle schema before
     * the rebuild drops it from the database, so the last snapshot alone misses it.
     * ponytail: a value an earlier rebuild already removed counts too; replay the SQL if that misfires.
     * null when a snapshot on the way cannot be read.
     */
    async held(sha, folder, tag, type) {
      const entry = (await this.folders(sha)).get(folder);
      const values = new Set();
      for (let index = entry?.tags.indexOf(tag) ?? -1; index >= 0; index--) {
        const found = await this.snapshot(sha, folder, entry.tags[index]);
        if (found === null) return null;
        if (!found) continue;
        if (!found.enums?.[type]) break;
        for (const value of found.enums[type].values) values.add(value);
      }
      return [...values];
    },
  };
}

/** The enum type of a snapshot column (an array of it too), or undefined for any other type. */
const enumOf = (snapshot, column) => {
  const key = `${column.typeSchema || "public"}.${column.type.replace(/(\[\])+$/, "")}`;
  return snapshot.enums?.[key] ? key : undefined;
};

const columns = (snapshot) => Object.values(snapshot?.tables ?? {})
  .flatMap((table) => Object.values(table.columns ?? {}).map((column) => ({ table: `${table.schema || "public"}.${table.name}`, column })));

/**
 * Whether a running schema still has what the migration removes: a list of
 * what it still has (empty: nothing). `held` is every value the database's
 * enum may hold before the migration, `after` the candidate's schema after it.
 */
export function stillHas(removal, running, { held = [], after }) {
  if (!running) return [];
  const tables = running.tables ?? {};
  switch (removal.op) {
    case "drop-table": return tables[removal.table] ? [bare(removal.table)] : [];
    case "drop-column": return tables[removal.table]?.columns?.[removal.column] ? [`${bare(removal.table)}.${removal.column}`] : [];
    case "drop-type": return running.enums?.[removal.type] ? [bare(removal.type)] : [];
    case "enum": {
      const kept = new Set(removal.values);
      const dropped = (held ?? []).filter((value) => !kept.has(value));
      const found = new Set();
      // Columns the running schema keeps as this enum, with values the new one lacks.
      for (const { column } of columns(running))
        if (enumOf(running, column) === removal.type)
          for (const value of running.enums[removal.type].values) if (!kept.has(value)) found.add(value);
      // Columns the new enum types, which the running schema keeps as text: it may write any dropped value.
      for (const { table, column } of columns(after)) {
        if (enumOf(after, column) !== removal.type) continue;
        const was = tables[table]?.columns?.[column.name];
        if (was && !enumOf(running, was)) for (const value of dropped) found.add(value);
      }
      return [...found].map((value) => `${bare(removal.type)} '${value}'`);
    }
    default: return [];
  }
}

const label = (removal) => removal.op === "drop-column" ? `${bare(removal.table)}.${removal.column}`
  : removal.op === "drop-table" ? bare(removal.table) : bare(removal.type);

/**
 * Every retained Restate revision of the apps in `environment`: { found: [{ app,
 * revision, sha?, image }], failed: [{ app, reason }] }. Without a version
 * label, every container's image counts, resolved or not: which one is the service is unknown.
 */
async function retainedRevisions(ctx, environment, deps) {
  const rendered = await deps.render(environment);
  const found = [];
  const failed = [];
  for (const app of ctx.apps) {
    if (!ctx.deployments[environment]?.[app]) continue;
    const objects = rendered.get(app);
    if (!Array.isArray(objects)) {
      failed.push({ app, reason: `${app} did not render in ${environment}: ${objects?.error ?? "not in application-manifest"}` });
      continue;
    }
    for (const workload of workloads(objects).filter(retained)) {
      const images = workload.containers.map((container) => container.image);
      const labelled = revisionCommit(workload);
      if (labelled) {
        found.push({ app, revision: workload.name, sha: labelled, image: images[0] });
        continue;
      }
      // An image that names no commit may be the service's: it stays unknown beside the ones that do.
      const seen = new Set();
      for (const image of images) {
        const sha = imageCommit(image, ctx.deployments[environment][app]);
        if (sha && seen.has(sha)) continue;
        if (sha) seen.add(sha);
        found.push({ app, revision: workload.name, sha, image });
      }
    }
  }
  return { found, failed };
}

/** Undecided findings that leave a running version unread for every removal; an unreadable snapshot counts per removal. */
const UNREAD = new Set(["history-unavailable", "commit-unavailable", "revisions-unreadable", "revision-unknown"]);

/**
 * The base a pull request's merge commit was made on. The event's base SHA can
 * be older, and would miss a migration that merged since.
 */
async function pullBase(ctx) {
  if (!ctx.base) return undefined;
  const [, first, second] = (await ctx.git("rev-list", "--parents", "-n", "1", ctx.commit)).trim().split(" ");
  return second && second === ctx.head ? first : ctx.base;
}

async function evaluate(ctx, deps) {
  const findings = [];
  const inconclusive = [];
  const unmet = [];
  const passed = [];
  const read = reader(ctx);
  const candidate = await read.folders(ctx.commit);
  if (!candidate.size) return { findings, inconclusive, unmet, passed };

  // The versions each environment runs: declared commits, then retained revisions.
  const declared = [];
  for (const environment of ctx.environments)
    for (const app of ctx.apps) {
      if (!ctx.deployments[environment]?.[app]) continue;
      const { commits, previousUnknown } = await ctx.runningCommits(environment, app);
      if (previousUnknown) inconclusive.push({ kind: "history-unavailable", key: `${environment}/${app}`, app, environment, sha: commits[0] });
      for (const sha of commits) {
        if (await ctx.hasCommit(sha)) declared.push({ environment, app, sha });
        else inconclusive.push({ kind: "commit-unavailable", key: `${environment}/${app}@${sha}`, app, environment, sha });
      }
    }

  // A pull request is checked for what it changes; a promotion for what the environment has not applied.
  const base = await pullBase(ctx);
  const references = base ? [{ sha: base }] : declared;
  const unreadable = (folder, where) => {
    const key = `${folder}@${where.sha}`;
    if (!inconclusive.some((finding) => finding.key === key)) inconclusive.push({ kind: "snapshot-unreadable", key, folder, ...where });
  };
  for (const [folder, entry] of candidate) if (entry.unreadable) unreadable(folder, { sha: ctx.commit });
  // A rollback runs a commit that lacks the running one's newer migrations; the running-commit check reports it.
  const eligible = [];
  for (const reference of references)
    if (base || await ctx.isAncestor(reference.sha, ctx.commit)) eligible.push(reference);
  const edited = new Map();
  for (const reference of eligible) {
    for (const [folder, applied] of await read.folders(reference.sha)) {
      const now = candidate.get(folder);
      if (now?.unreadable) continue;
      if (applied.unreadable) {
        unreadable(folder, { environment: reference.environment, app: reference.app, sha: reference.sha });
        continue;
      }
      for (const tag of applied.tags) {
        const file = applied.path(`${tag}.sql`);
        const removed = !now?.tags.includes(tag);
        if (!removed && now.blob(`${tag}.sql`) === applied.blob(`${tag}.sql`) && now.when.get(tag) === applied.when.get(tag)) continue;
        if (!edited.has(file)) edited.set(file, { kind: "migration-edited", key: `${folder}/${tag}`, migration: tag, location: file, removed, against: [] });
        edited.get(file).against.push({ environment: reference.environment, sha: reference.sha });
      }
      // Pull requests only: once merged, a migration cannot be generated again.
      if (!base || !now) continue;
      const [latest, last] = [...applied.when].reduce((a, b) => b[1] > a[1] ? b : a, ["", -Infinity]);
      for (const tag of now.tags)
        if (!applied.when.has(tag) && now.when.get(tag) <= last)
          findings.push({ kind: "migration-skipped", key: `${folder}/${tag}`, migration: tag, location: now.path(`${tag}.sql`), latest });
    }
  }
  findings.push(...edited.values());

  const added = [];
  for (const [folder, entry] of candidate) {
    const folders = await Promise.all(eligible.map(async (reference) => (await read.folders(reference.sha)).get(folder)));
    // What an unreadable journal applied is unknown: that version is undecided, the others still decide.
    const readable = folders.filter((found) => !found?.unreadable);
    if (folders.length && !readable.length) continue;
    const applied = readable.map((found) => found?.tags ?? []);
    entry.tags.forEach((tag, index) => {
      if (applied.length && applied.some((tags) => !tags.includes(tag))) added.push({ folder, tag, index, entry });
    });
  }

  const removals = [];
  for (const { folder, tag, index, entry } of added) {
    const location = entry.path(`${tag}.sql`);
    const sql = await read.show(ctx.commit, location);
    if (sql === undefined) {
      inconclusive.push({ kind: "sql-missing", key: `${folder}/${tag}`, migration: tag, location });
      continue;
    }
    let found;
    try {
      found = await deps.removals(sql);
    } catch (error) {
      inconclusive.push({ kind: "parse-failed", key: `${folder}/${tag}`, migration: tag, location, reason: error.message.split("\n")[0] });
      continue;
    }
    for (const removal of found) {
      if (removal.op === "dynamic") inconclusive.push({ kind: "dynamic-sql", key: `${folder}/${tag}:${removal.line}`, migration: tag, location: `${location}:${removal.line}` });
      else removals.push({ ...removal, folder, tag, location: `${location}:${removal.line}`, before: entry.tags[index - 1] });
    }
  }
  if (!removals.length) return { findings, inconclusive, unmet, passed };

  const versions = [...declared];
  for (const environment of ctx.environments) {
    if (!ctx.apps.some((app) => ctx.deployments[environment]?.[app])) continue;
    let revisions;
    try {
      revisions = await retainedRevisions(ctx, environment, deps);
    } catch (error) {
      inconclusive.push({ kind: "revisions-unreadable", key: `${environment}/revisions`, environment, reason: error.message.split("\n")[0] });
      continue;
    }
    for (const { app, reason } of revisions.failed)
      inconclusive.push({ kind: "revisions-unreadable", key: `${environment}/${app}/revisions`, environment, app, reason });
    for (const revision of revisions.found) {
      const where = { environment, app: revision.app, revision: revision.revision };
      if (!revision.sha) inconclusive.push({ kind: "revision-unknown", key: `${environment}/${revision.revision}`, ...where, image: revision.image });
      else if (!(await ctx.hasCommit(revision.sha))) inconclusive.push({ kind: "commit-unavailable", key: `${environment}/${revision.app}@${revision.sha}`, ...where, sha: revision.sha });
      else versions.push({ ...where, sha: revision.sha });
    }
  }

  for (const removal of removals) {
    // A version whose schema cannot be read leaves this removal undecided, never safe.
    let unread = false;
    const unreadableHere = (where) => {
      unread = true;
      unreadable(removal.folder, where);
    };
    const schemas = removal.op !== "enum" ? {} : {
      held: await read.held(ctx.commit, removal.folder, removal.before, removal.type),
      after: await read.schema(ctx.commit, removal.folder, removal.tag),
    };
    if (schemas.after === null || schemas.held === null) unreadableHere({ sha: ctx.commit });
    const users = [];
    let objects = new Set();
    for (const version of versions) {
      const running = await read.latest(version.sha, removal.folder);
      if (running === null) unreadableHere({ environment: version.environment, app: version.app, revision: version.revision, sha: version.sha });
      const has = stillHas(removal, running, schemas);
      if (!has.length) continue;
      users.push({ environment: version.environment, sha: version.sha, revision: version.revision, app: version.app });
      objects = new Set([...objects, ...has]);
    }
    const object = objects.size ? [...objects].join(", ") : label(removal);
    const base = { key: `${removal.folder}/${removal.tag}/${label(removal)}`, migration: removal.tag, op: removal.op, object, location: removal.location };
    if (users.length) {
      findings.push({ kind: "still-used", ...base, users });
      for (const user of users) unmet.push({ type: "not-running", environment: user.environment, app: user.app, commit: user.sha });
    } else {
      // Safe only when every running version was read.
      if (unread || inconclusive.some((finding) => UNREAD.has(finding.kind))) continue;
      // An enum rebuilt with no value gone removes nothing.
      if (removal.op === "enum" && !(schemas.held ?? []).some((value) => !removal.values.includes(value))) continue;
      const checked = versions.map((version) => `${version.environment} ${version.revision ? `${version.revision} ` : ""}\`${short(version.sha)}\``);
      passed.push({ key: base.key, location: removal.location,
        note: `no running version uses \`${object}\`${removal.op === "enum" ? "'s removed values" : ""} (${checked.join(", ") || "nothing runs"}). `
          + "This vouches for the DROP alone: the `allow-unsafe-migration` label waives every Squawk rule" });
    }
  }
  return { findings, inconclusive, unmet, passed };
}

const users = (finding) => (finding.users ?? []).map((user) =>
  `${user.environment} ${user.app}${user.revision ? ` Restate revision \`${user.revision}\`` : ""} at \`${short(user.sha)}\``).join(", ");
const against = (finding) => (finding.against ?? []).map((entry) => entry.environment ? `${entry.environment} \`${short(entry.sha)}\`` : `the base \`${short(entry.sha)}\``).join(", ");

const GUIDANCE = {
  "still-used": (finding) => ({
    problem: `\`${finding.migration}\` removes \`${finding.object}\`, which the schema of ${users(finding)} still has; that version breaks once this migration runs`,
    action: finding.op === "enum"
      ? "First release a version that drops the value from the enum in the drizzle schema and stops writing it, with a migration that leaves the type alone; rebuild the enum after that version runs in staging and production, Restate revisions included"
      : "First release a version that removes it from the drizzle schema and the code (its migration only relaxes, e.g. DROP NOT NULL); merge and promote this migration after that version runs in staging and production, Restate revisions included",
  }),
  "migration-edited": (finding) => ({
    problem: `\`${finding.migration}\` is ${finding.removed ? "no longer in meta/_journal.json" : "changed"}, but ${against(finding)} already has it`,
    action: "A database that applied it never runs it again: restore it as it was, and put the change in a new migration",
  }),
  "migration-skipped": (finding) => ({
    problem: `\`${finding.migration}\` is older than \`${finding.latest}\` on the base, so Drizzle silently skips it`,
    action: "Merge the base, keep its `meta/`, delete this migration's SQL, then run `drizzle-kit generate` again",
  }),
  "sql-missing": (finding) => ({
    problem: `\`${finding.migration}\` is in meta/_journal.json, but its SQL file is missing`,
    action: "Add the file drizzle-kit wrote, or remove the entry; drizzle-kit migrate would fail on it too",
  }),
  "parse-failed": (finding) => ({
    problem: `\`${finding.migration}\` does not parse as PostgreSQL: ${finding.reason}`,
    action: "Fix the SQL; drizzle-kit migrate would fail on it too",
  }),
  "dynamic-sql": (finding) => ({
    problem: `\`${finding.migration}\` builds SQL at run time (EXECUTE), so what it removes is unknown`,
    action: "Write the DROP as plain SQL, or exempt this finding with the reason it is safe",
  }),
  "revisions-unreadable": (finding) => ({
    problem: `The Restate revisions ${finding.environment} keeps could not be read: ${finding.reason}`,
    action: "Re-run",
  }),
  "revision-unknown": (finding) => ({
    problem: `${finding.environment} keeps Restate revision \`${finding.revision}\` of ${finding.app}, whose image \`${finding.image}\` names no commit`,
    action: "Check by hand that its schema does not have what this migration removes, or remove the revision once Restate no longer needs it",
  }),
  "snapshot-unreadable": (finding) => ({
    problem: `The drizzle-kit journal or snapshot of \`${finding.folder}\` could not be read at \`${short(finding.sha)}\`${finding.environment ? `, which ${finding.environment} runs` : ""}`,
    action: "Check that meta/_journal.json parses and meta/ holds drizzle-kit's version 7 snapshots",
  }),
  "commit-unavailable": (finding) => ({
    problem: `${finding.environment} runs ${finding.app}${finding.revision ? ` (Restate revision \`${finding.revision}\`)` : ""} at \`${short(finding.sha)}\`, which this repository does not have`,
    action: "Push the branch that holds it, or correct application-manifest",
  }),
  "history-unavailable": (finding) => ({
    problem: `${finding.environment} may still run ${finding.app} at a commit before \`${short(finding.sha)}\` that could not be read`,
    action: "Re-run",
  }),
};

const DEFAULTS = {
  removals: async (sql) => (await import("../migration/sql.mjs")).migrationRemovals(sql),
  // The manifest is read only when a migration removes something.
  render: async (ctx, environment) => renderEnvironment(await checkoutManifest(ctx, "main"), environment),
};

/** The check, with what it reads replaceable for tests. */
export function migration(overrides = {}) {
  const deps = { ...DEFAULTS, ...overrides };
  return {
    id: "migration",
    title: "Migration",
    mode: "hint",
    // main reaches production next, so a merge already looks at production.
    environments: { staging: ["staging", "production"], production: ["production"] },
    applies: (repo) => repo.apps.length > 0 && repo.paths.some((path) => JOURNAL.test(path)),
    evaluate(ctx) {
      const renders = new Map();
      const render = (environment) => {
        if (!renders.has(environment)) renders.set(environment, deps.render(ctx, environment));
        return renders.get(environment);
      };
      return evaluate(ctx, { ...deps, render });
    },
    guidance: GUIDANCE,
  };
}

export default migration();
