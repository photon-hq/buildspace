// The config check (ENG-5027), without Docker: the preload runs in a plain
// Node.js process, and the plan and judgement run on fixture manifests.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import config, { containerSpec, touchedContainers } from "../checks/config.mjs";
import { workloads } from "../manifest.mjs";
import { bootRetrying, runArgs } from "./boot.mjs";
import { judge, locate, parseEvents, printedError, REFUSED } from "./diagnose.mjs";
import { checkRule, fakeValue, nkeySeed } from "./fakes.mjs";
import { imageBuild, imageName, imageTemplates, mountedSecrets, publishedImages, repositoryPath, runsNode } from "./images.mjs";

const exec = promisify(execFile);
const PRELOAD = fileURLToPath(new URL("./preload.mjs", import.meta.url));
const REPO = "photon-hq/account";
const SHA = "c".repeat(40);
const DIGEST = "a".repeat(64);

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "compat-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Run `script` under the preload; resolves its events and exit code. */
async function preloaded(t, script, env = {}) {
  const dir = await temp(t);
  await writeFile(join(dir, "main.mjs"), script);
  const code = await exec(process.execPath, ["--import", PRELOAD, join(dir, "main.mjs")], {
    env: { PATH: process.env.PATH, COMPAT_OUT: dir, ...env }, timeout: 20_000,
  }).then(() => 0, (error) => error.code);
  const files = (await readdir(dir)).filter((file) => file.endsWith(".ndjson"));
  return { code, events: parseEvents(await Promise.all(files.map((file) => readFile(join(dir, file), "utf8")))) };
}

test("the preload records listening ports and the variables read", async (t) => {
  const { events } = await preloaded(t, `
    import net from "node:net";
    process.env.PORT_NAME_UNSET;
    const server = net.createServer().listen(0, () => server.close());
  `, { SET_ONE: "1" });
  assert.ok(events.some((event) => event.type === "listening" && event.port > 0));
  assert.ok(events.some((event) => event.type === "env" && event.name === "PORT_NAME_UNSET" && event.set === false));
});

test("the preload refuses connections at once, and a refused start is not a configuration failure", async (t) => {
  const { code, events } = await preloaded(t, `await fetch("http://db.internal:5432/");`);
  assert.notEqual(code, 0);
  assert.deepEqual(events.filter((event) => event.type === "connect").map(({ host, port }) => [host, port]), [["db.internal", 5432]]);
  const verdict = judge({ events, exited: 1, ports: [4010], elapsed: 100 });
  assert.equal(verdict.status, "needs-connection");
  assert.deepEqual(verdict.connection, { host: "db.internal", port: 5432 });
});

test("a missing variable fails the boot, naming the variable and the code that threw", async (t) => {
  const { events } = await preloaded(t, `
    const url = process.env.CONNECTIONS_SERVICE_URL;
    if (!url) throw new Error("CONNECTIONS_SERVICE_URL is required in staging and production");
  `, { NODE_ENV: "production" });
  const verdict = judge({ events, env: { NODE_ENV: "production" }, exited: 1, ports: [4010], elapsed: 100 });
  assert.equal(verdict.status, "failed");
  assert.deepEqual(verdict.variables, [{ name: "CONNECTIONS_SERVICE_URL", state: "missing" }]);
  assert.equal(verdict.guessed, false);
  assert.match(verdict.message, /CONNECTIONS_SERVICE_URL is required/);
  assert.match(locate(verdict.stack.replaceAll(/file:\/\/[^\s():]*\/main\.mjs/g, "file:///app/apps/service/src/env.ts"), ["apps/service/src/env.ts", "src/env.ts"]), /^apps\/service\/src\/env\.ts:\d+$/);
});

test("the judge: listening passes, a worker that stays up passes, silence times out", () => {
  const listening = [{ type: "listening", port: 4010 }, { type: "listening", port: 9080 }];
  assert.equal(judge({ events: listening, ports: [4010, 9080], elapsed: 1 }).status, "listening");
  assert.equal(judge({ events: listening.slice(0, 1), ports: [4010, 9080], elapsed: 1 }), undefined);
  assert.equal(judge({ events: [], ports: [], elapsed: 16_000 }).status, "running");
  const timeout = judge({ events: [{ type: "connect", host: "nats", port: 4222 }], ports: [4010], elapsed: 91_000 });
  assert.deepEqual([timeout.status, timeout.connection], ["timeout", { host: "nats", port: 4222 }]);
});

