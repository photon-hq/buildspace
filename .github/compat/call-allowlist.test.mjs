import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { callAllowlist, evaluateApp, runs } from "./checks/call-allowlist.mjs";
import { cacheKey, checkContext, s3Store } from "./compat.mjs";
import { parseObjects, renderEnvironment, workloads } from "./manifest.mjs";
import { authorize, decide, matchString, meshIndex, resolveUrl } from "./policy.mjs";
import { produce } from "./produce.mjs";
import { childEnv, installFailure, installedDirs, repositoryName, withoutPnpmfileChecksum, writeNpmrc } from "./usage.mjs";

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
  // What a CUSTOM policy covers, its external authorizer decides.
  const custom = { metadata: { name: "ext" }, spec: { action: "CUSTOM", rules: [{ to: [{ operation: { paths: ["/x"] } }] }] } };
  assert.deepEqual(decide([custom], { principal, path: "/x", method: "POST", ports: ["1"] }), { decision: "unknown", policy: "ext" });
  assert.equal(decide([custom], { principal, path: "/y", method: "POST", ports: ["1"] }).decision, "allow");
  // A waypoint in another namespace applies the policies on its Gateway there.
  const shared = parseObjects(`
kind: Namespace
metadata: { name: aerial, labels: { istio.io/use-waypoint: waypoint, istio.io/use-waypoint-namespace: mesh } }
---
kind: AuthorizationPolicy
metadata: { name: shared-deny, namespace: mesh }
spec: { action: DENY, targetRefs: [{ kind: Gateway, name: waypoint }], rules: [{ to: [{ operation: { paths: ["${RPC}/GetMessage"] } }] }] }
`);
  const elsewhere = index({ aerial: [...aerial().filter((object) => object.kind !== "Namespace"), ...shared] });
  const via = resolveUrl(elsewhere, "http://aerial-voice-rpc.aerial:4050", "voice");
  assert.equal(authorize(elsewhere, via, { principal, path: `${RPC}/GetMessage` }).policy, "shared-deny");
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
  // The pod is reached on the targetPort: a pod policy for the Service's port does not let the call in.
  const servicePort = index({ p: [...objects, ...parseObjects(`
kind: AuthorizationPolicy
metadata: { name: l4, namespace: p }
spec: { selector: { matchLabels: { app: p } }, rules: [{ from: [{ source: { principals: ["${principal}"] } }], to: [{ operation: { ports: ["80"] } }] }] }
`)] });
  assert.equal(authorize(servicePort, target, { principal, path: "/x" }).decision, "deny");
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

test("a workload's env: ConfigMaps of its own namespace, sources whose keys are unknown, merged templates", async () => {
  const pod = (envFrom, extra = "") => workloads(parseObjects(`
kind: ConfigMap
metadata: { name: shared, namespace: other }
data: { A: "http://wrong" }
---
kind: ConfigMap
metadata: { name: shared, namespace: voice }
data: { A: "http://right" }
---
kind: ExternalSecret
metadata: { name: anything, namespace: voice }
spec: { dataFrom: [{ extract: { key: voice } }] }
---
kind: ExternalSecret
metadata: { name: merged, namespace: voice }
spec: { target: { template: { mergePolicy: Merge, data: { T: "x" } } }, data: [{ secretKey: D }] }
---
kind: Deployment
metadata: { name: voice, namespace: voice }
spec: { template: { spec: { containers: [{ name: s, image: v, envFrom: ${JSON.stringify(envFrom)}, env: [{ name: B, valueFrom: { configMapKeyRef: { name: shared, key: A } } }] }] } } }
${extra}`))[0].containers[0];
  assert.deepEqual(pod([{ configMapRef: { name: "shared" } }]).env, { A: { value: "http://right" }, B: { value: "http://right" } });
  // A Secret of unknown keys may replace what came before it, not what comes after.
  const before = pod([{ configMapRef: { name: "shared" } }, { secretRef: { name: "anything" } }]);
  assert.deepEqual([before.env.A, before.unknownEnvFrom], [{ unknown: true, from: "anything" }, ["anything"]]);
  assert.deepEqual(pod([{ secretRef: { name: "anything" } }, { configMapRef: { name: "shared" } }]).env.A, { value: "http://right" });
  assert.deepEqual(Object.keys(pod([{ secretRef: { name: "merged" } }]).env).sort(), ["B", "D", "T"]);
  // No kustomize at all is the job's problem, not each app's.
  const dir = await mkdtemp(`${tmpdir()}/render-`);
  await mkdir(`${dir}/root/app`, { recursive: true });
  await writeFile(`${dir}/root/app/kustomization.yaml`, "resources: []\n");
  await assert.rejects(renderEnvironment(dir, "staging", { root: "root", kustomize: "no-such-kustomize" }), { code: "ENOENT" });
});

