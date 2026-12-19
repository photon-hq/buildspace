import assert from "node:assert/strict";
import { test } from "node:test";
import { publicRoutes, servedBy } from "./checks/public-routes.mjs";
import { groupFindings } from "./compat.mjs";
import { admits, authorizerPath, compileRule, edge, entrances, policyRoutes, samples } from "./public-routes/gateway.mjs";
import { extractRoutes, isSource } from "./public-routes/routes.mjs";

const routesOf = (files) => extractRoutes(new Map(Object.entries(files)));
const flat = (app) => app.routes.map((route) => `${route.method} ${route.path}`).sort();

test("routes are read across modules: chains, mounts, constants, templates and .on", () => {
  const { apps, unresolved } = routesOf({
    "apps/api/src/app.ts": `
      import { createApp } from "hono-kit/app";
      import { createUsersRoutes } from "./users/routes.ts";
      import { createSpacesRoutes } from "./spaces/routes.js";
      import { PREFIX } from "./paths";
      export const createBaseApp = () => {
        const base = createApp({ health: {} });
        base.get("/v1/ping", (c) => c.text("ok"));
        const app = base.route(PREFIX, createUsersRoutes()).route(\`\${PREFIX}\`, createSpacesRoutes());
        return app;
      };`,
    "apps/api/src/paths.ts": `export const PREFIX = "/v1/workspaces";`,
    "apps/api/src/users/routes.ts": `
      import { createRouter } from "hono-kit/app";
      const ITEM = "/:id/users/:userId";
      const PATHS = { list: "/:id/users" } as const;
      export function createUsersRoutes() {
        return createRouter()
          .get(PATHS.list, ...versioning.defineEndpoint({}))
          .patch(ITEM, auth.authorize(), handler)
          .on(["PUT", "delete"], ITEM + "/name", ...endpoint);
      }`,
    "apps/api/src/spaces/routes.ts": `
      import { createRouter } from "hono-kit/app";
      export const createSpacesRoutes = () => createRouter().post("/:id/spaces/", ...endpoint);`,
    "apps/api/src/client.ts": `export const read = (http) => http.get("/v1/users/1", { timeout: 1 });`,
  });
  assert.equal(apps.length, 1);
  assert.equal(apps[0].location, "apps/api/src/app.ts:7");
  assert.deepEqual(flat(apps[0]), [
    "DELETE /v1/workspaces/:id/users/:userId/name", "GET /v1/ping", "GET /v1/workspaces/:id/users",
    "PATCH /v1/workspaces/:id/users/:userId", "POST /v1/workspaces/:id/spaces/", "PUT /v1/workspaces/:id/users/:userId/name",
  ]);
  assert.equal(apps[0].routes.find((route) => route.method === "PATCH").location, "apps/api/src/users/routes.ts:8");
  // An HTTP client's `.get(url, options)` is no route, and nothing was left unread.
  assert.deepEqual(unresolved, []);
});

test("basePath prefixes what is registered on it; one router mounted twice serves under both prefixes", () => {
  const { apps } = routesOf({
    "src/app.ts": `
      const items = () => createRouter().get("/items", ...endpoint);
      const app = createApp();
      app.get("/health", (c) => c.text("ok"));
      const v1 = app.basePath("/v1");
      v1.get("/users", ...endpoint);
      v1.route("/a", items()).route("/b", items());`,
  });
  assert.equal(apps.length, 1);
  assert.deepEqual(flat(apps[0]), ["GET /health", "GET /v1/a/items", "GET /v1/b/items", "GET /v1/users"]);
});

test("optional params, a child's base path, const-only paths, and named handlers on an unknown router", () => {
  const { apps, unresolved } = routesOf({
    "src/app.ts": `
      const child = new Hono().basePath("/v1").get("/users", (c) => c.text(""));
      let path = "/old";
      path = "/new";
      const app = createApp().route("/api", child).get("/animals/:type?", (c) => c.text(""));
      app.get(path, (c) => c.text(""));
      export const register = (router) => router.get("/v1/x", auth, handler);
      export const read = (http) => http.get("/v1/y", options);
      const at = "/old", second = "/old";
      export const mount = ({ path: at }, [second]) => app.get(at, (c) => c.text("")).get(second, (c) => c.text(""));`,
  });
  assert.deepEqual(flat(apps[0]), ["GET /animals", "GET /animals/:type", "GET /api/v1/users"]);
  assert.deepEqual(unresolved.map((issue) => [issue.location, issue.reason.split(" ")[0]]), [["src/app.ts:7", "registered"], ["src/app.ts:6", "path"], ["src/app.ts:10", "path"], ["src/app.ts:10", "path"]]);
});

