// The deploy-time producer (ENG-5853): the usage list of every commit staging
// and production run, computed once and written to the S3 cache, so checks
// read it instead of analyzing it. application-manifest runs it on every
// push to main that changes what is deployed; entries already cached are skipped.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ENVIRONMENTS } from "../package-consumers/consumers.mjs";
import { CHECKS } from "./checks/index.mjs";
import { CONFIG_PATH, parseConfig } from "./config.mjs";
import { checkContext } from "./compat.mjs";
import { revisionCommit } from "./checks/call-allowlist.mjs";
import { checkoutManifest, deploymentsIn, renderEnvironment, workloads } from "./manifest.mjs";
import { MANIFEST } from "./running.mjs";
import { usageOf } from "./usage.mjs";

export async function produce({
  api, git, store, log = console.log,
  checkout = checkoutManifest, read = deploymentsIn, render = renderEnvironment, usage = usageOf,
}) {
  // One checkout says what is deployed and renders it, so the two cannot be of different commits.
  const dir = await checkout({ repository: MANIFEST, git }, "main");
  const deployments = await read(dir);
  const context = { repository: MANIFEST, deployments, apps: [], config: { apps: {}, exemptions: [] } };
  const ctx = checkContext(context, { id: "produce" }, { api, git, store });
  const text = await readFile(join(dir, CONFIG_PATH), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
  const unanalyzed = new Set(parseConfig(text, { apps: [], checks: CHECKS.map((check) => check.id) }).unanalyzed);
  const seen = new Set();
  let failed = 0;
  for (const [environment] of ENVIRONMENTS) {
    const rendered = await render(dir, environment);
    for (const [app, deployment] of Object.entries(deployments[environment] ?? {})) {
      if (unanalyzed.has(deployment.repository)) {
        log(`${environment}/${app}: not analyzed, ${CONFIG_PATH} lists ${deployment.repository} as unanalyzed`);
        continue;
      }
      const running = await ctx.runningCommits(environment, app)
        .catch((error) => ({ commits: [deployment.ref], previousUnknown: true, reason: error.message.split("\n")[0] }));
      // What else may still run is unknown: cache what is known, and the next run tries again.
      if (running.previousUnknown) {
        failed++;
        log(`::warning::${environment}/${app}: the commits it ran before are unknown${running.reason ? ` (${running.reason})` : ""}`);
      }
      const objects = rendered.get(app);
      if (objects?.error) {
        failed++;
        log(`::warning::${environment}/${app} does not render, so its retained revisions are unknown: ${objects.error}`);
      }
      // Retained Restate revisions still run their own commits.
      const retained = Array.isArray(objects) ? workloads(objects).map(revisionCommit).filter(Boolean) : [];
      for (const sha of new Set([...running.commits, ...retained])) {
        const id = `${deployment.repository}@${sha}`;
        if (seen.has(id)) continue;
        seen.add(id);
        try {
          const result = await usage(ctx, deployment.repository, sha);
          if (result?.transient) throw new Error("a wrapper could not be analyzed; retried on the next run");
          log(`${id}: cached`);
        } catch (error) {
          failed++;
          log(`::warning::${id}: ${error.message.split("\n")[0]}`);
        }
      }
    }
  }
  return { commits: seen.size, failed };
}