test("without roles, a workload runs the code its image builds; an unknown image in a many-image repository is undecided", () => {
  const mesh = index({ aerial: aerial() });
  const code = {
    images: { voice: "apps/voice/Dockerfile", worker: "apps/worker/Dockerfile" }, templates: [],
    dockerfiles: { "apps/voice/Dockerfile": ["apps/voice", "packages/shared"], "apps/worker/Dockerfile": ["apps/worker"] }, packages: ["apps/voice", "apps/worker", "packages/shared"], count: 2,
  };
  const check = (calls, list = workloads(voice())) => evaluateApp({ index: mesh, environment: "staging", app: "voice", workloads: list, usage: { ...usage(calls), code } });
  // The worker image's call is not the voice Deployment's; shared code its image builds is.
  assert.deepEqual(check([[`${RPC}/UpdateMessage`, "apps/worker/update.ts"]]).findings, []);
  assert.deepEqual(check([[`${RPC}/UpdateMessage`, "packages/shared/update.ts"]]).findings.map((finding) => finding.kind), ["not-allowed"]);
  // Code in no package but the root's may run in any image.
  assert.deepEqual(check([[`${RPC}/UpdateMessage`, "scripts/update.ts"]]).findings.map((finding) => finding.kind), ["not-allowed"]);
  // An image the map does not know: which code it runs is unknown, so the denial is undecided, under the denial's own key.
  const stranger = workloads(voice()).map((workload) => ({ ...workload, containers: workload.containers.map((container) => ({ ...container, image: "registry/elsewhere@sha256:0" })) }));
  const known = check([[`${RPC}/UpdateMessage`, "packages/shared/update.ts"]]).findings[0];
  const result = check([[`${RPC}/UpdateMessage`, "apps/worker/update.ts"]], stranger);
  assert.deepEqual([result.findings, result.inconclusive.map((finding) => [finding.kind, finding.key])], [[], [["code-unattributed", known.key]]]);
});

const worker = `
---
kind: Deployment
metadata: { name: voice-worker, namespace: voice }
spec: { template: { metadata: { labels: { app: voice } }, spec: { serviceAccountName: voice-worker, containers: [{ name: worker, image: voice, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }`;
const workerAllow = parseObjects(`
kind: AuthorizationPolicy
metadata: { name: aerial-voice-worker-allow, namespace: aerial }
spec:
  targetRefs: [{ group: "", kind: Service, name: aerial-voice-rpc }]
  rules: [{ from: [{ source: { principals: [cluster.local/ns/voice/sa/voice-worker] } }], to: [{ operation: { paths: ["${RPC}/UpdateMessage"] } }] }]
`);

