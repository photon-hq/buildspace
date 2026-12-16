import { appendFile, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import semver from "semver";
import {
  cached, collect, GITHUB_PACKAGES, keepRelease, NPMJS, packedScripts, readTarballManifest, registryMetadata, registryTarball, releasedAsPacked,
  releasedUsage, releaseNames, reportedPackages, stagingVersion, stampSource, writeInArchive,
} from "./package-artifacts.mjs";
import { crateVersionFindings, releasedCrates, resolveCandidate } from "./package-promotion.mjs";
import { crateTable, packageTable, publish, pullRequestMoved, releaseNotes, upsertComment, waitForCi } from "./package-publish.mjs";
import {
  bumpNotes, releaseAsRaised, releaseBump, releaseChanges, requireLevel, sourceCommit, tagVersion, unchangedBump, versionComment,
} from "./release-version.mjs";

export {
  sha256,
  integrity,
  exec,
  notFound,
  registryMetadata,
  readTarballManifest,
  packedScripts,
  readArchive,
  replaceInArchive,
  writeInArchive,
  releasedAsPacked,
  releasedUsage,
  samePackage,
  keepRelease,
  reportedPackages,
  stampSource,
  readCrate,
  bumpProblem,
  publishOrder,
  releaseNames,
  collect,
  readManifest,
  verifyManifest,
} from "./package-artifacts.mjs";
export {
  ciStatus,
  waitForCi,
  tagCommit,
  changesSince,
  releaseNotes,
  ensureTag,
  ensureRelease,
  publishedIntegrity,
  publish,
  upsertComment,
  pullRequestMoved,
} from "./package-publish.mjs";
export {
  dependencyFindings,
  releasedCrates,
  crateVersionFindings,
  workspaceManifest,
  crateDependencyFindings,
  stagedBuild,
  latestStagingBuild,
  requireReviewers,
  resolveCandidate,
} from "./package-promotion.mjs";

async function summarize(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

async function outputs(values) {
  if (process.env.GITHUB_OUTPUT)
    await appendFile(
      process.env.GITHUB_OUTPUT,
      Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join("")
    );
}

/**
 * What the packages packed in `directory` use of other services' APIs. A
 * package whose scripts run nothing, such as a service's API types, uses and
 * provides nothing, whichever project of the checkout shares its name, so it
 * gets the empty list; when every package is such, the checkout is not
 * analyzed. A project that cannot be analyzed costs only its own list; if the
 * analysis cannot run at all, the release goes on and every package is
 * published without one.
 */
async function usageLists(checkout, directory) {
  try {
    const { emptyManifest, packageManifests, runsNothing } = await import("../compat/proto-usage/proto-usage.mjs");
    const packages = (await readdir(directory)).filter((file) => file.endsWith(".tgz")).sort().map((file) => join(directory, file));
    const idle = packages.filter((path) => packedScripts(path).every(([name, text]) => runsNothing(name, text))).map(readTarballManifest);
    const lists = idle.length < packages.length ? packageManifests(checkout, { warn: (message) => console.log(`::warning::${message}`) }) : new Map();
    for (const { name, version } of idle) lists.set(name, emptyManifest(name, version));
    if (idle.length && idle.length === packages.length)
      console.log("::notice::No package runs any code, so each gets the empty usage list and the checkout is not analyzed");
    else if (idle.length)
      console.log(`::notice::The empty usage list goes to ${idle.map(({ name }) => name).join(", ")}, which run${idle.length === 1 ? "s" : ""} no code`);
    return lists;
  } catch (error) {
    console.log(`::warning::The usage lists (dist/proto-usage.json) could not be made: ${error.message}`);
    return new Map();
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      channel: { type: "string" },
      "crate-directory": { type: "string" },
      crates: { type: "string" },
      directory: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "approved-by": { type: "string", default: "" },
      merged: { type: "string", default: "false" },
      "git-head": { type: "string" },
      packages: { type: "string", default: "" },
      bump: { type: "string" },
      environment: { type: "string" },
      "image-tag": { type: "string", default: "" },
      output: { type: "string" },
      package: { type: "string", default: "" },
      "package-selection": { type: "string", default: "" },
      paths: { type: "string", default: "" },
      production: { type: "string" },
      "proto-usage": { type: "string" },
      "signer-workflow": { type: "string" },
      suffix: { type: "string" },
      "tag-prefix": { type: "string", default: "" },
      "production-tag-prefix": { type: "string", default: "" },
      registry: { type: "string", default: GITHUB_PACKAGES },
      "required-level": { type: "string", default: "" },
      "timeout-minutes": { type: "string", default: "20" },
      unchanged: { type: "string", default: "" },
      version: { type: "string", default: "" },
      "version-files": { type: "string", default: "" },
      workflow: { type: "string" },
    },
  });
  const env = process.env;
  const repository = env.GITHUB_REPOSITORY;
  const runUrl = `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`;
  const crates = values.crates?.split(/\s+/).filter(Boolean);
  // The version job's bump, raised to the level the build's level-check
  // script reported. The build ran repository code, so every job that uses
  // the level checks it and applies it to the version job's bump itself.
  const levelled = (bump) => {
    const required = values["required-level"].trim();
    if (!required) return bump;
    const { productionTagPrefix: prefix } = releaseNames({ repository, productionTagPrefix: values["production-tag-prefix"] });
    return requireLevel(bump, required, bump.from == null ? undefined : tagVersion(bump.from, prefix));
  };
  // The levelled bump, kept at the latest release when the build found every
  // package holds that release's files. Only the build can tell, so a job that
  // writes takes its word; promotion still publishes nothing but those files.
  const settled = (bump) => {
    const unchanged = values.unchanged.trim();
    if (!["", "true", "false"].includes(unchanged)) throw new Error(`The build reported unchanged "${unchanged.slice(0, 40)}"; report true or false`);
    const result = levelled(bump);
    if (unchanged !== "true") return result;
    const { productionTagPrefix: prefix } = releaseNames({ repository, productionTagPrefix: values["production-tag-prefix"] });
    return unchangedBump(result, result.from == null ? undefined : tagVersion(result.from, prefix));
  };
  switch (positionals[0]) {
    case "wait-ci":
      await waitForCi({
        repository,
        sha: env.GITHUB_SHA,
        workflow: values.workflow,
        timeoutMs: Number(values["timeout-minutes"]) * 60_000,
      });
      console.log(`${values.workflow} passed on ${env.GITHUB_SHA}`);
      return;
    case "version": {
      const { productionTagPrefix: prefix } = releaseNames({ repository, productionTagPrefix: values["production-tag-prefix"] });
      const paths = values.paths.split(/\s+/).filter(Boolean);
      const pending = env.GITHUB_EVENT_NAME === "pull_request"
        ? JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8")).pull_request
        : undefined;
      const bump = releaseBump(releaseChanges({ repository, prefix, paths, head: env.GITHUB_SHA, pending }));
      for (const warning of bump.warnings) console.log(`::warning::${warning}`);
      await summarize(bumpNotes(bump, repository).join("\n"));
      await outputs({
        version: bump.version,
        bump: JSON.stringify(bump),
        "source-commit": sourceCommit({ head: env.GITHUB_SHA, paths }),
      });
      return;
    }
    case "require-level": {
      const computed = JSON.parse(values.bump);
      const bump = levelled(computed);
      for (const warning of bump.warnings.slice(computed.warnings.length)) console.log(`::warning::${warning}`);
      if (bump.version !== computed.version) await summarize(bumpNotes(bump, repository).join("\n"));
      else if (bump.required)
        await summarize(`The level check requires ${bump.required === "none" ? "no" : `a ${bump.required}`} release; the version stays \`${bump.version}\`.`);
      await outputs({ version: bump.version, bump: JSON.stringify(bump), "required-level": bump.required ?? "" });
      return;
    }
    case "stamp": {
      const bump = JSON.parse(values.bump);
      const directory = resolve(values.production);
      const lookup = cached(registryMetadata(values.registry));
      const kept = await releasedAsPacked({ bump, directory, lookup });
      for (const name of kept)
        console.log(`::notice::${name} is released with exactly these files; it is left as packed so it still matches its release`);
      let usage;
      if (values["proto-usage"]) {
        usage = await usageLists(resolve(values["proto-usage"]), directory);
        // A version already released keeps the list it was released with, so the build still matches its release.
        for (const [name, list] of await releasedUsage({ bump, directory, lookup, download: registryTarball(values.registry) })) {
          console.log(`::notice::${name} is already released; it keeps the usage list it was released with${list ? "" : " (none)"}`);
          usage.set(name, list);
        }
      }
      await stampSource({ directory, gitHead: values["git-head"], repository, kept, usage, source: values.registry !== NPMJS, log: console.log });
      return;
    }
    case "unchanged": {
      const bump = JSON.parse(values.bump);
      const { productionTagPrefix: prefix } = releaseNames({ repository, productionTagPrefix: values["production-tag-prefix"] });
      // A first release has nothing to compare with; a build no change counts toward already keeps its release.
      const base = bump.from == null || bump.level === "none" ? undefined : tagVersion(bump.from, prefix);
      if (base && releaseAsRaised(bump, base))
        console.log(`::notice::A Release-As asks for ${bump.version}, more than the changes since ${bump.from}; it is released whether or not any file changed`);
      const versionFiles = values["version-files"].split(/\s+/).filter(Boolean);
      const outside = versionFiles.find((path) => path.startsWith("/") || path.split("/").includes(".."));
      if (outside) throw new Error(`version-files names "${outside.slice(0, 80)}"; name a path inside the package, such as dist/version.js`);
      const kept = Boolean(base) && !releaseAsRaised(bump, base) && await keepRelease({
        directory: resolve(values.production),
        version: base,
        versionFiles,
        lookup: cached(registryMetadata(values.registry)),
        download: registryTarball(values.registry),
      });
      if (!kept) {
        await outputs({ unchanged: "false" });
        return;
      }
      const unchanged = unchangedBump(bump, base);
      console.log(`::notice::Every package holds the same files as ${bump.from}, apart from the version; the build keeps that release and releases nothing`);
      await summarize(bumpNotes(unchanged, repository).join("\n"));
      await outputs({ unchanged: "true", bump: JSON.stringify(unchanged) });
      return;
    }
    case "comment": {
      const pull = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
      if (!pull?.number) throw new Error("Only a pull request run comments its version");
      const names = releaseNames({ repository, packageInput: values.package, packageSelection: values["package-selection"], registryUrl: values.registry });
      const body = versionComment({
        bump: settled(JSON.parse(values.bump)),
        number: pull.number,
        packages: reportedPackages(values.packages, names),
        repository,
        head: pull.head.sha,
      });
      try {
        if (pullRequestMoved({ repository, pull })) {
          console.log("The pull request changed after this run started; leaving the version comment alone");
          return;
        }
        console.log(`Version comment ${upsertComment({ repository, number: pull.number, key: `package-version:${names.primary}`, body })}`);
      } catch (error) {
        if (!/HTTP 403/.test(String(error?.stderr ?? ""))) throw error;
        console.log("::warning::Grant pull-requests: write to the stage call to comment on pull requests what merging publishes");
      }
      return;
    }
    case "collect": {
      const manifest = await collect({
        productionDirectory: resolve(values.production),
        crateDirectory: values["crate-directory"] && resolve(values["crate-directory"]),
        crates: crates ?? [],
        suffix: values.suffix,
        bump: JSON.parse(values.bump ?? "null"),
        sourceSha: env.GITHUB_SHA,
        repository,
        packageInput: values.package,
        packageSelection: values["package-selection"],
        tagPrefix: values["tag-prefix"],
        productionTagPrefix: values["production-tag-prefix"],
        registryUrl: values.registry,
        output: resolve(values.output),
        runUrl,
        log: console.log,
      });
      const warnings = [];
      const lookup = cached(registryMetadata(manifest.registry));
      for (const pkg of manifest.packages) {
        const { version, integrity: packed } = pkg.production;
        const metadata = await lookup(pkg.name);
        const released = metadata.versions[version];
        const latest = metadata["dist-tags"].latest;
        if (released ? released.dist?.integrity !== packed : latest && !semver.gt(version, latest))
          warnings.push(`${pkg.name}@${version} cannot be promoted: ${released ? "it is released with other contents" : `latest is ${latest}`}. Merge a change inside the build's paths, or a Release-As, and stage again.`);
      }
      const crateHistory = releasedCrates({ repository, latest: (await lookup(manifest.package))["dist-tags"].latest });
      const findings = await crateVersionFindings(manifest, resolve(values.output), crateHistory);
      for (const warning of warnings) console.log(`::warning::${warning}`);
      if (findings.length)
        throw new Error(`This build cannot be staged:\n${findings.map((finding) => `- ${finding}`).join("\n")}`);
      const primary = manifest.packages.find(({ name }) => name === manifest.package);
      await summarize(
        [
          "### Staged packages",
          "",
          ...packageTable(manifest, ["production"]),
          ...crateTable(manifest, manifest.stagingTag),
          "",
          `Promote with \`staging-version: ${stagingVersion(manifest)}\`.`,
          ...warnings.map((warning) => `\n> [!WARNING]\n> ${warning}`),
        ].join("\n")
      );
      await outputs({
        "staging-version": stagingVersion(manifest),
        "production-version": primary.production.version,
        packages: manifest.packages.map(({ name }) => name).join(" "),
      });
      return;
    }
    case "publish": {
      const { tag } = await publish({
        directory: resolve(values.directory),
        channel: values.channel,
        dryRun: values["dry-run"],
        repository,
        sourceSha: values.channel === "staging" ? env.GITHUB_SHA : undefined,
        packageInput: values.package,
        packageSelection: values["package-selection"],
        tagPrefix: values["tag-prefix"],
        productionTagPrefix: values["production-tag-prefix"],
        registryUrl: values.registry,
        crates,
        runId: env.GITHUB_RUN_ID,
        runAttempt: env.GITHUB_RUN_ATTEMPT,
        bump: values.bump && settled(JSON.parse(values.bump)),
      });
      await summarize(values["dry-run"] ? `Verified the local ${values.channel} publish plan; nothing published.` : `Published ${values.channel} release [\`${tag}\`](${env.GITHUB_SERVER_URL}/${repository}/releases/tag/${tag}).`);
      return;
    }
    case "resolve": {
      const { manifest, changes, pending } = await resolveCandidate({
        repository,
        packageInput: values.package,
        packageSelection: values["package-selection"],
        tagPrefix: values["tag-prefix"],
        productionTagPrefix: values["production-tag-prefix"],
        registryUrl: values.registry,
        version: values.version,
        imageTag: values["image-tag"],
        approvedBy: values["approved-by"],
        merged: values.merged === "true",
        environment: values.environment,
        signerWorkflow: values["signer-workflow"],
        output: resolve(values.output),
      });
      if (!manifest) {
        await summarize("### Nothing to release\n\nPackages are staged from `main`; a hotfix image releases none.");
        await outputs({ pending, version: "" });
        return;
      }
      await summarize(
        pending
          ? [
              `### Promote \`${manifest.stagingTag}\` to production`,
              "",
              releaseNotes(manifest, "production", changes),
              values["approved-by"]
                ? `Dispatched by \`${values["approved-by"]}\`, whose dispatch is the approval: these exact files are published under \`latest\`.`
                : values.merged === "true"
                  ? "Merged to `main`, whose pull request review is the approval: these exact files are published under `latest`."
                  : "Approve the deployment to publish these exact files under `latest`.",
            ].join("\n")
          : [
              `### \`${manifest.stagingTag}\` is already released`,
              "",
              ...packageTable(manifest, ["production"]),
              "",
              `Every candidate is published with these contents as \`${manifest.productionTag}\`. Nothing to publish.`,
            ].join("\n")
      );
      await outputs({
        pending,
        version: manifest.packages.find(({ name }) => name === manifest.package).production.version,
      });
      return;
    }
    default:
      throw new Error("Usage: package-release.mjs wait-ci|version|require-level|stamp|unchanged|collect|publish|resolve|comment [options]");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`::error::${error.message.replaceAll("\n", "%0A")}`);
    process.exitCode = 1;
  }
}
