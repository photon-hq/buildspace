import childProcess from "node:child_process";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const fixture = JSON.parse(readFileSync(process.env.RELEASE_CLI_FIXTURE, "utf8"));
const execute = childProcess.execFileSync;

childProcess.execFileSync = (command, args, options) => {
  if (command === "tar") return execute(command, args, options);
  if (command === "git") {
    const operation = args[2];
    if (operation === "tag") return "v0.1.0\n";
    if (operation === "merge-base") {
      if (fixture.older) throw Object.assign(new Error("Command failed: git merge-base"), { status: 1 });
      return "";
    }
    if (operation === "log") {
      const paths = args.slice(args.indexOf("--") + 1);
      const commits = fixture.commits
        .filter((commit) => !paths.length || commit.paths.some((file) => paths.some((path) => file === path || file.startsWith(`${path}/`))))
        .slice(0, args.includes("-1") ? 1 : undefined);
      if (args.includes("--format=%H")) return commits.map(({ sha }) => `${sha}\n`).join("");
      return commits.map(({ sha, subject, body = "" }) => `${sha}\0${subject}\0${body}\x1e\n`).join("");
    }
  }
  if (command === "gh" && args[0] === "api" && args[1] === "graphql")
    return JSON.stringify({ data: { repository: {} } });
  if (command === "gh" && args[0] === "api") {
    if (fixture.calls) appendFileSync(fixture.calls, `${JSON.stringify(args)}\n`);
    if (fixture.forbidden)
      throw Object.assign(new Error("Command failed: gh api"), { stderr: "gh: Resource not accessible by integration (HTTP 403)" });
    if (/^repos\/photon-hq\/adapter\/pulls\/\d+$/.test(args[1])) return JSON.stringify(fixture.pull);
    if (args[1] === "--paginate") return JSON.stringify([fixture.comments ?? []]);
    if (args[1] === "--method") return "{}";
  }
  if (command === "gh" && args[0] === "release" && args[1] === "download" && args[2] === "v0.1.0") {
    const file = args[args.indexOf("--pattern") + 1];
    const directory = args[args.indexOf("--dir") + 1];
    copyFileSync(join(fixture.released, file), join(directory, file));
    return "";
  }
  throw new Error(`Unexpected external command: ${command} ${args.join(" ")}`);
};
syncBuiltinESMExports();

globalThis.fetch = async (url) => {
  if (url === "https://registry.npmjs.org/adapter?write=true") return new Response(JSON.stringify(fixture.registry));
  if (fixture.tarballs?.[url]) return new Response(Buffer.from(fixture.tarballs[url], "base64"));
  const name = url.startsWith("https://npm.pkg.github.com/") && decodeURIComponent(url.slice("https://npm.pkg.github.com/".length));
  if (name && fixture.packages?.[name]) return new Response(JSON.stringify(fixture.packages[name]));
  if (name) return new Response("", { status: 404 });
  throw new Error(`Unexpected registry request: ${url}`);
};
