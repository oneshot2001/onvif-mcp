import { TOOL_HINTS } from "./tool-hints";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cameraId, specRef, tracksRef } from "./schemas";
import { readTracks, replay, REPLAY_NOTE } from "./replay";
import { cameraNotAllowlisted, ptzGranted } from "./policy-check";
import { deviceText, escapeInvisible } from "./device-text";
import { completeJpeg } from "./snapshot-content";
import type { ClockResult } from "./clock";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { Confirm } from "./confirm";
import { lockCamera } from "./camera-lock";
import { createHash, createPublicKey, randomUUID, sign as edSign, verify as edVerify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { isAlias, isScalar, parseDocument, visit, type Node } from "yaml";

// Maintainer ruling 2026-12-05: provisional, measured on one AXIS Q6358-LE (AXIS OS 12.9.57).
const PRESET_TOLERANCE = { degrees: 0.1, zoom: 2 };
// The cadence sendPreset already uses (receipts-aar/actions.ts).
const SETTLE_READS = 8;
// As above: sendPreset's wait between position reads.
const SETTLE_SLEEP_MS = 1000;
// One step of the two-decimal `query=position` read, taken off the tolerance before a save to allow for the
// rounding of that read. The stored-record check afterwards uses the full tolerance.
const SETTLE_MARGIN_DEGREES = 0.01;

type Policy = { tools: string[]; cameras: string[]; ptz?: unknown; config?: { groups: string[]; remediate?: boolean; aoa?: boolean } };
type Camera = { ptz: boolean };
type Preset = { name: string; pan: number; tilt: number; zoom: number };
type Point = [number, number];
type Scenario = { name: string; type: "motion"; objects: string[]; area: Point[] } | { name: string; type: "crosslinecounting"; objects: string[]; line: Point[] };
type Spec = { spec: "camspec/0.1"; name: string; applies_to?: { models: string[] }; params: Record<string, string>; presets: Preset[]; scenarios: Scenario[]; observe: { seconds: number } };
type Diff = { param: string; current: string | null; desired: string };
type Failure = { param: string; desired: string; observed: string | null };
type Applied = { param: string; previous: string; desired: string } | { preset: string; pan: number; tilt: number; zoom: number } | { scenario: string; id: number; type: Scenario["type"] };
type AoaScenario = Record<string, unknown> & { id: number; name: string; type: string };
type AoaConfiguration = Record<string, unknown> & { devices?: Array<{ id?: unknown }>; scenarios: AoaScenario[] };
type ScenarioPlan = { name: string; id: number; type: Scenario["type"]; action: "deploy" };
type ScenarioResult = { name: string; id: number | null; type: Scenario["type"]; deployed: boolean; readback_diff: string[] };
type EventNotification = { topic: string; timestamp?: string | number; received?: string; message?: { data?: Record<string, unknown> } };
type Observation = { window_seconds: number; started: string; finished: string; fired: Record<string, { count: number; first: string | null; last: string | null }>; warnings: string[] };
type ReceiptHead = { seq: number; hash: string };
type PtzPosition = { pan: number; tilt: number; zoom: number };
type PtzLimits = { minPan: number; maxPan: number; minTilt: number; maxTilt: number; minZoom: number; maxZoom: number };
type ReferenceFrame = { file: string; sha256: string; captured_before: string; captured_after: string }
  | { state: "failed"; reason: "snapshot rate limited" | "snapshot failed" | "not a complete JPEG" };
type Scene = {
  reference_frame: ReferenceFrame;
  ptz_position: (PtzPosition & { read_before: string; read_after: string }) | { state: "failed"; reason: "position read failed" | "position reply malformed" } | null;
  location: { text: string; source: "installer-entered, not verified" } | null;
};
type SceneChanges = {
  previous_handoff: { file: string; sha256: string };
  previous_reference_frame: { file: string; sha256: string } | null;
  ptz_coordinate_difference: PtzPosition | null;
  entered_location_text_changed: boolean | null;
  observed_offset_difference_s: number | null;
  observed_offset_difference_allowance_s: number | null;
};
type Handoff = {
  artifact: "camspec-handoff/0.1";
  spec: { name: string; sha256: string };
  camera: { id: string; model: string; firmware: string; serial: string };
  agent: string;
  policy_sha256: string;
  run: { started: string; finished: string };
  plan: Diff[];
  applied: Applied[];
  verify: { passed: boolean; failed: Failure[] };
  rollback: { performed: boolean; verified: boolean | null } | null;
  scenarios: ScenarioResult[];
  observation: Observation | null;
  notes: string | null;
  scene: Scene;
  scene_changes?: SceneChanges | null;
  clock: ClockResult | { state: "failed"; reason: "clock check threw" };
  receipts: { first_seq: number; last_seq: number; chain_head_hash: string };
};

export type CommissionDeps = {
  root: string;
  agent: string;
  policy: Record<string, Policy>;
  policyBytes: Uint8Array;
  cameras: Record<string, Camera>;
  privateKey: string;
  /** Gateway mode: signs with the vault; absent → privateKey (stdio). */
  signer?: { sign(kind: "receipt" | "handoff", body: unknown): string; publicKeyPem: string };
  /** Gateway mode: a credential tier the vault withholds for this tool. */
  tierDenied?: (tool: string, camera: string) => string | null;
  vapix: (tool: string, camera: string, path: string) => Promise<{ ok: boolean; body: string }>;
  vapixPost: (tool: string, camera: string, path: string, body: unknown) => Promise<{ ok: boolean; body: string }>;
  observeEvents: (tool: string, camera: string, topics: string[], seconds: number) => Promise<{ events: EventNotification[]; warnings: string[] }>;
  configParams: (tool: string, camera: string, groups: string[]) => Promise<{ ok: boolean; params: Record<string, string> }>;
  parseParams: (body: string) => Record<string, string>;
  inGroup: (param: string, groups: string[]) => boolean;
  sha256: (value: unknown) => string;
  receipt: (tool: string, params: unknown, decision: "allow" | "deny", detail: string, resultHash?: string, evidence?: string) => void;
  lastReceipt: () => ReceiptHead;
  checkActuation: () => string | null;
  snapshot: (tool: string, camera: string, outFile: string) => Promise<boolean>;
  checkSnapshot: () => string | null;
  clockCheck: (tool: string, camera: string) => Promise<ClockResult>;
  /** Asks the person to confirm an approved write; null = confirmed, else the denial reason. */
  confirm: Confirm;
  /** Waits between preset settle reads; absent → Bun.sleep. */
  sleep?: (ms: number) => Promise<unknown>;
};

export function parsePtzPosition(body: string): PtzPosition | null {
  const position: Partial<PtzPosition> = {};
  for (const line of body.split(/\r?\n/)) {
    const equals = line.indexOf("=");
    if (equals < 0) continue;
    const key = line.slice(0, equals);
    if (key !== "pan" && key !== "tilt" && key !== "zoom") continue;
    const value = line.slice(equals + 1);
    if (position[key] !== undefined || !/^-?\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) return null;
    position[key] = Number(value);
  }
  return position.pan !== undefined && position.tilt !== undefined && position.zoom !== undefined
    ? { pan: position.pan, tilt: position.tilt, zoom: position.zoom } : null;
}

// A camera reply in the preset path is used only when the whole reply matches the expected form (framing, line
// pattern, bounded numbers); anything else is unreadable.

/** The lines of a reply, ended by LF or CRLF; null when the reply is empty, has an empty line, or a line holds a bare line-end character. */
function replyLines(body: string): string[] | null {
  let end = body.length;
  while (end > 0 && body[end - 1] === "\n") end -= body[end - 2] === "\r" ? 2 : 1;
  const lines = body.slice(0, end).split(/\r?\n/);
  return lines.some((line) => !line || /[\r\n]/.test(line)) ? null : lines;
}

// A number the camera reports: at most five integer digits (zoom reaches 19999 with digital zoom) and six
// decimals (what the camera stores).
const NUM = String.raw`-?\d{1,5}(?:\.\d{1,6})?`;
const cameraNumber = (text: string | undefined) => text !== undefined && new RegExp(`^${NUM}$`).test(text) ? Number(text) : NaN;
// Slots start at 1 (AXIS preset numbers). No `:` in the name part: AXIS does not allow one in a preset name, so a
// record with more than the three fields is not a record.
const PRESET_RECORD = new RegExp(`^presetposno([1-9]\\d*)=([^:]*):pan=(${NUM}):tilt=(${NUM}):zoom=(${NUM})$`);

/** The stored presets in a `query=presetposcamdata` reply; null unless it is the header line followed only by records, each in its own slot (never "absent"). */
export function parsePresetRecords(body: string): Preset[] | null {
  const [header, ...lines] = replyLines(body) ?? [];
  if (header === undefined || !/^Preset Positions for camera [1-9]\d*$/.test(header)) return null;
  const records: Preset[] = [];
  const slots = new Set<string>();
  for (const line of lines) {
    const match = PRESET_RECORD.exec(line);
    if (!match || slots.has(match[1]!)) return null;
    slots.add(match[1]!);
    records.push({ name: match[2]!, pan: Number(match[3]), tilt: Number(match[4]), zoom: Number(match[5]) });
  }
  return records;
}

/** The fields of a `key=value` reply (`query=position`, `query=status`, `query=limits`); null unless every line is one such field and no key repeats. */
function parseFields(body: string): Map<string, string> | null {
  const lines = replyLines(body);
  if (!lines) return null;
  const fields = new Map<string, string>();
  for (const line of lines) {
    const match = /^([A-Za-z]\w*)=([^<>]*)$/.exec(line);
    if (!match || fields.has(match[1]!)) return null;
    fields.set(match[1]!, match[2]!);
  }
  return fields;
}

/** The axes a `query=status` reply reports moving (`moving=no` → none); null unless its `moving` field is `no` or the four captured axis names, each at most once. */
export function parseMoving(body: string): string[] | null {
  const moving = parseFields(body)?.get("moving");
  if (moving === undefined) return null;
  if (moving === "no") return [];
  // As captured: axis names one space apart, with one space after the last. No other byte is allowed in the value.
  if (!/^(?:pan|tilt|zoom|focus)(?: (?:pan|tilt|zoom|focus))* ?$/.test(moving)) return null;
  const axes = moving.trimEnd().split(" ");
  return new Set(axes).size === axes.length ? axes : null;
}

/** The pan, tilt and zoom bounds in a `query=limits` reply; null unless each of the six is there as a number. */
export function parseLimits(body: string): PtzLimits | null {
  const fields = parseFields(body);
  if (!fields) return null;
  const value = (key: string) => cameraNumber(fields.get(key));
  const limits = { minPan: value("MinPan"), maxPan: value("MaxPan"), minTilt: value("MinTilt"), maxTilt: value("MaxTilt"), minZoom: value("MinZoom"), maxZoom: value("MaxZoom") };
  return Object.values(limits).every(Number.isFinite) ? limits : null;
}

/** The head position in a `query=position` reply, for the settle; null unless the whole reply is fields and pan, tilt and zoom are each a camera number. */
export function parseSettlePosition(body: string): PtzPosition | null {
  const fields = parseFields(body);
  const position = { pan: cameraNumber(fields?.get("pan")), tilt: cameraNumber(fields?.get("tilt")), zoom: cameraNumber(fields?.get("zoom")) };
  return Object.values(position).every(Number.isFinite) ? position : null;
}

/** PRESET_TOLERANCE less `margin` degrees, compared in whole millionths of a degree (the precision the camera stores), pan around the circle. */
export function onTarget(position: PtzPosition, preset: PtzPosition, margin = 0): boolean {
  // toFixed rounds the exact value to six decimals, and dropping the point gives that as an integer; multiplying
  // the binary float by 1e6 first can land on the wrong millionth. From 1e9 up the result is NaN, which makes every
  // comparison false, so the pair is not on target: toFixed stops giving plain decimals at 1e21. Camera numbers are
  // bounded where they are read, so this matters only for spec values (a spec may hold any finite number). Zoom
  // needs no bound: its comparison is already false unless both values are finite and within the tolerance.
  const millionths = (degrees: number) => Math.abs(degrees) < 1e9 ? Number(degrees.toFixed(6).replace(".", "")) : NaN;
  const allowed = millionths(PRESET_TOLERANCE.degrees) - millionths(margin);
  const pan = Math.abs(millionths(position.pan) - millionths(preset.pan)) % 360_000_000;
  return Math.min(pan, 360_000_000 - pan) <= allowed
    && Math.abs(millionths(position.tilt) - millionths(preset.tilt)) <= allowed
    && Math.abs(position.zoom - preset.zoom) <= PRESET_TOLERANCE.zoom;
}

const TOP_KEYS = ["spec", "name", "applies_to", "params", "presets", "scenarios", "observe"];
const HARD_DENY = ["Network", "System.BoxRebootAction", "RemoteService", "Time"];
export const hardDenied = (param: string, inGroup: (param: string, groups: string[]) => boolean) => HARD_DENY.some((group) => inGroup(param, [group])) || /password|user|root/i.test(param);

class ModelMismatchError extends Error {
  constructor(readonly model: string) {
    super(`spec does not apply to model '${model}'`);
  }
}

// Bun.YAML.parse keeps the last value of a repeated key and reports nothing, so a second parser looks for repeats
// (maintainer rulings 2026-12-21 and 2026-12-24). Its values are not used. Text it cannot read is refused: a repeat in
// it would go unseen. Keys are compared as text, so 1 and "1" are one key, as in Bun; the core schema reads 010 as
// Bun does, whatever version a %YAML line names. A name with a type tag is refused: the parsers read tags differently.
function refuseRepeatedSettings(text: string): void {
  const doc = parseDocument(text, { schema: "core", uniqueKeys: false });
  // An alias stands for the nearest anchor of its name above it. Collected in one pass: Alias.resolve walks the whole document each time.
  const anchors = new Map<string, Node>(), targets = new Map<unknown, Node | undefined>();
  visit(doc, { Node(_, node) {
    if (isAlias(node)) targets.set(node, anchors.get(node.source));
    else if (node.anchor) anchors.set(node.anchor, node);
  } });
  visit(doc, { Map(_, map) {
    const seen = new Set<string>();
    for (const { key } of map.items) {
      const name: unknown = isAlias(key) ? targets.get(key) : key;
      const at = () => `line ${text.slice(0, (key as Node | null)?.range?.[0]).split("\n").length}`;
      if (name !== null && (!isScalar(name) || name.tag)) throw new Error(`spec cannot be checked for repeated settings: a setting name must be plain text at ${at()}`);
      const plain = String(name && name.value);
      if (seen.has(plain)) throw new Error(`spec repeats the setting ${escapeInvisible(JSON.stringify(plain))} at ${at()}`);
      seen.add(plain);
    }
  } });
  if (doc.errors[0]) throw new Error(`spec cannot be checked for repeated settings: ${escapeInvisible(doc.errors[0].message.split("\n")[0]!.replace(/:$/, ""))}`);
}

export function readCommissionSpec(root: string, ref: string): { spec: Spec; sha256: string } {
  const dir = resolve(root, "specs");
  const file = resolve(dir, /\.ya?ml$/.test(ref) ? ref : `${ref}.yaml`);
  if (file !== dir && !file.startsWith(`${dir}${sep}`)) throw new Error(`spec '${ref}' is outside specs/`);
  if (!existsSync(file)) throw new Error(`spec '${ref}' not found`);
  if (!statSync(file).isFile()) throw new Error(`spec '${ref}' is not a regular file`);
  const realDir = realpathSync(dir);
  const realFile = realpathSync(file);
  if (!realFile.startsWith(`${realDir}${sep}`)) throw new Error(`spec '${ref}' is outside specs/`);
  const bytes = readFileSync(realFile);
  const raw = Bun.YAML.parse(bytes.toString()) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("spec must be a YAML object");
  refuseRepeatedSettings(bytes.toString());
  const doc = raw as Record<string, unknown>;
  const unknown = Object.keys(doc).filter((key) => !TOP_KEYS.includes(key));
  if (unknown.length) throw new Error(`unknown top-level key(s): ${unknown.join(", ")}`);
  if (doc.spec !== "camspec/0.1") throw new Error("spec must be 'camspec/0.1'");
  if (typeof doc.name !== "string" || !doc.name) throw new Error("name must be a non-empty string");
  const params = doc.params ?? {};
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.values(params).some((v) => typeof v !== "string")) throw new Error("params must map parameter names to string values");
  const applies = doc.applies_to;
  if (applies !== undefined && (!applies || typeof applies !== "object" || Array.isArray(applies) || Object.keys(applies).some((key) => key !== "models") || !Array.isArray((applies as { models?: unknown }).models) || (applies as { models: unknown[] }).models.some((v) => typeof v !== "string"))) throw new Error("applies_to must contain only a string models list");
  const presetMap = doc.presets ?? {};
  if (!presetMap || typeof presetMap !== "object" || Array.isArray(presetMap)) throw new Error("presets must map names to absolute positions");
  const presets = Object.entries(presetMap).map(([name, value]) => {
    // Maintainer ruling 2026-12-05. AXIS documents `setserverpresetname` as at most 31 characters
    // without " < > ~ :, and its plain-text preset replies as ISO-8859-1, which this server decodes as UTF-8. ASCII
    // closes both directions: a stored name with any non-ASCII byte decodes to a string with a non-ASCII character,
    // so it can never equal an ASCII spec name, and an ASCII stored name decodes unchanged.
    if (!/^[\x20-\x7e]{1,31}$/.test(name) || /["<>~:]/.test(name)) throw new Error(`preset ${JSON.stringify(name).replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))} name must be 1 to 31 printable ASCII characters without " < > ~ :`);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`preset '${name}' must be an object`);
    const p = value as Record<string, unknown>;
    if (Object.keys(p).some((key) => !["pan", "tilt", "zoom"].includes(key)) || ![p.pan, p.tilt, p.zoom].every((v) => typeof v === "number" && Number.isFinite(v))) throw new Error(`preset '${name}' requires finite pan, tilt, and zoom numbers`);
    return { name, pan: p.pan as number, tilt: p.tilt as number, zoom: p.zoom as number };
  });
  const scenarioList = doc.scenarios ?? [];
  if (!Array.isArray(scenarioList)) throw new Error("scenarios must be a list");
  const names = new Set<string>();
  const points = (value: unknown, label: string, minimum: number): Point[] => {
    if (!Array.isArray(value) || value.length < minimum || value.some((point) => !Array.isArray(point) || point.length !== 2 || point.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < -1 || n > 1))) throw new Error(`${label} must contain at least ${minimum} normalized [x,y] points`);
    return value as Point[];
  };
  const scenarios = scenarioList.map((value, i): Scenario => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`scenario ${i + 1} must be an object`);
    const s = value as Record<string, unknown>;
    if (typeof s.name !== "string" || !s.name) throw new Error(`scenario ${i + 1} name must be a non-empty string`);
    if (names.has(s.name)) throw new Error(`duplicate scenario name '${s.name}'`);
    names.add(s.name);
    if (s.type !== "motion" && s.type !== "crosslinecounting") throw new Error(`scenario '${s.name}' has unsupported type '${String(s.type)}'`);
    const allowed = s.type === "motion" ? ["name", "type", "objects", "area"] : ["name", "type", "objects", "line"];
    const extra = Object.keys(s).filter((key) => !allowed.includes(key));
    if (extra.length) throw new Error(`scenario '${s.name}' has unknown key(s): ${extra.join(", ")}`);
    if (!Array.isArray(s.objects) || !s.objects.length || s.objects.some((object) => typeof object !== "string" || !object)) throw new Error(`scenario '${s.name}' objects must be a non-empty string list`);
    return s.type === "motion"
      ? { name: s.name, type: s.type, objects: s.objects as string[], area: points(s.area, `scenario '${s.name}' area`, 3) }
      : { name: s.name, type: s.type, objects: s.objects as string[], line: points(s.line, `scenario '${s.name}' line`, 2) };
  });
  const observeValue = doc.observe;
  if (observeValue !== undefined && (!observeValue || typeof observeValue !== "object" || Array.isArray(observeValue) || Object.keys(observeValue).some((key) => key !== "seconds") || typeof (observeValue as { seconds?: unknown }).seconds !== "number" || !Number.isFinite((observeValue as { seconds: number }).seconds) || (observeValue as { seconds: number }).seconds < 0)) throw new Error("observe must contain only a non-negative seconds number");
  const observe = { seconds: observeValue ? (observeValue as { seconds: number }).seconds : scenarios.length ? 60 : 0 };
  if (observe.seconds > 2147483) throw new Error("observe.seconds must be at most 2147483 (the event window timer limit)");
  return { spec: { spec: "camspec/0.1", name: doc.name, ...(applies ? { applies_to: applies as { models: string[] } } : {}), params: params as Record<string, string>, presets, scenarios, observe }, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

export function handoffHeads(dir: string): string[] {
  const files = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".json")) : [];
  return files.map((file) => {
    const path = join(dir, file);
    if (!lstatSync(path).isFile()) throw new Error(`handoff '${file}' is not a regular file`);
    return JSON.parse(readFileSync(path, "utf8")).receipts.chain_head_hash;
  });
}

export function verifyHandoffs(root: string, publicKey: string): { count: number; bad: string[]; heads: Array<{ file: string; chain_head_hash: string }> } {
  const dir = join(root, "handoff");
  const files = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".json")) : [];
  const bad: string[] = [];
  const heads: Array<{ file: string; chain_head_hash: string }> = [];
  for (const file of files) {
    try {
      const path = join(dir, file);
      if (!lstatSync(path).isFile()) { bad.push(file); continue; }
      const text = readFileSync(path, "utf8");
      const parsed = JSON.parse(text);
      if (text !== JSON.stringify(parsed, null, 2) + "\n") { bad.push(file); continue; }
      const { sig, ...body } = parsed;
      const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(body)).digest("hex");
      if (typeof sig !== "string" || !edVerify(null, Buffer.from(hash), publicKey, Buffer.from(sig, "base64"))) bad.push(file);
      else heads.push({ file, chain_head_hash: body.receipts?.chain_head_hash });
    } catch { bad.push(file); }
  }
  return { count: files.length, bad, heads };
}

export function registerCommission(server: McpServer, d: CommissionDeps) {
  type PreparedAoa = { installed: boolean; warning?: string; config: AoaConfiguration | null; merged: AoaConfiguration | null; desired: AoaScenario[]; plan: ScenarioPlan[] };
  const denied = (tool: string, camera: string, approve = false): string | null => {
    const p = d.policy[d.agent];
    if (!p) return `agent '${d.agent}' not in policy (fail closed)`;
    if (!p.tools.includes(tool)) return `tool '${tool}' not granted to agent '${d.agent}'`;
    if (!p.cameras.includes(camera)) return cameraNotAllowlisted(d.agent, p.cameras, camera);
    if (!d.cameras[camera]) return `unknown camera '${camera}'`;
    if (!p.config?.groups) return `agent '${d.agent}' has no config grant`;
    if (tool === "commission_apply" && approve && !p.config.remediate) return `agent '${d.agent}' has no config remediation grant`;
    const tier = d.tierDenied?.(tool, camera); if (tier) return tier;
    return null;
  };
  const validateParams = (spec: Spec): string | null => {
    const groups = d.policy[d.agent]!.config!.groups;
    for (const param of Object.keys(spec.params)) {
      if (!d.inGroup(param, groups)) return `param '${param}' is outside allowed config groups`;
      if (hardDenied(param, d.inGroup)) return `param '${param}' is hard-denied`;
    }
    if (spec.scenarios.length && !d.policy[d.agent]!.config!.aoa) return `agent '${d.agent}' has no AOA config grant`;
    return null;
  };
  const parseRpc = (body: string, method: string): Record<string, unknown> => {
    let value: unknown;
    try { value = JSON.parse(body); } catch { throw new Error(`AOA ${method} returned invalid JSON`); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`AOA ${method} returned an invalid response`);
    const rpc = value as Record<string, unknown>;
    if (rpc.error) {
      const message = typeof rpc.error === "object" && rpc.error && typeof (rpc.error as { message?: unknown }).message === "string" ? (rpc.error as { message: string }).message : "unknown error";
      throw new Error(`AOA ${method} failed: ${message}`);
    }
    return rpc;
  };
  const readAoaConfiguration = async (tool: string, camera: string): Promise<AoaConfiguration> => {
    const r = await d.vapixPost(tool, camera, "/local/objectanalytics/control.cgi", { apiVersion: "1.0", method: "getConfiguration" });
    if (!r.ok) throw new Error("AOA getConfiguration transport failed");
    const data = parseRpc(r.body, "getConfiguration").data;
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray((data as { scenarios?: unknown }).scenarios)) throw new Error("AOA getConfiguration returned an invalid configuration");
    return data as AoaConfiguration;
  };
  // Ids from the plan read are written back and ids from the readback name event topics, so a malformed one fails
  // those reads; the rollback guard skips this, since it only restores the already-checked snapshot.
  const checkScenarioIds = (config: AoaConfiguration): AoaConfiguration => {
    const ids = config.scenarios.map((scenario) => (scenario as { id?: unknown } | null)?.id);
    if (!ids.every((id) => Number.isSafeInteger(id) && (id as number) >= 0)) throw new Error("AOA getConfiguration returned an invalid scenario id");
    if (new Set(ids).size !== ids.length) throw new Error("AOA getConfiguration returned duplicate scenario ids");
    return config;
  };
  const checkScenarioNames = (config: AoaConfiguration): AoaConfiguration => {
    const names = config.scenarios.map((scenario) => scenario.name);
    if (new Set(names).size !== names.length) throw new Error("AOA getConfiguration returned duplicate scenario names");
    return config;
  };
  const guardAoaConfiguration = async (tool: string, camera: string, snapshot: AoaConfiguration, planned: ScenarioPlan[]) => {
    const current = checkScenarioNames(await readAoaConfiguration(tool, camera));
    const managed = new Set(planned.map((scenario) => scenario.name));
    const byName = (config: AoaConfiguration) => new Map(config.scenarios.filter((scenario) => !managed.has(scenario.name)).map((scenario) => [scenario.name, JSON.stringify(scenario)]));
    const before = byName(snapshot), now = byName(current);
    const changed = [...new Set([...before.keys(), ...now.keys()])].filter((name) => before.get(name) !== now.get(name)).sort();
    if (changed.length) throw new Error(`AOA configuration changed underneath this run (${changed.join(", ")})`);
  };
  const viewDesired = (scenario: Scenario) => ({
    name: scenario.name, type: scenario.type, objects: [...scenario.objects].sort(),
    geometry: scenario.type === "motion" ? scenario.area : scenario.line,
  });
  const viewLive = (scenario: AoaScenario) => {
    const classes = Array.isArray(scenario.objectClassifications) ? scenario.objectClassifications : [];
    const objects = classes.map((value) => value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string" ? (value as { type: string }).type : null).filter((value): value is string => value !== null).sort();
    const triggers = Array.isArray(scenario.triggers) ? scenario.triggers : [];
    const triggerType = scenario.type === "motion" ? "includeArea" : "countingLine";
    const trigger = triggers.find((value) => value && typeof value === "object" && (value as { type?: unknown }).type === triggerType) as { vertices?: unknown } | undefined;
    return { name: scenario.name, type: scenario.type, objects, geometry: trigger?.vertices ?? null };
  };
  const scenarioDiff = (desired: Scenario, observed: AoaScenario | undefined): string[] => {
    if (!observed) return ["scenario missing"];
    const want = viewDesired(desired);
    const got = viewLive(observed);
    return (Object.keys(want) as Array<keyof typeof want>).filter((key) => JSON.stringify(want[key]) !== JSON.stringify(got[key])).map((key) => `${key}: desired ${JSON.stringify(want[key])}, observed ${JSON.stringify(got[key])}`);
  };
  const buildAoa = (config: AoaConfiguration, scenarios: Scenario[]): Pick<PreparedAoa, "merged" | "desired" | "plan"> => {
    const existing = new Map(config.scenarios.map((scenario) => [scenario.name, scenario]));
    const used = config.scenarios.map((scenario) => scenario.id);
    let nextId = Math.max(0, ...used) + 1;
    const firstDevice = config.devices?.find((device) => typeof device.id === "number")?.id;
    const desired = scenarios.map((spec) => {
      const current = existing.get(spec.name);
      const id = current?.id ?? nextId++;
      if (!Number.isSafeInteger(id)) throw new Error("AOA configuration has no safe scenario id left");
      const devices = Array.isArray(current?.devices) && current.devices.length ? current.devices : typeof firstDevice === "number" ? [{ id: firstDevice }] : null;
      if (!devices) throw new Error("AOA configuration has no device for a new scenario");
      const trigger = spec.type === "motion"
        ? { type: "includeArea", vertices: spec.area }
        : { type: "countingLine", countingDirection: "leftToRight", vertices: spec.line };
      const base = current?.type === spec.type ? current : {};
      return { filters: [], ...base, id, name: spec.name, type: spec.type, devices, triggers: [trigger], objectClassifications: spec.objects.map((type) => ({ type })) } as AoaScenario; // AOA rejects a motion scenario without a filters array (error 2003)
    });
    const plan = scenarios.flatMap((scenario, i) => scenarioDiff(scenario, existing.get(scenario.name)).length ? [{ name: scenario.name, id: desired[i]!.id, type: scenario.type, action: "deploy" as const }] : []);
    const planned = new Set(plan.map((item) => item.name));
    const managed = new Map(desired.filter((scenario) => planned.has(scenario.name)).map((scenario) => [scenario.name, scenario]));
    const mergedScenarios = config.scenarios.map((scenario) => managed.get(scenario.name) ?? scenario);
    for (const scenario of desired) if (!existing.has(scenario.name)) mergedScenarios.push(scenario);
    return { desired, plan, merged: { ...config, scenarios: mergedScenarios } };
  };
  const loadAoa = async (tool: string, camera: string, scenarios: Scenario[]): Promise<PreparedAoa> => {
    if (!scenarios.length) return { installed: false, config: null, merged: null, desired: [], plan: [] };
    const versions = await d.vapixPost(tool, camera, "/local/objectanalytics/control.cgi", { method: "getSupportedVersions" });
    if (!versions.ok) return { installed: false, warning: "AOA application unavailable; scenarios skipped", config: null, merged: null, desired: [], plan: [] };
    let rpc: Record<string, unknown>;
    try { rpc = parseRpc(versions.body, "getSupportedVersions"); } catch {
      return { installed: false, warning: "AOA application unavailable; scenarios skipped", config: null, merged: null, desired: [], plan: [] };
    }
    const apiVersions = rpc.data && typeof rpc.data === "object" && Array.isArray((rpc.data as { apiVersions?: unknown }).apiVersions) ? (rpc.data as { apiVersions: unknown[] }).apiVersions.map(String) : [];
    if (!apiVersions.includes("1.0")) return { installed: false, warning: "AOA API 1.0 unavailable; scenarios skipped", config: null, merged: null, desired: [], plan: [] };
    const config = checkScenarioNames(checkScenarioIds(await readAoaConfiguration(tool, camera)));
    return { installed: true, warning: undefined, config, ...buildAoa(config, scenarios) };
  };
  const meta = async (tool: string, camera: string) => {
    const r = await d.vapix(tool, camera, "/axis-cgi/param.cgi?action=list&group=Brand.ProdShortName,Brand.ProdFullName,Brand.ProdNbr,Properties.Firmware.Version,Properties.System.SerialNumber");
    if (!r.ok) throw new Error("device metadata fetch failed");
    const p = d.parseParams(r.body);
    return { id: camera, model: p["Brand.ProdShortName"] ?? p["Brand.ProdFullName"] ?? (p["Brand.ProdNbr"] ? `AXIS ${p["Brand.ProdNbr"]}` : "unknown"), firmware: p["Properties.Firmware.Version"] ?? "unknown", serial: p["Properties.System.SerialNumber"] ?? "unknown" };
  };
  // Optional pre-approval replay of the spec's scenarios over a supplied track file (AGENTS.md ruling 2026-12-03).
  const replayTracks = async (tool: string, camera: string, loaded: { spec: Spec; sha256: string }, ref: string) => {
    const t = readTracks(d.root, ref, camera);
    const r = replay(loaded.spec.scenarios, t.tracks.items);
    const warnings = [...r.warnings];
    if (!loaded.spec.scenarios.length) warnings.push("spec has no scenarios to replay");
    let current: PtzPosition | null = null;
    if (d.cameras[camera]!.ptz) {
      try {
        const reply = await d.vapix(tool, camera, "/axis-cgi/com/ptz.cgi?query=position");
        current = reply.ok ? parsePtzPosition(reply.body) : null;
      } catch { current = null; }
      if (!current) warnings.push("PTZ position read failed; the current view is unknown");
      if (!t.tracks.view) warnings.push("recorded view unknown; a PTZ camera may have moved since the tracks were captured");
      if (loaded.spec.presets.length) warnings.push("this apply moves the camera to its presets before deploying scenarios; the replay assumes the recorded view");
    }
    return {
      tracks_file: t.file, tracks_sha256: t.sha256, spec_sha256: loaded.sha256, source: t.tracks.source, from: t.tracks.from, to: t.tracks.to,
      track_count: t.tracks.items.length, view: { recorded: t.tracks.view, current }, scenarios: r.scenarios, warnings, note: REPLAY_NOTE,
    };
  };
  // Exact values: JSON escapes plus visible \uXXXX for invisible code points, never truncated.
  const quoted = (value: unknown) => escapeInvisible(JSON.stringify(String(value)));
  // For the preset reads, where a read that fails, throws or carries an `Error` line is "unreadable", not an exception.
  const readBody = async (tool: string, camera: string, path: string): Promise<string | null> => {
    try {
      const r = await d.vapix(tool, camera, path);
      return r.ok && !/^Error/m.test(r.body) ? r.body : null;
    } catch { return null; }
  };
  const prepare = async (tool: string, camera: string, ref: string, approve = false, tracks?: string) => {
    const loaded = readCommissionSpec(d.root, ref);
    const reason = validateParams(loaded.spec);
    if (reason) throw new Error(`DENIED: ${reason}`);
    const ptz = d.cameras[camera]!.ptz;
    const presets = ptz ? loaded.spec.presets : [];
    const skippedPresets = ptz ? [] : loaded.spec.presets.map((preset) => preset.name);
    if (!Object.keys(loaded.spec.params).length && !loaded.spec.scenarios.length && !presets.length) {
      const why = skippedPresets.length ? `only presets, which are skipped because the camera is not registered as PTZ: ${skippedPresets.map(quoted).join(", ")}` : "no presets";
      throw new Error(`DENIED: spec ${quoted(ref)} checks nothing on camera '${camera}': no parameters, no scenarios and ${why}`);
    }
    if (approve && presets.length && !ptzGranted(d.policy[d.agent]!.ptz)) throw new Error("DENIED: agent has no ptz grant");
    const cameraMeta = await meta(tool, camera);
    if (loaded.spec.applies_to && !loaded.spec.applies_to.models.includes(cameraMeta.model)) throw new ModelMismatchError(cameraMeta.model);
    const groups = [...new Set(Object.keys(loaded.spec.params).map((param) => param.split(".")[0]!))];
    const live = await d.configParams(tool, camera, groups);
    if (!live.ok) throw new Error("live config fetch failed");
    const plan = Object.entries(loaded.spec.params).filter(([param, desired]) => live.params[param] !== desired).map(([param, desired]) => ({ param, current: live.params[param] ?? null, desired }));
    const aoa = await loadAoa(tool, camera, loaded.spec.scenarios);
    const replayed = tracks === undefined ? null : await replayTracks(tool, camera, loaded, tracks);
    let presetsToSave = presets;
    // Maintainer ruling 2026-12-05: a target outside the limits, or a name already stored at another position, is
    // refused before the person is asked; a name already stored at the spec position is left alone.
    if (approve && presets.length) {
      const limitsBody = await readBody(tool, camera, "/axis-cgi/com/ptz.cgi?query=limits");
      const limits = limitsBody === null ? null : parseLimits(limitsBody);
      if (!limits) throw new Error("DENIED: PTZ limits could not be read; nothing written");
      for (const preset of presets) {
        if (preset.pan < limits.minPan || preset.pan > limits.maxPan || preset.tilt < limits.minTilt || preset.tilt > limits.maxTilt || preset.zoom < limits.minZoom || preset.zoom > limits.maxZoom) throw new Error(`DENIED: preset ${quoted(preset.name)} is outside the camera's PTZ limits; nothing written`);
      }
      const storedBody = await readBody(tool, camera, "/axis-cgi/com/ptz.cgi?query=presetposcamdata");
      const stored = storedBody === null ? null : parsePresetRecords(storedBody);
      if (!stored) throw new Error("DENIED: stored presets could not be read; nothing written");
      presetsToSave = presets.filter((preset) => {
        const records = stored.filter((record) => record.name === preset.name);
        if (records.length > 1) throw new Error(`DENIED: more than one stored preset is named ${quoted(preset.name)}; nothing written`);
        if (records.length && !onTarget(records[0]!, preset)) throw new Error(`DENIED: preset ${quoted(preset.name)} already exists on the camera at a different position (pan ${records[0]!.pan}, tilt ${records[0]!.tilt}, zoom ${records[0]!.zoom}); nothing written`);
        return !records.length;
      });
    }
    return { ...loaded, cameraMeta, plan, presets, skippedPresets, presetsToSave, aoa, replay: replayed };
  };
  const checkParams = async (tool: string, camera: string, spec: Spec, force = false): Promise<Failure[]> => {
    const groups = [...new Set(Object.keys(spec.params).map((param) => param.split(".")[0]!))];
    const live = await d.configParams(tool, camera, groups);
    const failed: Failure[] = [];
    for (const [param, desired] of Object.entries(spec.params)) {
      const observed = live.ok ? live.params[param] ?? null : null;
      if (!live.ok || observed !== desired || (force && process.env.NODE_ENV === "test" && process.env.COMMISSION_FAIL_PARAM === param)) failed.push({ param, desired, observed });
    }
    return failed;
  };
  const check = async (tool: string, camera: string, prepared: Awaited<ReturnType<typeof prepare>>, force = false) => {
    const failed = await checkParams(tool, camera, prepared.spec, force);
    if (prepared.presets.length) {
      // Maintainer ruling 2026-12-05: a preset passes on the camera's stored position for that exact name; no recall is sent.
      // An unreadable reply fails every spec preset here; it does not throw past the rollback and the handoff.
      const body = await readBody(tool, camera, "/axis-cgi/com/ptz.cgi?query=presetposcamdata");
      const records = body === null ? null : parsePresetRecords(body);
      const coordinates = ({ pan, tilt, zoom }: PtzPosition) => JSON.stringify({ pan, tilt, zoom });
      for (const preset of prepared.presets) {
        const stored = (records ?? []).filter((record) => record.name === preset.name);
        if (stored.length !== 1) failed.push({ param: `preset:${preset.name}`, desired: preset.name, observed: stored.length ? "more than one stored preset has this name" : null });
        else if (!onTarget(stored[0]!, preset)) failed.push({ param: `preset:${preset.name}`, desired: coordinates(preset), observed: coordinates(stored[0]!) });
      }
    }
    const warnings = prepared.aoa.warning ? [prepared.aoa.warning] : [];
    const scenarios: ScenarioResult[] = [];
    if (!prepared.aoa.installed) for (const scenario of prepared.spec.scenarios) {
      scenarios.push({ name: scenario.name, id: null, type: scenario.type, deployed: false, readback_diff: [prepared.aoa.warning ?? "AOA unavailable"] });
      failed.push({ param: `scenario:${scenario.name}`, desired: JSON.stringify(viewDesired(scenario)), observed: null }); // a spec that asks for analytics the camera cannot run is not commissioned
    }
    else {
      let config: AoaConfiguration;
      try { config = checkScenarioNames(checkScenarioIds(await readAoaConfiguration(tool, camera))); } catch (e) {
        for (const scenario of prepared.spec.scenarios) {
          const detail = e instanceof Error ? e.message : String(e);
          scenarios.push({ name: scenario.name, id: null, type: scenario.type, deployed: false, readback_diff: [detail] });
          failed.push({ param: `scenario:${scenario.name}`, desired: JSON.stringify(viewDesired(scenario)), observed: null });
        }
        return { verify: { passed: false, failed }, scenarios, warnings };
      }
      for (const scenario of prepared.spec.scenarios) {
        const observed = config.scenarios.find((value) => value.name === scenario.name);
        const diff = scenarioDiff(scenario, observed);
        scenarios.push({ name: scenario.name, id: observed?.id ?? null, type: scenario.type, deployed: !!observed, readback_diff: diff });
        if (diff.length) failed.push({ param: `scenario:${scenario.name}`, desired: JSON.stringify(viewDesired(scenario)), observed: observed ? JSON.stringify(viewLive(observed)) : null });
      }
    }
    return { verify: { passed: failed.length === 0, failed }, scenarios, warnings };
  };
  const observe = async (tool: string, camera: string, prepared: Awaited<ReturnType<typeof prepare>>, scenarios: ScenarioResult[], canObserve: boolean): Promise<Observation | null> => {
    if (!prepared.spec.scenarios.length) return null;
    const started = new Date().toISOString();
    const fired = Object.fromEntries(prepared.spec.scenarios.map((scenario) => [scenario.name, { count: 0, first: null as string | null, last: null as string | null }]));
    const warnings = prepared.aoa.warning ? [prepared.aoa.warning] : [];
    let window_seconds = 0;
    if (!prepared.spec.observe.seconds) warnings.push("observation skipped by observe.seconds=0");
    else if (!canObserve || !prepared.aoa.installed) warnings.push("observation skipped because scenarios were not deployed and verified");
    else {
      const deployed = scenarios.filter((scenario): scenario is ScenarioResult & { id: number } => scenario.deployed && scenario.id !== null);
      const byTopic = new Map(deployed.map((scenario) => [`tnsaxis:CameraApplicationPlatform/ObjectAnalytics/Device1Scenario${scenario.id}`, scenario.name]));
      let sensed: Awaited<ReturnType<CommissionDeps["observeEvents"]>>;
      try { sensed = await d.observeEvents(tool, camera, [...byTopic.keys()], prepared.spec.observe.seconds); }
      catch (e) { sensed = { events: [], warnings: [`event observation failed: ${e instanceof Error ? e.message : String(e)}`] }; }
      warnings.push(...sensed.warnings);
      const failure = sensed.warnings.find((warning) => /^(event WebSocket |event observation failed:|event stream error:|event observation unavailable in gateway mode:)/.test(warning));
      if (failure) d.receipt("commission_apply", { camera, spec: prepared.spec.name, observation: true }, "allow", `observation FAILED: ${failure}`);
      else {
        window_seconds = prepared.spec.observe.seconds;
        for (const event of sensed.events) {
          const name = byTopic.get(event.topic);
          if (!name) continue;
          const data = event.message?.data ?? {};
          const active = data.active ?? data.state;
          if (active !== undefined && ![true, 1, "1", "true"].includes(active as never)) continue;
          const at = event.received ?? new Date().toISOString(); // host receive time — camera clocks drift (P3285 ran 17s ahead with no NTP)
          const item = fired[name]!;
          item.count++;
          item.first ??= at;
          item.last = at;
        }
        for (const [name, item] of Object.entries(fired)) if (!item.count) warnings.push(`${name}: 0 events in window`);
      }
    }
    const observation = { window_seconds, started, finished: new Date().toISOString(), fired, warnings };
    if (window_seconds) d.receipt("commission_apply", { camera, spec: prepared.spec.name, observation: true }, "allow", `observed ${window_seconds}s AOA event window`, d.sha256(observation), "device_acknowledged");
    return observation;
  };
  const sceneChanges = (camera: Handoff["camera"], firstSeq: number, scene: Scene, clock: Handoff["clock"]): SceneChanges | null => {
    const dir = join(d.root, "handoff");
    const publicKey = createPublicKey(d.signer ? d.signer.publicKeyPem : d.privateKey);
    let previous: { body: Partial<Handoff>; file: string; sha256: string; seq: number } | null = null;
    let tied = false;
    for (const file of existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".json")) : []) {
      try {
        const path = join(dir, file);
        if (!lstatSync(path).isFile()) continue;
        const bytes = readFileSync(path);
        const { sig, ...body } = JSON.parse(bytes.toString());
        const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
        if (typeof sig !== "string" || !edVerify(null, Buffer.from(hash), publicKey, Buffer.from(sig, "base64"))) continue;
        const seq = body.receipts?.last_seq;
        if (body.artifact !== "camspec-handoff/0.1" || body.camera?.id !== camera.id
          || typeof body.camera?.serial !== "string" || !body.camera.serial || body.camera.serial === "unknown" || body.camera.serial !== camera.serial
          || !Number.isSafeInteger(seq) || seq >= firstSeq) continue;
        if (!previous || seq > previous.seq) {
          previous = { body, file, sha256: createHash("sha256").update(bytes).digest("hex"), seq };
          tied = false;
        } else if (seq === previous.seq) tied = true;
      } catch { /* Unreadable, malformed, or invalidly signed discovery hints are ineligible. */ }
    }
    if (!previous || tied) return null;
    const oldScene = previous.body.scene;
    const frame = oldScene?.reference_frame;
    const oldPtz = oldScene?.ptz_position;
    const ptz = scene.ptz_position;
    const hasPosition = (p: Scene["ptz_position"] | undefined): p is PtzPosition & { read_before: string; read_after: string } =>
      !!p && typeof p === "object" && !("state" in p) && [p.pan, p.tilt, p.zoom].every((v) => typeof v === "number" && Number.isFinite(v));
    const oldClock = previous.body.clock;
    const round = (value: number, places: number) => Number(value.toFixed(places));
    return {
      previous_handoff: { file: previous.file, sha256: previous.sha256 },
      previous_reference_frame: frame && typeof frame === "object" && !("state" in frame) && typeof frame.file === "string" && typeof frame.sha256 === "string"
        ? { file: frame.file, sha256: frame.sha256 } : null,
      ptz_coordinate_difference: hasPosition(ptz) && hasPosition(oldPtz)
        ? { pan: round(ptz.pan - oldPtz.pan, 2), tilt: round(ptz.tilt - oldPtz.tilt, 2), zoom: round(ptz.zoom - oldPtz.zoom, 2) } : null,
      entered_location_text_changed: typeof scene.location?.text === "string" && scene.location.text.length > 0
        && typeof oldScene?.location?.text === "string" && oldScene.location.text.length > 0
        ? scene.location.text !== oldScene.location.text : null,
      observed_offset_difference_s: clock.state === "ok" && oldClock?.state === "ok" && Number.isFinite(clock.offset_s) && Number.isFinite(oldClock.offset_s)
        ? round(clock.offset_s - oldClock.offset_s, 3) : null,
      observed_offset_difference_allowance_s: clock.state === "ok" && oldClock?.state === "ok" && Number.isFinite(clock.uncertainty_s) && Number.isFinite(oldClock.uncertainty_s)
        // Same binary rounding safeguard as clockOffset; not a comparison tolerance.
        ? Math.ceil((clock.uncertainty_s + oldClock.uncertainty_s) * 1000 - 1e-9) / 1000 : null,
    };
  };
  const writeHandoff = (handoff: Handoff) => {
    const hash = d.sha256(handoff);
    const signed = { ...handoff, sig: d.signer ? d.signer.sign("handoff", handoff) : edSign(null, Buffer.from(hash), d.privateKey).toString("base64") };
    const bytes = JSON.stringify(signed, null, 2) + "\n";
    const dir = join(d.root, "handoff");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${handoff.camera.id}-${handoff.run.finished}.json`);
    writeFileSync(file, bytes);
    return { file, hash: d.sha256(bytes) };
  };
  const finish = async (tool: "commission_apply" | "commission_verify", params: unknown, started: string, firstSeq: number, prepared: Awaited<ReturnType<typeof prepare>>, applied: Applied[], verify: { passed: boolean; failed: Failure[] }, rollback: Handoff["rollback"], scenarios: ScenarioResult[], observation: Observation | null, notes?: string, location?: string) => {
    d.receipt(tool, params, "allow", verify.passed ? "verification passed" : "verification FAILED", d.sha256(verify));
    let clock: Handoff["clock"];
    try { clock = await d.clockCheck(tool, prepared.cameraMeta.id); }
    catch { clock = { state: "failed", reason: "clock check threw" }; }
    const camera = prepared.cameraMeta.id;
    const dir = join(d.root, "handoff");
    let temp: string | null = null;
    let reference_frame: ReferenceFrame = { state: "failed", reason: "snapshot failed" };
    try {
      if (d.checkSnapshot() !== null) reference_frame = { state: "failed", reason: "snapshot rate limited" };
      else {
        mkdirSync(dir, { recursive: true });
        temp = join(dir, `.capture-${camera}-${Date.now()}-${randomUUID()}.jpg`);
        const captured_before = new Date().toISOString();
        const ok = await d.snapshot(tool, camera, temp);
        const captured_after = new Date().toISOString();
        if (ok === true && existsSync(temp)) {
          const bytes = readFileSync(temp);
          if (completeJpeg(bytes)) {
            reference_frame = { file: "", sha256: createHash("sha256").update(bytes).digest("hex"), captured_before, captured_after };
          } else reference_frame = { state: "failed", reason: "not a complete JPEG" };
        }
      }
    } catch { reference_frame = { state: "failed", reason: "snapshot failed" }; }
    if (temp && "state" in reference_frame) {
      try { rmSync(temp, { force: true }); } catch { console.error("frame temp cleanup failed"); }
    }

    let ptz_position: Scene["ptz_position"] = null;
    if (d.cameras[camera]!.ptz) {
      try {
        const read_before = new Date().toISOString();
        const reply = await d.vapix(tool, camera, "/axis-cgi/com/ptz.cgi?query=position");
        const read_after = new Date().toISOString();
        const position = reply.ok ? parsePtzPosition(reply.body) : null;
        ptz_position = position ? { ...position, read_before, read_after }
          : { state: "failed", reason: reply.ok ? "position reply malformed" : "position read failed" };
      } catch { ptz_position = { state: "failed", reason: "position read failed" }; }
    }
    const finished = new Date().toISOString();
    if (temp && !("state" in reference_frame)) {
      try {
        reference_frame.file = `${camera}-${finished}.jpg`;
        renameSync(temp, join(dir, reference_frame.file));
      } catch {
        reference_frame = { state: "failed", reason: "snapshot failed" };
        try { rmSync(temp, { force: true }); } catch { console.error("frame temp cleanup failed"); }
      }
    }
    const scene: Scene = { reference_frame, ptz_position, location: location === undefined ? null : { text: location, source: "installer-entered, not verified" } };
    const head = d.lastReceipt();
    const handoff: Handoff = {
      artifact: "camspec-handoff/0.1", spec: { name: prepared.spec.name, sha256: prepared.sha256 }, camera: prepared.cameraMeta,
      agent: d.agent, policy_sha256: d.sha256(Buffer.from(d.policyBytes).toString()), run: { started, finished }, plan: prepared.plan, applied, verify, rollback, scenarios, observation,
      notes: notes ?? null, clock, scene,
      receipts: { first_seq: firstSeq, last_seq: head.seq, chain_head_hash: head.hash },
      ...(tool === "commission_verify" ? { scene_changes: sceneChanges(prepared.cameraMeta, firstSeq, scene, clock) } : {}),
    };
    const artifact = writeHandoff(handoff);
    d.receipt(tool, params, "allow", `handoff ${basename(artifact.file)}`, artifact.hash);
    return { file: artifact.file, scene_changes: handoff.scene_changes };
  };
  const error = (tool: string, params: unknown, value: unknown) => {
    const message = value instanceof Error ? value.message : String(value);
    const deny = message.startsWith("DENIED: ");
    d.receipt(tool, params, deny ? "deny" : "allow", deny ? message.slice(8) : `FAILED: ${message}`);
    const text = value instanceof ModelMismatchError ? `spec does not apply to model ${deviceText(value.model)}` : message.startsWith("AOA ") ? deviceText(message) : message;
    return { content: [{ type: "text" as const, text }], isError: true };
  };
  // Display copies only: finish() and receipt hashes retain the raw evidence.
  const jsonOutput = (value: unknown) => escapeInvisible(JSON.stringify(value, null, 2));
  const scenarioOutput = (scenarios: ScenarioResult[]) => scenarios.map((scenario) => ({ ...scenario, readback_diff: scenario.readback_diff.map((detail) => detail.startsWith("AOA ") ? deviceText(detail) : detail) }));
  const verifyOutput = (verify: { passed: boolean; failed: Failure[] }) => ({ ...verify, failed: verify.failed.map((failure) => failure.param.startsWith("scenario:") && failure.observed?.startsWith("AOA ") ? { ...failure, observed: deviceText(failure.observed) } : failure) });
  const observationOutput = (observation: Observation | null) => observation && ({ ...observation, warnings: observation.warnings.map((warning) => /^(event stream error:|event observation failed:)/.test(warning) ? deviceText(warning) : warning) });
  // Everything an approval covers: spec bytes, device, the live diff, preset destinations and which will be saved, scenarios, the AOA
  // configuration a deploy would replace, and the notes and location the signed handoff records.
  const approvalView = (camera: string, p: Awaited<ReturnType<typeof prepare>>, notes?: string, location?: string) => ({
    camera, spec_sha256: p.sha256, device: p.cameraMeta, params: p.plan, presets: p.presets, presets_to_save: p.presetsToSave.map((preset) => preset.name),
    scenarios: p.aoa.plan.map((item) => ({ ...item, spec: p.spec.scenarios.find((scenario) => scenario.name === item.name) })),
    aoa_config_sha256: p.aoa.config ? d.sha256(p.aoa.config) : null, aoa_warning: p.aoa.warning ?? null,
    notes: notes ?? null, location: location ?? null,
    ...(p.replay ? { replay: p.replay } : {}),
  });
  const confirmText = (camera: string, ref: string, p: Awaited<ReturnType<typeof prepare>>, notes?: string, location?: string) => {
    const t = quoted;
    const lines = [`Apply camspec ${t(p.spec.name)} (${t(ref)}, sha256 ${p.sha256.slice(0, 12)}) to camera ${camera} (${t(p.cameraMeta.model)}, serial ${t(p.cameraMeta.serial)})`];
    lines.push(p.plan.length ? "Parameter changes:" : "Parameter changes: none");
    for (const item of p.plan) lines.push(`- ${t(item.param)}: ${item.current === null ? "(missing)" : t(item.current)} → ${t(item.desired)}`);
    if (p.presetsToSave.length) {
      lines.push("Presets: the camera will physically move to each position and save it there:");
      for (const preset of p.presetsToSave) lines.push(`- ${t(preset.name)}: pan ${preset.pan}, tilt ${preset.tilt}, zoom ${preset.zoom}`);
    }
    const alreadyStored = p.presets.filter((preset) => !p.presetsToSave.includes(preset));
    if (alreadyStored.length) lines.push(`Presets already stored at the spec position (not moved): ${alreadyStored.map((preset) => `${t(preset.name)} (spec pan ${preset.pan}, tilt ${preset.tilt}, zoom ${preset.zoom})`).join(", ")}`);
    if (p.skippedPresets.length) lines.push(`Presets skipped (the camera is not registered as PTZ): ${p.skippedPresets.map(t).join(", ")}`);
    if (p.aoa.plan.length) {
      lines.push("Analytics scenarios to deploy (replaces the camera's AOA configuration with these merged in):");
      for (const item of p.aoa.plan) {
        const s = p.spec.scenarios.find((scenario) => scenario.name === item.name)!;
        lines.push(`- ${t(s.name)} (${s.type}): objects ${s.objects.map(t).join(", ")}; ${"area" in s ? `area ${JSON.stringify(s.area)}` : `line ${JSON.stringify(s.line)}`}`);
      }
    }
    if (p.aoa.warning) lines.push(`Warning: ${p.aoa.warning}`);
    if (p.replay) {
      const r = p.replay;
      lines.push(`Replay over ${t(r.tracks_file)} (sha256 ${r.tracks_sha256.slice(0, 12)}, source ${t(r.source)}, ${t(r.from)} → ${t(r.to)}, ${r.track_count} tracks), smoke test, not accuracy:`);
      for (const s of r.scenarios) lines.push(s.type === "motion"
        ? `- ${t(s.name)}: ${s.tracks_hit} of ${s.eligible} matching tracks touched or entered the area`
        : s.crossings ? `- ${t(s.name)}: ${s.tracks_crossed} of ${s.eligible} matching tracks crossed; ${s.crossings.left_to_right} left-to-right, ${s.crossings.right_to_left} right-to-left`
        : `- ${t(s.name)}: not replayed`);
      if (r.view.recorded || r.view.current) lines.push(`- view: recorded ${r.view.recorded ? `pan ${r.view.recorded.pan}, tilt ${r.view.recorded.tilt}, zoom ${r.view.recorded.zoom}` : "unknown"}; now ${r.view.current ? `pan ${r.view.current.pan}, tilt ${r.view.current.tilt}, zoom ${r.view.current.zoom}` : "unknown"}`);
      for (const warning of r.warnings) lines.push(`Replay warning: ${warning}`); // file and spec text inside is already quoted by replay.ts
    }
    if (notes !== undefined) lines.push(`Notes for the handoff: ${t(notes)}`);
    if (location !== undefined) lines.push(`Location for the handoff: ${t(location)}`);
    if (p.spec.scenarios.length && p.aoa.installed && p.spec.observe.seconds > 0) lines.push(`After the writes the server watches analytics events for ${p.spec.observe.seconds} s; other approved writes to this camera wait until it ends.`);
    lines.push("If verification fails, the server attempts to roll back parameter and scenario changes; preset moves and saved presets are not rolled back.");
    return lines.join("\n");
  };
  const skippedOutput = (names: string[]) => names.length ? { skipped_presets: names } : {};
  const planOutput = (prepared: Awaited<ReturnType<typeof prepare>>) => ({ diff: prepared.plan, presets: prepared.presets, ...skippedOutput(prepared.skippedPresets), scenarios: prepared.aoa.plan, warnings: prepared.aoa.warning ? [prepared.aoa.warning] : [], ...(prepared.replay ? { replay: prepared.replay } : {}) });

  server.tool("commission_plan", "Plan a camspec against live VAPIX parameters without writes",
    { camera: cameraId, spec: specRef, tracks: tracksRef.optional() }, TOOL_HINTS.commission_plan, async ({ camera, spec: ref, tracks }) => {
    const params = { camera, spec: ref, ...(tracks !== undefined ? { tracks } : {}) };
    const reason = denied("commission_plan", camera);
    if (reason) { d.receipt("commission_plan", params, "deny", reason); return { content: [{ type: "text", text: `DENIED: ${reason}` }], isError: true }; }
    try {
      const p = await prepare("commission_plan", camera, ref, false, tracks);
      const out = planOutput(p);
      d.receipt("commission_plan", params, "allow", `planned ${p.plan.length} params, ${p.presets.length} presets, and ${p.aoa.plan.length} scenarios`, d.sha256(out));
      return { content: [{ type: "text", text: jsonOutput(out) }] };
    } catch (e) { return error("commission_plan", params, e); }
  });

  server.tool("commission_apply", "Plan or explicitly apply a camspec, verify, and roll back parameters on failure; optional free-text notes recorded in the handoff",
    { camera: cameraId, spec: specRef, approve: z.boolean().describe("true writes after the person confirms the plan on their own screen; false is a dry run"), notes: z.string().max(2000).optional(), location: z.string().max(200).optional(), tracks: tracksRef.optional() }, TOOL_HINTS.commission_apply, async ({ camera, spec: ref, approve, notes, location, tracks }, extra?: { requestId?: RequestId; signal?: AbortSignal }) => {
    const params = { camera, spec: ref, approve, ...(tracks !== undefined ? { tracks } : {}) };
    const reason = denied("commission_apply", camera, approve) ?? (approve ? d.checkActuation() : null);
    if (reason) { d.receipt("commission_apply", params, "deny", reason); return { content: [{ type: "text", text: `DENIED: ${reason}` }], isError: true }; }
    const started = new Date().toISOString();
    const firstSeq = d.lastReceipt().seq + 1;
    let release: (() => void) | undefined;
    try {
      const preview = await prepare("commission_apply", camera, ref, approve, tracks);
      if (!approve) {
        const out = planOutput(preview);
        d.receipt("commission_apply", params, "allow", `dry-run: planned ${preview.plan.length} params, ${preview.presets.length} presets, and ${preview.aoa.plan.length} scenarios`, d.sha256(out));
        return { content: [{ type: "text", text: jsonOutput(out) }] };
      }
      // The person confirms the exact plan; under the camera lock the plan is rebuilt and must match it.
      const binding = d.sha256(approvalView(camera, preview, notes, location));
      d.receipt("commission_apply", params, "allow", `preview: ${preview.plan.length} params, ${preview.presets.length} presets, and ${preview.aoa.plan.length} scenarios`, binding);
      const previewSeq = d.lastReceipt().seq;
      const refused = await d.confirm(camera, confirmText(camera, ref, preview, notes, location), extra);
      if (refused) { d.receipt("commission_apply", params, "deny", refused); return { content: [{ type: "text", text: `DENIED: ${refused}` }], isError: true }; }
      d.receipt("commission_apply", params, "allow", `client-confirmed preview seq ${previewSeq}`);
      release = await lockCamera(camera);
      // Waiting for the lock lets a cancellation arrive; one that did is a denial (after this, the call runs to completion).
      if (extra?.signal?.aborted) {
        const reason = "the call was cancelled while waiting for the camera; nothing written";
        d.receipt("commission_apply", params, "deny", reason);
        return { content: [{ type: "text", text: `DENIED: ${reason}` }], isError: true };
      }
      // Nothing has been written yet, so a plan that can no longer be rebuilt under the lock is a denial
      // (Matthew 2026-12-03), not a failed allow.
      let p: Awaited<ReturnType<typeof prepare>>;
      try { p = await prepare("commission_apply", camera, ref, approve, tracks); } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message.startsWith("DENIED: ")) throw e;
        const shown = e instanceof ModelMismatchError ? `spec does not apply to model ${deviceText(e.model)}` : message.startsWith("AOA ") ? deviceText(message) : message;
        d.receipt("commission_apply", params, "deny", `re-check under the camera lock failed: ${message}; nothing written`);
        return { content: [{ type: "text", text: `DENIED: re-check under the camera lock failed: ${shown}; nothing written, dry-run again` }], isError: true };
      }
      if (d.sha256(approvalView(camera, p, notes, location)) !== binding) {
        const reason = preview.replay?.view.current && p.replay && !p.replay.view.current
          ? "PTZ position could not be read under the lock, so the approved view could not be confirmed; nothing written, dry-run again"
          : "the camera or spec changed while waiting for confirmation; nothing written, dry-run again";
        d.receipt("commission_apply", params, "deny", reason);
        return { content: [{ type: "text", text: `DENIED: ${reason}` }], isError: true };
      }
      const applied: Applied[] = [];
      let writeFailed: Failure | null = null;
      const unreported = p.plan.find((item) => item.current === null);
      if (unreported) writeFailed = { param: unreported.param, desired: unreported.desired, observed: null };
      const undeployable = p.aoa.installed ? undefined : p.spec.scenarios[0];
      if (!writeFailed && undeployable) writeFailed = { param: `scenario:${undeployable.name}`, desired: JSON.stringify(viewDesired(undeployable)), observed: null };
      if (!writeFailed) for (const item of p.plan) {
        if (item.current === null) { writeFailed = { param: item.param, desired: item.desired, observed: null }; break; }
        const r = await d.vapix("commission_apply", camera, `/axis-cgi/param.cgi?action=update&${encodeURIComponent(item.param)}=${encodeURIComponent(item.desired)}`);
        const ok = r.ok && !/^(# )?Error/m.test(r.body);
        d.receipt("commission_apply", { ...params, param: item.param }, "allow", ok ? `wrote ${item.param}` : `write FAILED ${item.param}`, undefined, ok ? "device_acknowledged" : "unknown");
        if (!ok) { writeFailed = { param: item.param, desired: item.desired, observed: item.current }; break; }
        applied.push({ param: item.param, previous: item.current, desired: item.desired });
      }
      if (!writeFailed) for (const preset of p.presetsToSave) {
        const move = await d.vapix("commission_apply", camera, `/axis-cgi/com/ptz.cgi?pan=${preset.pan}&tilt=${preset.tilt}&zoom=${preset.zoom}`);
        const moved = move.ok && !/^Error/m.test(move.body);
        d.receipt("commission_apply", { ...params, preset: preset.name, operation: "move" }, "allow", moved ? `moved for preset ${preset.name}` : `move FAILED for preset ${preset.name}`, undefined, moved ? "device_acknowledged" : "unknown");
        if (!moved) { writeFailed = { param: `preset:${preset.name}`, desired: JSON.stringify(preset), observed: null }; break; }
        // Settle: a preset stores where the head is when the save arrives (measured 2026-12-05), so the save waits
        // until the head reads on target with pan, tilt and zoom idle. Focus may still be hunting.
        let last: PtzPosition | null = null, why = "";
        for (let read = 0; read < SETTLE_READS; read++) {
          if (read) await (d.sleep ?? Bun.sleep)(SETTLE_SLEEP_MS);
          const positionBody = await readBody("commission_apply", camera, "/axis-cgi/com/ptz.cgi?query=position");
          const position = positionBody === null ? null : parseSettlePosition(positionBody);
          if (!position) { why = "position unreadable"; break; }
          last = position;
          if (!onTarget(position, preset, SETTLE_MARGIN_DEGREES)) { why = "off target"; continue; }
          const statusBody = await readBody("commission_apply", camera, "/axis-cgi/com/ptz.cgi?query=status");
          const moving = statusBody === null ? null : parseMoving(statusBody);
          if (!moving) { why = "movement status unreadable"; break; }
          if (moving.some((axis) => axis === "pan" || axis === "tilt" || axis === "zoom")) { why = "still moving"; continue; }
          why = "";
          break;
        }
        const lastRead = last ? `pan ${last.pan} tilt ${last.tilt} zoom ${last.zoom}` : null;
        d.receipt("commission_apply", { ...params, preset: preset.name, operation: "settle" }, "allow", why ? `settle FAILED for preset ${preset.name}: ${why}; ${lastRead ? `last read ${lastRead}` : "no position read"}; save not sent` : `settled for preset ${preset.name}: ${lastRead}`);
        if (why) { writeFailed = { param: `preset:${preset.name}`, desired: JSON.stringify(preset), observed: null }; break; }
        const set = await d.vapix("commission_apply", camera, `/axis-cgi/com/ptzconfig.cgi?setserverpresetname=${encodeURIComponent(preset.name)}`);
        const saved = set.ok && !/^Error/m.test(set.body);
        d.receipt("commission_apply", { ...params, preset: preset.name, operation: "save" }, "allow", saved ? `saved preset ${preset.name}` : `save FAILED for preset ${preset.name}`, undefined, saved ? "device_acknowledged" : "unknown");
        if (!saved) { writeFailed = { param: `preset:${preset.name}`, desired: JSON.stringify(preset), observed: null }; break; }
        applied.push({ preset: preset.name, pan: preset.pan, tilt: preset.tilt, zoom: preset.zoom });
      }
      if (!writeFailed && p.aoa.installed && p.aoa.plan.length) {
        let ok = false, why = "";
        try {
          await guardAoaConfiguration("commission_apply", camera, p.aoa.config!, p.aoa.plan);
          const r = await d.vapixPost("commission_apply", camera, "/local/objectanalytics/control.cgi", { apiVersion: "1.0", method: "setConfiguration", params: p.aoa.merged });
          ok = r.ok; why = r.ok ? "" : "transport failed";
          if (ok) parseRpc(r.body, "setConfiguration");
        } catch (e) { ok = false; why = e instanceof Error ? e.message : String(e); }
        for (const scenario of p.aoa.plan) d.receipt("commission_apply", { ...params, scenario: scenario.name }, "allow", ok ? `deployed scenario ${scenario.name}` : `scenario write FAILED ${scenario.name}: ${why}`, undefined, ok ? "device_acknowledged" : "unknown");
        if (!ok) writeFailed = { param: `scenario:${p.aoa.plan[0]!.name}`, desired: JSON.stringify(viewDesired(p.spec.scenarios.find((scenario) => scenario.name === p.aoa.plan[0]!.name)!)), observed: why };
        else for (const scenario of p.aoa.plan) applied.push({ scenario: scenario.name, id: scenario.id, type: scenario.type });
      }
      const checked = await check("commission_apply", camera, p, true);
      if (writeFailed) {
        checked.verify.failed = checked.verify.failed.filter((failure) => failure.param !== writeFailed!.param);
        checked.verify.failed.unshift(writeFailed);
      }
      checked.verify.passed = checked.verify.failed.length === 0;
      const observation = await observe("commission_apply", camera, p, checked.scenarios, checked.verify.passed);
      let rollback: Handoff["rollback"] = null;
      if (!checked.verify.passed) {
        let rollbackWrites = true, rollbackSent = false;
        for (const item of applied.filter((a): a is Extract<Applied, { param: string }> => "param" in a).reverse()) {
          rollbackSent = true;
          const r = await d.vapix("commission_apply", camera, `/axis-cgi/param.cgi?action=update&${encodeURIComponent(item.param)}=${encodeURIComponent(item.previous)}`);
          const ok = r.ok && !/^(# )?Error/m.test(r.body);
          rollbackWrites &&= ok;
          d.receipt("commission_apply", { ...params, rollback: item.param }, "allow", ok ? `rolled back ${item.param}` : `rollback FAILED ${item.param}`, undefined, ok ? "device_acknowledged" : "unknown");
        }
        const rollbackSpec: Spec = { ...p.spec, params: Object.fromEntries(applied.filter((a): a is Extract<Applied, { param: string }> => "param" in a).map((item) => [item.param, item.previous])) };
        if (applied.some((a) => "scenario" in a) && p.aoa.config) {
          let ok = false, why = "";
          try {
            await guardAoaConfiguration("commission_apply", camera, p.aoa.config, p.aoa.plan);
            rollbackSent = true;
            const r = await d.vapixPost("commission_apply", camera, "/local/objectanalytics/control.cgi", { apiVersion: "1.0", method: "setConfiguration", params: p.aoa.config });
            ok = r.ok;
            if (ok) parseRpc(r.body, "setConfiguration");
          } catch (e) { ok = false; why = e instanceof Error ? e.message : String(e); }
          rollbackWrites &&= ok;
          d.receipt("commission_apply", { ...params, rollback: "aoa-configuration" }, "allow", ok ? "restored prior AOA configuration" : `AOA rollback FAILED${why ? `: ${why}` : ""}`, undefined, ok ? "device_acknowledged" : "unknown");
        }
        const restored = rollbackWrites && (await checkParams("commission_apply", camera, rollbackSpec)).length === 0;
        rollback = { performed: rollbackSent, verified: applied.some((a) => !("preset" in a)) ? restored : null };
      }
      const { file } = await finish("commission_apply", params, started, firstSeq, p, applied, checked.verify, rollback, checked.scenarios, observation, notes, location);
      const out = { ...verifyOutput(checked.verify), rolled_back: rollback?.performed ?? false, rollback_verified: rollback?.verified ?? null, ...skippedOutput(p.skippedPresets), scenarios: scenarioOutput(checked.scenarios), observation: observationOutput(observation), handoff: file };
      return { content: [{ type: "text", text: jsonOutput(out) }] };
    } catch (e) { return error("commission_apply", params, e); } finally { release?.(); }
  });

  server.tool("commission_verify", "Verify live conformance to a camspec and emit a signed handoff; optional free-text notes recorded in the handoff",
    { camera: cameraId, spec: specRef, notes: z.string().max(2000).optional(), location: z.string().max(200).optional() }, TOOL_HINTS.commission_verify, async ({ camera, spec: ref, notes, location }) => {
    const params = { camera, spec: ref };
    const reason = denied("commission_verify", camera);
    if (reason) { d.receipt("commission_verify", params, "deny", reason); return { content: [{ type: "text", text: `DENIED: ${reason}` }], isError: true }; }
    const started = new Date().toISOString();
    const firstSeq = d.lastReceipt().seq + 1;
    try {
      const p = await prepare("commission_verify", camera, ref);
      const checked = await check("commission_verify", camera, p);
      const { file, scene_changes } = await finish("commission_verify", params, started, firstSeq, p, [], checked.verify, null, checked.scenarios, null, notes, location);
      return { content: [{ type: "text", text: jsonOutput({ ...verifyOutput(checked.verify), ...skippedOutput(p.skippedPresets), scenarios: scenarioOutput(checked.scenarios), observation: null, handoff: file, scene_changes }) }] };
    } catch (e) { return error("commission_verify", params, e); }
  });
}
