// Loaded into every Node.js process of a booted workload with
// NODE_OPTIONS=--import (ENG-5027). It refuses every outbound TCP connection,
// and records in $COMPAT_OUT/events-<pid>.ndjson what the boot needs judging:
// the ports that start listening, the variables read, connections refused,
// and the error a process dies of. It never throws: a broken preload must not
// look like a broken service.
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { join } from "node:path";

const OUT = process.env.COMPAT_OUT;
const file = OUT && join(OUT, `events-${process.pid}.ndjson`);
const record = (event) => {
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ ...event, pid: process.pid, at: Date.now() })}\n`);
  } catch {
    // Nowhere to report to: the boot is judged on what was written before.
  }
};
// Kept in step with REFUSED in diagnose.mjs; the preload imports nothing of the check.
const REFUSED = "refused by the compat config check";

// Connections: refused on the next tick, as a real ECONNREFUSED would be, and
// marked so the judge can tell a refused connection from a configuration error.
// Unix sockets stay open: tsx and pnpm talk to their child processes over them.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === "object" ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  if (options.path !== undefined || (typeof first === "string" && Number.isNaN(Number(first)))) return connect.apply(this, args);
  const host = options.host ?? "localhost";
  const port = Number(options.port);
  record({ type: "connect", host, port });
  const error = Object.assign(new Error(`connect ECONNREFUSED ${host}:${port} (${REFUSED})`), {
    code: "ECONNREFUSED", errno: -111, syscall: "connect", address: host, port, compatRefused: true,
  });
  this.connecting = true;
  process.nextTick(() => this.destroy(error));
  return this;
};

// Names resolve at once: the container has no network, and a lookup that waits
// for a resolver would only delay the refusal.
const lookup = (hostname, options, callback) => {
  const done = typeof options === "function" ? options : callback;
  const all = typeof options === "object" && options?.all;
  process.nextTick(() => (all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)));
};
dns.lookup = lookup;
dns.promises.lookup = async (hostname, options) => (options?.all ? [{ address: "127.0.0.1", family: 4 }] : { address: "127.0.0.1", family: 4 });
// Named ESM imports (`import { lookup } from "node:dns"`) see the patch only after this.
syncBuiltinESMExports();

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  this.once("listening", () => {
    const address = this.address();
    if (address !== null && typeof address === "object") record({ type: "listening", port: address.port });
  });
  return listen.apply(this, args);
};

// Variables: the first read of each name, and whether it was set then.
const seen = new Set();
const note = (name, target) => {
  if (typeof name !== "string" || seen.has(name)) return;
  seen.add(name);
  record({ type: "env", name, set: target[name] !== undefined && target[name] !== "" });
};
process.env = new Proxy(process.env, {
  get(target, name) {
    note(name, target);
    return Reflect.get(target, name);
  },
  has(target, name) {
    note(name, target);
    return Reflect.has(target, name);
  },
});

const describe = (error, depth = 0) => {
  if (error === null || typeof error !== "object") return { message: String(error) };
  return {
    name: error.name,
    message: String(error.message ?? ""),
    stack: typeof error.stack === "string" ? error.stack : undefined,
    refused: Boolean(error.compatRefused),
    cause: depth < 5 && error.cause !== undefined ? describe(error.cause, depth + 1) : undefined,
    errors: depth < 5 && Array.isArray(error.errors) ? error.errors.slice(0, 5).map((entry) => describe(entry, depth + 1)) : undefined,
  };
};
process.on("uncaughtExceptionMonitor", (error, origin) => record({ type: "error", origin, error: describe(error) }));

// An exit without an exception: the stack says who decided to stop.
const exit = process.exit;
process.exit = function (code) {
  const value = code ?? process.exitCode ?? 0;
  if (Number(value) !== 0) record({ type: "exit-called", code: Number(value), stack: new Error("process.exit").stack });
  return exit.call(this, code);
};
process.on("exit", (code) => record({ type: "exit", code }));
