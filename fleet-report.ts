// Offline only. Importing index.ts would start the server.
import { createHash, createPublicKey } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CAMERA_REPLY_MAX_BYTES } from "./curl-args";
import { escapeInvisible } from "./device-text";
import { inventory } from "./grant-report";
import { verifyChain } from "./receipt-chain";
import { completeJpeg } from "./snapshot-content";

const quote = (text: string) => escapeInvisible(JSON.stringify(text));
const message = (error: unknown) => quote(error instanceof Error ? error.message : String(error));

function refuse(code: string, reason: string): never {
  console.error(`fleet report refused: ${code}: ${reason}`);
  process.exit(1);
}

// As in replay.ts, check and read the same descriptor. The extra byte detects growth.
export function strictRead(path: string, cap = Infinity): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > cap) throw new Error(`file exceeds ${cap} bytes`);
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, length);
      if (n === 0) break;
      length += n;
    }
    if (length !== stat.size) throw new Error("size changed during read");
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

function readText(path: string, code: string, cap?: number): string {
  try { return strictRead(path, cap).toString("utf8"); }
  catch (error) { return refuse(code, `cannot read ${quote(path)} (${message(error)})`); }
}

// verifyChain never uses the key for an empty chain. Check the original public PEM
// independently, including the DER length and algorithm before asking crypto to load it.
function publicKey(path: string): { pem: string; sha256: string } {
  const pem = readText(path, "key-read", 128);
  const match = /^-----BEGIN PUBLIC KEY-----\n((?:[A-Za-z0-9+/=]{1,64}\n)+)-----END PUBLIC KEY-----\n?$/.exec(pem);
  if (!match) refuse("key-pem", "expected a single public key PEM");
  const der = Buffer.from(match[1]!.replaceAll("\n", ""), "base64");
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  if (der.length !== 44 || !der.subarray(0, prefix.length).equals(prefix)) refuse("key-spki", "expected Ed25519 SPKI");
  let key;
  try { key = createPublicKey(pem); }
  catch (error) { return refuse("key-type", `cannot load public key (${message(error)})`); }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") refuse("key-type", "expected an Ed25519 public key");
  return { pem, sha256: createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex") };
}

function instant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return null;
  const ms = Date.parse(value);
  const normalized = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
  return Number.isFinite(ms) && new Date(ms).toISOString() === normalized ? ms : null;
}

const checks = ["clock_check", "config_drift", "get_snapshot"] as const;
type Check = typeof checks[number];
type Sample = {
  camera: string; tool: Check; seq: number; ts: string; hash: string; entry: string;
  decision: "allow" | "deny"; detail: string; evidence: unknown; result: unknown;
};

// Only seq and hash are established by verifyChain. Check every record, even
// outside the time window and for cameras no longer in the inventory.
function checkRecord(line: string, agent: string) {
  const r = JSON.parse(line);
  const time = instant(r.ts);
  if (time === null) refuse("chain-record", `seq ${r.seq} invalid ts`);
  const old = !("principal" in r) && "agent" in r && "tool" in r && "params" in r;
  let sample: Sample | undefined;
  if (!old) {
    const id = r.principal?.id, tool = r.action?.tool;
    if (typeof id !== "string" || typeof tool !== "string") refuse("chain-record", `seq ${r.seq} invalid principal.id or action.tool`);
    if (id === agent && (tool === "clock_check" || tool === "config_drift" || tool === "get_snapshot")) {
      const camera = r.action.params?.camera, entry = r.camera_entry_sha256;
      if (r.decision !== "allow" && r.decision !== "deny") refuse("chain-record", `seq ${r.seq} invalid decision`);
      if (typeof r.detail !== "string") refuse("chain-record", `seq ${r.seq} invalid detail`);
      if (typeof camera !== "string") refuse("chain-record", `seq ${r.seq} invalid action.params.camera`);
      if (entry != null && (typeof entry !== "string" || !/^[0-9a-f]{64}$/.test(entry))) {
        refuse("chain-record", `seq ${r.seq} invalid camera_entry_sha256`);
      }
      sample = { camera, tool, seq: r.seq, ts: r.ts, hash: r.hash, entry: entry?.slice(0, 12) ?? "none", decision: r.decision, detail: r.detail, evidence: r.outcome_evidence, result: r.result_sha256 };
    }
  }
  return { seq: r.seq as number, hash: r.hash as string, time, old, sample };
}