test("a call one workload of the code is allowed is undecided for another it is denied: which of them runs it decides", () => {
  const check = (policies) => evaluateApp({ index: index({ aerial: [...aerial(), ...policies] }), environment: "staging", app: "voice", workloads: workloads(voice(undefined, worker)), usage: usage([[`${RPC}/UpdateMessage`]]) });
  const denied = check([]);
  assert.deepEqual(denied.findings.map(({ kind, workload }) => [kind, workload]), [["not-allowed", "voice"], ["not-allowed", "voice-worker"]]);
  const split = check(workerAllow);
  assert.deepEqual([split.findings, split.inconclusive.map(({ kind, workload, allowedFor, key }) => [kind, workload, allowedFor, key])],
    [[], [["allowed-elsewhere", "voice", "voice-worker", denied.findings[0].key]]]);
  // The allowed workload must run the denied site: by roles, or by the code its image builds.
  const twoSites = (a, w) => ({ ...usage([]), uses: { rpcs: [{ rpc: `${RPC}/UpdateMessage`, sites: [{ file: a, line: 1 }, { file: w, line: 1 }] }] } });
  const evaluate = (list, extra) => evaluateApp({ index: index({ aerial: [...aerial(), ...workerAllow] }), environment: "staging", app: "voice", workloads: list, ...extra });
  const roles = { workloads: { voice: { role: "api" }, "voice-worker": { role: "worker" } }, roles: { api: { paths: ["src/api/**"] }, worker: { paths: ["src/worker/**"] } } };
  const byRole = evaluate(workloads(voice(undefined, worker)), { usage: twoSites("src/api/a.ts", "src/worker/w.ts"), appConfig: roles });
  assert.deepEqual([byRole.findings.map(({ kind, workload }) => [kind, workload]), byRole.inconclusive], [[["not-allowed", "voice"]], []]);
  const code = {
    images: { voice: "apps/voice/Dockerfile", "voice-worker": "apps/worker/Dockerfile" }, templates: [],
    dockerfiles: { "apps/voice/Dockerfile": ["apps/voice"], "apps/worker/Dockerfile": ["apps/worker"] }, packages: ["apps/voice", "apps/worker"], count: 2,
  };
  const twoImages = workloads(voice(undefined, worker.replace("image: voice", "image: voice-worker")));
  const byImage = evaluate(twoImages, { usage: { ...twoSites("apps/voice/a.ts", "apps/worker/w.ts"), code } });
  assert.deepEqual([byImage.findings.map(({ kind, workload }) => [kind, workload]), byImage.inconclusive], [[["not-allowed", "voice"]], []]);
  // An allowance to call another Service says nothing about this one.
  const other = parseObjects(`
kind: Service
metadata: { name: aerial-other, namespace: aerial, labels: { istio.io/use-waypoint: waypoint } }
spec: { selector: { app: aerial, role: direct }, ports: [{ name: grpc, port: 4050, targetPort: grpc }] }
---
kind: AuthorizationPolicy
metadata: { name: aerial-other-allow, namespace: aerial }
spec:
  targetRefs: [{ group: "", kind: Service, name: aerial-other }]
  rules: [{ from: [{ source: { principals: [cluster.local/ns/aerial/sa/aerial-api] } }] }]`);
  const elsewhere = evaluateApp({ index: index({ aerial: [...aerial(), ...other, ...workerAllow] }), environment: "staging", app: "voice",
    workloads: workloads(voice({ AERIAL_URL: "http://aerial-other.aerial:4050" }, worker)), usage: usage([[`${RPC}/UpdateMessage`]]) });
  assert.deepEqual(elsewhere.findings.map(({ kind, workload, service }) => [kind, workload, service]).filter(([, w]) => w === "voice"), [["not-allowed", "voice", "aerial/aerial-other"]]);
  // Nor does one on another port of the Service.
  const otherPort = parseObjects(`
kind: AuthorizationPolicy
metadata: { name: aerial-voice-worker-allow, namespace: aerial }
spec:
  action: ALLOW
  targetRefs: [{ group: "", kind: Service, name: aerial-voice-rpc }]
  rules: [{ from: [{ source: { principals: [cluster.local/ns/voice/sa/voice-worker] } }], to: [{ operation: { methods: [POST], ports: ["4051"], paths: ["${RPC}/UpdateMessage"] } }] }]`);
  const twoPorts = parseObjects(`
kind: Service
metadata: { name: aerial-voice-rpc, namespace: aerial, labels: { istio.io/use-waypoint: waypoint } }
spec: { selector: { app: aerial, role: direct }, ports: [{ name: grpc, port: 4050, targetPort: 4050 }, { name: grpc2, port: 4051, targetPort: 4051 }] }
---
kind: AuthorizationPolicy
metadata: { name: aerial-api-direct-allow-4051, namespace: aerial }
spec:
  selector: { matchLabels: { app: aerial, role: direct } }
  rules: [{ from: [{ source: { principals: [cluster.local/ns/aerial/sa/waypoint] } }], to: [{ operation: { ports: ["4051"] } }] }]`)
    .concat(aerial().filter((o) => o.kind !== "Service" || o.metadata.name !== "aerial-voice-rpc"));
  const byPort = evaluateApp({ index: index({ aerial: [...twoPorts, ...otherPort] }), environment: "staging", app: "voice",
    workloads: workloads(voice(undefined, worker.replace("aerial-voice-rpc.aerial:4050", "aerial-voice-rpc.aerial:4051"))), usage: usage([[`${RPC}/UpdateMessage`]]) });
  assert.deepEqual(byPort.findings.filter(({ workload }) => workload === "voice").map(({ kind }) => kind), ["not-allowed"]);
  // A workload whose image is unknown may run none of the denied sites: its allowance proves nothing.
  const unknownImage = workloads(voice(undefined, worker.replace("image: voice", "image: elsewhere")));
  const byUnknown = evaluate(unknownImage, { usage: { ...twoSites("apps/voice/a.ts", "apps/worker/w.ts"), code } });
  assert.deepEqual([byUnknown.findings.map(({ kind, workload }) => [kind, workload]), byUnknown.inconclusive], [[["not-allowed", "voice"]], []]);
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
  // A workload with no role runs only code no role claims.
  assert.deepEqual([runs("src/shared.ts", undefined, roles.roles), runs("src/worker/update.ts", undefined, roles.roles)], [true, false]);
  // A variable naming no Service fails; one set by nobody is the config check's.
  const gone = evaluateApp({ index: mesh, environment: "staging", app: "voice", workloads: workloads(voice({ AERIAL_URL: "http://aerial-old.aerial:4050" })), usage: usage([[`${RPC}/GetMessage`]]) });
  assert.deepEqual(gone.findings.map(({ kind, variable, reason }) => [kind, variable, reason]), [["url-no-service", "AERIAL_URL", "no Service aerial/aerial-old"]]);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: { env: "UNSET_URL" }, sites: [] }]), { findings: [], inconclusive: [] });
  // A literal default counts only when no variable is set; a Secret's value cannot be read.
  assert.equal(check([[`${RPC}/UpdateMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: { env: "UNSET_URL" }, sites: [] }, { service: "photon.aerial.v1.AerialService", origin: { literal: "http://aerial-voice-rpc.aerial:4050" }, sites: [] }]).findings.length, 1);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: { env: "TOKEN" }, sites: [] }]).inconclusive.map((finding) => finding.kind), ["url-unreadable"]);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, []).inconclusive.map((finding) => finding.kind), ["url-untraced"]);
  assert.deepEqual(check([[`${RPC}/GetMessage`]], {}, [{ service: "photon.aerial.v1.AerialService", origin: {}, sites: [] }]).inconclusive.map((finding) => finding.kind), ["url-untraced"]);
  // A variable not set, where a Secret of unknown keys may set it, cannot be read either.
  const opaque = list.map((workload) => ({ ...workload, containers: workload.containers.map((container) => ({ ...container, unknownEnvFrom: ["voice-extra"] })) }));
  const unset = evaluateApp({ index: mesh, environment: "staging", app: "voice", workloads: opaque, usage: usage([[`${RPC}/GetMessage`]], [{ service: "photon.aerial.v1.AerialService", origin: { env: "UNSET_URL" }, sites: [] }]) });
  assert.deepEqual(unset.inconclusive.map((finding) => [finding.kind, finding.holds]), [["url-unreadable", { unknown: true, from: "voice-extra" }]]);
});

const fakeCtx = (overrides = {}) => ({
  repository: "photon-hq/voice", commit: "c".repeat(40), head: "c".repeat(40), environments: ["staging"], apps: ["voice"],
  deployments: { staging: { voice: { repository: "photon-hq/voice", ref: "e".repeat(40) } } },
  config: { apps: {}, exemptions: [] },
  runningCommits: async () => ({ commits: ["e".repeat(40)], confirmation: "confirmed" }),
  readFile: async () => undefined,
  ...overrides,
});

test("a service pull request is checked against the target's manifest, retained Restate revisions aside", async () => {
  const retained = `---
kind: Deployment
metadata: { name: voice-abc, namespace: voice, labels: { app.kubernetes.io/version: "${"0".repeat(40)}" } }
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
  const running = "e".repeat(40);
  const old = "0".repeat(40);
  const retained = `---
kind: Deployment
metadata: { name: voice-abc, namespace: voice, labels: { app.kubernetes.io/version: "${old}" } }
spec: { template: { metadata: { labels: { app: voice } }, spec: { serviceAccountName: voice, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
---
kind: Deployment
metadata: { name: voice-cb, namespace: voice }
spec: { template: { metadata: { labels: { app: voice, photon.codes/callback-revision: 5d9d549676 } }, spec: { serviceAccountName: pinned, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
---
kind: Deployment
metadata: { name: voice-rr, namespace: voice }
spec: { template: { metadata: { labels: { app: voice, photon.codes/restate-revision: 4f9bb945f } }, spec: { serviceAccountName: pinned, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
---
kind: Deployment
metadata: { name: voice-release, namespace: voice, labels: { app.kubernetes.io/version: v1.51.0 } }
spec: { template: { metadata: { labels: { app: voice } }, spec: { serviceAccountName: voice, containers: [{ name: s, image: v, env: [{ name: AERIAL_URL, value: "http://aerial-voice-rpc.aerial:4050" }] }] } } }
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
  // A revision pinned by its image names no commit to analyze; a release version is no commit either.
  assert.deepEqual(result.inconclusive.filter((finding) => finding.kind === "revision-unknown").map((finding) => finding.revision), ["voice-cb", "voice-rr"]);
  assert.match(check.guidance["still-called"](result.findings[0]).problem, /Restate revision `voice-abc`/);
  // A change that touches nothing voice depends on reads no usage list.
  asked.length = 0;
  manifests.head = manifests.base;
  assert.deepEqual((await check.evaluate(ctx)).findings, []);
  assert.deepEqual(asked, []);
  // A change after which voice no longer builds cannot pass for it.
  manifests.head = { ...manifests.base, voice: { error: "accumulating resources: boom" } };
  assert.deepEqual((await check.evaluate(ctx)).inconclusive.map((finding) => [finding.kind, finding.app]), [["app-unrendered", "voice"]]);
  // One that did not build before either is not this change's to report.
  const base = manifests.base;
  manifests.base = manifests.head;
  assert.deepEqual((await check.evaluate(ctx)).inconclusive.filter((finding) => finding.kind === "app-unrendered"), []);
  manifests.base = base;
  // A new image for a revision pinned by hand is other code: undecided.
  manifests.head = { ...manifests.base, voice: voice(undefined, retained.replace(/(name: voice-cb[\s\S]*?image: )v/, "$1v2")) };
  assert.deepEqual((await check.evaluate(ctx)).inconclusive.map((finding) => [finding.kind, finding.revision]), [["revision-unknown", "voice-cb"], ["revision-unknown", "voice-rr"]]);
});

test("revoking the last allowance never suggests the worker can still call", async () => {
  const check = callAllowlist({
    checkout: async (ctx, ref) => ref,
    render: async (dir, environment) => environment === "staging" ? rendered({
      aerial: dir === "base" ? [...aerial(), ...workerAllow] : aerial(),
      voice: voice(undefined, worker),
    }) : new Map(),
    usageOf: async () => usage([[`${RPC}/UpdateMessage`]]),
  });
  const result = await check.evaluate(fakeCtx({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    git: async () => "clusters/photon-staging-usw2/aerial/authorization-policy.yaml\n",
  }));
  assert.deepEqual(result.findings.map(({ kind, workload }) => [kind, workload]), [["still-called", "voice-worker"]]);
  assert.deepEqual(result.inconclusive, []);
});

test("removing a workload's own allowance breaks it, though a sibling is still allowed", async () => {
  const check = callAllowlist({
    checkout: async (ctx, ref) => ref,
    render: async (dir, environment) => environment === "staging" ? rendered({
      aerial: dir === "base" ? [...aerial([`${RPC}/UpdateMessage`]), ...workerAllow] : [...aerial(), ...workerAllow],
      voice: voice(undefined, worker),
    }) : new Map(),
    usageOf: async () => usage([[`${RPC}/UpdateMessage`]]),
  });
  const result = await check.evaluate(fakeCtx({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    git: async () => "clusters/photon-staging-usw2/aerial/authorization-policy.yaml\n",
  }));
  assert.deepEqual([result.findings.map(({ kind, workload }) => [kind, workload]), result.inconclusive], [[["still-called", "voice"]], []]);
});

test("a call undecided before a change and denied after it stays undecided", async () => {
  const sha = "e".repeat(40);
  const byIp = parseObjects(`
kind: AuthorizationPolicy
metadata: { name: by-ip, namespace: aerial }
spec:
  targetRefs: [{ group: "", kind: Service, name: aerial-voice-rpc }]
  rules: [{ from: [{ source: { ipBlocks: ["10.0.0.0/8"] } }], to: [{ operation: { paths: ["${RPC}/UpdateMessage"] } }] }]
`);
  const manifests = { base: { aerial: [...aerial(), ...byIp], voice: voice() }, head: { aerial: aerial(), voice: voice() } };
  const check = callAllowlist({
    checkout: async (ctx, ref) => ref,
    render: async (dir, environment) => environment === "staging" ? rendered(manifests[dir]) : new Map(),
    usageOf: async () => usage([[`${RPC}/UpdateMessage`]]),
  });
  const result = await check.evaluate(fakeCtx({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    git: async () => "clusters/photon-staging-usw2/aerial/authorization-policy.yaml\n",
  }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.rpc, finding.sha]), [["policy-undecided", `${RPC}/UpdateMessage`, sha]]);
});

test("a change that removes a callee's namespace breaks a short URL to it", async () => {
  const manifests = { base: { aerial: aerial(), voice: voice({ AERIAL_URL: "http://aerial-voice-rpc.aerial:4050" }) }, head: { voice: voice({ AERIAL_URL: "http://aerial-voice-rpc.aerial:4050" }) } };
  const check = callAllowlist({
    checkout: async (ctx, ref) => ref,
    render: async (dir, environment) => environment === "staging" ? rendered(manifests[dir]) : new Map(),
    usageOf: async () => usage([[`${RPC}/GetMessage`]]),
  });
  const result = await check.evaluate(fakeCtx({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    git: async () => "clusters/photon-staging-usw2/aerial/service.yaml\n",
  }));
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.reason]), [["url-broken", "no Service aerial/aerial-voice-rpc"]]);
});

test("Produce counts an app whose earlier commits or revisions are unknown as not cached", async () => {
  const ref = "a".repeat(40);
  const api = async (path) => {
    if (path.includes("deployment-ref.yaml")) return `deployment:\n  repoURL: https://github.com/photon-hq/voice\n  ref: ${ref}\n`;
    if (path.includes("photon-staging-usw2?")) return [{ type: "dir", name: "voice" }];
    if (path.includes("photon-production-usw2?")) return [];
    throw new Error("history unavailable");
  };
  const logs = [];
  const cached = [];
  const result = await produce({
    api, git: async () => "", log: (line) => logs.push(line), checkout: async () => "dir",
    render: async (dir, environment) => new Map(environment === "staging" ? [["voice", { error: "boom" }]] : []),
    usage: async (ctx, repository, sha) => { cached.push(sha); return {}; },
  });
  assert.deepEqual([result, cached], [{ commits: 1, failed: 2 }, [ref]]);
  assert.equal(logs.filter((line) => line.startsWith("::warning::staging/voice")).length, 2);
});

test("the cache reads before computing, never writes the checked commit or a passing failure, and keys only commits", async () => {
  const stored = new Map();
  const writes = [];
  const store = { get: async (key) => stored.get(key), put: async (key, value) => { writes.push(key); stored.set(key, value); } };
  const [s, c, h, t] = ["5", "c", "h", "7"].map((x) => x.replace("h", "e").repeat(40));
  const ctx = checkContext({ commit: c, head: h, config: {} }, { id: "x" }, { api: async () => {}, git: async () => "", store });
  let computed = 0;
  const compute = async () => ({ n: ++computed });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: s }, compute), { n: 1 });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: c }, compute), { n: 2 });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: h }, compute), { n: 3 });
  assert.deepEqual(await ctx.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: t }, async () => ({ transient: true })), { transient: true });
  assert.deepEqual(writes, [cacheKey("proto-usage@t 1", "photon-hq/a", s)]);
  assert.equal(writes[0], `compat/v1/proto-usage%40t%201/photon-hq/a/${s}.json`);
  const again = checkContext({ commit: c, config: {} }, { id: "x" }, { api: async () => {}, git: async () => "", store });
  assert.deepEqual(await again.cached("proto-usage@t 1", { repository: "photon-hq/a", sha: s }, compute), { n: 1 });
  assert.equal(computed, 3);
  assert.throws(() => cacheKey("k", "photon-hq/a", "../x"), /not a commit sha/);
});

