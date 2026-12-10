import assert from "node:assert/strict";
import { test } from "node:test";
import { callAllowlist, evaluateApp, runs } from "./checks/call-allowlist.mjs";
import { cacheKey, checkContext, s3Store } from "./compat.mjs";
import { parseObjects, workloads } from "./manifest.mjs";
import { authorize, decide, matchString, meshIndex, resolveUrl } from "./policy.mjs";
import { installedDirs, repositoryName } from "./usage.mjs";

const RPC = "/photon.aerial.v1.AerialService";

/** Aerial behind a waypoint, as application-manifest writes it, with `paths` for voice's Service. */
const aerial = (paths = [`${RPC}/GetMessage`]) => parseObjects(`
kind: Namespace
metadata: { name: aerial, labels: { istio.io/dataplane-mode: ambient } }
---
kind: Service
metadata: { name: aerial-voice-rpc, namespace: aerial, labels: { istio.io/use-waypoint: waypoint } }
spec: { selector: { app: aerial, role: direct }, ports: [{ name: grpc, port: 4050, targetPort: grpc }] }
---
kind: Deployment
metadata: { name: aerial-api, namespace: aerial }
spec: { template: { metadata: { labels: { app: aerial, role: direct } }, spec: { serviceAccountName: aerial-api, containers: [{ name: api, image: aerial, ports: [{ name: grpc, containerPort: 4050 }] }] } } }
---
kind: AuthorizationPolicy
metadata: { name: aerial-default-deny, namespace: aerial }
spec: {}
---
kind: AuthorizationPolicy
metadata: { name: aerial-api-direct-allow, namespace: aerial }
spec:
  selector: { matchLabels: { app: aerial, role: direct } }
  rules: [{ from: [{ source: { principals: [cluster.local/ns/aerial/sa/waypoint] } }], to: [{ operation: { ports: ["4050"] } }] }]
---
kind: AuthorizationPolicy
metadata: { name: aerial-voice-rpc-allow, namespace: aerial }
spec:
  action: ALLOW
  targetRefs: [{ group: "", kind: Service, name: aerial-voice-rpc }]
  rules: [{ from: [{ source: { principals: [cluster.local/ns/voice/sa/voice] } }], to: [{ operation: { methods: [POST], ports: ["4050"], paths: ${JSON.stringify(paths)} } }] }]
`);

const voice = (env = { AERIAL_URL: "http://aerial-voice-rpc.aerial.svc.cluster.local:4050" }, extra = "") => parseObjects(`
kind: ConfigMap
metadata: { name: voice-env, namespace: voice }
data: { FROM_MAP: "http://aerial-voice-rpc.aerial:4050" }
---
kind: Deployment
metadata: { name: voice, namespace: voice }
spec:
  template:
    metadata: { labels: { app: voice } }
    spec:
      serviceAccountName: voice
      containers:
        - name: service
          image: voice
          envFrom: [{ configMapRef: { name: voice-env } }, { secretRef: { name: voice-secrets } }]
          env: ${JSON.stringify(Object.entries(env).map(([name, value]) => typeof value === "string" ? { name, value } : { name, ...value }))}
---
kind: ExternalSecret
metadata: { name: voice-secrets, namespace: voice }
spec: { target: { name: voice-secrets, template: { data: { TOKEN: "x" } } } }
${extra}`);

const usage = (rpcs, bindings = [{ service: "photon.aerial.v1.AerialService", origin: { env: "AERIAL_URL" }, sites: [{ file: "src/aerial.ts", line: 3 }] }]) => ({
  uses: { rpcs: rpcs.map(([rpc, file = "src/calls.ts"]) => ({ rpc, sites: [{ file, line: 10 }] })) },
  bindings, gaps: [],
});

const rendered = (apps) => new Map(Object.entries(apps));
const index = (apps) => meshIndex(rendered(apps));
const principal = "cluster.local/ns/voice/sa/voice";

test("Istio string matches: exact, prefix, suffix, presence; templates are undecided", () => {
  assert.equal(matchString("/a/B", "/a/B"), true);
  assert.equal(matchString("/a/*", "/a/B"), true);
  assert.equal(matchString("*/B", "/a/B"), true);
  assert.equal(matchString("*", "x"), true);
  assert.equal(matchString("/a/C", "/a/B"), false);
  assert.equal(matchString("/a/{*}", "/a/B"), null);
});