function readChain(path: string, key: string, agent: string, expected?: string) {
  const text = readText(path, "chain-read").trim();
  const lines = text ? text.split("\n") : [];
  let verified;
  try { verified = verifyChain(lines, key); }
  catch (error) { return refuse("chain-verify", `verification threw (${message(error)})`); }
  if (verified.bad.length) refuse("chain-verify", `broken at seq ${verified.bad.map(b => b.seq).join(", ")}`);
  const records = lines.map(line => checkRecord(line, agent));
  if (expected !== undefined && !records.some(r => `${r.seq}:${r.hash}` === expected)) {
    refuse("expect-head", `no receipt matches ${quote(expected)}`);
  }
  return records;
}

// The receipt says what the server saved, so read the kept file again. The signed path is used
// as it is, and its folder is compared as text, not by real path.
function keptProblem({ detail, evidence, result }: Sample, dir: string): string | null {
  const path = detail.slice("saved ".length);
  if (evidence !== "device_acknowledged" && evidence !== "independently_sensed") return "the receipt records no acknowledged reply";
  if (!path.isWellFormed()) return "the signed path is not well-formed text";
  if (dirname(path) !== dir) return "the signed path's folder is not the chain's folder, compared as text";
  let bytes;
  try { bytes = strictRead(path, CAMERA_REPLY_MAX_BYTES); }
  catch (error) { return `cannot read the kept file (${message(error)})`; }
  if (createHash("sha256").update(bytes).digest("hex") !== result) {
    if (typeof result !== "string" || !/^[0-9a-f]{64}$/.test(result)) return "the receipt has no valid result_sha256";
    return "the kept file does not match the signed SHA-256";
  }
  return completeJpeg(bytes) ? null : "the kept file lacks the JPEG start or end marker";
}

type State = "pass" | "fail" | "could not read" | "not applicable";
const reading = /^([+-]\d+(?:\.\d+)?(?:e[+-]?\d+)?) s \(±(\d+(?:\.\d+)?(?:e[+-]?\d+)?) s\)$/;
function classify(sample: Sample, dir: string): { state: State; note: string } {
  const { camera, tool, decision, detail } = sample;
  if (decision === "deny") return { state: "not applicable", note: `denied: ${quote(detail)}` };
  if (tool === "config_drift") {
    if (detail === "no baseline") return { state: "not applicable", note: quote(detail) };
    if (detail === "drift: 0 changed, 0 added, 0 removed") return { state: "pass", note: quote(detail) };
    if (/^drift: \d+ changed, \d+ added, \d+ removed$/.test(detail) && /[1-9]/.test(detail)) {
      return { state: "fail", note: quote(detail) };
    }
  } else if (tool === "get_snapshot") {
    if (detail.startsWith("saved ")) {
      const problem = keptProblem(sample, dir);
      return problem === null ? { state: "pass", note: quote(detail) } : { state: "could not read", note: `${problem}: ${quote(detail)}` };
    }
  } else {
    const prefix = `${camera} clock: observed `;
    const observation = detail.split(" against", 1)[0]!;
    const match = observation.startsWith(prefix) && reading.exec(observation.slice(prefix.length));
    if (match) {
      const offset = Number(match[1]), uncertainty = Number(match[2]);
      if (Number.isFinite(offset) && Number.isFinite(uncertainty) && uncertainty >= 1) {
        return { state: Math.abs(offset) + uncertainty <= 5 ? "pass" : "fail", note: `offset ${offset} s, uncertainty ${uncertainty} s` };
      }
    }
  }
  return { state: "could not read", note: quote(detail) };
}

const footer = "A snapshot shows what the camera returned at that moment. It does not show that the camera ran the whole time or that recordings are intact. Clock offsets were measured by the onvif-mcp server against its own host clock at capture time; that host's sync was not checked. Rows join on camera id; a camera replaced under the same id inherits its history.";
type Options = { agent: string; since: string; cameras: string; chain: string; key: string; expected?: string };