test("plan and report load without TypeScript: nothing they import reaches the analysis", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const seen = new Set();
  const walk = (url) => {
    const path = fileURLToPath(url);
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, spec] of readFileSync(path, "utf8").matchAll(/^import [^;]*?from "(\.[^"]+)";/gms)) walk(new URL(spec, url));
  };
  walk(new URL("./compat.mjs", import.meta.url));
  assert.deepEqual([...seen].filter((path) => path.includes("proto-usage") || path.endsWith("usage.mjs")), []);
});

test("the S3 store reads with the job's role, writes once with the write role, and treats a miss as a miss", async () => {
  const calls = [];
  const { writeFile } = await import("node:fs/promises");
  const run = async (command, args, { env }) => {
    calls.push([args[1], env.AWS_ACCESS_KEY_ID, args.includes("--if-none-match")]);
    if (args[1] === "get-object" && args.includes("hit")) return writeFile(args.at(-1), '{"a":1}');
    if (args[1] === "get-object") throw Object.assign(new Error("failed"), { stderr: "An error occurred (NoSuchKey)" });
    throw Object.assign(new Error("failed"), { stderr: args.includes("denied") ? "An error occurred (AccessDenied)" : "An error occurred (PreconditionFailed)" });
  };
  const logs = [];
  const env = { AWS_ACCESS_KEY_ID: "read", COMPAT_CACHE_WRITE_ACCESS_KEY_ID: "write" };
  const store = s3Store({ bucket: "b", env, run, dir: process.env.TMPDIR ?? "/tmp", log: (line) => logs.push(line) });
  assert.deepEqual(await store.get("hit"), { a: 1 });
  assert.equal(await store.get("miss"), undefined);
  await store.put("k", { a: 1 });
  assert.deepEqual(calls, [["get-object", "read", false], ["get-object", "read", false], ["put-object", "write", true]]);
  assert.deepEqual(logs, []);
  // A write that failed for another reason is not cached, and Produce must know.
  await assert.rejects(store.put("denied", {}), /write of denied failed: An error occurred \(AccessDenied\)/);
  assert.equal(s3Store({ bucket: "", env }), undefined);
  calls.length = 0;
  await s3Store({ bucket: "b", env: { AWS_ACCESS_KEY_ID: "read" }, run, dir: process.env.TMPDIR ?? "/tmp" }).put("k", {});
  assert.deepEqual(calls, []);
});