test("what the reading cannot follow is unresolved, tied to its app when it has one", () => {
  const { apps, unresolved } = routesOf({
    "src/app.ts": `
      import { createServiceApp } from "service-kit";
      import { registerNotes } from "./notes";
      const app = new Hono();
      app.get(paths[kind], (c) => c.json({}));
      const other = createServiceApp({});
      registerNotes(other);`,
    "src/notes.ts": `
      export const registerNotes = (app) =>
        app.post("/v1/workspaces/:workspaceId/notes", ...defineEndpoint({}));`,
  });
  assert.deepEqual(apps.map((app) => [app.location, app.routes.length]), [["src/app.ts:4", 0]]);
  assert.deepEqual(unresolved.map((issue) => [issue.location, issue.app, issue.reason.split(" ")[0]]), [
    ["src/notes.ts:3", undefined, "registered"],
    ["src/app.ts:5", "src/app.ts:4", "path"],
  ]);
});

test("only source a deployed app may run is read", () => {
  assert.deepEqual(["apps/api/src/app.ts", "apps/api/src/app.test.ts", "apps/api/test/x.ts", "a/node_modules/b.ts", "src/types.d.ts", "src/x.mts", "scripts/seed.ts"].filter(isSource),
    ["apps/api/src/app.ts", "src/x.mts"]);
});

test("Traefik rules: boolean logic, regexps, and matchers a sample cannot satisfy", () => {
  const invoices = compileRule(`Host(\`api.x\`) &&
    (PathRegexp(\`^/v1/teams/pho_team_[0-7][0-9a-hjkmnp-tv-z]{25}/(account|invoices(/pho_inv_[0-7][0-9a-hjkmnp-tv-z]{25})?)$\`) ||
    PathRegexp(\`^/v1/workspaces/[^/]+/(usage|preview)$\`))`);
  const team = `pho_team_${"0".repeat(26)}`;
  const req = (path, host = "api.x") => ({ host, method: "GET", path });
  assert.equal(invoices(req(`/v1/teams/${team}/account`)), true);
  assert.equal(invoices(req(`/v1/teams/${team}/invoices/pho_inv_${"0".repeat(26)}`)), true);
  assert.equal(invoices(req("/v1/teams/0/account")), false);
  assert.equal(invoices(req("/v1/workspaces/w/usage", "app.x")), false);
  assert.equal(compileRule("Host(`a`) && !Method(`DELETE`)")({ host: "a", method: "DELETE", path: "/" }), false);
  assert.equal(compileRule("Host(\"a\") && PathPrefix(`/x`)")({ host: "A", method: "GET", path: "/x/y" }), true);
  assert.equal(compileRule("Host(`a`) && Header(`X-Y`, `z`)")({ host: "a", method: "GET", path: "/" }), null);
  assert.equal(compileRule("Host(`a`) || QueryRegexp(`q`, `.*`)")({ host: "a", method: "GET", path: "/" }), true);
  assert.equal(compileRule("Host(`a`) && Unreadable(")({ host: "a", method: "GET", path: "/" }), null);
  // Where a rule listens: the hosts no `!` negates, however it is written.
  assert.deepEqual(compileRule("(Host(`a`) || Host(\"b\")) && !Host(`c`) && ! Host(`d`) && !(Host(`e`) || !Host(`f`))").hosts, ["a", "b", "f"]);
  // Traefik v3: a method is matched in upper case; a matcher with several arguments is v2 syntax v3 does not load.
  assert.equal(compileRule("Host(`a`) && Method(`post`)")({ host: "a", method: "POST", path: "/" }), true);
  const v2 = compileRule("Host(`a`, `b`) && PathPrefix(`/`)");
  assert.equal(v2({ host: "a", method: "GET", path: "/" }), null);
  assert.deepEqual([v2.hosts, v2.unsampled], [[], true]);
  // A host branch no literal names: the rule may listen where no sample goes.
  assert.equal(compileRule("(Host(`a`) && Path(`/h`)) || (HostRegexp(`^r[.]x$`) && Path(`/r`))").unsampled, true);
});

const ingress = (namespace, name, routes) => ({ kind: "IngressRoute", metadata: { namespace, name }, spec: { routes: routes.map((route) => ({ kind: "Rule", ...route })) } });
const service = (namespace, name) => ({ kind: "Service", metadata: { namespace, name } });
const guardedMw = [{ name: "guarded-default", namespace: "ops" }];

/** A workspaces catch-all, a messages app nested under it with a browser entrance, and an OAuth server routing to the login app. */
const environment = () => new Map(Object.entries({
  workspaces: [service("workspaces", "workspaces-api"), ingress("workspaces", "workspaces-api", [
    { match: "Host(`api.x`) && PathPrefix(`/v1/workspaces`)", priority: 100, middlewares: guardedMw, services: [{ name: "workspaces-api", port: "http" }] },
  ])],
  messages: [service("messages", "messages-api"),
    { kind: "Middleware", metadata: { namespace: "messages", name: "strip-api-prefix" }, spec: { stripPrefix: { prefixes: ["/api"] } } },
    ingress("messages", "messages-api", [
      { match: "Host(`api.x`) && PathRegexp(`^/v1/workspaces/[^/]+/(messages|users)(/.*)?$`)", priority: 150, middlewares: guardedMw, services: [{ name: "messages-api", port: "http" }] },
      { match: "Host(`app.x`) && PathRegexp(`^/api/v1/workspaces/[^/]+/(messages|users|spaces)(/.*)?$`)", priority: 350, middlewares: [{ name: "strip-api-prefix" }, ...guardedMw], services: [{ name: "messages-api", port: "http" }] },
    ])],
  login: [service("login", "login-api")],
  oauth: [ingress("login", "oauth", [{ match: "Host(`oauth.x`) && Path(`/oauth2/register`)", middlewares: [{ name: "public-default", namespace: "ops" }], services: [{ name: "login-api", port: "http" }] }])],
  ledger: { error: "helm is not installed" },
}));