function report(options: Options): string[] {
  const { agent, since, cameras, chain, key, expected } = options;
  const checked = inventory(readText(cameras, "cameras"));
  if ("problem" in checked) refuse("cameras", checked.problem.replace(/^grant report input problem: /, ""));
  const start = instant(since);
  if (start === null) refuse("since", `invalid UTC time ${quote(since)}`);
  const verifier = publicKey(key);
  const records = readChain(chain, verifier.pem, agent, expected);
  const head = records.at(-1) ?? { seq: 0, hash: "genesis" };
  const dir = dirname(resolve(chain));

  // The verifier enforces consecutive sequence numbers. Keep that order even
  // when the host clock steps backwards between two receipts.
  const fleet = new Map<string, Record<Check, Sample[]>>();
  for (const camera of Object.keys(checked.cameras)) fleet.set(camera, { clock_check: [], config_drift: [], get_snapshot: [] });
  let old = 0;
  for (const record of records) {
    if (record.time < start) continue;
    if (record.old) old++;
    const s = record.sample;
    if (s) fleet.get(s.camera)?.[s.tool].push(s);
  }

  const rows: string[] = [];
  const counts = { pass: 0, fail: 0, "could not read": 0, "not applicable": 0, "not run": 0 };
  for (const [camera, history] of fleet) {
    for (const check of checks) {
      const samples = history[check];
      const latest = samples.pop();
      if (!latest) {
        counts["not run"]++;
        rows.push(`${camera}  ${check}  not run`);
        continue;
      }
      const { state, note } = classify(latest, dir);
      counts[state]++;
      rows.push(`${camera}  ${check}  ${state}  seq ${latest.seq}  ts ${latest.ts}  hash ${latest.hash}  entry ${latest.entry}  ${note}`);
      for (const earlier of samples) {
        const prior = classify(earlier, dir).state;
        if (prior !== "pass") rows.push(`  earlier  ${prior}  seq ${earlier.seq}  ts ${earlier.ts}  entry ${earlier.entry}`);
      }
    }
  }
  return [
    `onvif-mcp fleet report: from ${quote(cameras)}, ${quote(chain)} and ${quote(key)} (key sha256 ${verifier.sha256}); no camera was contacted.`,
    `expected cameras: ${fleet.size}`,
    `agent: ${quote(agent)}`,
    `window: ts >= ${since}`,
    "checks: clock_check, config_drift, get_snapshot",
    `states: pass ${counts.pass}, fail ${counts.fail}, could not read ${counts["could not read"]}, not applicable ${counts["not applicable"]}, not run ${counts["not run"]}`,
    `old-format records in window, not read: ${old}`,
    `chain head: seq ${head.seq} hash ${head.hash}`,
    expected === undefined ? "completeness not checked" : `chain contains ${expected}; completeness after seq ${expected.split(":")[0]} not checked`,
    "", ...rows, "", footer,
  ];
}

if (import.meta.main) {
  function usage(): never {
    console.error("fleet-report: Usage: bun --no-install fleet-report.ts --agent <principal id> --since <time> [--cameras <file>] [--chain <file>] [--key <file>] [--expect-head <seq>:<hash>]");
    process.exit(2);
  }
  const flags = new Map<string, string>();
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i + 1];
    if (!["--agent", "--since", "--cameras", "--chain", "--key", "--expect-head"].includes(flag)
      || flags.has(flag) || value === undefined || value.startsWith("-")) usage();
    flags.set(flag, value);
  }
  const agent = flags.get("--agent"), since = flags.get("--since");
  if (agent === undefined || since === undefined) usage();
  console.log(report({
    agent, since, cameras: flags.get("--cameras") ?? join(import.meta.dir, "cameras.json"),
    chain: flags.get("--chain") ?? join(import.meta.dir, "receipts", "chain.jsonl"),
    key: flags.get("--key") ?? join(import.meta.dir, ".keys", "receipt.pub"), expected: flags.get("--expect-head"),
  }).join("\n"));
}