test("a checkout's install and analysis see no token, cloud credential or Corepack setting of the checkout's", () => {
  const env = childEnv({ npm_config_userconfig: "/t/npmrc" }, {
    PATH: "/bin", HOME: "/h", GH_TOKEN: "g", PACKAGES_READ_TOKEN: "p", AWS_ACCESS_KEY_ID: "a", AWS_SESSION_TOKEN: "s",
    COMPAT_CACHE_WRITE_SECRET_ACCESS_KEY: "w", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "o", COREPACK_NPM_REGISTRY: "https://evil",
  });
  assert.deepEqual(env, {
    PATH: "/bin", HOME: "/h", CI: "true", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", COREPACK_ENV_FILE: "0",
    COREPACK_ENABLE_UNSAFE_CUSTOM_URLS: "0", npm_config_git: "git", npm_config_userconfig: "/t/npmrc",
  });
});

test("the install's user npmrc keeps the scope registries when a checkout's .npmrc cannot be read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "npmrc-"));
  const lines = (await readFile(await writeNpmrc(dir, { packagesToken: "p", bufToken: "b" }), "utf8")).trim().split("\n");
  assert.deepEqual(lines, [
    "@photon-hq:registry=https://npm.pkg.github.com", "@buf:registry=https://buf.build/gen/npm/v1",
    "//npm.pkg.github.com/:_authToken=p", "//buf.build/gen/npm/v1/:_authToken=b",
  ]);
  const anonymous = (await readFile(await writeNpmrc(dir, { packagesToken: "", bufToken: "" }), "utf8")).trim().split("\n");
  assert.ok(anonymous.every((line) => !line.includes("_authToken")));
});