test("an app's entrances are the hosts and stripped prefixes of the rules sending to its Services", () => {
  const gateway = edge(environment());
  assert.deepEqual(entrances(gateway, "messages"), [{ host: "app.x", prefix: "/api" }, { host: "api.x", prefix: "" }]);
  // Declared in the oauth app, sending to the login app's Service.
  assert.deepEqual(entrances(gateway, "login"), [{ host: "oauth.x", prefix: "" }]);
  assert.equal(gateway.rules[0].priority, 350);
  // No priority given: Traefik's default, the rule's length.
  assert.equal(gateway.rules.find((rule) => rule.ingress === "oauth").priority, "Host(`oauth.x`) && Path(`/oauth2/register`)".length);
});

test("priority 0 is Traefik's default; the authorizer sees the path only the strips before its guard changed", () => {
  const strip = (name, prefix) => ({ kind: "Middleware", metadata: { namespace: "web", name }, spec: { stripPrefix: { prefixes: [prefix] } } });
  const gateway = edge(new Map([["web", [service("web", "web"), strip("api", "/api"), strip("edge", "/edge"), ingress("web", "web", [
    { match: "Host(`a.x`) && PathPrefix(`/api/edge/x`)", priority: 0, middlewares: [{ name: "api" }, ...guardedMw, { name: "edge" }], services: [{ name: "web" }] },
    { match: "Host(`a.x`) && PathPrefix(`/`)", priority: 1, services: [{ name: "web" }] },
  ])]]]));
  assert.equal(gateway.rules[0].priority, "Host(`a.x`) && PathPrefix(`/api/edge/x`)".length);
  assert.equal(authorizerPath(gateway.rules[0], "/api/edge/x"), "/edge/x");
  assert.equal(authorizerPath(gateway.rules[1], "/api/edge/x"), "/api/edge/x");
});

test("sample paths try every ID shape a pattern may ask for", () => {
  assert.deepEqual([...samples("/v1/:a/x/:b/*", ["pho_team_"]).slice(0, 3)], ["/v1/0/x/0/x", `/v1/0/x/pho_team_${"0".repeat(26)}/x`, `/v1/0/x/pho_team_${"0".repeat(64)}/x`]);
  // A constraint keeps only the values it accepts; none accepted makes the samples incomplete.
  assert.deepEqual([...samples("/v1/:a/x/:b{[0-9]+}", ["pho_team_"])], ["/v1/0/x/0", `/v1/pho_team_${"0".repeat(26)}/x/0`, `/v1/pho_team_${"0".repeat(64)}/x/0`]);
  assert.equal(samples("/items/:kind{[a-z]+}", []).truncated, true);
  // The limit applies while expanding: 51 values for four params stop at 20000 within the third, the fourth is "0".
  const many = Array.from({ length: 25 }, (_, i) => `pho_${String.fromCharCode(97 + i)}_`);
  const capped = samples("/v1/:a/:b/:c/:d", many);
  assert.deepEqual([capped.length, capped.truncated, capped[0], capped.at(-1).endsWith("/0")], [20000, true, "/v1/0/0/0/0", true]);
  assert.equal(samples("/v1/:a/:b/:c", ["pho_a_", "pho_b_"], 10).length, 10);
  assert.ok(samples("/v1/:a/:b/:c", ["pho_a_", "pho_b_"], 10).every((path) => !path.includes(":")));
  // Hono reads a parameter only at a segment's start.
  assert.deepEqual([...samples("/v1/:id/members:batchGet", [])], ["/v1/0/members:batchGet"]);
  // Past the limit the rest is untried, and says so.
  assert.equal(samples("/v1/:a/:b/:c", ["pho_a_", "pho_b_"], 10).truncated, true);
  assert.equal(samples("/v1/:a", ["pho_a_"]).truncated, false);
});

