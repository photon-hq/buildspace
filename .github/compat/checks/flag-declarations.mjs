// Flag declarations (ENG-5859): every pull request reports a feature flag past
// its `expires` date until the flag is removed or the date is moved, and a
// declaration CI cannot read because it is not written as literals. Dates are
// compared in UTC; a flag still passes on the day it names. A promotion is not
// checked, so a date never holds back a release.
import { expired } from "../config.mjs";

const TEST = /(^|\/)(tests?|__tests__|__mocks__|e2e|fixtures)\/|\.(test|spec)\.[mc]?tsx?$/;

/** A commit's TypeScript files, tests aside, that name the module `defineFlag` comes from. */
export const flagFiles = (git, commit) =>
  git("grep", "-lzE", "@photon-hq/[a-z0-9-]+/define", commit, "--", "*.ts", "*.tsx", "*.mts", "*.cts").then(
    (out) => out.split("\0").filter(Boolean).map((entry) => entry.slice(commit.length + 1)).filter((path) => !TEST.test(path)),
    // git grep exits 1 when nothing matches.
    (error) => error.code === 1 ? [] : Promise.reject(error),
  );

const flagName = (finding) => finding.key ? `\`${finding.key}\`` : "a flag";
const VALUES = { requires: "a list of plain strings", expires: "a plain string, or leave it out" };

export default {
  id: "flag-declarations",
  title: "Flag declarations",
  mode: "hint",
  applies: async ({ target, git, commit }) => target !== "production" && (await flagFiles(git, commit)).length > 0,

  async evaluate(ctx, today = new Date().toISOString().slice(0, 10)) {
    // Loaded when used: it needs TypeScript, which only this check's job installs.
    const { flagsAt } = await import("../flags.mjs");
    const { flags, unreadable } = await flagsAt({
      files: await flagFiles(ctx.git, ctx.commit),
      read: (path) => ctx.git("show", `${ctx.commit}:${path}`),
    });
    const late = flags.filter((flag) => expired(flag, today)).map(({ requires, ...flag }) => ({ kind: "flag-expired", ...flag }));
    return { findings: [...late, ...unreadable].map(({ file, line, ...finding }) => ({ ...finding, location: `${file}:${line}` })) };
  },

  guidance: {
    "flag-expired": (finding) => ({
      problem: `The flag \`${finding.key}\`${finding.owner ? ` (owner: ${finding.owner})` : ""} expired on ${finding.expires}`,
      action: "Remove the flag and the code path it no longer selects, or set a later `expires` if it is still needed",
    }),
    "flag-not-literal": (finding) => ({
      problem: `The \`${finding.field}\` of ${flagName(finding)} is not a literal, so it can't be read from source`,
      action: `Write it as ${VALUES[finding.field] ?? "a plain string"}`,
    }),
    "flag-not-object": (finding) => ({
      problem: `The definition of ${flagName(finding)} is not one plain object, so it can't be read from source`,
      action: "Write every field in the object passed to `defineFlag`, without a variable, spread or computed name",
    }),
    "flag-not-direct": () => ({
      problem: "`defineFlag` is used here other than by importing it by name and calling it, so the flags it declares can't be read from source",
      action: "Write `import { defineFlag }` from the package and call it where the flag is declared",
    }),
  },
};