test("a waypoint Service allows exactly its listed paths for its principal, then the pod lets the waypoint in", () => {
  const mesh = index({ aerial: aerial([`${RPC}/GetMessage`, "/photon.tendlc.v1.X/*"]) });
  const target = resolveUrl(mesh, "http://aerial-voice-rpc.aerial.svc.cluster.local:4050", "voice");
  assert.equal(authorize(mesh, target, { principal, path: `${RPC}/GetMessage` }).decision, "allow");
  assert.deepEqual(authorize(mesh, target, { principal, path: `${RPC}/UpdateMessage` }), { decision: "deny", hop: "waypoint", allows: ["aerial-voice-rpc-allow"] });
  assert.equal(authorize(mesh, target, { principal: "cluster.local/ns/other/sa/x", path: `${RPC}/GetMessage` }).decision, "deny");
  // Path wildcards.
  const tendlc = index({ aerial: aerial(["/photon.tendlc.v1.X/*"]) });
  assert.equal(authorize(tendlc, target, { principal, path: "/photon.tendlc.v1.X/Any" }).decision, "allow");
  // Without the pod's allow for the waypoint, the call stops at the pod.
  const closed = index({ aerial: aerial().filter((object) => object.metadata.name !== "aerial-api-direct-allow") });
  assert.deepEqual(authorize(closed, target, { principal, path: `${RPC}/GetMessage` }), { decision: "deny", hop: "pod" });
});

test("DENY wins, a waypoint Gateway's DENY covers its Services, and undecided conditions stay undecided", () => {
  const deny = parseObjects(`
kind: AuthorizationPolicy
metadata: { name: no-get, namespace: aerial }
spec:
  action: DENY
  targetRefs: [{ group: gateway.networking.k8s.io, kind: Gateway, name: waypoint }]
  rules: [{ from: [{ source: { notPrincipals: [cluster.local/ns/admin/sa/admin] } }], to: [{ operation: { paths: ["${RPC}/GetMessage"] } }] }]
`);
  const mesh = index({ aerial: [...aerial(), ...deny] });
  const target = resolveUrl(mesh, "http://aerial-voice-rpc.aerial:4050", "voice");
  assert.deepEqual(authorize(mesh, target, { principal, path: `${RPC}/GetMessage` }), { decision: "deny", policy: "no-get", hop: "waypoint", allows: ["aerial-voice-rpc-allow"] });
  const ip = { metadata: { name: "by-ip" }, spec: { rules: [{ from: [{ source: { ipBlocks: ["10.0.0.0/8"] } }] }] } };
  assert.deepEqual(decide([ip], { principal, path: "/x", method: "POST", ports: ["1"] }), { decision: "unknown", policy: "by-ip" });
  // An undecided DENY does not matter when no ALLOW can match.
  const ipDeny = { metadata: { name: "deny-ip" }, spec: { action: "DENY", rules: [{ from: [{ source: { ipBlocks: ["10.0.0.0/8"] } }] }] } };
  assert.equal(decide([ipDeny], { principal, ports: [] }, { l4: true, allowAlways: true }).decision, "deny");
  assert.equal(decide([ipDeny], { principal, ports: [] }).decision, "unknown");
});

test("without a waypoint ztunnel decides: an ALLOW with paths never matches there, a DENY applies without them", () => {
  const objects = parseObjects(`
kind: Service
metadata: { name: plain, namespace: p }
spec: { selector: { app: p }, ports: [{ port: 80, targetPort: 8080 }] }
---
kind: Deployment
metadata: { name: p, namespace: p }
spec: { template: { metadata: { labels: { app: p } }, spec: { containers: [{ name: c, image: p }] } } }
---
kind: AuthorizationPolicy
metadata: { name: l7, namespace: p }
spec: { selector: { matchLabels: { app: p } }, rules: [{ from: [{ source: { principals: ["${principal}"] } }], to: [{ operation: { paths: [/x] } }] }] }
`);
  const mesh = index({ p: objects });
  const target = resolveUrl(mesh, "http://plain.p.svc:80", "voice");
  assert.equal(authorize(mesh, target, { principal, path: "/x" }).decision, "deny");
  const l4 = index({ p: [...objects, ...parseObjects(`
kind: AuthorizationPolicy
metadata: { name: l4, namespace: p }
spec: { selector: { matchLabels: { app: p } }, rules: [{ from: [{ source: { principals: ["${principal}"] } }], to: [{ operation: { ports: ["8080"] } }] }] }
`)] });
  assert.equal(authorize(l4, target, { principal, path: "/x" }).decision, "allow");
});