test("authorizer policy: methods, one-segment params, subtrees and their exceptions", () => {
  const routes = policyRoutes(`
routes:
  - name: account
    match: { methods: any, path: "/v1/account", subtree: true, except: ["/v1/account/connections"] }
  - name: connections
    match: { methods: [GET], path: "/v1/account/connections", subtree: false }
  - name: invoice
    match: { methods: [GET, POST], path: "/v1/teams/{team_id}/invoices/{invoice_id}", subtree: false }
`);
  const name = (method, path) => admits(routes, { method, path })?.name;
  assert.equal(name("DELETE", "/v1/account/phone"), "account");
  assert.equal(name("GET", "/v1/account/connections"), "connections");
  assert.equal(name("POST", "/v1/account/connections/x/disconnect"), undefined);
  assert.equal(name("POST", "/v1/teams/t/invoices/i"), "invoice");
  assert.equal(name("POST", "/v1/teams/t/invoices/i/pay"), undefined);
  assert.equal(name("PATCH", "/v1/teams/t/invoices/i"), undefined);
});

const fakeCtx = (overrides = {}) => ({
  repository: "example/messages", commit: "c".repeat(40), environments: ["staging"], apps: ["messages"],
  deployments: { staging: { messages: { repository: "example/messages" }, authorizer: { repository: "example/authorizer" } } },
  runningCommits: async () => ({ commits: ["a".repeat(40)] }),
  readFile: async () => `routes:\n  - name: workspace\n    match: { methods: any, path: "/v1/workspaces/{workspace_id}", subtree: true }\n`,
  ...overrides,
});
const route = (method, path, location = "src/app.ts:1") => ({ method, path, location });
const checkWith = (extracted, rendered = environment()) =>
  publicRoutes({ sources: async () => new Map(), extract: async () => extracted, checkout: async () => "manifest", render: async () => rendered });

test("a public app's routes must reach it through Traefik and be admitted by the authorizer", async () => {
  const extracted = {
    apps: [
      { location: "apps/api/src/app.ts:10", routes: [
        route("GET", "/v1/workspaces/:id/users"), route("POST", "/v1/workspaces/:id/messages"),
        route("GET", "/v1/workspaces/:id/spaces", "apps/api/src/spaces.ts:7"), route("GET", "/v1/ping", "apps/api/src/ping.ts:2"),
      ] },
      // The published type copy of the same app: its findings are the same ones.
      { location: "apps/api/publish/index.ts:3", routes: [route("GET", "/v1/workspaces/:id/spaces", "apps/api/src/spaces.ts:7")] },
      // An internal app: none of its routes reaches the messages app, so it is not checked, nor what it left unread.
      { location: "apps/worker/src/app.ts:5", routes: [route("POST", "/internal/run")] },
    ],
    unresolved: [
      { location: "apps/worker/src/app.ts:9", reason: "path `x` is not a constant", app: "apps/worker/src/app.ts:5" },
      { location: "apps/api/src/app.ts:30", reason: "path `y` is not a constant", app: "apps/api/src/app.ts:10" },
    ],
  };
  const check = checkWith(extracted);
  const result = await check.evaluate(fakeCtx({ readFile: async () => "routes: []\n" }));
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.method, finding.path, finding.location]), [
    ["not-authorized", "GET", "/v1/workspaces/:id/users", "src/app.ts:1"],
    ["not-authorized", "POST", "/v1/workspaces/:id/messages", "src/app.ts:1"],
    // Only the browser entrance routes spaces; the API host's workspaces catch-all takes it.
    ["not-authorized", "GET", "/v1/workspaces/:id/spaces", "apps/api/src/spaces.ts:7"],
    ["not-routed", "GET", "/v1/ping", "apps/api/src/ping.ts:2"],
  ]);
  assert.deepEqual(result.findings[2].hosts, ["app.x"]);
  assert.equal(result.findings[0].key, "staging/messages/GET /v1/workspaces/:id/users");
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.key]), [["route-unresolved", "apps/api/src/app.ts:30"]]);
  assert.deepEqual(result.unmet, [
    { type: "authorized", environment: "staging", method: "GET", path: "/v1/workspaces/:id/users" },
    { type: "authorized", environment: "staging", method: "POST", path: "/v1/workspaces/:id/messages" },
    { type: "authorized", environment: "staging", method: "GET", path: "/v1/workspaces/:id/spaces" },
    { type: "routed", environment: "staging", app: "messages", method: "GET", path: "/v1/ping" },
  ]);
  for (const finding of [...result.findings, ...result.inconclusive]) assert.ok(check.guidance[finding.kind](finding).problem);
  const said = check.guidance["not-authorized"](result.findings[0]);
  assert.equal(said.problem, "staging's authorizer (`aaaaaaa`) has no route for `GET /v1/workspaces/:id/users`, so it answers 403");
  // Routes the same policy lacks are one line that lists them, without hosts or files.
  const [line] = groupFindings(result.findings.filter((finding) => finding.kind === "not-authorized").map((finding) => ({ ...finding, ...check.guidance["not-authorized"](finding) })));
  assert.deepEqual([line.summary, line.items, line.locations, line.action], [
    "staging's authorizer (`aaaaaaa`) has no route for these, so they answer 403",
    ["GET /v1/workspaces/:id/users", "POST /v1/workspaces/:id/messages", "GET /v1/workspaces/:id/spaces"], [],
    "Add them to authorizer's policy.yaml and release it to staging first",
  ]);

  // The authorizer admits the workspace subtree: only the route Traefik never sends remains.
  const admitted = await check.evaluate(fakeCtx());
  assert.deepEqual(admitted.findings.map((finding) => finding.kind), ["not-routed"]);
});

