// Judge one boot from what the preload recorded and what the container
// printed (ENG-5027). Pure, so the rules are tested without Docker.

/** What the preload says in the message of every connection it refuses (preload.mjs). */
export const REFUSED = "refused by the compat config check";

/** How long a workload that declares no port must stay up to count as started. */
export const WORKER_GRACE_MS = 15_000;
/** How long a boot may take to listen. */
export const BOOT_TIMEOUT_MS = 90_000;

const flatten = (error) => error ? [error, ...flatten(error.cause), ...(error.errors ?? []).flatMap(flatten)] : [];
const refusedIn = (error) => flatten(error).some((entry) => entry.refused || entry.message?.includes(REFUSED));
const NAME = /\b[A-Z][A-Z0-9_]{2,}\b/g;
/** What a log line says: a JSON line's own message and cause, any other line as it is. */
const said = (line) => {
  try {
    const entry = JSON.parse(line);
    const text = [entry.msg ?? entry.message, entry.reason, entry.err?.message ?? entry.error?.message].filter((part) => typeof part === "string").join(": ");
    if (text) return text;
  } catch { /* not JSON */ }
  return line;
};
/** The line of a log that says why the process stopped: the last that reports an error, else the last with words in it. */
const lastWords = (logs) => {
  const lines = String(logs ?? "").split("\n").filter((line) => /[A-Za-z]{3}/.test(line));
  return said((lines.findLast((line) => /error|fatal|fail/i.test(line)) ?? lines.at(-1) ?? "").trim()).slice(0, 300);
};
const firstLine = (text) => String(text ?? "").split("\n").find((line) => line.trim())?.trim().slice(0, 300) ?? "";

/**
 * The last error block a process printed: its message and stack, from logs.
 * Used when no exception reached the preload (tsx prints a module's error
 * itself and exits).
 */
export function printedError(logs) {
  const lines = String(logs ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\s+at /.test(lines[i])) continue;
    let start = i;
    while (start > 0 && /^\s+at /.test(lines[start - 1])) start--;
    let head = start - 1;
    while (head > 0 && !/\b\w*(Error|Exception)\b|^\w+:/.test(lines[head]) && start - head < 6) head--;
    const message = lines.slice(Math.max(head, 0), start).join("\n").trim();
    let end = i;
    while (end + 1 < lines.length && /^\s+at /.test(lines[end + 1])) end++;
    return { message, stack: `${message}\n${lines.slice(start, end + 1).join("\n")}` };
  }
  return undefined;
}

/**
 * The variables an error is about. Names in its text that the process read
 * or the workload sets come first; failing that, the variables read during
 * the boot that were unset, latest first (`guessed`).
 */
export function variablesOf(text, { reads, env }) {
  const read = new Map(reads.map((entry) => [entry.name, entry]));
  const named = [...new Set(String(text).match(NAME) ?? [])].filter((name) => read.has(name) || Object.hasOwn(env, name));
  const state = (name) => ({ name, state: env[name] === undefined || env[name] === "" ? "missing" : "invalid" });
  if (named.length) {
    // An error that lists what a feature needs names the set ones too: the missing ones are the cause.
    const variables = named.map(state);
    const missing = variables.filter((entry) => entry.state === "missing");
    return { variables: missing.length ? missing : variables, guessed: false };
  }
  const unset = reads.filter((entry) => !entry.set).map((entry) => entry.name).reverse().slice(0, 3);
  return { variables: unset.map(state), guessed: true };
}

/**
 * The boot's result: { status: "listening" | "running" | "failed" |
 * "needs-connection" | "timeout", ... }. `ports` are the TCP ports the
 * container declares; `exited` is the container's exit code, or undefined
 * while it runs; `elapsed` is how long it has run.
 */
export function judge({ events, logs = "", env = {}, ports = [], exited, elapsed }) {
  const listening = new Set(events.filter((event) => event.type === "listening").map((event) => event.port));
  const connects = events.filter((event) => event.type === "connect");
  const reads = events.filter((event) => event.type === "env");
  if (exited === undefined) {
    // A process that has exited fails, whatever it listened on before.
    if (ports.length && ports.every((port) => listening.has(port))) return { status: "listening", ports };
    if (!ports.length && elapsed >= WORKER_GRACE_MS) return { status: "running" };
    if (elapsed < BOOT_TIMEOUT_MS) return undefined;
    const waiting = connects.at(-1);
    return {
      status: "timeout", ports, listening: [...listening],
      connection: waiting && { host: waiting.host, port: waiting.port },
    };
  }
  const thrown = events.filter((event) => event.type === "error").at(-1)?.error;
  const printed = thrown ? undefined : printedError(logs);
  const error = thrown ?? (printed && { message: printed.message, stack: printed.stack, refused: printed.message.includes(REFUSED) });
  const stack = error?.stack ?? events.find((event) => event.type === "exit-called")?.stack;
  const lastConnect = connects.at(-1);
  const needsConnection = (message) => {
    const [, host, port] = /ECONNREFUSED (.+):(\d+)/.exec(message) ?? [];
    return {
      status: "needs-connection", message: firstLine(message),
      connection: host ? { host, port: Number(port) } : lastConnect && { host: lastConnect.host, port: lastConnect.port },
    };
  };
  if (error && refusedIn(error)) return needsConnection(flatten(error).find((entry) => entry.refused || entry.message?.includes(REFUSED)).message);
  const tailText = String(logs).split("\n").slice(-80).join("\n");
  // A process that caught the refusal and printed only its message, unless
  // what it printed after the refusal names a variable.
  if (!error && tailText.includes(REFUSED)) {
    const lines = tailText.split("\n");
    const last = lines.findLastIndex((line) => line.includes(REFUSED));
    const after = variablesOf(lines.slice(last + 1).join("\n"), { reads, env });
    if (after.guessed || !after.variables.length) return needsConnection(lines[last]);
  }
  const text = error ? flatten(error).map((entry) => entry.message).join("\n") : tailText;
  // Names in the error itself first; the log around it only when the error names none.
  let variables = variablesOf(text, { reads, env });
  if (error && variables.guessed) variables = variablesOf(`${text}\n${tailText}`, { reads, env });
  return {
    status: "failed", exitCode: exited,
    message: firstLine(error?.message) || lastWords(logs),
    stack,
    ...variables,
    // The process may have survived the refusal and stopped for something else, so it is reported, not judged.
    ...(variables.guessed && lastConnect && { connection: { host: lastConnect.host, port: lastConnect.port } }),
  };
}

/** Parse events-<pid>.ndjson contents in time order across processes, skipping a torn last line. */
export const parseEvents = (texts) => texts.flatMap((text) => text.split("\n").flatMap((line) => {
  try {
    return line ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
})).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

/**
 * The first stack frame in the repository's own source, as "path:line":
 * `files` is the repository's file list at the booted commit. Paths inside
 * the image (/app/apps/service/src/env.ts) match the repository file they end with.
 */
export function locate(stack, files) {
  for (const [, raw, line] of String(stack ?? "").matchAll(/(?:\(|at )(?:file:\/\/)?(\/[^():\s]+):(\d+)(?::\d+)?\)?/g)) {
    if (raw.includes("/node_modules/") || raw.startsWith("/compat/")) continue;
    const path = files.filter((file) => raw === `/${file}` || raw.endsWith(`/${file}`)).sort((a, b) => b.length - a.length)[0];
    if (path) return `${path}:${line}`;
  }
  return undefined;
}
