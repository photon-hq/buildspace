// Fake values for what a workload takes from Secrets (ENG-5027). A service may
// check a secret's format at startup, so a repository declares the format under
// `fakes` in .github/compat.yaml; without a rule the name picks a default.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";

const URL_FOR = [
  [/(^|_)(DATABASE|POSTGRES|PG)(_[A-Z0-9]+)*_(URL|URI|DSN)$/, () => "postgres://compat:compat@compat.invalid:5432/compat"],
  [/(^|_)REDIS(_[A-Z0-9]+)*_(URL|URI)$/, () => "redis://compat.invalid:6379"],
  [/(^|_)NATS(_[A-Z0-9]+)*_(URL|URI)$/, () => "nats://compat.invalid:4222"],
  [/_(URL|URI|ENDPOINT)$/, () => "https://compat.invalid/"],
];

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const base32 = (bytes) => {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
};
const crc16 = (bytes) => {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
};

/** A NATS user nkey seed ("SU…"), as nsc writes it. */
export function nkeySeed() {
  const seed = 18 << 3; // S
  const user = 20 << 3; // U
  const raw = Buffer.concat([Buffer.from([seed | (user >> 5), (user & 31) << 3]), randomBytes(32)]);
  const crc = crc16(raw);
  return base32(Buffer.concat([raw, Buffer.from([crc & 0xff, crc >> 8])]));
}

const base64url = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const jwt = () => `${base64url({ alg: "ed25519-nkey", typ: "JWT" })}.${base64url({ sub: "compat", iat: 0 })}.${randomBytes(64).toString("base64url")}`;
const pem = (type = "ec") => (type === "rsa" ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ec", { namedCurve: "P-256" }))
  .privateKey.export({ type: "pkcs8", format: "pem" });
const alnum = (length) => randomBytes(length).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(length, "x").slice(0, length);

const ENCODINGS = ["base64", "base64url", "hex"];

/** Check one `fakes` rule; throws naming what is wrong. */
export function checkRule(name, rule) {
  const fail = (problem) => { throw new Error(`fakes.${name} ${problem}`); };
  if (rule === null || typeof rule !== "object" || Array.isArray(rule)) fail("must be a mapping");
  const kinds = ["value", "prefix", "random", "url", "pem"].filter((key) => rule[key] !== undefined);
  if (kinds.length !== 1) fail("needs exactly one of value, prefix, random, url or pem");
  for (const key of Object.keys(rule))
    if (!["value", "prefix", "random", "url", "pem", "encoding", "length"].includes(key)) fail(`.${key} is not a known field`);
  if (rule.pem !== undefined && !["rsa", "ec"].includes(rule.pem)) fail(".pem must be rsa or ec");
  if (rule.value !== undefined && typeof rule.value !== "string") fail(".value must be a string");
  if (rule.prefix !== undefined && typeof rule.prefix !== "string") fail(".prefix must be a string");
  if (rule.url !== undefined && (typeof rule.url !== "string" || !/^[a-z][a-z0-9+.-]*$/.test(rule.url))) fail(".url must be a URL scheme, such as postgres");
  if (rule.random !== undefined && !(Number.isInteger(rule.random) && rule.random > 0 && rule.random <= 1024)) fail(".random must be a byte count from 1 to 1024");
  if (rule.encoding !== undefined && ((rule.random === undefined && rule.pem === undefined) || !ENCODINGS.includes(rule.encoding))) fail(`.encoding goes with random or pem and is one of ${ENCODINGS.join(", ")}`);
  if (rule.length !== undefined && (rule.prefix === undefined || !(Number.isInteger(rule.length) && rule.length > 0 && rule.length <= 1024))) fail(".length goes with prefix and is a character count");
}

/** A fake value for the secret `name`, by its rule or by its name. */
export function fakeValue(name, rule) {
  if (rule?.value !== undefined) return rule.value;
  if (rule?.prefix !== undefined) return rule.prefix + alnum(rule.length ?? 32);
  if (rule?.random !== undefined) return randomBytes(rule.random).toString(rule.encoding ?? "base64");
  if (rule?.url !== undefined) return `${rule.url}://compat:compat@compat.invalid/compat`;
  // A PEM private key, or its text encoded (a PEM kept in one line as base64).
  if (rule?.pem !== undefined) return rule.encoding ? Buffer.from(pem(rule.pem)).toString(rule.encoding) : pem(rule.pem);
  for (const [pattern, make] of URL_FOR) if (pattern.test(name)) return make();
  if (/(^|_)NKEY(_SEED)?$|_SEED$/.test(name)) return nkeySeed();
  if (/(^|_)JWT$/.test(name)) return jwt();
  if (/(PRIVATE_KEY|_PEM)$/.test(name)) return pem();
  return randomBytes(32).toString("hex");
}

/**
 * Other shapes to try a made-up secret in when a service rejects it: 32
 * random bytes as base64 and as base64url (a key), a UUID, letters and digits.
 */
export const FAKE_FORMATS = [() => randomBytes(32).toString("base64"), () => randomBytes(32).toString("base64url"), () => randomUUID(), () => alnum(40)];

/** A value for a pod field the manifest leaves to Kubernetes. */
export function fieldValue(path, workload) {
  if (/^status\.(pod|host)IPs?$/.test(path)) return "127.0.0.1";
  if (path === "metadata.uid") return randomUUID();
  if (path === "metadata.name") return `${workload}-compat`;
  if (path === "spec.nodeName") return "compat-node";
  if (path === "spec.serviceAccountName") return "default";
  if (/^(limits|requests)\./.test(path)) return "1";
  return "compat";
}