test("a route a catch-all outranks is routed elsewhere; a header matcher leaves it undecided", async () => {
  const rendered = environment();
  rendered.set("exports", [service("exports", "exports-api"), ingress("exports", "exports-api", [
    { match: "Host(`api.x`) && PathRegexp(`^/v1/workspaces/[^/]+/exports/keys$`)", priority: 150, middlewares: guardedMw, services: [{ name: "exports-api" }] },
    { match: "Host(`api.x`) && PathRegexp(`^/v1/workspaces/[^/]+/exports/stream$`) && Header(`Upgrade`, `websocket`)", priority: 160, services: [{ name: "exports-api" }] },
  ])]);
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [
    route("GET", "/v1/workspaces/:workspaceId/exports/keys"),
    route("POST", "/v1/workspaces/:workspaceId/exports/destinations"),
    route("GET", "/v1/workspaces/:workspaceId/exports/stream"),
  ] }], unresolved: [] };
  const result = await checkWith(extracted, rendered).evaluate(fakeCtx({ apps: ["exports"], deployments: { staging: { exports: {}, authorizer: { repository: "example/authorizer" } } } }));
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.to]), [["routed-elsewhere", { app: "workspaces", ingress: "workspaces-api", host: "api.x" }]]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.ingress]), [["rule-undecided", "exports-api"]]);
});

test("a route reaches its app only with the TypeID each of its IDs asks for", async () => {
  const rendered = environment();
  const id = (prefix) => `${prefix}[0-7][0-9a-hjkmnp-tv-z]{25}`;
  rendered.set("teams", [service("teams", "teams-api"), ingress("teams", "teams-api", [
    { match: `Host(\`api.x\`) && PathRegexp(\`^/v1/teams/${id("pho_team_")}/keys/${id("pho_key_")}/grants/${id("pho_grant_")}$\`)`, middlewares: guardedMw, services: [{ name: "teams-api" }] },
  ])]);
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("DELETE", "/v1/teams/:teamId/keys/:keyId/grants/:grantId"), route("GET", "/v1/teams/:teamId/members")] }], unresolved: [] };
  const policy = `routes:\n  - name: teams\n    match: { methods: any, path: "/v1/teams", subtree: true }\n`;
  const result = await checkWith(extracted, rendered).evaluate(fakeCtx({ apps: ["teams"], deployments: { staging: { teams: {}, authorizer: { repository: "example/authorizer" } } }, readFile: async () => policy }));
  assert.deepEqual(result.findings.map((finding) => `${finding.kind} ${finding.path}`), ["not-routed /v1/teams/:teamId/members"]);
});

test("every host of a Host matcher is an entrance; rules without one are undecided", async () => {
  const rendered = new Map([["web", [service("web", "web"), ingress("web", "web", [
    { match: "(Host(`a.x`) || Host(\"b.x\")) && !(Host(`c.x`)) && PathPrefix(`/v1`)", services: [{ name: "web" }] },
  ])]], ["edge", [service("edge", "edge"), ingress("edge", "edge", [{ match: "HostRegexp(`^.+\\.x$`)", services: [{ name: "edge" }] }])]]]);
  assert.deepEqual(entrances(edge(rendered), "web"), [{ host: "a.x", prefix: "" }, { host: "b.x", prefix: "" }]);
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/v1/x")] }], unresolved: [] };
  const check = checkWith(extracted, rendered);
  const result = await check.evaluate(fakeCtx({ apps: ["edge"], deployments: { staging: { edge: {} } } }));
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.ingress]), [["entrance-unknown", "edge"]]);
  assert.ok(check.guidance["entrance-unknown"](result.inconclusive[0]).problem);
});

test("a route no sampled entrance reaches stays undecided while the app has a rule without a Host", async () => {
  const rendered = new Map([["web", [service("web", "web"), ingress("web", "web", [
    { match: "Host(`api.x`) && Path(`/health`)", services: [{ name: "web" }] },
    { match: "HostRegexp(`^r\\..+$`) && Path(`/report`)", services: [{ name: "web" }] },
  ])]]]);
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/health"), route("GET", "/report")] }], unresolved: [] };
  const result = await checkWith(extracted, rendered).evaluate(fakeCtx({ apps: ["web"], deployments: { staging: { web: {} } } }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.path]), [["entrance-unknown", "/report"]]);
});