test("URLs resolve to Services by namespace and port; other hosts are outside the mesh", () => {
  const mesh = index({ aerial: aerial() });
  assert.equal(resolveUrl(mesh, "http://aerial-voice-rpc.aerial:4050", "voice").key, "aerial/aerial-voice-rpc");
  assert.equal(resolveUrl(mesh, "http://aerial-voice-rpc:4050", "aerial").key, "aerial/aerial-voice-rpc");
  assert.deepEqual(resolveUrl(mesh, "http://aerial-voice-rpc.aerial:80", "voice"), { missing: "Service aerial/aerial-voice-rpc has no port 80", key: "aerial/aerial-voice-rpc" });
  assert.deepEqual(resolveUrl(mesh, "http://aerial-gone.aerial.svc.cluster.local:4050", "voice"), { missing: "no Service aerial/aerial-gone", key: "aerial/aerial-gone" });
  assert.equal(resolveUrl(mesh, "https://api.photon.codes", "voice").external, true);
  assert.equal(resolveUrl(mesh, "http://localhost:4050", "voice").external, true);
});

test("a workload's env: values, ConfigMaps, Secrets' keys from their ExternalSecret, field refs", () => {
  const [workload] = workloads(voice({ A: "1", NS: { valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } }, APP: { valueFrom: { fieldRef: { fieldPath: "metadata.labels['app']" } } }, IP: { valueFrom: { fieldRef: { fieldPath: "status.podIP" } } } }));
  assert.equal(workload.serviceAccount, "voice");
  assert.deepEqual(workload.containers[0].env, {
    FROM_MAP: { value: "http://aerial-voice-rpc.aerial:4050" }, TOKEN: { secret: true, from: "voice-secrets" },
    A: { value: "1" }, NS: { value: "voice" }, APP: { value: "voice" }, IP: { field: "status.podIP" },
  });
});