test("the judge reads an error the process printed itself, and guesses from unset reads when the error names nothing", () => {
  const logs = `starting\nError: Invalid configuration\n    at load (/app/src/config.ts:12:9)\n    at main (/app/src/index.ts:3:1)\n`;
  assert.match(printedError(logs).stack, /config\.ts:12/);
  const verdict = judge({ events: [{ type: "env", name: "SES_REGION", set: true }, { type: "env", name: "SES_ARN", set: false }], logs, env: { SES_REGION: "us-west-2" }, exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual([verdict.status, verdict.guessed, verdict.variables], ["failed", true, [{ name: "SES_ARN", state: "missing" }]]);
  assert.equal(locate(verdict.stack, ["src/config.ts", "src/index.ts"]), "src/config.ts:12");
  const listed = judge({ events: [{ type: "env", name: "ACCOUNT_URL", set: false }], logs: "Error: Notices require PROJECTS_URL and ACCOUNT_URL\n    at a (/app/src/a.ts:1:1)", env: { PROJECTS_URL: "http://p" }, exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual(listed.variables, [{ name: "ACCOUNT_URL", state: "missing" }]);
  // Dependencies and the preload are never the location.
  assert.equal(locate("Error\n    at x (/app/node_modules/zod/index.js:1:1)\n    at y (/compat/preload.mjs:2:2)", ["index.js"]), undefined);
  const refused = judge({ events: [], logs: `Error: connect ECONNREFUSED nats:4222 (${REFUSED})\n    at a (/app/x.js:1:1)`, exited: 1, ports: [1], elapsed: 1 });
  assert.equal(refused.status, "needs-connection");
  // A process that caught the refusal and printed only its message.
  const caught = judge({ events: [{ type: "connect", host: "pg", port: 5432 }], logs: `db: connect ECONNREFUSED (${REFUSED})\nexiting`, exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual([caught.status, caught.connection], ["needs-connection", { host: "pg", port: 5432 }]);
  // A configuration error printed after a caught refusal is the failure.
  // The message is the line that says why: a JSON log line's own words, not a closing bracket.
  assert.equal(judge({ events: [], logs: '{"level":"info","msg":"booting"}\n{"level":"error","reason":"credentials","msg":"startup failed"}', exited: 1, ports: [1], elapsed: 1 }).message, "startup failed: credentials");
  assert.equal(judge({ events: [], logs: "ERROR start_failed {\n  code: 'x'\n}", exited: 1, ports: [1], elapsed: 1 }).message, "ERROR start_failed {");
  assert.equal(judge({ events: [], logs: '{"level":50,"msg":"startup failed","err":{"message":"bad key"}}', exited: 1, ports: [1], elapsed: 1 }).message, "startup failed: bad key");
  // A process that stops in its own words after a refused connection: failed, with the connection.
  const own = judge({ events: [{ type: "env", name: "LOG_LEVEL", set: false }, { type: "connect", host: "clickhouse", port: 8443 }], logs: "ERROR service.start_failed {\n  error_code: 'store_unavailable'\n}", exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual([own.status, own.connection], ["failed", { host: "clickhouse", port: 8443 }]);
  // The same process naming a variable fails on that variable.
  const ownNamed = judge({ events: [{ type: "env", name: "REGION", set: false }, { type: "connect", host: "clickhouse", port: 8443 }], logs: "ERROR REGION is required", exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual([ownNamed.status, ownNamed.guessed, ownNamed.connection], ["failed", false, undefined]);
  const later = judge({ events: [{ type: "env", name: "REGION", set: false }], logs: `db: connect ECONNREFUSED (${REFUSED})\nREGION is required`, exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual([later.status, later.variables], ["failed", [{ name: "REGION", state: "missing" }]]);
  // Listening, then exiting before the next look, fails.
  assert.equal(judge({ events: [{ type: "listening", port: 1 }], logs: "Error: late\n    at a (/app/x.js:1:1)", exited: 1, ports: [1], elapsed: 1 }).status, "failed");
  // The error's own names come before names the log mentions around it.
  const named = judge({ events: [{ type: "env", name: "API_KEY", set: true }, { type: "env", name: "REGION", set: false }], logs: "loaded API_KEY\nError: REGION is required\n    at a (/app/x.js:1:1)", env: { API_KEY: "fake" }, exited: 1, ports: [1], elapsed: 1 });
  assert.deepEqual(named.variables, [{ name: "REGION", state: "missing" }]);
  // Events of several processes are read in time order.
  assert.deepEqual(parseEvents(['{"type":"a","at":2}\n', '{"type":"b","at":1}\n{"torn"']).map((event) => event.type), ["b", "a"]);
});

test("fake values: rules are checked, and defaults follow the name", () => {
  assert.throws(() => checkRule("X", { value: "a", prefix: "b" }), /exactly one/);
  assert.throws(() => checkRule("X", { prefix: "sk_", encoding: "hex" }), /encoding goes with random/);
  assert.throws(() => checkRule("X", { url: "Not a scheme" }), /URL scheme/);
  checkRule("X", { random: 32, encoding: "hex" });
  assert.match(fakeValue("STRIPE_KEY", { prefix: "sk_test_", length: 10 }), /^sk_test_[A-Za-z0-9]{10}$/);
  assert.match(fakeValue("KEY", { random: 4, encoding: "hex" }), /^[0-9a-f]{8}$/);
  assert.equal(fakeValue("DATABASE_URL"), "postgres://compat:compat@compat.invalid:5432/compat");
  assert.equal(fakeValue("BILLING_REDIS_URL"), "redis://compat.invalid:6379");
  assert.match(fakeValue("SIGNING_PRIVATE_KEY"), /^-----BEGIN PRIVATE KEY-----/);
  assert.match(nkeySeed(), /^SU[A-Z2-7]{56}$/);
  assert.match(Buffer.from(fakeValue("DOMAIN_KEY_BASE64", { pem: "rsa", encoding: "base64" }), "base64").toString(), /^-----BEGIN PRIVATE KEY-----\n/);
  assert.throws(() => checkRule("X", { pem: "dsa" }), /pem must be rsa or ec/);
  assert.throws(() => checkRule("X", { url: true }), /URL scheme/);
});

test("published images: matrix rows are expanded, and the final stage decides Node.js", () => {
  const images = publishedImages({
    ".github/workflows/publish.yml": `
jobs:
  publish:
    strategy: { matrix: { include: [{ image: account-service, dockerfile: apps/service/Dockerfile }, { image: account-web, dockerfile: apps/web/Dockerfile }] } }
    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@${"b".repeat(40)}
    with: { image: "\${{ matrix.image }}", dockerfile: "\${{ matrix.dockerfile }}", build-args: "APP=x\\nSHA=\${{ github.sha }}" }
  other:
    uses: photon-hq/buildspace/.github/workflows/other.yml@main
`,
  });
  assert.deepEqual([...images.keys()], ["account-service", "account-web"]);
  assert.deepEqual(images.get("account-service"), { dockerfile: "apps/service/Dockerfile", context: ".", buildArgs: ["APP=x"], secrets: {} });
  // BuildKit secret ids come from the caller's build-secrets, each with the kind of token it holds.
  const withSecrets = publishedImages({
    "w.yml": `
jobs:
  p:
    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@${"b".repeat(40)}
    with: { image: svc, dockerfile: Dockerfile, app-token-repositories: "photon-hq/x", app-token-secret: repo_token }
    secrets:
      build-secrets: |
        NODE_AUTH_TOKEN=\${{ secrets.GITHUB_TOKEN }}
        BUF_TOKEN=\${{ secrets.BUF_TOKEN }}
        SENTRY_AUTH_TOKEN=\${{ secrets.SENTRY }}
`,
  });
  assert.deepEqual(withSecrets.get("svc").secrets, { NODE_AUTH_TOKEN: "packages", BUF_TOKEN: "buf", SENTRY_AUTH_TOKEN: "fake", repo_token: "packages" });
  assert.deepEqual(mountedSecrets("RUN --mount=type=secret,id=NODE_AUTH_TOKEN,env=NODE_AUTH_TOKEN pnpm i\nRUN --mount=type=cache,target=/x --mount=id=buf,type=secret x\nRUN --mount=type=secret,target=/run/secrets/SENTRY_AUTH_TOKEN,required=true x"), ["NODE_AUTH_TOKEN", "buf", "SENTRY_AUTH_TOKEN"]);
  // A matrix expression in a secret id resolves per row.
  const perRow = publishedImages({
    "w.yml": `
jobs:
  p:
    strategy: { matrix: { include: [{ image: svc, secret: repo_token }] } }
    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@${"b".repeat(40)}
    with: { image: "\${{ matrix.image }}", dockerfile: Dockerfile, app-token-repositories: "photon-hq/x", app-token-secret: "\${{ matrix.secret }}" }
`,
  });
  assert.deepEqual(perRow.get("svc").secrets, { repo_token: "packages" });
  assert.equal(imageName(`1.dkr.ecr.us-west-2.amazonaws.com/photon/account-service:v1@sha256:${DIGEST}`), "account-service");
  assert.equal(runsNode("FROM node:24-alpine AS build\nRUN x\nFROM build AS run\nCMD [\"pnpm\",\"start\"]"), true);
  assert.equal(runsNode("FROM node:24 AS build\nFROM gcr.io/distroless/cc\n"), false);
  assert.equal(runsNode("FROM nginx:1.27\n"), false);
  // An ARG base resolves from its default or a build argument; one that stays unknown is not "not Node.js".
  assert.equal(runsNode("ARG BASE=node:24-alpine\nFROM ${BASE}\n"), true);
  assert.equal(runsNode("ARG BASE\nFROM $BASE\n", ["BASE=node:24"]), true);
  assert.equal(runsNode("ARG BASE\nFROM ${BASE}\n"), undefined);
  assert.equal(runsNode(""), undefined);
  // GitHub's matrix: include extends the rows whose original values it keeps; exclude drops rows.
  const merged = publishedImages({
    "w.yml": `
jobs:
  p:
    strategy: { matrix: { image: [svc, web, cli], exclude: [{ image: cli }], include: [{ dockerfile: Dockerfile }, { image: web, dockerfile: web.Dockerfile }, { image: extra, dockerfile: extra.Dockerfile }] } }
    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@${"b".repeat(40)}
    with: { image: "\${{ matrix.image }}", dockerfile: "\${{ matrix.dockerfile }}" }
`,
  });
  assert.deepEqual([...merged].map(([image, { dockerfile }]) => [image, dockerfile]), [["svc", "Dockerfile"], ["web", "web.Dockerfile"], ["extra", "extra.Dockerfile"]]);
  // Paths stay inside the repository.
  for (const path of ["/etc", "../x", "a/../../b", "-f", ""]) assert.throws(() => repositoryPath(path), /not a path inside/);
  assert.equal(repositoryPath("apps/service/Dockerfile"), "apps/service/Dockerfile");
});

/** One app as application-manifest renders it. */
const manifest = ({ env = [], image = `ecr/account-service@sha256:${DIGEST}` } = {}) => [
  { kind: "ConfigMap", metadata: { name: "account-config", namespace: "account" }, data: { "app.json": "{}" } },
  {
    kind: "ExternalSecret", metadata: { name: "account-secrets", namespace: "account" },
    spec: { target: { name: "account-secrets", template: { data: { DATABASE_URL: "{{ .db }}", "tls.key": "{{ .key }}" } } } },
  },
  {
    kind: "Deployment", metadata: { name: "account-service-direct", namespace: "account" },
    spec: { template: {
      metadata: { labels: { "photon.codes/runtime-role": "direct" } },
      spec: {
        containers: [{
          name: "service", image, ports: [{ containerPort: 4010 }],
          envFrom: [{ secretRef: { name: "account-secrets" } }],
          env: [
            { name: "NODE_ENV", value: "production" },
            { name: "RUNTIME_ROLE", valueFrom: { fieldRef: { fieldPath: "metadata.labels['photon.codes/runtime-role']" } } },
            { name: "POD_IP", valueFrom: { fieldRef: { fieldPath: "status.podIP" } } },
            ...env,
          ],
          volumeMounts: [{ name: "config", mountPath: "/etc/account" }, { name: "tls", mountPath: "/tls" }, { name: "tmp", mountPath: "/tmp" }],
        }, { name: "proxy", image: "envoyproxy/envoy:v1.37", ports: [{ containerPort: 15000 }] }],
        volumes: [{ name: "config", configMap: { name: "account-config" } }, { name: "tls", secret: { secretName: "account-secrets" } }, { name: "tmp", emptyDir: {} }],
      },
    } },
  },
  { kind: "Job", metadata: { name: "account-migrate", namespace: "account" }, spec: { template: { spec: { containers: [{ name: "m", image, env: [] }] } } } },
];

test("a container gets the manifest's values, fake secrets, pod fields and its volumes", () => {
  const objects = manifest();
  const [workload] = workloads(objects);
  const spec = containerSpec({ objects, workload, container: workload.containers[0], fakes: { DATABASE_URL: { value: "postgres://x" } } });
  assert.equal(spec.env.NODE_ENV, "production");
  assert.equal(spec.env.RUNTIME_ROLE, "direct");
  assert.equal(spec.env.POD_IP, "127.0.0.1");
  assert.equal(spec.env.DATABASE_URL, "postgres://x");
  assert.deepEqual(spec.fakes.sort(), ["DATABASE_URL", "tls.key"]);
  assert.deepEqual(spec.ports, [4010]);
  assert.deepEqual(spec.files.map((file) => file.path), ["/etc/account/app.json", "/tls/DATABASE_URL", "/tls/tls.key"]);
  assert.deepEqual(spec.dirs, ["/tmp"]);
  // $(VAR) refers to variables defined before it; $$ is a literal $.
  const withRefs = manifest({ env: [{ name: "PORT", value: "4010" }, { name: "ADDRESS", value: "0.0.0.0:$(PORT)" }, { name: "LITERAL", value: "$$(PORT) $(LATER)" }, { name: "LATER", value: "x" }] });
  const [refs] = workloads(withRefs);
  const expanded = containerSpec({ objects: withRefs, workload: refs, container: refs.containers[0], fakes: {} }).env;
  assert.deepEqual([expanded.ADDRESS, expanded.LITERAL], ["0.0.0.0:4010", "$(PORT) $(LATER)"]);
  // A value from a ConfigMap stays as written.
  const fromMap = structuredClone(objects);
  fromMap.push({ kind: "ConfigMap", metadata: { name: "env", namespace: "account" }, data: { PORT: "4010", ADDRESS: "0.0.0.0:$(PORT)" } });
  fromMap[2].spec.template.spec.containers[0].envFrom.push({ configMapRef: { name: "env" } });
  const [mapped] = workloads(fromMap);
  assert.equal(containerSpec({ objects: fromMap, workload: mapped, container: mapped.containers[0], fakes: {} }).env.ADDRESS, "0.0.0.0:$(PORT)");
  // A variable from an unreadable key is unknown by itself; a Secret with unlisted keys could set any.
  const [partial] = workloads(manifest({ env: [{ name: "FLAG", valueFrom: { configMapKeyRef: { name: "account-config", key: "absent" } } }] }));
  const unknown = containerSpec({ objects, workload: partial, container: partial.containers[0], fakes: {} });
  assert.deepEqual([unknown.unknownVars, unknown.unknownSources], [["FLAG"], []]);
});

test("docker run: no network, the preload in NODE_OPTIONS, Kubernetes command semantics", () => {
  const boot = { env: { A: "1", NODE_OPTIONS: "--max-old-space-size=512" }, files: [{ path: "/etc/a.json" }], dirs: ["/tmp"], command: ["node", "dist/main.js"], args: ["--role", "direct"] };
  const args = runArgs(boot, { image: "img", name: "n", preloadDir: "/p", outDir: "/o", filesDir: "/f" });
  assert.deepEqual(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2), ["--network", "none"]);
  assert.ok(args.includes("NODE_OPTIONS=--max-old-space-size=512 --import=/compat/preload.mjs --enable-source-maps"));
  assert.ok(args.includes("/f/0:/etc/a.json:ro") && args.includes("/tmp:mode=1777"));
  assert.deepEqual(args.slice(args.indexOf("img") - 2), ["--entrypoint", "node", "img", "dist/main.js", "--role", "direct"]);
  // Values are arguments of the container, never the docker CLI's own environment; multi-line ones stay whole.
  assert.ok(runArgs({ ...boot, env: { KEY: "a\nb" } }, { image: "img", name: "n", preloadDir: "/p", outDir: "/o", filesDir: "/f" }).includes("KEY=a\nb"));
  const plain = runArgs({ env: {}, files: [], dirs: [], args: ["start"] }, { image: "img", name: "n", imageEnv: { NODE_OPTIONS: "--x" }, preloadDir: "/p", outDir: "/o", filesDir: "/f" });
  assert.deepEqual(plain.slice(-2), ["img", "start"]);
  assert.ok(plain.some((arg) => /^NODE_OPTIONS=--x --import/.test(arg)));
  // A mount path docker would split, or one over the check's own mounts, is refused.
  for (const path of ["/a:/b", "/a,b", "relative", "/compat/x", "/compat-out"])
    assert.throws(() => runArgs({ env: {}, files: [{ path }], dirs: [] }, { image: "img", name: "n", preloadDir: "/p", outDir: "/o", filesDir: "/f" }), /cannot mount/);
});

/** A context the plan would give the check, reading this repository from a fixture. */
function context(overrides = {}) {
  const files = {
    ".github/workflows/publish.yml": `jobs:\n  p:\n    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@${"b".repeat(40)}\n    with: { image: account-service, dockerfile: apps/service/Dockerfile }\n`,
    "apps/service/Dockerfile": "FROM node:24-alpine\nCMD [\"pnpm\",\"start\"]\n",
    "apps/service/src/env.ts": "",
  };
  return {
    repository: REPO, commit: SHA, apps: ["account"], environments: ["production"],
    deployments: { production: { account: { repository: REPO, ref: SHA, digests: [DIGEST] } } },
    config: { apps: {}, fakes: {} },
    git: async (command, ...args) => {
      if (command === "ls-tree") return `${Object.keys(files).join("\0")}\0`;
      const path = args[0].split(":").slice(1).join(":");
      if (files[path] === undefined) throw new Error("missing");
      return files[path];
    },
    ...overrides,
  };
}

test("forward: one build per image, one boot per long-running container of this repository", async () => {
  const ctx = context();
  const objects = manifest();
  // A retained Restate revision runs an older image: never booted with this commit.
  objects.push({ ...structuredClone(objects[2]), metadata: { name: "account-service-direct-5d9d549676", namespace: "account" } });
  objects.at(-1).spec.template.metadata.labels["photon.codes/callback-revision"] = "5d9d549676";
  // So does one the operator keeps, named by the commit it runs.
  objects.push({ ...structuredClone(objects[2]), metadata: { name: "account-service-direct-fbfc5b89f5", namespace: "account" } });
  objects.at(-1).spec.template.metadata.labels["app.kubernetes.io/version"] = "a".repeat(40);
  const prepared = await config.prepare(ctx, { render: async (ref) => new Map([["account", objects], ["other", manifest()]]) });
  assert.equal(prepared.mode, "forward");
  assert.deepEqual(prepared.builds.map(({ image, dockerfile, commit }) => [image, dockerfile, commit]), [["account-service", "apps/service/Dockerfile", SHA]]);
  assert.deepEqual(prepared.boots.map(({ workload, container, environment }) => [workload, container, environment]), [["account-service-direct", "service", "production"]]);
  assert.equal(prepared.boots[0].location, "application-manifest/clusters/photon-production-usw2/account");
});

async function evaluated(t, prepared, results, ctx = context()) {
  const collect = await temp(t);
  await mkdir(join(collect, "config"));
  await writeFile(join(collect, "config", "results.json"), JSON.stringify(results));
  return config.evaluate({ ...ctx, prepared, collect });
}

test("forward: a boot that fails on a variable is a finding at the code that threw", async (t) => {
  const prepared = await config.prepare(context(), { render: async () => new Map([["account", manifest()]]) });
  const failed = {
    status: "failed", message: "CONNECTIONS_SERVICE_URL is required in staging and production",
    stack: "Error: x\n    at getConnectionsServiceUrl (/app/apps/service/src/env.ts:147:11)",
    variables: [{ name: "CONNECTIONS_SERVICE_URL", state: "missing" }], guessed: false,
  };
  const result = await evaluated(t, prepared, { builds: { b1: { ok: true } }, boots: { w1: failed } });
  assert.deepEqual(result.findings.map(({ kind, location, key }) => [kind, location, key]),
    [["does-not-start", "apps/service/src/env.ts:147", "production/account-service-direct:CONNECTIONS_SERVICE_URL"]]);
  const { problem, action } = config.guidance["does-not-start"](result.findings[0]);
  assert.match(problem, /production `account-service-direct` does not start: `CONNECTIONS_SERVICE_URL` is not set/);
  assert.match(action, /Set `CONNECTIONS_SERVICE_URL` in application-manifest/);
  assert.deepEqual(result.unmet, [{ type: "manifest-env", environment: "production", app: "account", workload: "account-service-direct", variable: "CONNECTIONS_SERVICE_URL" }]);

  const passed = await evaluated(t, prepared, { builds: { b1: { ok: true } }, boots: { w1: { status: "listening" } } });
  assert.deepEqual([passed.findings, passed.inconclusive], [[], []]);
  // An error that names no variable is undecided, shown with what the process said.
  const unnamed = await evaluated(t, prepared, { builds: { b1: { ok: true } }, boots: { w1: { ...failed, message: "Invalid environment", variables: [{ name: "LOG_LEVEL", state: "missing" }], guessed: true } } });
  assert.deepEqual([unnamed.findings, unnamed.unmet, unnamed.inconclusive.map(({ kind, location, message }) => [kind, location, message])],
    [[], [], [["start-unexplained", "apps/service/src/env.ts:147", "Invalid environment"]]]);
  assert.match(config.guidance["start-unexplained"](unnamed.inconclusive[0]).problem, /stops at startup \(`Invalid environment`\)/);
  assert.match(config.guidance["start-unexplained"]({ ...unnamed.inconclusive[0], connection: { host: "pg", port: 5432 } }).problem, /\(`Invalid environment`; the check refused its connection to pg:5432\)/);
  // A rejected fake, a refused connection or a broken build is undecided, never a failure.
  const fake = await evaluated(t, prepared, { builds: { b1: { ok: true } }, boots: { w1: { ...failed, variables: [{ name: "DATABASE_URL", state: "invalid" }] } } });
  assert.deepEqual([fake.findings, fake.inconclusive.map((entry) => entry.kind)], [[], ["fake-rejected"]]);
  const refused = await evaluated(t, prepared, { builds: { b1: { ok: true } }, boots: { w1: { status: "needs-connection", connection: { host: "pg", port: 5432 } } } });
  assert.deepEqual(refused.inconclusive.map((entry) => entry.kind), ["needs-connection"]);
  const broken = await evaluated(t, prepared, { builds: { b1: { ok: false, error: "pnpm install failed" } }, boots: {} });
  assert.deepEqual(broken.inconclusive.map((entry) => entry.kind), ["build-failed"]);
  const missing = await config.evaluate({ ...context(), prepared, collect: await temp(t) });
  assert.deepEqual(missing.inconclusive.map((entry) => entry.kind), ["no-boot-results"]);
});

test("reverse: only touched containers, booted before and after at each running commit; only a new failure counts", async (t) => {
  const before = manifest({ env: [{ name: "CONNECTIONS_SERVICE_URL", value: "http://connections" }] });
  const after = manifest();
  assert.equal(touchedContainers(before, before).length, 0);
  // A mounted ConfigMap whose contents alone change touches the container.
  const edited = structuredClone(before);
  edited[0].data["app.json"] = '{"changed":true}';
  assert.equal(touchedContainers(before, edited).length, 1);
  assert.deepEqual(touchedContainers(before, after).map(({ workload, container }) => [workload.name, container.name]), [["account-service-direct", "service"]]);

  const OLD = "d".repeat(40);
  const ctx = context({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    deployments: { production: { account: { repository: REPO, ref: SHA, digests: [DIGEST] } }, staging: {} },
    runningCommits: async () => ({ commits: [SHA, OLD], confirmation: "confirmed" }),
  });
  // Another repository is read through the API.
  const files = await ctx.git("ls-tree");
  ctx.listFiles = async () => files.split("\0").filter(Boolean);
  ctx.readFile = async (repository, sha, path) => ctx.git("show", `${sha}:${path}`);
  const prepared = await config.prepare(ctx, { render: async (ref, environment) => environment === "production" ? new Map([["account", ref === "base" ? before : after]]) : new Map() });
  assert.equal(prepared.mode, "reverse");
  assert.deepEqual(prepared.builds.map((build) => build.commit), [SHA, OLD]);
  assert.deepEqual(prepared.boots.map(({ side, sha }) => [side, sha.slice(0, 1)]), [["base", "c"], ["head", "c"], ["base", "d"], ["head", "d"]]);
  assert.equal(prepared.boots[0].env.CONNECTIONS_SERVICE_URL, "http://connections");
  assert.equal(prepared.boots[1].env.CONNECTIONS_SERVICE_URL, undefined);

  const fail = { status: "failed", message: "CONNECTIONS_SERVICE_URL is required", variables: [{ name: "CONNECTIONS_SERVICE_URL", state: "missing" }], guessed: false };
  const result = await evaluated(t, prepared, {
    builds: { b1: { ok: true }, b2: { ok: true } },
    // The running commit needs it; the older one failed before the change too.
    boots: { w1: { status: "listening" }, w2: fail, w3: fail, w4: fail },
  }, ctx);
  assert.deepEqual(result.findings.map(({ kind, sha, location }) => [kind, sha, location]), [["manifest-stops-start", SHA, "clusters/photon-production-usw2/account"]]);
  assert.match(config.guidance["manifest-stops-start"](result.findings[0]).action, /Keep the variable until a release of account that no longer needs it runs in production/);

  // It survived a refused connection before the change, so what stops it after is the change's doing.
  const stopped = judge({
    events: [{ type: "env", name: "LOG_LEVEL", set: false }, { type: "connect", host: "redis", port: 6379 }],
    logs: "Error: ENOENT: no such file or directory, open '/etc/secrets/key.pem'\n    at a (/app/x.js:1:1)", exited: 1, ports: [1], elapsed: 1,
  });
  const mount = await evaluated(t, prepared, { builds: { b1: { ok: true }, b2: { ok: true } }, boots: { w1: { status: "listening" }, w2: stopped, w3: fail, w4: fail } }, ctx);
  assert.deepEqual([mount.findings.map(({ kind }) => kind), mount.inconclusive], [["manifest-stops-start"], []]);
});

test("reverse: a comparison the check cannot make is undecided, never a pass", async (t) => {
  const before = manifest({ env: [{ name: "CONNECTIONS_SERVICE_URL", value: "http://connections" }] });
  const ctx = context({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    deployments: { production: { account: { repository: REPO, ref: SHA, digests: [DIGEST] } }, staging: {} },
    runningCommits: async () => ({ commits: [SHA] }),
  });
  ctx.listFiles = async () => (await ctx.git("ls-tree")).split("\0").filter(Boolean);
  ctx.readFile = async (repository, sha, path) => ctx.git("show", `${sha}:${path}`);
  const prepare = (after) => config.prepare(ctx, { render: async (ref, environment) => environment === "production" ? new Map([["account", ref === "base" ? before : after]]) : new Map() });

  // A repository listed as unanalyzed is never read: what the change does to it is undecided.
  const listed = await config.prepare({ ...ctx, config: { ...ctx.config, unanalyzed: [REPO] }, runningCommits: async () => assert.fail("read an unanalyzed repository") },
    { render: async (ref, environment) => environment === "production" ? new Map([["account", ref === "base" ? before : manifest()]]) : new Map() });
  assert.deepEqual([listed.boots, listed.problems.map((problem) => [problem.kind, problem.repository])], [[], [["repository-unanalyzed", REPO]]]);

  // The change breaks the app's kustomize build.
  const unbuildable = await prepare({ error: "accumulating resources" });
  assert.deepEqual(unbuildable.problems.map((problem) => problem.kind), ["manifest-unbuildable"]);

  const prepared = await prepare(manifest({ env: [{ name: "STRIPE_KEY", valueFrom: { secretKeyRef: { name: "s", key: "k" } } }] }));
  const kinds = async (results) => {
    const result = await evaluated(t, prepared, results, ctx);
    return [result.findings.map((entry) => entry.kind), result.inconclusive.map((entry) => entry.kind)];
  };
  // The image did not build, or the boot before the change could not be judged.
  assert.deepEqual(await kinds({ builds: { b1: { ok: false, error: "x" } }, boots: {} }), [[], ["build-failed"]]);
  assert.deepEqual(await kinds({ builds: { b1: { ok: true } }, boots: { w1: { status: "needs-connection" }, w2: { status: "failed" } } }), [[], ["needs-connection"]]);
  // The head rejects only the fake made up for the variable the change adds.
  const rejected = { status: "failed", message: "STRIPE_KEY must start with sk_", variables: [{ name: "STRIPE_KEY", state: "invalid" }], guessed: false };
  assert.deepEqual(await kinds({ builds: { b1: { ok: true } }, boots: { w1: { status: "listening" }, w2: rejected } }), [[], ["fake-rejected"]]);
});

test("an image whose Dockerfile a run-time matrix fills in is built from the Dockerfile in the directory it is named after", () => {
  const workflows = { "docker.yml": `
jobs:
  publish:
    strategy: { matrix: "\${{ fromJSON(needs.affected.outputs.matrix) }}" }
    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@0000000000000000000000000000000000000000
    with: { image: "\${{ matrix.repo }}", dockerfile: "apps/\${{ matrix.name }}/Dockerfile" }
    secrets:
      build-secrets: |
        npm_token=\${{ secrets.GITHUB_TOKEN }}
` };
  const paths = ["apps/api/Dockerfile", "apps/web/Dockerfile", "README.md"];
  const build = imageBuild(publishedImages(workflows), imageTemplates(workflows), paths, "shop-api");
  assert.deepEqual([build.dockerfile, build.context, build.secrets], ["apps/api/Dockerfile", ".", { npm_token: "packages" }]);
  assert.equal(imageBuild(publishedImages(workflows), imageTemplates(workflows), paths, "redis"), undefined);
});

test("a boot that rejects only made-up secrets boots again with them in other shapes", async () => {
  const boot = { env: { KEY: "hex", PORT: "1" }, fakes: ["KEY"] };
  const tried = [];
  // Accepts only base64url, the second shape tried.
  const boot1 = async (entry) => {
    tried.push(entry.env.KEY);
    return /^[A-Za-z0-9_-]{43}$/.test(entry.env.KEY) ? { status: "listening" } : { status: "config-error", variables: [{ name: "KEY", state: "invalid" }], guessed: false };
  };
  assert.deepEqual(await bootRetrying(boot, {}, {}, boot1), { status: "listening" });
  assert.equal(tried.length, 3);
  // A variable it did not make up, or a guess, is not retried.
  tried.length = 0;
  const rejected = { status: "config-error", variables: [{ name: "PORT", state: "invalid" }], guessed: false };
  assert.equal(await bootRetrying(boot, {}, {}, async () => { tried.push(1); return rejected; }), rejected);
  assert.equal(tried.length, 1);
  // A retry that gets past the secret and fails on something else reports that.
  tried.length = 0;
  const later = { status: "needs-connection", message: "connect ECONNREFUSED" };
  const past = async (entry) => { tried.push(entry.env.KEY); return tried.length === 1 ? { status: "config-error", variables: [{ name: "KEY", state: "invalid" }], guessed: false } : later; };
  assert.equal(await bootRetrying(boot, {}, {}, past), later);
  assert.equal(tried.length, 2);
});

test("a template keeps what its row knows, fills its context from the Dockerfile, and needs a known directory", () => {
  const job = (with_, matrix = '"${{ fromJSON(needs.affected.outputs.matrix) }}"') => ({ "docker.yml": `
jobs:
  publish:
    strategy: { matrix: ${matrix} }
    uses: photon-hq/buildspace/.github/workflows/publish-image.yml@0000000000000000000000000000000000000000
    with: ${with_}
` });
  const paths = ["apps/api/Dockerfile", "apps/web/Dockerfile", "Dockerfile"];
  const build = (workflows, image) => imageBuild(publishedImages(workflows), imageTemplates(workflows), paths, image);
  // Known rows keep their own build arguments; the image name is what only a run gives.
  const rows = job(`{ image: "\${{ needs.x.outputs.prefix }}-\${{ matrix.name }}", dockerfile: "apps/\${{ matrix.name }}/Dockerfile", build-args: "APP=\${{ matrix.name }}" }`, "{ name: [api, web] }");
  assert.deepEqual(build(rows, "shop-web").buildArgs, ["APP=web"]);
  // The context takes the directory the Dockerfile's unknown part stands for.
  const context = job(`{ image: "\${{ matrix.repo }}", dockerfile: "apps/\${{ matrix.name }}/Dockerfile", context: "apps/\${{ matrix.name }}" }`);
  assert.equal(build(context, "shop-api").context, "apps/api");
  // A context the Dockerfile does not tell is unknown, not the repository.
  assert.equal(build(job(`{ image: "\${{ matrix.repo }}", dockerfile: "apps/\${{ matrix.name }}/Dockerfile", context: "\${{ matrix.ctx }}" }`), "shop-api"), undefined);
  // A Dockerfile path that is only an expression could be any file; a literal start is enough.
  assert.deepEqual(imageTemplates(job(`{ image: "\${{ matrix.repo }}", dockerfile: "\${{ matrix.dockerfile }}" }`)), []);
  assert.deepEqual(imageTemplates(job(`{ image: "\${{ matrix.repo }}", dockerfile: "Dockerfile.\${{ matrix.name }}" }`)).map((template) => template.glob), ["Dockerfile.*"]);
});