test("an unguarded match keeps looking for a guarded one; a winning rule that keeps the entrance's prefix is undecided", async () => {
  const rendered = new Map([["web", [service("web", "web"),
    { kind: "Middleware", metadata: { namespace: "web", name: "strip-api" }, spec: { stripPrefix: { prefixes: ["/api"] } } },
    ingress("web", "web", [
      { match: "Host(`api.x`) && PathRegexp(`^/items/pho_item_[0-9]+$`)", priority: 200, middlewares: guardedMw, services: [{ name: "web" }] },
      { match: "Host(`api.x`) && PathPrefix(`/items`)", priority: 100, services: [{ name: "web" }] },
      { match: "Host(`app.x`) && PathPrefix(`/api`)", priority: 100, middlewares: [{ name: "strip-api" }], services: [{ name: "web" }] },
      { match: "Host(`app.x`) && PathPrefix(`/api/reports`)", priority: 300, services: [{ name: "web" }] },
    ])]]]);
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/items/:id"), route("GET", "/reports")] }], unresolved: [] };
  const result = await checkWith(extracted, rendered).evaluate(fakeCtx({ apps: ["web"], deployments: { staging: { web: {}, authorizer: { repository: "example/authorizer" } } }, readFile: async () => "routes: []\n" }));
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.path, finding.hosts]), [["not-authorized", "/items/:id", ["api.x"]]]);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.path, finding.host]), [["rule-undecided", "/reports", "app.x"]]);
});

test("with several deployed apps, each Hono app is checked only against the apps its roles paths map it to", async () => {
  // web has a guarded catch-all on its own host, which admin's /health would also reach.
  const rendered = new Map([
    ["web", [service("web", "web"), ingress("web", "web", [{ match: "Host(`web.x`) && PathPrefix(`/`)", middlewares: guardedMw, services: [{ name: "web" }] }])]],
    ["admin", [service("admin", "admin"), ingress("admin", "admin", [{ match: "Host(`admin.x`) && PathPrefix(`/`)", services: [{ name: "admin" }] }])]],
  ]);
  const extracted = { apps: [
    { location: "apps/admin/src/app.ts:3", routes: [route("GET", "/health", "apps/admin/src/app.ts:4")] },
    { location: "apps/web/src/app.ts:3", routes: [route("GET", "/v1/items", "apps/web/src/app.ts:4")] },
  ], unresolved: [] };
  const policy = `routes:\n  - name: items\n    match: { methods: any, path: "/v1/items", subtree: true }\n`;
  const ctx = (config) => fakeCtx({ apps: ["web", "admin"], config, readFile: async () => policy,
    deployments: { staging: { web: {}, admin: {}, authorizer: { repository: "example/authorizer" } } } });
  const check = checkWith(extracted, rendered);

  const mapped = await check.evaluate(ctx({ apps: { web: { roles: { web: { paths: ["apps/web/**"] } } }, admin: { roles: { admin: { paths: ["apps/admin/**"] } } } } }));
  assert.deepEqual(mapped, { findings: [], inconclusive: [], unmet: [] });

  const unmapped = await check.evaluate(ctx({ apps: { web: { roles: { web: { paths: ["apps/web/**"] } } } } }));
  assert.deepEqual(unmapped.findings, []);
  assert.deepEqual(unmapped.inconclusive.map((finding) => [finding.kind, finding.location, finding.apps]), [["app-unmapped", "apps/admin/src/app.ts:3", ["web", "admin"]]]);
  assert.match(check.guidance["app-unmapped"](unmapped.inconclusive[0]).action, /roles\.<role>\.paths/);

  // An app with no roles whose image the code map does not know may serve admin's routes too: undecided.
  const stranger = { kind: "Deployment", metadata: { namespace: "web", name: "web" }, spec: { template: { spec: { containers: [{ name: "web", image: "registry/elsewhere:1" }] } } } };
  const unknownImage = await checkWith(extracted, new Map([["web", [...rendered.get("web"), stranger]], ["admin", rendered.get("admin")]]))
    .evaluate(ctx({ apps: { admin: { roles: { admin: { paths: ["apps/admin/**"] } } } } }));
  assert.deepEqual(unknownImage.inconclusive.filter((finding) => finding.kind === "app-unmapped").map((finding) => finding.location), ["apps/admin/src/app.ts:3", "apps/web/src/app.ts:3"]);

  // No mapping at all: nothing is guessed from where routes land.
  const none = await check.evaluate(ctx(undefined));
  assert.deepEqual(none.findings, []);
  assert.deepEqual(none.inconclusive.map((finding) => finding.kind), ["app-unmapped", "app-unmapped"]);
});