test("calls are checked per workload through the variable it sets; roles narrow the code a workload runs", () => {
  const mesh = index({ aerial: aerial() });
  const list = workloads(voice());
  const check = (calls, appConfig, bindings) => evaluateApp({ index: mesh, environment: "staging", app: "voice", workloads: list, usage: usage(calls, bindings), appConfig });
  assert.deepEqual(check([[`${RPC}/GetMessage`]]), { findings: [], inconclusive: [] });
  const { findings } = check([[`${RPC}/GetMessage`], [`${RPC}/UpdateMessage`, "src/worker/update.ts"]]);
  assert.deepEqual(findings.map(({ kind, rpc, service, workload, location, allows }) => ({ kind, rpc, service, workload, location, allows })), [
    { kind: "not-allowed", rpc: `${RPC}/UpdateMessage`, service: "aerial/aerial-voice-rpc", workload: "voice", location: "src/worker/update.ts:10", allows: ["aerial-voice-rpc-allow"] },
  ]);
  // The worker role runs src/worker; the voice Deployment is the service role, so it never calls UpdateMessage.
  const roles = { workloads: { voice: { role: "service" } }, roles: { worker: { paths: ["src/worker/**"] } } };
  assert.deepEqual(check([[`${RPC}/UpdateMessage`, "src/worker/update.ts"]], roles).findings, []);
  assert.equal(runs("src/shared.ts", "service", roles.roles), true);
  // A variable naming no Service fails; one set by nobody is the config check's.
  const gone = evaluateApp({ index: mesh, environment: "staging", app: "voice", workloads: workloads(voice({ AERIAL_URL: "http://aerial-old.aerial:4050" })), usage: usage([[`${RPC}/GetMessage`]]) });
  assert.deepEqual(gone.findings.map(({ kind, variable, reason }) => [kind, variable, reason]), [["url-no-service", "AERIAL_URL", "no Service aerial/aerial-old"]]);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: { env: "UNSET_URL" }, sites: [] }]), { findings: [], inconclusive: [] });
  // A literal default counts only when no variable is set; a Secret's value cannot be read.
  assert.equal(check([[`${RPC}/UpdateMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: { env: "UNSET_URL" }, sites: [] }, { service: "photon.aerial.v1.AerialService", origin: { literal: "http://aerial-voice-rpc.aerial:4050" }, sites: [] }]).findings.length, 1);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: { env: "TOKEN" }, sites: [] }]).inconclusive.map((finding) => finding.kind), ["url-unreadable"]);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, []).inconclusive.map((finding) => finding.kind), ["url-untraced"]);
});

const fakeCtx = (overrides = {}) => ({
  repository: "photon-hq/voice", commit: "c".repeat(40), head: "c".repeat(40), environments: ["staging"], apps: ["voice"],
  deployments: { staging: { voice: { repository: "photon-hq/voice", ref: "r".repeat(40) } } },
  config: { apps: {}, exemptions: [] },
  runningCommits: async () => ({ commits: ["r".repeat(40)], confirmation: "confirmed" }),
  readFile: async () => undefined,
  ...overrides,
});

test("a service pull request is checked against the target's manifest, retained Restate revisions aside", async () => {
  const retained = `---
kind: Deployment
metadata: { name: voice-abc, namespace: voice, labels: { app.kubernetes.io/version: "${"o".repeat(40)}" } }
spec: { template: { metadata: { labels: { app: voice } }, spec: { serviceAccountName: old, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
---
kind: Deployment
metadata: { name: voice-cb, namespace: voice }
spec: { template: { metadata: { labels: { app: voice, photon.codes/callback-revision: 5d9d549676 } }, spec: { serviceAccountName: pinned, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
`;
  const check = callAllowlist({
    loadUsage: () => usage([[`${RPC}/GetMessage`], [`${RPC}/UpdateMessage`]]),
    checkout: async () => "dir",
    render: async () => rendered({ aerial: aerial(), voice: voice(undefined, retained) }),
  });
  const result = await check.evaluate(fakeCtx());
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.rpc, finding.workload]), [["not-allowed", `${RPC}/UpdateMessage`, "voice"]]);
  assert.deepEqual(result.unmet, [{ type: "allowed", environment: "staging", principal, service: "aerial/aerial-voice-rpc", rpc: `${RPC}/UpdateMessage` }]);
  const guide = check.guidance["not-allowed"](result.findings[0]);
  assert.match(guide.action, /adds `\/photon\.aerial\.v1\.AerialService\/UpdateMessage` .* `aerial\/aerial-voice-rpc` \(`aerial-voice-rpc-allow`\) under clusters\/photon-staging-usw2\/aerial\//);
  assert.deepEqual((await callAllowlist({ loadUsage: () => undefined }).evaluate(fakeCtx())).inconclusive.map((finding) => finding.kind), ["usage-unavailable"]);
});

test("an application-manifest change fails only for calls it breaks for a commit still running", async () => {
  const running = "r".repeat(40);
  const old = "o".repeat(40);
  const retained = `---
kind: Deployment
metadata: { name: voice-abc, namespace: voice, labels: { app.kubernetes.io/version: "${old}" } }
spec: { template: { metadata: { labels: { app: voice } }, spec: { serviceAccountName: voice, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
---
kind: Deployment
metadata: { name: voice-cb, namespace: voice }
spec: { template: { metadata: { labels: { app: voice, photon.codes/callback-revision: 5d9d549676 } }, spec: { serviceAccountName: pinned, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
`;
  const manifests = {
    base: { aerial: aerial([`${RPC}/GetMessage`, `${RPC}/ListUsers`]), voice: voice(undefined, retained) },
    head: { aerial: aerial([`${RPC}/ListUsers`]), voice: voice(undefined, retained) },
  };
  const usages = { [running]: usage([[`${RPC}/ListUsers`], [`${RPC}/DeleteUser`]]), [old]: usage([[`${RPC}/GetMessage`]]) };
  const asked = [];
  const check = callAllowlist({
    checkout: async (ctx, ref) => ref,
    render: async (dir, environment) => environment === "staging" ? rendered(manifests[dir]) : new Map(),
    usageOf: async (ctx, repository, sha) => { asked.push(sha); return usages[sha]; },
  });
  const ctx = fakeCtx({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    git: async () => "clusters/photon-staging-usw2/aerial/authorization-policy.yaml\n",
  });
  const result = await check.evaluate(ctx);
  // DeleteUser was never allowed: not this change's doing. GetMessage is still called by the retained revision.
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.rpc, finding.sha, finding.revision, finding.location]), [
    ["still-called", `${RPC}/GetMessage`, old, "voice-abc", "clusters/photon-staging-usw2/aerial/authorization-policy.yaml"],
  ]);
  assert.deepEqual(asked.sort(), [old, running].sort());
  // A revision pinned by digest names no commit to analyze.
  assert.deepEqual(result.inconclusive.filter((finding) => finding.kind === "revision-unknown").map((finding) => finding.revision), ["voice-cb"]);
  assert.match(check.guidance["still-called"](result.findings[0]).problem, /Restate revision `voice-abc`/);
  // A change that touches nothing voice depends on reads no usage list.
  asked.length = 0;
  manifests.head = manifests.base;
  assert.deepEqual((await check.evaluate(ctx)).findings, []);
  assert.deepEqual(asked, []);
});

test("the cache reads before computing and never writes the checked commit", async () => {
  const stored = new Map();
  const writes = [];
  const store = { get: async (key) => stored.get(key), put: async (key, value) => { writes.push(key); stored.set(key, value); } };
  const ctx = checkContext({ commit: "c", head: "h", config: {} }, { id: "x" }, { api: async () => {}, git: async () => "", store });
  let computed = 0;
  const compute = async () => ({ n: ++computed });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: "s" }, compute), { n: 1 });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: "c" }, compute), { n: 2 });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: "h" }, compute), { n: 3 });
  assert.deepEqual(writes, [cacheKey("proto-usage@t 1", "photon-hq/a", "s")]);
  assert.equal(writes[0], "compat/v1/proto-usage%40t%201/photon-hq/a/s.json");
  const again = checkContext({ commit: "c", config: {} }, { id: "x" }, { api: async () => {}, git: async () => "", store });
  assert.deepEqual(await again.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: "s" }, compute), { n: 1 });
  assert.equal(computed, 3);
});

test("the S3 store reads with the job's role, writes once with the write role, and treats a miss as a miss", async () => {
  const calls = [];
  const { writeFile } = await import("node:fs/promises");
  const run = async (command, args, { env }) => {
    calls.push([args[1], env.AWS_ACCESS_KEY_ID, args.includes("--if-none-match")]);
    if (args[1] === "get-object" && args.includes("hit")) return writeFile(args.at(-1), '{"a":1}');
    if (args[1] === "get-object") throw Object.assign(new Error("failed"), { stderr: "An error occurred (NoSuchKey)" });
    throw Object.assign(new Error("failed"), { stderr: "An error occurred (PreconditionFailed)" });
  };
  const logs = [];
  const env = { AWS_ACCESS_KEY_ID: "read", COMPAT_CACHE_WRITE_ACCESS_KEY_ID: "write" };
  const store = s3Store({ bucket: "b", env, run, dir: process.env.TMPDIR ?? "/tmp", log: (line) => logs.push(line) });
  assert.deepEqual(await store.get("hit"), { a: 1 });
  assert.equal(await store.get("miss"), undefined);
  await store.put("k", { a: 1 });
  assert.deepEqual(calls, [["get-object", "read", false], ["get-object", "read", false], ["put-object", "write", true]]);
  assert.deepEqual(logs, []);
  assert.equal(s3Store({ bucket: "", env }), undefined);
  calls.length = 0;
  await s3Store({ bucket: "b", env: { AWS_ACCESS_KEY_ID: "read" }, run, dir: process.env.TMPDIR ?? "/tmp" }).put("k", {});
  assert.deepEqual(calls, []);
});

test("wrapper sources: repository names from package.json URLs, and where a version is installed", async () => {
  assert.equal(repositoryName("git+https://github.com/photon-hq/telnyx-service.git"), "photon-hq/telnyx-service");
  assert.equal(repositoryName("https://github.com/photon-hq/x"), "photon-hq/x");
  assert.equal(repositoryName("file:../x"), undefined);
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "installed-"));
  try {
    const pkg = (dir, version) => mkdir(dir, { recursive: true }).then(() => writeFile(join(dir, "package.json"), JSON.stringify({ name: "@photon-hq/p", version })));
    await pkg(join(root, "node_modules/.pnpm/@photon-hq+p@1.0.0_peer/node_modules/@photon-hq/p"), "1.0.0");
    await pkg(join(root, "node_modules/.pnpm/@photon-hq+p@1.0.1/node_modules/@photon-hq/p"), "1.0.1");
    await pkg(join(root, "node_modules/@photon-hq/p"), "1.0.0");
    assert.deepEqual(installedDirs(root, "@photon-hq/p", "1.0.0").map((dir) => dir.slice(root.length)).sort(), [
      "/node_modules/.pnpm/@photon-hq+p@1.0.0_peer/node_modules/@photon-hq/p", "/node_modules/@photon-hq/p",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Replays of fixes application-manifest needed after a service shipped a call
// its policy did not allow: the check fails before each fix and passes after,
// and reverting the fix fails as breaking a running commit. The fixtures hold
// staging as kustomize rendered it (the caller's and callees' apps) and the
// caller's usage list at the commit that shipped the call.
const REPLAYS = {
  "6622-auth-organizations": "photon-hq/auth@786c0a8",
  "7233-voice-aerial": "photon-hq/voice-service@ac5ede7",
  "7047-imessage-aerial": "photon-hq/imessage-service@57ebedb",
  "7048-imessage-aerial": "photon-hq/imessage-service@57ebedb",
  "9215-imessage-platforms": "photon-hq/imessage-service@b5f4d23",
};
const replay = async (name) => {
  const { gunzipSync } = await import("node:zlib");
  const { readFileSync } = await import("node:fs");
  return JSON.parse(gunzipSync(readFileSync(new URL(`./fixtures/call-allowlist/${name}.json.gz`, import.meta.url))));
};

for (const [name, caller] of Object.entries(REPLAYS)) {
  test(`replay ${name}: ${caller}'s call fails before the fix and passes after`, async () => {
    const fixture = await replay(name);
    const forward = async (label) => (await callAllowlist({
      loadUsage: () => fixture.usage, checkout: async () => label,
      render: async (dir) => rendered(fixture.manifests[dir]),
    }).evaluate(fakeCtx({ apps: [fixture.caller], deployments: { staging: { [fixture.caller]: { repository: caller.split("@")[0] } } }, config: { apps: { [fixture.caller]: fixture.appConfig }, exemptions: [] } }))).findings;
    const before = await forward("before");
    const after = await forward("after");
    assert.ok(before.some((finding) => finding.kind === "not-allowed" && finding.rpc === fixture.rpc), JSON.stringify(before.map((f) => f.rpc)));
    assert.deepEqual(after.filter((finding) => finding.rpc === fixture.rpc), []);
    // Every other finding was there before the fix too: the fix only removed.
    assert.deepEqual(after.filter((finding) => !before.some((old) => old.key === finding.key)), []);

    // Reverting the fix, while the caller still runs that commit.
    const sha = "a".repeat(40);
    const result = await callAllowlist({
      checkout: async (ctx, ref) => ref,
      render: async (dir, environment) => environment === "staging" ? rendered(fixture.manifests[dir]) : new Map(),
      usageOf: async () => fixture.usage,
    }).evaluate(fakeCtx({
      repository: "photon-hq/application-manifest", apps: [], manifest: { base: "after", head: "before" },
      deployments: { staging: { [fixture.caller]: { repository: caller.split("@")[0] } } },
      runningCommits: async () => ({ commits: [sha], confirmation: "confirmed" }),
      readFile: async () => JSON.stringify({ apps: { [fixture.caller]: fixture.appConfig } }),
      git: async () => "clusters/photon-staging/x/authorization-policy.yaml\n",
    }));
    assert.deepEqual(result.findings.filter((finding) => finding.rpc === fixture.rpc).map((finding) => [finding.kind, finding.sha]), [["still-called", sha]]);
  });
}