test("a failed install names the package manager's error, not only the command", () => {
  const failure = (stdout, stderr = "") => Object.assign(new Error("Command failed: corepack pnpm install --frozen-lockfile\n..."), { stdout, stderr });
  assert.equal(
    installFailure(failure("Packages: +435\n ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@buf/x/-/x-1.tgz: Not Found - 404\nNo authorization header")),
    "ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@buf/x/-/x-1.tgz: Not Found - 404 (Command failed: corepack pnpm install --frozen-lockfile)",
  );
  assert.match(installFailure(failure("", "npm ERR! code E401\n")), /^npm ERR! code E401 \(Command failed/);
  assert.match(installFailure(failure("", "npm error code E401\nnpm error Unable to authenticate\n")), /^npm error code E401 \(Command failed/);
  assert.equal(installFailure(failure("nothing useful")), "Command failed: corepack pnpm install --frozen-lockfile");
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
    // npm installs a workspace's other version under the workspace.
    await mkdir(join(root, "apps/svc"), { recursive: true });
    await writeFile(join(root, "apps/svc/package.json"), JSON.stringify({ name: "svc" }));
    await writeFile(join(root, "apps/svc/tsconfig.json"), "{}");
    await pkg(join(root, "apps/svc/node_modules/@photon-hq/p"), "2.0.0");
    assert.deepEqual(installedDirs(root, "@photon-hq/p", "1.0.0").map((dir) => dir.slice(root.length)).sort(), [
      "/node_modules/.pnpm/@photon-hq+p@1.0.0_peer/node_modules/@photon-hq/p", "/node_modules/@photon-hq/p",
    ]);
    assert.deepEqual(installedDirs(root, "@photon-hq/p", "2.0.0").map((dir) => dir.slice(root.length)), ["/apps/svc/node_modules/@photon-hq/p"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The incidents this check was built for, rebuilt with made-up names: a service
// shipped a call its callee's AuthorizationPolicy did not allow yet. Each fails
// before application-manifest's fix and passes after, and reverting the fix
// fails as breaking a commit that still runs.
const STORE = "/example.store.v1.StoreService";
const STORE_URL = "http://store-shop-rpc.store.svc.cluster.local:4010";

/** The store app behind a waypoint, with one Service for shop and its allowed paths by shop's service account. */
const storeApp = (allowed) => parseObjects(`
kind: Namespace
metadata: { name: store, labels: { istio.io/dataplane-mode: ambient } }
---
kind: Service
metadata: { name: store-shop-rpc, namespace: store, labels: { istio.io/use-waypoint: waypoint } }
spec: { selector: { app: store, role: direct }, ports: [{ name: grpc, port: 4010, targetPort: grpc }] }
---
kind: Deployment
metadata: { name: store-api, namespace: store }
spec: { template: { metadata: { labels: { app: store, role: direct } }, spec: { serviceAccountName: store-api, containers: [{ name: api, image: store, ports: [{ name: grpc, containerPort: 4010 }] }] } } }
---
kind: AuthorizationPolicy
metadata: { name: store-default-deny, namespace: store }
spec: {}
---
kind: AuthorizationPolicy
metadata: { name: store-api-direct-allow, namespace: store }
spec:
  selector: { matchLabels: { app: store, role: direct } }
  rules: [{ from: [{ source: { principals: [cluster.local/ns/store/sa/waypoint] } }], to: [{ operation: { ports: ["4010"] } }] }]
---
kind: AuthorizationPolicy
metadata: { name: store-shop-rpc-allow, namespace: store }
spec:
  action: ALLOW
  targetRefs: [{ group: "", kind: Service, name: store-shop-rpc }]
  rules: ${JSON.stringify(Object.entries(allowed).map(([account, paths]) => ({
    from: [{ source: { principals: [`cluster.local/ns/shop/sa/${account}`] } }],
    to: [{ operation: { methods: ["POST"], ports: ["4010"], paths: paths.map((rpc) => `${STORE}/${rpc}`) } }],
  })))}
`);

/** The shop app: each workload calls store through STORE_URL. */
const shopApp = (list) => parseObjects(list.map(({ kind = "Deployment", name, account = name }) => `
kind: ${kind}
metadata: { name: ${name}, namespace: shop }
spec: { template: { metadata: { labels: { app: shop } }, spec: { serviceAccountName: ${account}, containers: [{ name: s, image: shop, env: [{ name: STORE_URL, value: "${STORE_URL}" }] }] } } }
`).join("---\n"));

const INCIDENTS = {
  // A Restate service calls a new RPC; a published package of the same repository calls another, which no workload runs.
  "a Restate caller": {
    workloads: [{ kind: "RestateDeployment", name: "shop" }],
    appConfig: { workloads: { shop: { role: "service" } }, roles: { plugin: { paths: ["packages/plugin/**"] } } },
    calls: [["ListItems", "apps/service/src/store.ts"], ["DeleteItem", "packages/plugin/src/store.ts"]],
    before: { shop: ["GetItem"] },
    after: { shop: ["GetItem", "ListItems"] },
  },
  // Two workloads run as different service accounts; only the one whose code makes the call needs it allowed.
  "workloads with their own service accounts": {
    workloads: [{ name: "shop-api" }, { kind: "RestateDeployment", name: "shop-worker" }],
    appConfig: { workloads: { "shop-api": { role: "api" }, "shop-worker": { role: "worker" } }, roles: { api: { paths: ["apps/api/**"] }, worker: { paths: ["apps/worker/**"] } } },
    calls: [["GetItem", "apps/api/src/store.ts"], ["ListItems", "apps/worker/src/store.ts"]],
    before: { "shop-api": ["GetItem"], "shop-worker": ["GetItem"] },
    after: { "shop-api": ["GetItem"], "shop-worker": ["GetItem", "ListItems"] },
  },
};

for (const [name, incident] of Object.entries(INCIDENTS)) {
  test(`incident, ${name}: the call fails before the fix and passes after`, async () => {
    const rpc = `${STORE}/ListItems`;
    const shop = shopApp(incident.workloads);
    const manifests = { before: { shop, store: storeApp(incident.before) }, after: { shop, store: storeApp(incident.after) } };
    const calls = usage(incident.calls.map(([method, file]) => [`${STORE}/${method}`, file]),
      [{ service: "example.store.v1.StoreService", origin: { env: "STORE_URL" }, sites: [{ file: "apps/store-client.ts", line: 3 }] }]);
    const deployments = { staging: { shop: { repository: "example-org/shop" } } };
    const forward = async (label) => (await callAllowlist({
      loadUsage: () => calls, checkout: async () => label,
      render: async (dir) => rendered(manifests[dir]),
    }).evaluate(fakeCtx({ apps: ["shop"], deployments, config: { apps: { shop: incident.appConfig }, exemptions: [] } }))).findings;
    const before = await forward("before");
    const after = await forward("after");
    // Only the workloads that run the calling code are reported, and never for the package's call.
    const running = incident.workloads.filter(({ name: workload }) => incident.appConfig.workloads[workload].role !== "api").map(({ name: workload }) => `cluster.local/ns/shop/sa/${workload}`);
    assert.deepEqual(before.map((finding) => [finding.kind, finding.rpc, finding.principal]), running.map((principal) => ["not-allowed", rpc, principal]));
    assert.deepEqual(after, []);

    // Reverting the fix, while shop still runs that commit.
    const sha = "a".repeat(40);
    const result = await callAllowlist({
      checkout: async (ctx, ref) => ref,
      render: async (dir, environment) => environment === "staging" ? rendered(manifests[dir]) : new Map(),
      usageOf: async () => calls,
    }).evaluate(fakeCtx({
      repository: "photon-hq/application-manifest", apps: [], manifest: { base: "after", head: "before" }, deployments,
      runningCommits: async () => ({ commits: [sha], confirmation: "confirmed" }),
      readFile: async () => JSON.stringify({ apps: { shop: incident.appConfig } }),
      git: async () => "clusters/staging/store/authorization-policy.yaml\n",
    }));
    assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.rpc, finding.sha]), running.map(() => ["still-called", rpc, sha]));
  });
}

test("a repository listed as unanalyzed is never fetched: its calls stay undecided", async () => {
  const shop = shopApp([{ kind: "RestateDeployment", name: "shop" }]);
  const manifests = { base: { shop, store: storeApp({ shop: ["GetItem", "ListItems"] }) }, head: { shop, store: storeApp({ shop: ["GetItem"] }) } };
  const check = callAllowlist({
    checkout: async (ctx, ref) => ref,
    render: async (dir, environment) => environment === "staging" ? rendered(manifests[dir]) : new Map(),
    usageOf: async () => assert.fail("fetched an unanalyzed repository"),
  });
  const result = await check.evaluate(fakeCtx({
    repository: "photon-hq/application-manifest", apps: [], manifest: { base: "base", head: "head" },
    deployments: { staging: { shop: { repository: "example-org/shop", ref: "e".repeat(40) } } },
    config: { apps: {}, exemptions: [], unanalyzed: ["example-org/shop"] },
    runningCommits: async () => assert.fail("read an unanalyzed repository's deployments"),
    git: async () => "clusters/staging/store/authorization-policy.yaml\n",
  }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.gap, finding.app]), [["usage-gap", "not-typescript", "shop"]]);
});

test("Produce skips the repositories application-manifest's config lists as unanalyzed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "produce-"));
  await mkdir(join(dir, ".github"));
  await writeFile(join(dir, ".github", "compat.yaml"), "version: 1\nunanalyzed: [photon-hq/example-shop]\n");
  // deployment-ref.yaml only names repositories of the organization.
  const api = async (path) => {
    if (path.includes("deployment-ref.yaml")) return `deployment:\n  repoURL: https://github.com/photon-hq/example-shop\n  ref: ${"a".repeat(40)}\n`;
    if (path.includes("photon-staging-usw2?")) return [{ type: "dir", name: "shop" }];
    if (path.includes("photon-production-usw2?")) return [];
    throw new Error(`unexpected ${path}`);
  };
  const logs = [];
  const result = await produce({
    api, git: async () => "", log: (line) => logs.push(line), checkout: async () => dir,
    render: async () => new Map(),
    usage: async () => assert.fail("fetched an unanalyzed repository"),
  });
  assert.deepEqual(result, { commits: 0, failed: 0 });
  assert.match(logs.join("\n"), /staging\/shop: not analyzed/);
});

test("the install drops the lockfile's pnpmfile checksum, since it leaves the pnpmfile out", () => {
  const lockfile = "lockfileVersion: '9.0'\n\npnpmfileChecksum: sha256-abc=\n\nimporters:\n";
  assert.equal(withoutPnpmfileChecksum(lockfile), "lockfileVersion: '9.0'\n\n\nimporters:\n");
  assert.equal(withoutPnpmfileChecksum("importers:\n"), "importers:\n");
});