test("what the samples or the policy cannot settle is undecided, not passed or failed", async () => {
  const rendered = new Map([["web", [service("web", "web"), ingress("web", "web", [
    { match: "Host(`api.x`) && PathPrefix(`/items`)", services: [{ name: "web" }] },
    { match: "Host(`api.x`) && PathRegexp(`^/items/[a-z]+$`)", priority: 500, middlewares: guardedMw, services: [{ name: "web" }] },
    { match: "Host(`api.x`) && PathPrefix(`/admin`)", priority: 700, middlewares: guardedMw, services: [{ name: "web" }] },
  ])]], ["stream", [service("stream", "stream"), ingress("stream", "stream", [
    { match: "Host(`api.x`) && Path(`/stream`) && Header(`Upgrade`, `websocket`)", priority: 600, services: [{ name: "stream" }] },
  ])]]]);
  const ctx = (apps, readFile = async () => "routes: []\n") => fakeCtx({ apps, readFile,
    deployments: { staging: Object.fromEntries([...apps.map((app) => [app, {}]), ["authorizer", { repository: "example/authorizer" }]]) } });
  // `:kind{[a-z]+}` takes no sample value: only the unguarded rule is reached, which settles nothing about the guarded one.
  const items = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/items/:kind{[a-z]+}")] }], unresolved: [] };
  const incomplete = await checkWith(items, rendered).evaluate(ctx(["web"]));
  assert.deepEqual([incomplete.findings, incomplete.inconclusive.map((finding) => finding.kind)], [[], ["samples-incomplete"]]);
  // An app whose only route depends on a header: undecided, even with no route proven reachable.
  const stream = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/stream")] }], unresolved: [] };
  const header = await checkWith(stream, rendered).evaluate(ctx(["stream"]));
  assert.deepEqual(header.inconclusive.map((finding) => [finding.kind, finding.path]), [["rule-undecided", "/stream"]]);
  // No route proven reachable, but untried ID shapes might be.
  const catalog = new Map([["catalog", [service("catalog", "catalog"), ingress("catalog", "catalog", [
    { match: "Host(`api.x`) && PathRegexp(`^/catalog/[a-z]+$`)", services: [{ name: "catalog" }] },
  ])]]]);
  const kinds = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/catalog/:kind{[a-z]+}")] }], unresolved: [] };
  assert.deepEqual((await checkWith(kinds, catalog).evaluate(ctx(["catalog"]))).inconclusive.map((finding) => finding.kind), ["samples-incomplete"]);
  // Reached without a guard on one host, while a guarded rule on another depends on a header.
  const live = new Map([["live", [service("live", "live"), ingress("live", "live", [
    { match: "Host(`a.x`) && Path(`/live`)", services: [{ name: "live" }] },
    { match: "Host(`b.x`) && Path(`/live`) && Header(`Upgrade`, `websocket`)", middlewares: guardedMw, services: [{ name: "live" }] },
  ])]]]);
  const both = await checkWith({ apps: [{ location: "src/app.ts:1", routes: [route("GET", "/live")] }], unresolved: [] }, live).evaluate(ctx(["live"]));
  assert.deepEqual([both.findings, both.inconclusive.map((finding) => [finding.kind, finding.host])], [[], [["rule-undecided", "b.x"]]]);
  // A policy route this check cannot read leaves the policy unavailable instead of crashing.
  const plain = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/admin")] }], unresolved: [] };
  const broken = await checkWith(plain, rendered).evaluate(ctx(["web"], async () => "routes:\n  - name: odd\n    match: { methods: any }\n"));
  assert.deepEqual(broken.inconclusive.map((finding) => [finding.kind, finding.reason]), [["policy-unavailable", "policy.yaml at `aaaaaaa` has a route (odd) without a path or methods this check reads"]]);
});

test("ownership is decided among all the repository's apps, then limited to those the environment runs", async () => {
  const rendered = new Map([["web", [service("web", "web"), ingress("web", "web", [{ match: "Host(`web.x`) && PathPrefix(`/`)", middlewares: guardedMw, services: [{ name: "web" }] }])]]]);
  const extracted = { apps: [{ location: "apps/admin/src/app.ts:3", routes: [route("GET", "/health")] }], unresolved: [] };
  const config = { apps: { web: { roles: { web: { paths: ["apps/web/**"] } } }, admin: { roles: { admin: { paths: ["apps/admin/**"] } } } } };
  // Staging runs only web: admin's code is not web's.
  const result = await checkWith(extracted, rendered).evaluate(fakeCtx({ apps: ["web", "admin"], config, readFile: async () => "routes: []\n",
    deployments: { staging: { web: {}, authorizer: { repository: "example/authorizer" } } } }));
  assert.deepEqual(result, { findings: [], inconclusive: [], unmet: [] });
});

test("a guard before the strip makes the authorizer judge the unstripped path", async () => {
  const rendered = environment();
  const browser = rendered.get("messages")[2].spec.routes[1];
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/v1/workspaces/:id/spaces")] }], unresolved: [] };
  assert.deepEqual((await checkWith(extracted, rendered).evaluate(fakeCtx())).findings, []);
  browser.middlewares = [...guardedMw, { name: "strip-api-prefix" }];
  const result = await checkWith(extracted, rendered).evaluate(fakeCtx());
  assert.deepEqual(result.findings.map((finding) => [finding.kind, finding.hosts]), [["not-authorized", ["app.x"]]]);
});

test("a pull request's new routes in an app no environment routes to are reported", async () => {
  const base = "b".repeat(40);
  const internal = (...routes) => ({ apps: [{ location: "apps/worker/src/app.ts:5", routes }, { location: "apps/cron/src/app.ts:3", routes: [route("GET", "/status")] }], unresolved: [] });
  // A route another app already had is still new in this one.
  const before = { apps: [{ location: "apps/worker/src/app.ts:2", routes: [route("POST", "/internal/run"), route("GET", "/status")] }], unresolved: [] };
  const after = internal(route("POST", "/internal/run"), route("GET", "/v1/reports"));
  const check = publicRoutes({ sources: async (ctx, commit = ctx.commit) => commit, extract: async (commit) => (commit === base ? before : after),
    checkout: async () => "manifest", render: async () => environment() });
  const result = await check.evaluate(fakeCtx({ base }));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.location, finding.routes]), [
    ["app-unrouted", "apps/worker/src/app.ts:5", ["GET /v1/reports"]], ["app-unrouted", "apps/cron/src/app.ts:3", ["GET /status"]],
  ]);
  assert.match(check.guidance["app-unrouted"](result.inconclusive[0]).problem, /`GET \/v1\/reports`/);
  // A promotion has no base: nothing is new.
  assert.deepEqual((await check.evaluate(fakeCtx())).inconclusive, []);
});

test("every authorizer commit an environment may run must admit the route; an unreadable one is undecided", async () => {
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/v1/workspaces/:id/users")] }], unresolved: [] };
  const policies = { [`${"a".repeat(40)}`]: "routes: []\n", [`${"b".repeat(40)}`]: `routes:\n  - name: w\n    match: { methods: any, path: "/v1/workspaces/{workspace_id}", subtree: true }\n` };
  const both = await checkWith(extracted).evaluate(fakeCtx({
    runningCommits: async () => ({ commits: Object.keys(policies) }), readFile: async (repository, sha, path) => (path === "policy.yaml" ? policies[sha] : undefined),
  }));
  assert.deepEqual(both.findings.map((finding) => [finding.kind, finding.shas]), [["not-authorized", ["a".repeat(40)]]]);

  const unknown = await checkWith(extracted).evaluate(fakeCtx({ runningCommits: async () => ({ commits: ["b".repeat(40)], previousUnknown: true }) }));
  assert.deepEqual(unknown.findings, []);
  assert.deepEqual(unknown.inconclusive.map((finding) => finding.kind), ["policy-unavailable"]);
});

test("an app that does not render is undecided; a repository without routes reads no manifest", async () => {
  const extracted = { apps: [{ location: "src/app.ts:1", routes: [route("GET", "/v1/ledger")] }], unresolved: [] };
  const result = await checkWith(extracted).evaluate(fakeCtx({ apps: ["ledger"], deployments: { staging: { ledger: {} } } }));
  assert.deepEqual(result.inconclusive.map((finding) => [finding.kind, finding.reason]), [["app-unrendered", "helm is not installed"]]);
  let checkedOut = false;
  const none = await publicRoutes({ sources: async () => new Map(), extract: async () => ({ apps: [{ location: "x", routes: [] }], unresolved: [] }), checkout: async () => { checkedOut = true; } })
    .evaluate(fakeCtx());
  assert.deepEqual(none, { findings: [] });
  assert.equal(checkedOut, false);
  assert.equal(publicRoutes().applies({ apps: ["x"], manifest: { base: "b", head: "h" } }), false);
  assert.equal(publicRoutes().applies({ apps: ["x"] }), true);
});

test("without roles, a Hono app is served by the apps running an image whose code covers it", () => {
  const code = { images: { "shop-api": "apps/api/Dockerfile", admin: "apps/admin/Dockerfile" }, templates: [], dockerfiles: { "apps/api/Dockerfile": ["apps/api"], "apps/admin/Dockerfile": ["apps/admin"] }, packages: ["apps/api", "apps/admin", "tools"], count: 2 };
  const imagesOf = (app) => ({ shop: ["shop-api"], admin: ["admin"] })[app] ?? [];
  assert.deepEqual(servedBy(["shop", "admin"], {}, "apps/admin/src/app.ts:3", { code, imagesOf }), ["admin"]);
  assert.deepEqual(servedBy(["shop", "admin"], {}, "tools/app.ts:3", { code, imagesOf }), []);
  // Roles in the config win over images, for the files they claim; the rest still go by images.
  const config = { apps: { shop: { roles: { web: { paths: ["apps/admin/**"] } } } } };
  assert.deepEqual(servedBy(["shop", "admin"], config, "apps/admin/src/app.ts:3", { code, imagesOf }), ["shop"]);
  assert.deepEqual(servedBy(["shop", "admin"], { apps: { admin: { roles: { web: { paths: ["apps/admin/**"] } } } } }, "apps/api/src/app.ts:3", { code, imagesOf }), ["shop"]);
  // One app serves everything, whatever the images.
  assert.deepEqual(servedBy(["shop"], {}, "tools/app.ts:3", { code, imagesOf }), ["shop"]);
});
