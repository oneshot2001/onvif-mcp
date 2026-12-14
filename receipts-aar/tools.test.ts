import { TOOL_HINTS } from "../tool-hints";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { decodeCbor, toHex } from "aar-kat-harness/harness/cbor";
import { AarWireProducer, commandDigestHex, verifyBundleDir } from "./producer";
import { sendPreset, sendSnapshot } from "./actions";
import { cameraId, presetName } from "../schemas";
import { formatMovePositions, formatPresetRecall } from "../ptz-output";
import { getPresetsBody, getStatusBody, gotoPresetBody, gotoPresetReply, presetToken, ptzStatus } from "../onvif-ptz";
import { snapshotContent } from "../snapshot-content";
import { curlRequest } from "../curl-args";
import { z } from "zod";
import { allowed as policyAllowed, ptzBound, ptzGranted, type Policy } from "../policy-check";
import { clockReceipt, formatClock, type ClockResult } from "../clock";
import { cameraEntrySha256, appendLocked, outcomeEvidence, verifyChain, formatReceiptsText, selectReceipts } from "../receipt-chain";

import { claimInvocationForAar, currentClientCall, currentCommandDigest, currentInvocationId, runAsDispatch, runWithInvocation } from "../invocation";
import { checkAarJournal } from "./journal";

// Execute the actual index.ts wrapper and registrations with fake transports.
// Importing index.ts itself would fetch credentials, create .keys and connect MCP.
const repo = resolve(import.meta.dir, "..");
const source = fs.readFileSync(join(repo, "index.ts"), "utf8");
const wrapper = source.slice(source.indexOf("const aarProducer ="), source.indexOf("const server = new McpServer"));
const registrations = source.slice(source.indexOf('server.tool("get_snapshot"'), source.indexOf('server.tool("ptz_move"'));
const writer = source.slice(source.indexOf("const NODE_KIND:"), source.indexOf("function allowed("));
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(writer + wrapper + registrations);
const gateCode = new Bun.Transpiler({ loader: "ts" }).transformSync(
  source.slice(source.indexOf('server.tool("list_cameras"'), source.indexOf('server.tool("get_snapshot"'))
  + source.slice(source.indexOf('server.tool("ptz_move"'), source.indexOf('server.tool("config_baseline"'))
  + source.slice(source.indexOf('server.tool("get_receipts"'), source.indexOf('\n\n\ntry {', source.indexOf('server.tool("get_receipts"'))),
);
const agent = "test-agent";
const MOVE_POSITIONS = "camera-reported position before: pan=1 tilt=2 zoom=3; after: pan=3 tilt=2 zoom=3";
function freshPolicy(): Policy {
  return { [agent]: {
    tools: ["list_cameras", "clock_check", "get_snapshot", "ptz_preset", "ptz_move", "get_receipts"],
    cameras: ["cam"], ptz: { maxStep: 30 },
  } };
}
type SoapReply = { ok: boolean; body: string };
type HarnessOptions = {
  policy?: Policy;
  rateDenied?: (key: "snapshot" | "actuation") => string | null;
  camera?: { ptz: boolean; protocol: string; profile?: string };
  // Stand-in ONVIF replies; status replies are served in order, then the idle one.
  onvif?: { presets?: SoapReply; goto?: SoapReply; status?: SoapReply[] };
};
const soapEnvelope = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:SOAP-ENC="http://www.w3.org/2003/05/soap-encoding" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:c14n="http://www.w3.org/2001/10/xml-exc-c14n#" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsa5="http://www.w3.org/2005/08/addressing" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:ter="http://www.onvif.org/ver10/error"><SOAP-ENV:Body>${body}</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
const presetList = (...entries: Array<[token: string, name: string]>): SoapReply => ({ ok: true, body: soapEnvelope(
  `<tptz:GetPresetsResponse>${entries.map(([token, name]) => `<tptz:Preset token="${token}"><tt:Name>${name}</tt:Name></tptz:Preset>`).join("")}</tptz:GetPresetsResponse>`) });
const ptzStatusReply = (x: string, panTilt = "IDLE"): SoapReply => ({ ok: true, body: soapEnvelope(
  `<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace" y="0.5" x="${x}"></tt:PanTilt>`
  + `<tt:Zoom space="http://www.onvif.org/ver10/tptz/ZoomSpaces/PositionGenericSpace" x="0"></tt:Zoom></tt:Position><tt:MoveStatus><tt:PanTilt>${panTilt}</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom></tt:MoveStatus>`
  + "<tt:UtcTime>2026-12-07T05:04:18Z</tt:UtcTime></tptz:PTZStatus></tptz:GetStatusResponse>") });
let root: string, now: number;
const home = process.env.HOME;
const spies: Array<{ mockRestore(): void }> = [];
// Keep tests serial: HOME, Date.now, Bun.sleep and fs spies are process-global.
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "aar-tools-test-"));
  process.env.HOME = join(root, "home");
  now = 1_800_000_000_000;
  spies.push(spyOn(Date, "now").mockImplementation(() => now));
  spies.push(spyOn(Bun, "sleep").mockImplementation(async ms => { now += Number(ms); }));
});
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  process.env.HOME = home;
  fs.rmSync(root, { recursive: true, force: true });
});
function harness(mode: string, password = "fake-password", options: HarnessOptions = {}) {
  const policy = options.policy ?? freshPolicy();
  let captureCount = 0;
  const calls: string[] = [];
  const paths: string[] = [];
  const toolCalls: Array<{ call: string; tool: string }> = [];
  const dispatchScopes: Array<{ call: string; digest: string | undefined }> = [];
  const soapCalls: Array<{ call: string; body: string; digest: string | undefined; scope: string | undefined }> = [];
  let statusReads = 0;
  const recordCall = (call: string, tool: string) => {
    calls.push(call);
    toolCalls.push({ call, tool });
    dispatchScopes.push({ call, digest: currentCommandDigest() });
  };
  const log = join(root, "chain.jsonl");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const lines = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  const signedReceipts = () => lines().map(line => JSON.parse(line));
  const durable = new Set<string>();
  let journalFd: number | undefined;
  const open = fs.openSync, sync = fs.fsyncSync;
  spies.push(spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (args[0] === join(root, "receipts", "aar", "journal.jsonl")) journalFd = fd;
    return fd;
  }));
  spies.push(spyOn(fs, "fsyncSync").mockImplementation(fd => {
    sync(fd);
    if (journalFd === fd) {
      for (const record of journalRecords()) {
        if (record.event === "attempt_committed") durable.add(record.invocation_id);
      }
      journalFd = undefined;
    }
  }));
  const assertCommitted = () => {
    const id = currentInvocationId()!;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const records = fs.readFileSync(join(root, "receipts", "aar", "journal.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records.some(r => r.event === "attempt_committed" && r.invocation_id === id)).toBe(true);
    expect(durable.has(id)).toBe(true);
  };
  const handlers: Record<string, (input: any) => Promise<any>> = {};
  const rawHandlers: typeof handlers = {};
  const credentialChannel = (path: string) => {
    const request = curlRequest({ base: "https://camera.invalid", user: "test" }, password, path, {
      invocationId: currentInvocationId(), commandDigest: currentCommandDigest(),
    });
    expect(request.args.join(" ")).not.toContain(password);
    expect(request.stdin).toContain(password.replace(/\\/g, "\\\\").replace(/"/g, '\\"')); // Only credential channel; no process/network.
  };
  const dependencies = {
    POLICY_SHA256: "stand-in-policy-sha256", cameraEntrySha256,
    TOOL_HINTS,
    ptzGranted,
    AarWireProducer, commandDigestHex, runAsDispatch, sendPreset, sendSnapshot, createHash, join, cameraId, presetName, formatPresetRecall, snapshotContent,
    getPresetsBody, getStatusBody, gotoPresetBody, gotoPresetReply, presetToken, ptzStatus,
    claimInvocationForAar, currentClientCall, currentInvocationId, appendLocked, outcomeEvidence, edSign, LOG: log, PRIV: privateKey,
    signer: { sign: (_kind: string, body: unknown) => edSign(null, Buffer.from(createHash("sha256").update(JSON.stringify(body)).digest("hex")), privateKey).toString("base64") },
    ROOT: root, AGENT: "test-agent", policyBytes: Buffer.from("policy"),
    cameras: { cam: options.camera ?? { ptz: true, protocol: "vapix" } }, policy,
    existsSync: fs.existsSync, readFileSync: fs.readFileSync,
    allowed: (tool: string, camera?: string) => mode === "deny" ? "agent has no grant" : policyAllowed(policy, agent, tool, camera),
    rateDenied: options.rateDenied ?? (() => null),
    deviceMeta: async (tool: string) => { recordCall("metadata", tool); return { manufacturer: "AXIS", model: "test", firmware: "0" }; },
    server: { tool: (name: string, ...args: any[]) => { const handler = args[args.length - 1]; rawHandlers[name] = handler; handlers[name] = input => runWithInvocation(() => handler(input)); } },
    snapshot: async (tool: string, _camera: string, path: string) => {
      assertCommitted();
      recordCall("snapshot", tool);
      credentialChannel("/axis-cgi/jpg/image.cgi");
      if (mode === "throws") throw Error("stand-in-camera-password");
      if (mode === "snapshot-failure") return false;
      if (mode === "html") { fs.writeFileSync(path, "<html>login</html>"); return true; }
      if (mode === "jpeg-prefix" || mode === "partial") {
        fs.writeFileSync(path, Buffer.from([0xff, 0xd8]));
        return mode !== "partial";
      }
      if (mode === "distinct-jpeg") {
        const jpeg = fs.readFileSync(join(repo, "fixtures", "scene", "synthetic-8x8.jpg"));
        const comment = Buffer.from(`capture ${++captureCount}`);
        const marker = Buffer.from([0xff, 0xfe, 0, 0]);
        marker.writeUInt16BE(comment.length + 2, 2);
        // A JPEG comment after SOI varies the bytes without changing image validity.
        fs.writeFileSync(path, Buffer.concat([jpeg.subarray(0, 2), marker, comment, jpeg.subarray(2)]));
        return true;
      }
      fs.writeFileSync(path, Buffer.from([255, 216, 255, 217]));
      return true;
    },
    soapExchange: async (tool: string, _camera: string, body: string, digest?: string) => {
      const call = body.startsWith("<tptz:GetPresets ") ? "lookup" : body.startsWith("<tptz:GotoPreset ") ? "goto" : "status";
      calls.push(call);
      toolCalls.push({ call, tool });
      soapCalls.push({ call, body, digest, scope: currentCommandDigest() });
      // The name lookup runs before the attempt is journaled; the recall and its readback after.
      if (call === "lookup") expect(journalRecords().some(r => r.invocation_id === currentInvocationId())).toBe(false);
      else assertCommitted();
      if (call === "lookup") return options.onvif?.presets ?? presetList(["7", "Gate – North"], ["8", "Dock"]);
      if (call === "goto") return options.onvif?.goto ?? { ok: true, body: soapEnvelope("<tptz:GotoPresetResponse></tptz:GotoPresetResponse>") };
      return options.onvif?.status?.[statusReads++] ?? ptzStatusReply("0.25");
    },
    vapix: async (tool: string, _camera: string, path: string) => {
      paths.push(path);
      credentialChannel(path);
      const readback = path.includes("query=position");
      recordCall(readback ? "readback" : "recall", tool);
      assertCommitted();
      if (mode === "throws") throw Error("stand-in-camera-password");
      if (mode === "overrun") now += 61_000;
      if (mode === "backwards") now -= 1000;
      if (mode === "transport-failure" || (readback && mode === "readback-failure")) return { ok: false, body: "" };
      return { ok: true, body: readback ? "pan=1" : "OK" };
    },
  };
  const emitAar = new Function(...Object.keys(dependencies), code + "\nreturn emitAar;")(...Object.values(dependencies));
  return { handlers, rawHandlers, calls, paths, toolCalls, dispatchScopes, soapCalls, emitAar, lines, signedReceipts, assertCommitted,
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    get chain(): any[][] { return signedReceipts().map(r => [r.action.tool, r.action.params, r.decision, r.detail]); },
  };
}
function bundle(output: any) {
  const text = output.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  const dir = text.match(/aar-bundle: (.+)/)?.[1];
  expect(dir).toBeDefined();
  const result = verifyBundleDir(repo, dir!);
  expect(result.output).toContain("Result: conformant");
  expect(result.conformant).toBe(true);
  const wire = decodeCbor(fs.readFileSync(join(dir!, "bundle.cbor"))) as any;
  return wire.artifacts.receipts.map((e: any[]) => decodeCbor(e[0] as Uint8Array)) as any[];
}

for (const [label, count] of [["concurrent captures", 2], ["single-call control", 1]] as const) {
  test(`snapshot file per invocation: ${label}`, async () => {
    const h = harness("distinct-jpeg");
    const capturedAt = now;
    const outputs = await Promise.all(Array.from({ length: count }, () => h.handlers.get_snapshot!({ camera: "cam" })));
    const receipts = h.signedReceipts();
    expect(receipts).toHaveLength(count);
    expect(receipts.every(r => r.detail.startsWith("saved "))).toBe(true);
    const files = receipts.map(r => r.detail.slice("saved ".length));
    expect(new Set(files).size, "each invocation saves a different snapshot file").toBe(count);
    expect(new Set(receipts.map(r => r.result_sha256)).size, "capture mode produces distinct JPEG bytes").toBe(count);
    expect(fs.readdirSync(join(root, "receipts")).filter(name => name.endsWith(".jpg")).sort()).toEqual(files.map(file => basename(file)).sort());
    for (const output of outputs) {
      const images = output.content.filter((c: any) => c.type === "image");
      expect(images).toHaveLength(1);
      expect(images[0].mimeType).toBe("image/jpeg");
      const bytes = Buffer.from(images[0].data, "base64");
      const hash = createHash("sha256").update(bytes).digest("hex");
      const receipt = receipts.find(r => r.result_sha256 === hash);
      expect(receipt).toBeDefined();
      expect(receipt.invocation_id).toMatch(/^[0-9a-f]{32}$/);
      const file = receipt.detail.slice("saved ".length);
      expect(basename(file)).toMatch(new RegExp(`^snap-cam-${capturedAt}-[0-9a-f]{32}\\.jpg$`));
      expect(file).toBe(join(root, "receipts", `snap-cam-${capturedAt}-${receipt.invocation_id}.jpg`));
      expect(createHash("sha256").update(fs.readFileSync(file)).digest("hex"), "saved file matches its signed receipt hash").toBe(receipt.result_sha256);
      expect(fs.readFileSync(file)).toEqual(bytes);
      expect(receipt).toMatchObject({
        action: { tool: "get_snapshot", params: { camera: "cam" } },
        decision: "allow", outcome_evidence: "device_acknowledged",
      });
      expect(outputText(output).split("\n")[0]).toBe(`${file} sha256:${hash.slice(0, 16)}…`);
      const attempt = bundle(output).find(r => r.kind === "action_attempt");
      expect(toHex(attempt.body.command.command_digest)).toBe(commandDigestHex({
        actionName: "camera.stream.view", camera: "cam", cameraPtz: true, protocol: "vapix",
        parameters: { file: basename(file) },
      }));
    }
    expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count, bad: [] });
  });
}

for (const [mode, bytes, evidence] of [
  ["html", Buffer.from("<html>login</html>"), "unknown"],
  ["jpeg-prefix", Buffer.from([0xff, 0xd8]), "unknown"],
  ["ok", Buffer.from([0xff, 0xd8, 0xff, 0xd9]), "device_acknowledged"],
] as const) {
  test(`snapshot evidence: ${mode} saves and hashes bytes with ${evidence} evidence`, async () => {
    const h = harness(mode);
    const capturedAt = now;
    const output = await h.handlers.get_snapshot!({ camera: "cam" });
    const receipts = h.signedReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].invocation_id).toMatch(/^[0-9a-f]{32}$/);
    const file = join(root, "receipts", `snap-cam-${capturedAt}-${receipts[0].invocation_id}.jpg`);
    expect(receipts[0]).toMatchObject({
      action: { tool: "get_snapshot", params: { camera: "cam" } },
      decision: "allow", detail: `saved ${file}`,
      result_sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(receipts[0].outcome_evidence, "saved snapshot evidence matches JPEG validity").toBe(evidence);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 1, bad: [] });
    expect(bundle(output).find(r => r.kind === "outcome_observation")).toMatchObject({
      body: { state: evidence === "unknown" ? "unknown" : "consistent" },
      evidence: { outcome: { level: evidence } },
    });
    expect(outputText(output)).toContain(file);
    const images = output.content.filter((c: any) => c.type === "image");
    if (evidence === "unknown") {
      expect(outputText(output)).toContain("invalid JPEG");
      expect(images).toHaveLength(0);
    } else {
      expect(outputText(output)).not.toContain("invalid JPEG");
      expect(images).toEqual([{ type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" }]);
    }
  });
}

test("snapshot evidence: partial capture fails without a saved receipt or image", async () => {
  const h = harness("partial");
  const capturedAt = now;
  const output = await h.handlers.get_snapshot!({ camera: "cam" });
  const receipts = h.signedReceipts();
  expect(receipts).toHaveLength(1);
  expect(receipts[0].invocation_id).toMatch(/^[0-9a-f]{32}$/);
  const file = join(root, "receipts", `snap-cam-${capturedAt}-${receipts[0].invocation_id}.jpg`);
  expect(fs.readFileSync(file)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(receipts[0].detail, "failed capture retains capture FAILED receipt").toBe("capture FAILED");
  expect(receipts[0]).toMatchObject({
    action: { tool: "get_snapshot", params: { camera: "cam" } }, decision: "allow", result_sha256: null,
  });
  expect(receipts.filter(r => r.detail.startsWith("saved "))).toHaveLength(0);
  expect(outputText(output)).toContain("capture failed");
  expect(output.content.filter((c: any) => c.type === "image")).toHaveLength(0);
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 1, bad: [] });
  const rs = bundle(output);
  expect(rs.find(r => r.kind === "dispatch").body.target_status).toBe(0);
  expect(rs.find(r => r.kind === "outcome_observation")).toMatchObject({
    body: { state: "unknown" }, evidence: { outcome: { level: "unknown" } },
  });
});

// These fakes prove handler argument forwarding, not transport account selection
// (covered by the A2c-1 transport account wiring tests).
test("handler account wiring: get_snapshot forwards its tool name to metadata and capture", async () => {
  const h = harness("ok");
  const output = await h.handlers.get_snapshot!({ camera: "cam" });
  expect(h.toolCalls, "get_snapshot metadata and capture tool names").toEqual([
    { call: "metadata", tool: "get_snapshot" },
    { call: "snapshot", tool: "get_snapshot" },
  ]);
  expect(bundle(output).find(r => r.kind === "dispatch")).toBeDefined();
});

test("handler account wiring: ptz_preset forwards its tool name to metadata, recall and every readback", async () => {
  const h = harness("ok");
  const output = await h.handlers.ptz_preset!({ camera: "cam", preset: "Home" });
  expect(h.toolCalls, "ptz_preset metadata, recall and every readback tool names").toEqual([
    { call: "metadata", tool: "ptz_preset" },
    { call: "recall", tool: "ptz_preset" },
    { call: "readback", tool: "ptz_preset" },
    { call: "readback", tool: "ptz_preset" },
  ]);
  expect(bundle(output).find(r => r.kind === "dispatch")).toBeDefined();
});

for (const [tool, protocol, ptz, preset] of [
  ["get_snapshot", "vapix", false, "Home"],
  ["get_snapshot", "onvif", true, "Home"],
  ["ptz_preset", "vapix", true, "Home"],
  ["ptz_preset", "vapix", true, "Side & Gate"],
] as const) {
  test(`W2a dispatch wiring: ${tool} ${protocol} ${preset} scopes the bundle's exact command digest`, async () => {
    const password = "stand-in-w2a-camera-password";
    const h = harness("ok", password, { camera: { protocol, ptz } });
    const output = await h.handlers[tool]!({ camera: "cam", preset });
    const receipts = bundle(output); // Actual bundle.cbor decoded and pyref-conformant.
    const attempt = receipts.find(r => r.kind === "action_attempt");
    const digest = toHex(attempt.body.command.command_digest);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(h.dispatchScopes).toEqual(tool === "get_snapshot" ? [
      { call: "metadata", digest: undefined }, { call: "snapshot", digest },
    ] : [
      { call: "metadata", digest: undefined }, { call: "recall", digest },
      { call: "readback", digest: undefined }, { call: "readback", digest: undefined },
    ]);
    const file = fs.readdirSync(join(root, "receipts")).find(name => name.endsWith(".jpg"));
    if (tool === "get_snapshot") expect(file).toMatch(/^snap-cam-\d+-[0-9a-f]{32}\.jpg$/);
    expect(digest).toBe(commandDigestHex({
      actionName: tool === "get_snapshot" ? "camera.stream.view" : "camera.ptz.preset",
      camera: "cam", cameraPtz: ptz, protocol,
      parameters: tool === "get_snapshot" ? { file: file! } : { preset },
    }));
    expect(currentCommandDigest()).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain(password);
    expect(h.lines().join("\n")).not.toContain(password);
    expect(verifyChain(h.lines(), h.publicKey).bad).toEqual([]);
    const checkFiles = (dir: string) => {
      for (const name of fs.readdirSync(dir)) {
        const path = join(dir, name);
        if (fs.statSync(path).isDirectory()) checkFiles(path);
        else expect(fs.readFileSync(path).includes(Buffer.from(password))).toBe(false);
      }
    };
    checkFiles(join(root, "receipts"));
  });
}

function gateHarness(options: HarnessOptions = {}, caller = agent) {
  const policy = options.policy ?? freshPolicy();
  const calls: any[][] = [], chain: any[][] = [];
  const handlers: Record<string, (input: any) => Promise<any>> = {};
  const log = join(fs.mkdtempSync(join(root, "gates-")), "chain.jsonl");
  const cameras = { cam: options.camera ?? { ptz: true, protocol: "vapix" }, other: { ptz: true, protocol: "vapix" } };
  const clock: ClockResult = {
    state: "ok", camera_time: "2027-01-15T08:00:00Z", host_before: "2027-01-15T08:00:00Z",
    host_after: "2027-01-15T08:00:00Z", offset_s: 0, uncertainty_s: 0,
    reference: "host system clock, sync not checked", ntp: null,
  };
  const dependencies = {
    TOOL_HINTS,
    z, cameraId, ptzBound, clockReceipt, formatClock, selectReceipts, formatReceiptsText,
    policy, cameras, AGENT: caller, LOG: log,
    existsSync: fs.existsSync, readFileSync: fs.readFileSync,
    allowed: (tool: string, camera?: string) => policyAllowed(policy, caller, tool, camera),
    rateDenied: options.rateDenied ?? (() => null),
    camOf: (camera: keyof typeof cameras) => cameras[camera],
    deviceInfo: async (...args: any[]) => { calls.push(["deviceInfo", ...args]); return "test device"; },
    clockCheck: async (tool: string, camera: string) => { calls.push(["clockCheck", tool, camera]); return clock; },
    ptzMove: async (...args: any[]) => { calls.push(["ptzMove", ...args]); return true; },
    ptzPosition: async (...args: any[]) => { calls.push(["ptzPosition", ...args]); return `pan=${calls.length} tilt=2 zoom=3`; },
    formatMovePositions,
    vapixPost: () => { throw Error("unexpected transport"); },
    receipt: (...args: any[]) => {
      chain.push(args);
      fs.appendFileSync(log, JSON.stringify({ principal: { id: caller }, tool: args[0], decision: args[2] }) + "\n");
    },
    server: { tool: (name: string, ...args: any[]) => { const handler = args[args.length - 1]; handlers[name] = input => runWithInvocation(() => handler(input)); } },
  };
  new Function(...Object.keys(dependencies), gateCode)(...Object.values(dependencies));
  return { handlers, calls, chain, log };
}

function outputText(output: any): string {
  return output.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
}
function denial(h: { chain: any[][] }, output: any, tool: string, params: object, reason: string) {
  expect(outputText(output).split("\n")[0]).toBe(`DENIED: ${reason}`);
  expect(output.isError).toBe(true);
  expect(h.chain).toEqual([[tool, params, "deny", reason]]);
}

for (const tool of ["get_snapshot", "ptz_preset"] as const) {
  for (const camera of ["/../../../escaped", "a/b", ".."]) {
    test(`bundle dir containment: ${tool} denies ${camera} with raw identity preserved`, async () => {
      // Refuse an out-of-tree mkdir even when mutation-testing the producer.
      const mkdir = fs.mkdirSync;
      spies.push(spyOn(fs, "mkdirSync").mockImplementation((...args: Parameters<typeof mkdir>) => {
        expect(resolve(String(args[0])).startsWith(root + sep)).toBe(true);
        return mkdir(...args);
      }));
      const h = harness("ok");
      const params = tool === "get_snapshot" ? { camera } : { camera, preset: "Home" };
      const output = await h.handlers[tool]!(params);
      denial(h, output, tool, params, `camera '${camera}' not allowlisted for agent '${agent}'`);
      expect(h.calls).toEqual([]);
      const dir = outputText(output).match(/aar-bundle: (.+)/)?.[1];
      expect(dir).toBeDefined();
      expect(dirname(dir!)).toBe(join(root, "receipts", "aar"));
      expect(basename(dir!)).toMatch(/^\d+-camera-(stream-view|ptz-preset)-[A-Za-z0-9_-]+-[0-9a-f]{8}$/);
      expect(fs.readdirSync(root).sort()).toEqual(["chain.jsonl", "home", "receipts"]);
      expect(JSON.parse(fs.readFileSync(join(dir!, "meta.json"), "utf8")).camera).toBe(camera);
      const attempt = bundle(output).find(r => r.kind === "action_attempt");
      expect(attempt.body.disposition).toBe("not_dispatched");
      expect(toHex(attempt.body.command.command_digest)).toBe(commandDigestHex({
        actionName: tool === "get_snapshot" ? "camera.stream.view" : "camera.ptz.preset",
        camera, cameraPtz: false, protocol: "vapix",
        parameters: tool === "get_snapshot" ? {} : { preset: "Home" },
      }));
    });
  }

  test(`bundle dir containment: ${tool} keeps the allowlisted cam directory name`, async () => {
    const h = harness("ok");
    const evaluatedAt = now / 1000 + 1;
    const output = await h.handlers[tool]!({ camera: "cam", preset: "Home" });
    expect(outputText(output)).not.toContain("DENIED:");
    const dir = outputText(output).match(/aar-bundle: (.+)/)?.[1];
    expect(dir).toBeDefined();
    const action = tool === "get_snapshot" ? "camera-stream-view" : "camera-ptz-preset";
    const meta = JSON.parse(fs.readFileSync(join(dir!, "meta.json"), "utf8"));
    const invocationId = h.signedReceipts()[0].invocation_id;
    expect(dir).toBe(join(root, "receipts", "aar", `${evaluatedAt}-${action}-cam-${invocationId.slice(0, 8)}`));
    expect(meta.camera).toBe("cam");
    expect(bundle(output).find(r => r.kind === "dispatch")).toBeDefined();
  });
}

test("PTZ gate wiring: ptz_move denies a fixed VAPIX camera before dispatch", async () => {
  const h = gateHarness({ camera: { ptz: false, protocol: "vapix" } });
  const params = { camera: "cam", pan: 1, tilt: 0, zoom: 0 };
  denial(h, await h.handlers.ptz_move!(params), "ptz_move", params, "camera 'cam' is not PTZ");
  expect(h.calls).toEqual([]);
});

for (const [name, camera, reason] of [
  ["fixed VAPIX camera", { ptz: false, protocol: "vapix" }, "camera 'cam' is not PTZ"],
  ["PTZ camera with a protocol that is neither vapix nor onvif", { ptz: true, protocol: "rtsp" }, "preset recall implemented for vapix and onvif protocols only"],
] as const) {
  test(`PTZ gate wiring: ptz_preset denies a ${name} before dispatch`, async () => {
    const h = harness("ok", undefined, { camera });
    const params = { camera: "cam", preset: "Home" };
    const output = await h.handlers.ptz_preset!(params);
    denial(h, output, "ptz_preset", params, reason);
    expect(h.calls).toEqual([]);
    const receipts = bundle(output);
    expect(receipts.find(r => r.kind === "action_attempt").body.disposition).toBe("not_dispatched");
    expect(receipts.find(r => r.kind === "dispatch")).toBeUndefined();
  });
}

test("PTZ gate wiring: ptz_move dispatches to a PTZ VAPIX camera", async () => {
  const h = gateHarness({ camera: { ptz: true, protocol: "vapix" } });
  const params = { camera: "cam", pan: 1, tilt: 0, zoom: 0 };
  expect(outputText(await h.handlers.ptz_move!(params))).toBe(`move sent to cam: pan=1° tilt=0° zoom=0 (vapix); request succeeded; ${MOVE_POSITIONS}`);
  expect(h.calls).toEqual([["ptzPosition", "ptz_move", "cam"], ["ptzMove", "ptz_move", "cam", 1, 0, 0], ["ptzPosition", "ptz_move", "cam"]]);
  expect(h.chain).toEqual([["ptz_move", params, "allow", `moved via vapix; ${MOVE_POSITIONS}`]]);
});

test("PTZ gate wiring: ptz_preset dispatches to a PTZ VAPIX camera", async () => {
  const h = harness("ok", undefined, { camera: { ptz: true, protocol: "vapix" } });
  const params = { camera: "cam", preset: "Home" };
  const output = await h.handlers.ptz_preset!(params);
  expect(outputText(output)).not.toContain("DENIED:");
  expect(h.calls).toEqual(["metadata", "recall", "readback", "readback"]);
  expect(h.chain).toEqual([["ptz_preset", params, "allow", "preset recalled (vapix)"]]);
  expect(bundle(output).find(r => r.kind === "dispatch")).toBeDefined();
});

const onvifCamera = { ptz: true, protocol: "onvif" };
const onvifParams = { camera: "cam", preset: "Gate – North" };
const onvifDigest = commandDigestHex({ actionName: "camera.ptz.preset", camera: "cam", cameraPtz: true, protocol: "onvif", parameters: { preset: "Gate – North" } });

test("ONVIF preset recall: looks the name up, sends its token marked with the command digest, and reads the position back", async () => {
  const rates: string[] = [];
  const h = harness("ok", undefined, { camera: onvifCamera, rateDenied: key => { rates.push(key); return null; } });
  const output = await h.handlers.ptz_preset!(onvifParams);
  expect(h.calls).toEqual(["lookup", "metadata", "goto", "status", "status"]);
  expect(h.toolCalls.every(c => c.tool === "ptz_preset")).toBe(true);
  expect(rates).toEqual(["actuation"]);
  expect(outputText(output).split("\n").slice(0, 2)).toEqual(["cam → preset 'Gate – North'", 'settled position: "onvif-generic x=0.25 y=0.5 zoom=0 move=IDLE/IDLE"']);
  expect(h.chain).toEqual([["ptz_preset", onvifParams, "allow", "preset recalled (onvif)"]]);
  expect(h.signedReceipts()[0].outcome_evidence).toBe("device_acknowledged");
  const receipts = bundle(output);
  expect(toHex(receipts.find(r => r.kind === "action_attempt").body.command.command_digest)).toBe(onvifDigest);
  expect(receipts.find(r => r.kind === "dispatch")).toBeDefined();
  expect(receipts.find(r => r.kind === "outcome_observation").evidence.outcome.level).toBe("device_acknowledged");
  // Only the recall carries the digest, and it is handed over, not read from a dispatch scope.
  expect(h.soapCalls.map(c => [c.call, c.digest, c.scope])).toEqual([
    ["lookup", undefined, undefined], ["goto", onvifDigest, undefined], ["status", undefined, undefined], ["status", undefined, undefined],
  ]);
  expect(h.soapCalls.map(c => c.body)).toEqual([
    getPresetsBody("profile_1_jpeg"), gotoPresetBody("profile_1_jpeg", "7"), getStatusBody("profile_1_jpeg"), getStatusBody("profile_1_jpeg"),
  ]);
});

test("ONVIF preset recall: every request names the camera's configured profile", async () => {
  const h = harness("ok", undefined, { camera: { ...onvifCamera, profile: "ptz&main" } });
  await h.handlers.ptz_preset!(onvifParams);
  expect(h.soapCalls.map(c => c.body)).toEqual([
    getPresetsBody("ptz&main"), gotoPresetBody("ptz&main", "7"), getStatusBody("ptz&main"), getStatusBody("ptz&main"),
  ]);
  for (const { body } of h.soapCalls) expect(body).toContain("<tptz:ProfileToken>ptz&amp;main</tptz:ProfileToken>");
});

for (const [label, presets, error] of [
  ["a name the camera does not list", presetList(["7", "Gate - North"], ["8", "Dock"]), "no preset with that name"],
  ["a name the camera lists twice", presetList(["7", "Gate – North"], ["8", "Gate – North"]), "more than one preset with that name"],
  ["a preset list that cannot be read", { ok: true, body: "<html>login</html>" }, "preset list unreadable"],
  ["a preset list request that fails", { ok: false, body: "" }, "preset list unreadable"],
] as const) {
  test(`ONVIF preset recall: ${label} sends no recall and is signed as permitted and not sent`, async () => {
    const h = harness("ok", undefined, { camera: onvifCamera, onvif: { presets } });
    const output = await h.handlers.ptz_preset!(onvifParams);
    const detail = `preset not sent: ${error}`;
    expect(outputText(output).split("\n")[0]).toBe(detail);
    expect(outputText(output)).not.toContain("DENIED:");
    expect(h.calls).toEqual(["lookup", "metadata"]);
    expect(h.chain).toEqual([["ptz_preset", onvifParams, "allow", detail]]);
    expect(h.signedReceipts()[0].outcome_evidence).toBeNull();
    const receipts = bundle(output);
    expect(receipts.find(r => r.kind === "authorization").body.decision.decision).toBe("permit");
    expect(receipts.find(r => r.kind === "action_attempt").body).toMatchObject({ disposition: "not_dispatched", refusal_reason: detail });
    expect(toHex(receipts.find(r => r.kind === "action_attempt").body.command.command_digest)).toBe(onvifDigest);
    expect(receipts.find(r => r.kind === "dispatch")).toBeUndefined();
    expect(journalRecords()).toEqual([]);
  });
}

test("ONVIF preset recall: a recall request that fails is a failed recall and no position is read", async () => {
  const h = harness("ok", undefined, { camera: onvifCamera, onvif: { goto: { ok: false, body: "" } } });
  const output = await h.handlers.ptz_preset!(onvifParams);
  expect(outputText(output).split("\n")[0]).toBe("preset recall failed");
  expect(h.calls).toEqual(["lookup", "metadata", "goto"]);
  expect(h.chain).toEqual([["ptz_preset", onvifParams, "allow", "transport error"]]);
  expect(h.signedReceipts()[0].outcome_evidence).toBe("unknown");
  expect(bundle(output).find(r => r.kind === "outcome_observation").evidence.outcome.level).toBe("unknown");
});

for (const [label, body] of [
  ["a response that is not empty", soapEnvelope("<tptz:GotoPresetResponse>queued</tptz:GotoPresetResponse>")],
  ["another operation's response", soapEnvelope("<tptz:RelativeMoveResponse></tptz:RelativeMoveResponse>")],
  ["a page that is not SOAP", "<html>ok</html>"],
  ["a SOAP Fault sent without an HTTP error status", soapEnvelope("<SOAP-ENV:Fault><SOAP-ENV:Code><SOAP-ENV:Value>SOAP-ENV:Receiver</SOAP-ENV:Value></SOAP-ENV:Code></SOAP-ENV:Fault>")],
] as const) {
  test(`ONVIF preset recall: ${label} to a recall that went out is reported as sent with the result unknown`, async () => {
    const h = harness("ok", undefined, { camera: onvifCamera, onvif: { goto: { ok: true, body } } });
    const output = await h.handlers.ptz_preset!(onvifParams);
    expect(outputText(output).split("\n")[0]).toBe("preset recall sent, but the camera's reply was not the expected acknowledgement: where the camera points is unknown");
    expect(h.calls).toEqual(["lookup", "metadata", "goto"]);
    expect(h.chain).toEqual([["ptz_preset", onvifParams, "allow", "recall sent, reply not recognised"]]);
    expect(h.signedReceipts()[0].outcome_evidence).toBe("unknown");
    const receipts = bundle(output);
    expect(receipts.find(r => r.kind === "dispatch")).toBeDefined();
    expect(receipts.find(r => r.kind === "outcome_observation").evidence.outcome.level).toBe("unknown");
  });
}

test("ONVIF preset recall: keeps reading while the camera reports moving and settles on two equal idle reads", async () => {
  const status = [ptzStatusReply("0.1", "MOVING"), ptzStatusReply("0.1", "MOVING"), ptzStatusReply("0.2", "MOVING"), ptzStatusReply("0.3"), ptzStatusReply("0.3")];
  const h = harness("ok", undefined, { camera: onvifCamera, onvif: { status } });
  const output = await h.handlers.ptz_preset!(onvifParams);
  expect(h.calls).toEqual(["lookup", "metadata", "goto", "status", "status", "status", "status", "status"]);
  expect(outputText(output).split("\n")[1]).toBe('settled position: "onvif-generic x=0.3 y=0.5 zoom=0 move=IDLE/IDLE"');
  expect(bundle(output).find(r => r.kind === "outcome_observation").evidence.outcome.level).toBe("device_acknowledged");
});

for (const [label, reply, line] of [
  ["never reports idle", ptzStatusReply("0.1", "MOVING"), 'settled position: "not settled: onvif-generic x=0.1 y=0.5 zoom=0 move=MOVING/IDLE"'],
  ["sends a status that cannot be read", { ok: true, body: "<html>busy</html>" }, 'settled position: "not settled: status unreadable"'],
  ["answers every status read with an error", { ok: false, body: "" }, 'settled position: "not settled: status unreadable"'],
] as const) {
  test(`ONVIF preset recall: a camera that ${label} is read eight times and never called settled`, async () => {
    const h = harness("ok", undefined, { camera: onvifCamera, onvif: { status: Array.from({ length: 8 }, () => reply) } });
    const output = await h.handlers.ptz_preset!(onvifParams);
    expect(h.calls).toEqual(["lookup", "metadata", "goto", ...Array.from({ length: 8 }, () => "status")]);
    expect(outputText(output).split("\n")[1]).toBe(line);
    expect(h.chain).toEqual([["ptz_preset", onvifParams, "allow", "preset recalled (onvif)"]]);
    expect(bundle(output).find(r => r.kind === "outcome_observation").evidence.outcome.level).toBe("unknown");
  });
}

const refusedBeforeRead: Array<[label: string, mode: string, options: HarnessOptions, reason: string]> = [
  ["a policy denial", "deny", {}, "agent has no grant"],
  ["a missing ptz grant", "ok", { policy: { [agent]: { tools: ["ptz_preset"], cameras: ["cam"] } } }, "agent has no ptz grant"],
  ["an exhausted actuation rate", "ok", { rateDenied: () => "actuation rate exhausted" }, "actuation rate exhausted"],
];
for (const [label, mode, options, reason] of refusedBeforeRead) {
  test(`ONVIF preset recall: ${label} is refused before the camera is read`, async () => {
    const h = harness(mode, undefined, { ...options, camera: onvifCamera });
    const output = await h.handlers.ptz_preset!(onvifParams);
    denial(h, output, "ptz_preset", onvifParams, reason);
    expect(h.calls).toEqual([]);
    expect(bundle(output).find(r => r.kind === "action_attempt").body.disposition).toBe("not_dispatched");
  });
}

test("tool gate wiring: ptz_move enforces maxStep before dispatch", async () => {
  const h = gateHarness();
  const params = { camera: "cam", pan: 31, tilt: 0, zoom: 0 };
  denial(h, await h.handlers.ptz_move!(params), "ptz_move", params, "step exceeds policy maxStep 30°");
  expect(h.calls).toEqual([]);
});

test("tool gate wiring: ptz_move enforces actuation rate before dispatch", async () => {
  const rates: string[] = [];
  const h = gateHarness({ rateDenied: key => { rates.push(key); return "actuation rate exhausted"; } });
  const params = { camera: "cam", pan: 1, tilt: 0, zoom: 0 };
  denial(h, await h.handlers.ptz_move!(params), "ptz_move", params, "actuation rate exhausted");
  expect(h.calls).toEqual([]);
  expect(rates).toEqual(["actuation"]);
});

test("tool gate wiring: ptz_move permits a step at maxStep", async () => {
  const h = gateHarness();
  const params = { camera: "cam", pan: 30, tilt: 0, zoom: 0 };
  expect(outputText(await h.handlers.ptz_move!(params))).toBe(`move sent to cam: pan=30° tilt=0° zoom=0 (vapix); request succeeded; ${MOVE_POSITIONS}`);
  expect(h.calls).toEqual([["ptzPosition", "ptz_move", "cam"], ["ptzMove", "ptz_move", "cam", 30, 0, 0], ["ptzPosition", "ptz_move", "cam"]]);
  expect(h.chain).toEqual([["ptz_move", params, "allow", `moved via vapix; ${MOVE_POSITIONS}`]]);
});

test("tool gate wiring: ptz_preset requires an agent ptz grant", async () => {
  const policy = freshPolicy();
  delete policy[agent]!.ptz;
  const h = harness("ok", undefined, { policy });
  const params = { camera: "cam", preset: "Home" };
  const output = await h.handlers.ptz_preset!(params);
  denial(h, output, "ptz_preset", params, "agent has no ptz grant");
  expect(h.calls).toEqual([]);
  expect(bundle(output).find(r => r.kind === "action_attempt").body.disposition).toBe("not_dispatched");
});

for (const [name, ptz] of [
  ["empty object", {}],
  ["string maxStep", { maxStep: "30deg" }],
  ["numeric grant", 1],
  ["null grant", null],
  ["missing grant", undefined],
  ["array grant", []],
  ["NaN maxStep", { maxStep: NaN }],
  ["infinite maxStep", { maxStep: Infinity }],
  ["negative infinite maxStep", { maxStep: -Infinity }],
] as const) {
  test(`preset ptz grant: denies ${name}`, async () => {
    const policy = freshPolicy();
    policy[agent]!.ptz = ptz as unknown as Policy[string]["ptz"];
    const h = harness("ok", undefined, { policy });
    const params = { camera: "cam", preset: "Home" };
    const output = await h.handlers.ptz_preset!(params);
    expect(h.chain, "malformed ptz grant produces exactly one deny receipt").toEqual([
      ["ptz_preset", params, "deny", "agent has no ptz grant"],
    ]);
    expect(outputText(output)).toContain("DENIED: agent has no ptz grant");
    expect(h.calls, "malformed ptz grant makes no camera calls").toEqual([]);
  });
}

test("preset ptz grant: finite numeric maxStep still recalls", async () => {
  const policy = freshPolicy();
  policy[agent]!.ptz = { maxStep: 30 };
  const h = harness("ok", undefined, { policy });
  const params = { camera: "cam", preset: "Home" };
  const output = await h.handlers.ptz_preset!(params);
  expect(outputText(output)).not.toContain("DENIED:");
  expect(h.chain).toEqual([["ptz_preset", params, "allow", "preset recalled (vapix)"]]);
  expect(h.calls).toEqual(["metadata", "recall", "readback", "readback"]);
});

for (const [name, ptz] of [
  ["negative maxStep", { maxStep: -1 }],
  ["zero maxStep", { maxStep: 0 }],
  ["string maxZoomStep", { maxStep: 30, maxZoomStep: "25x" }],
  ["null maxZoomStep", { maxStep: 30, maxZoomStep: null }],
  ["NaN maxZoomStep", { maxStep: 30, maxZoomStep: NaN }],
  ["infinite maxZoomStep", { maxStep: 30, maxZoomStep: Infinity }],
  ["negative infinite maxZoomStep", { maxStep: 30, maxZoomStep: -Infinity }],
] as const) {
  test(`preset ptz grant bounds: denies ${name}`, async () => {
    const policy = freshPolicy();
    policy[agent]!.ptz = ptz as unknown as Policy[string]["ptz"];
    const h = harness("ok", undefined, { policy });
    const params = { camera: "cam", preset: "Home" };
    const output = await h.handlers.ptz_preset!(params);
    expect(h.chain, "invalid ptz bounds produce exactly one deny receipt").toEqual([
      ["ptz_preset", params, "deny", "agent has no ptz grant"],
    ]);
    expect(outputText(output)).toContain("DENIED: agent has no ptz grant");
    expect(h.calls, "invalid ptz bounds make no camera calls").toEqual([]);
  });
}

for (const [name, ptz] of [
  ["omitted maxZoomStep", { maxStep: 30 }],
  ["finite maxZoomStep", { maxStep: 30, maxZoomStep: 25 }],
] as const) {
  test(`preset ptz grant bounds: recalls with ${name}`, async () => {
    const policy = freshPolicy();
    policy[agent]!.ptz = ptz;
    const h = harness("ok", undefined, { policy });
    const params = { camera: "cam", preset: "Home" };
    const output = await h.handlers.ptz_preset!(params);
    expect(outputText(output)).not.toContain("DENIED:");
    expect(h.chain).toEqual([["ptz_preset", params, "allow", "preset recalled (vapix)"]]);
    expect(h.calls).toEqual(["metadata", "recall", "readback", "readback"]);
  });
}

test("preset ptz grant bounds: zero maxStep still permits a zero-step move", async () => {
  const policy = freshPolicy();
  policy[agent]!.ptz = { maxStep: 0 };
  const h = gateHarness({ policy });
  const params = { camera: "cam", pan: 0, tilt: 0, zoom: 0 };
  expect(outputText(await h.handlers.ptz_move!(params))).toBe(`move sent to cam: pan=0° tilt=0° zoom=0 (vapix); request succeeded; ${MOVE_POSITIONS}`);
  expect(h.calls).toEqual([["ptzPosition", "ptz_move", "cam"], ["ptzMove", "ptz_move", "cam", 0, 0, 0], ["ptzPosition", "ptz_move", "cam"]]);
  expect(h.chain).toEqual([["ptz_move", params, "allow", `moved via vapix; ${MOVE_POSITIONS}`]]);
});

test("tool gate wiring: get_snapshot enforces snapshot rate before capture", async () => {
  const rates: string[] = [];
  const h = harness("ok", undefined, { rateDenied: key => { rates.push(key); return "snapshot rate exhausted"; } });
  const params = { camera: "cam" };
  const output = await h.handlers.get_snapshot!(params);
  denial(h, output, "get_snapshot", params, "snapshot rate exhausted");
  expect(h.calls).toEqual([]);
  expect(rates).toEqual(["snapshot"]);
  expect(bundle(output).find(r => r.kind === "action_attempt").body.disposition).toBe("not_dispatched");
});

for (const tool of ["ptz_preset", "get_snapshot"]) {
  test(`tool gate wiring: ${tool} permits a granted call`, async () => {
    const h = harness("ok");
    const output = await h.handlers[tool]!({ camera: "cam", preset: "Home" });
    expect(outputText(output)).not.toContain("DENIED:");
    expect(h.calls).toEqual(tool === "ptz_preset" ? ["metadata", "recall", "readback", "readback"] : ["metadata", "snapshot"]);
    expect(h.chain).toHaveLength(1);
    expect(h.chain[0]!.slice(0, 3)).toEqual([tool, tool === "ptz_preset" ? { camera: "cam", preset: "Home" } : { camera: "cam" }, "allow"]);
    expect(bundle(output).find(r => r.kind === "dispatch")).toBeDefined();
  });
}

for (const blocked of ["tool", "camera"]) {
  test(`tool gate wiring: clock_check denies a disallowed ${blocked}`, async () => {
    const policy = freshPolicy();
    if (blocked === "tool") policy[agent]!.tools = [];
    else policy[agent]!.cameras = [];
    const h = gateHarness({ policy });
    const params = { camera: "cam" };
    const reason = `${blocked} '${blocked === "tool" ? "clock_check" : "cam"}' not allowlisted for agent '${agent}'`;
    denial(h, await h.handlers.clock_check!(params), "clock_check", params, reason);
    expect(h.calls).toEqual([]);
  });
}

test("tool gate wiring: clock_check permits a granted camera", async () => {
  const h = gateHarness();
  const output = await h.handlers.clock_check!({ camera: "cam" });
  expect(outputText(output)).toContain("cam clock: observed +0 s");
  expect(h.calls).toEqual([["clockCheck", "clock_check", "cam"]]);
  expect(h.chain).toHaveLength(1);
  expect(h.chain[0]!.slice(0, 3)).toEqual(["clock_check", { camera: "cam" }, "allow"]);
});

test("tool gate wiring: list_cameras denies a disallowed tool", async () => {
  const policy = freshPolicy();
  policy[agent]!.tools = [];
  const h = gateHarness({ policy });
  denial(h, await h.handlers.list_cameras!({}), "list_cameras", {}, `tool 'list_cameras' not allowlisted for agent '${agent}'`);
  expect(h.calls).toEqual([]);
});

test("tool gate wiring: list_cameras returns only granted cameras", async () => {
  const h = gateHarness();
  expect(outputText(await h.handlers.list_cameras!({}))).toBe("id=cam | test device");
  expect(h.calls).toEqual([["deviceInfo", "list_cameras", "cam"]]);
  expect(h.chain).toEqual([["list_cameras", {}, "allow", "returned 1 cameras"]]);
});

test("tool gate wiring: list_cameras succeeds with an empty camera grant", async () => {
  const policy = freshPolicy();
  policy[agent]!.cameras = [];
  const h = gateHarness({ policy });
  expect(outputText(await h.handlers.list_cameras!({}))).toBe("");
  expect(h.calls).toEqual([]);
  expect(h.chain).toEqual([["list_cameras", {}, "allow", "returned 0 cameras"]]);
});

for (const caller of [agent, "other-agent"]) {
  test(`tool gate wiring: get_receipts isolates ${caller} in an interleaved chain`, async () => {
    const policy = freshPolicy();
    policy["other-agent"] = structuredClone(policy[agent]!);
    const h = gateHarness({ policy }, caller);
    const lines = [agent, "other-agent", agent, "other-agent", agent, "other-agent"].map((id, i) =>
      JSON.stringify({ seq: i + 1, principal: { id }, tool: "clock_check", decision: "allow", detail: `receipt ${i + 1}` }));
    fs.writeFileSync(h.log, lines.join("\n") + "\n");
    const output = await h.handlers.get_receipts!({ n: 2 });
    // Explicit expected positions pin filtering BEFORE truncation, for both callers.
    expect(outputText(output)).toBe(caller === agent ? [lines[2], lines[4]].join("\n") : [lines[3], lines[5]].join("\n"));
    expect(h.chain).toEqual([["get_receipts", { n: 2 }, "allow", "returned 2"]]);
    expect(h.calls).toEqual([]);
  });
}

test("handler receipt wiring: ptz_preset refuses an exhausted actuation rate", async () => {
  const rates: string[] = [];
  const reason = "actuation rate exhausted";
  const h = harness("ok", undefined, { rateDenied: key => { rates.push(key); return reason; } });
  const params = { camera: "cam", preset: "Home" };
  const output = await h.handlers.ptz_preset!(params);
  expect(outputText(output).split("\n")[0], "preset rate refusal returns DENIED with its reason").toBe(`DENIED: ${reason}`);
  expect(h.chain).toEqual([["ptz_preset", params, "deny", reason]]);
  expect(rates).toEqual(["actuation"]);
  expect(h.calls).toEqual([]);
  expect(bundle(output).find(r => r.kind === "action_attempt").body.disposition).toBe("not_dispatched");
});

for (const [mode, detail, evidence] of [
  ["transport-failure", "transport error", "unknown"],
  ["ok", "preset recalled (vapix)", "device_acknowledged"],
] as const) {
  test(`handler receipt wiring: ptz_preset ${mode} records ${evidence} evidence`, async () => {
    const h = harness(mode);
    const params = { camera: "cam", preset: "Home" };
    await h.handlers.ptz_preset!(params);
    const receipts = h.signedReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ action: { tool: "ptz_preset", params }, decision: "allow", detail });
    expect(receipts[0].outcome_evidence, "preset receipt evidence matches transport result").toBe(evidence);
  });
}

for (const [mode, detail, calls] of [
  ["journal-refusal", "capture not dispatched", ["metadata"]],
  ["snapshot-failure", "capture FAILED", ["metadata", "snapshot"]],
] as const) {
  test(`handler receipt wiring: get_snapshot ${mode} records ${detail}`, async () => {
    const h = harness(mode === "journal-refusal" ? "ok" : mode);
    if (mode === "journal-refusal") failJournal("attempt_envelope");
    await h.handlers.get_snapshot!({ camera: "cam" });
    const receipts = h.signedReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].detail, "snapshot receipt detail distinguishes refusal from capture failure").toBe(detail);
    expect(receipts[0]).toMatchObject({
      action: { tool: "get_snapshot", params: { camera: "cam" } }, decision: "allow", result_sha256: null,
    });
    if (mode === "journal-refusal") expect(receipts.some(r => r.detail === "capture FAILED")).toBe(false);
    expect(h.calls).toEqual([...calls]);
  });
}

for (const [mode, tool, status] of [
  ["readback-failure", "ptz_preset", 200], ["transport-failure", "ptz_preset", 0], ["snapshot-failure", "get_snapshot", 0],
] as const) {
  test(`actual ${tool} handler: ${mode} emits conformant unknown outcome`, async () => {
    const h = harness(mode);
    const output = await h.handlers[tool]!({ camera: "cam", preset: "Home" });
    const rs = bundle(output);
    expect(h.calls[0]).toBe("metadata");
    expect(rs.find(r => r.kind === "dispatch").body.target_status).toBe(status);
    expect(rs.find(r => r.kind === "outcome_observation")).toMatchObject({ body: { state: "unknown" }, evidence: { outcome: { level: "unknown" } } });
    expect(h.chain.some(r => r[0] === tool)).toBe(true);
  });
}
for (const mode of ["throws", "overrun", "backwards"]) {
  test(`actual handler ${mode}: loud failure and JSONL aar_emit, no bundle`, async () => {
    const h = harness(mode);
    const output = await h.handlers.ptz_preset!({ camera: "cam", preset: "Home" });
    const text = JSON.stringify(output);
    expect(text).toContain("aar-emit FAILED:");
    if (mode === "throws") expect(text).toContain("aar-emit FAILED: dispatch outcome ambiguous");
    expect(text).not.toContain("stand-in-camera-password");
    expect(h.chain.some(r => r[0] === "aar_emit" && r[3].includes("wire emission FAILED:"))).toBe(true);
    expect(fs.readdirSync(join(root, "receipts", "aar")).some(name => fs.existsSync(join(root, "receipts", "aar", name, "bundle.cbor")))).toBe(false);
  });
}

test("actual denial handlers never query metadata or send, and both verify", async () => {
  const h = harness("deny");
  for (const tool of ["get_snapshot", "ptz_preset"]) {
    const output = await h.handlers[tool]!({ camera: "cam", preset: "Home" });
    expect(bundle(output).find(r => r.kind === "action_attempt").body.disposition).toBe("not_dispatched");
  }
  expect(h.calls).toEqual([]);
});

test("actual handler on journal append failure does metadata only and writes refusal", async () => {
  const h = harness("ok");
  failJournal("attempt_envelope");
  const output = await h.handlers.get_snapshot!({ camera: "cam" });
  expect(h.calls).toEqual(["metadata"]);
  expect(bundle(output).find(r => r.kind === "action_attempt").body).toMatchObject({ disposition: "not_dispatched", refusal_reason: "journal/unavailable" });
});

test("actual preset handler on journal failure never recalls or records transport error", async () => {
  const h = harness("ok");
  failJournal("attempt_envelope");
  const output = await h.handlers.ptz_preset!({ camera: "cam", preset: "Home" });
  expect(h.calls).toEqual(["metadata"]);
  expect(JSON.stringify(h.chain)).not.toContain("transport error");
  expect(JSON.stringify(output)).toContain("preset not dispatched");
  expect(bundle(output).find(r => r.kind === "action_attempt").body).toMatchObject({ disposition: "not_dispatched", refusal_reason: "journal/unavailable" });
});

test("actual preset handler late journal refusal fails loudly with JSONL aar_emit and no send", async () => {
  const h = harness("ok");
  failJournal("attempt_envelope", true);
  const output = await h.handlers.ptz_preset!({ camera: "cam", preset: "Home" });
  expect(h.calls).toEqual(["metadata"]);
  expect(JSON.stringify(output)).toContain("aar-emit FAILED: invalid real-clock timeline: journal refusal decided after T0");
  expect(JSON.stringify(output)).toContain("preset not dispatched");
  expect(h.chain.some(r => r[0] === "aar_emit" && r[3].includes("journal refusal decided after T0"))).toBe(true);
  expect(JSON.stringify(h.chain)).not.toContain("transport error");
  expect(fs.readdirSync(join(root, "receipts", "aar")).some(name => fs.existsSync(join(root, "receipts", "aar", name, "bundle.cbor")))).toBe(false);
});

test("actual preset handler uses T0 for readback budget after waiting to emit", async () => {
  const h = harness("ok");
  const emit = AarWireProducer.prototype.emit;
  spies.push(spyOn(AarWireProducer.prototype, "emit").mockImplementation(function (this: AarWireProducer, input) {
    now += 61_000;
    return emit.call(this, input);
  }));
  const output = await h.handlers.ptz_preset!({ camera: "cam", preset: "Home" });
  expect(h.calls).toEqual(["metadata", "recall", "readback", "readback"]);
  expect(bundle(output).find(r => r.kind === "outcome_observation").evidence.outcome.level).toBe("device_acknowledged");
});

test("stand-in camera password stays out of journal, all bundle files, metadata and tool output", async () => {
  const password = 'stand-in-camera-password\\"quote';
  const request = curlRequest({ base: "https://camera.invalid", user: "test" }, password, "/axis-cgi/com/ptz.cgi");
  expect(request.args.join(" ")).not.toContain(password);
  expect(request.stdin).toContain("stand-in-camera-password"); // Only credential-bearing channel; never spawned.
  const h = harness("ok", password);
  for (const tool of ["get_snapshot", "ptz_preset"]) {
    const output = await h.handlers[tool]!({ camera: "cam", preset: "Home" });
    bundle(output);
    expect(JSON.stringify(output)).not.toContain("stand-in-camera-password");
  }
  const walk = (dir: string): string[] => fs.readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return fs.statSync(path).isDirectory() ? walk(path) : [path];
  });
  for (const path of walk(join(root, "receipts"))) {
    expect(fs.readFileSync(path).includes(Buffer.from("stand-in-camera-password"))).toBe(false);
  }
  expect(JSON.stringify(h.chain)).not.toContain("stand-in-camera-password");
});

function failJournal(event: string, late = false) {
  const append = fs.appendFileSync;
  spies.push(spyOn(fs, "appendFileSync").mockImplementation((...args: Parameters<typeof append>) => {
    if (String(args[1]).includes(`"event":"${event}"`)) {
      if (late) now += 1000;
      throw Error("journal unavailable");
    }
    return append(...args);
  }));
}

function producerTree(path = join(root, "receipts", "aar")): unknown {
  if (!fs.statSync(path).isDirectory()) return fs.readFileSync(path).toString("hex");
  return Object.fromEntries(fs.readdirSync(path).sort().map(name => [name, producerTree(join(path, name))]));
}
function journalRecords(): any[] {
  const path = join(root, "receipts", "aar", "journal.jsonl");
  return fs.existsSync(path) ? fs.readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}
function assertSigned(h: ReturnType<typeof harness>, id: string | null) {
  expect(h.lines().length).toBeGreaterThan(0);
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: h.lines().length, bad: [] });
  for (const r of h.signedReceipts()) expect(r.invocation_id).toBe(id);
}

for (const tool of ["get_snapshot", "ptz_preset"]) {
  for (const mode of ["ok", "deny", "journal-unavailable"]) {
    test(`W2b invocation binding: ${tool} ${mode} binds signed chain, bundle and journal`, async () => {
      const h = harness(mode);
      // Fail the marker after the envelope was written, so the refusal path
      // exercises both a written attempt and refusal_persisted with this ID.
      if (mode === "journal-unavailable") failJournal("attempt_committed");
      await runWithInvocation(async () => {
        const id = currentInvocationId()!;
        const output = await h.rawHandlers[tool]!({ camera: "cam", preset: "Home" });
        const rs = bundle(output); // Decodes bundle.cbor and verifies with pyref.
        expect(outputText(output).match(/aar-bundle: (.+)/)![1]!.endsWith(id.slice(0, 8))).toBe(true);
        for (const r of rs) expect(toHex(r.freshness.invocation_id)).toBe(id);
        const attempt = rs.find(r => r.kind === "action_attempt");
        expect(toHex(attempt.body.command.idempotency_key)).toBe(id);
        const dispatch = rs.find(r => r.kind === "dispatch");
        if (mode === "ok") {
          expect(toHex(dispatch.body.adapter_invocation_id)).toBe(id);
          expect(journalRecords().map(r => r.event)).toEqual(["attempt_envelope", "attempt_committed", "dispatch_completed"]);
        } else {
          expect(dispatch).toBeUndefined();
          expect(attempt.body.disposition).toBe("not_dispatched");
          expect(h.calls).toEqual(mode === "deny" ? [] : ["metadata"]);
          if (mode === "deny") expect(fs.existsSync(join(root, "receipts", "aar", "journal.jsonl"))).toBe(false);
          else expect(journalRecords().map(r => r.event)).toEqual(["attempt_envelope", "refusal_persisted"]);
        }
        for (const record of journalRecords()) expect(record.invocation_id).toBe(id);
        assertSigned(h, id);
      });
    });
  }
}

for (const mode of ["ok", "throws", "throws-pending", "completion-failure"]) {
  test(`W2b invocation binding: actual emitAar rejects a second claim after ${mode} without producer changes`, async () => {
    const h = harness("ok");
    if (mode === "completion-failure") failJournal("dispatch_completed");
    // If the ambiguous marker itself cannot be written, recovery must retain
    // the original pending attempt; a successful ambiguity marker closes it.
    if (mode === "throws-pending") failJournal("dispatch_ambiguous");
    await runWithInvocation(async () => {
      const id = currentInvocationId()!;
      let sends = 0;
      const send = async () => {
        h.assertCommitted();
        sends++;
        expect(journalRecords().at(-1)).toMatchObject({ event: "attempt_committed", invocation_id: id });
        if (mode.startsWith("throws")) throw Error("transport failed");
        return { dispatch: { status: 200, responseBody: Buffer.from("ok"), observation: Buffer.from("position"),
          outcomeLevel: "device_acknowledged", outcomeState: "unknown" }, dispatchedAt: now / 1000, outcomeObservedAt: now / 1000 };
      };
      const emit = () => h.emitAar("ptz_preset", "cam", "camera.ptz.preset", { preset: "Home" }, now / 1000, { send });
      const first = await emit();
      expect(first).toContain(mode === "ok" ? "aar-bundle:" : "aar-emit FAILED:");
      if (mode === "ok") bundle({ content: [{ type: "text", text: first }] });
      const before = producerTree();
      const receiptCount = h.signedReceipts().length;
      const second = await emit();
      expect(second).toBe("\naar-emit FAILED: invocation already claimed for AAR emission");
      expect(h.calls).toEqual(["metadata"]);
      expect(sends).toBe(1);
      expect(producerTree()).toEqual(before);
      expect(h.signedReceipts()).toHaveLength(receiptCount + 1);
      expect(h.signedReceipts().at(-1)).toMatchObject({ action: { tool: "aar_emit" }, decision: "allow",
        detail: "wire emission FAILED: invocation already claimed for AAR emission" });
      assertSigned(h, id);
      for (const record of journalRecords()) expect(record.invocation_id).toBe(id);
      const warning = spyOn(console, "error").mockImplementation(() => {});
      spies.push(warning);
      checkAarJournal(join(root, "receipts", "aar", "journal.jsonl"));
      if (mode === "throws-pending" || mode === "completion-failure") {
        expect(warning.mock.calls.flat().join(" ")).toContain(`invocation ${id} has no completion`);
      } else expect(warning).not.toHaveBeenCalled();
    });
  });
}

test("W2b invocation binding: actual emitAar outside a run signs a null-ID failure without metadata or producer changes", async () => {
  const h = harness("ok");
  const before = producerTree();
  expect(currentInvocationId()).toBeUndefined();
  const output = await h.emitAar("get_snapshot", "cam", "camera.stream.view", {}, now / 1000, {
    send: async () => { throw Error("unexpected send"); },
  });
  expect(output).toBe("\naar-emit FAILED: no invocation context");
  expect(h.calls).toEqual([]);
  expect(producerTree()).toEqual(before);
  expect(h.signedReceipts()).toHaveLength(1);
  expect(h.signedReceipts()[0]).toMatchObject({ action: { tool: "aar_emit" }, decision: "allow", detail: "wire emission FAILED: no invocation context" });
  assertSigned(h, null);
});

test("camera request encoding: ptz_preset percent-encodes the preset name in the recall request", async () => {
  const h = harness("ok");
  const preset = "Dock & Gate=1 #2 50%+é?/x";
  const result = await h.handlers.ptz_preset!({ camera: "cam", preset });
  expect(h.paths).toEqual([
    "/axis-cgi/com/ptz.cgi?gotoserverpresetname=Dock%20%26%20Gate%3D1%20%232%2050%25%2B%C3%A9%3F%2Fx",
    "/axis-cgi/com/ptz.cgi?query=position",
    "/axis-cgi/com/ptz.cgi?query=position",
  ]);
  expect(h.chain).toEqual([["ptz_preset", { camera: "cam", preset }, "allow", "preset recalled (vapix)"]]);
  expect(outputText(result)).not.toContain("DENIED:");
});

test("get_snapshot: a reply without both JPEG markers returns no image and is signed unknown", async () => {
  const frame = fs.readFileSync(join(repo, "fixtures", "scene", "synthetic-8x8.jpg"));
  const write = fs.writeFileSync;
  let bytes: Buffer;
  spies.push(spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof write>) => {
    if (typeof args[0] === "string" && basename(args[0]).startsWith("snap-cam-")) args[1] = bytes;
    write(...args);
  }));
  const h = harness("ok");
  const rows = [];
  for (const [label, data] of [
    ["six-byte fragment", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
    ["start marker, no end marker", frame.subarray(0, -2)],
    ["end marker, no start marker", frame.subarray(2)],
    ["byte after the end marker", Buffer.concat([frame, Buffer.from([0x00])])],
    ["whole frame", frame],
    ["two markers only", Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
    ["wrong first byte", Buffer.from([0x00, 0xd8, 0xff, 0xd9])],
    ["wrong penultimate byte", Buffer.from([0xff, 0xd8, 0x00, 0xd9])],
    ["wrong last byte", Buffer.from([0xff, 0xd8, 0xff, 0x00])],
  ] as const) {
    bytes = data;
    const reply = await h.handlers.get_snapshot!({ camera: "cam" });
    const text = outputText(reply);
    const receipt = h.signedReceipts().at(-1);
    const file = receipt.detail.match(/^saved (.+)$/)?.[1];
    const saved = !!file && fs.existsSync(file) && fs.readFileSync(file).equals(bytes)
      && receipt.result_sha256 === createHash("sha256").update(bytes).digest("hex");
    const dir = text.match(/^aar-bundle: (.+)$/m)![1]!;
    const wire = decodeCbor(fs.readFileSync(join(dir, "bundle.cbor"))) as any;
    const records = wire.artifacts.receipts.map(([record]: [Uint8Array]) => decodeCbor(record));
    const outcome = records.find((r: any) => r.kind === "outcome_observation");
    rows.push([label, reply.content.map((c: any) => c.type), text.includes("invalid JPEG"), saved,
      receipt.outcome_evidence, outcome.body.state, outcome.evidence.outcome.level]);
  }
  expect(rows).toEqual([
    ["six-byte fragment", ["text"], true, true, "unknown", "unknown", "unknown"],
    ["start marker, no end marker", ["text"], true, true, "unknown", "unknown", "unknown"],
    ["end marker, no start marker", ["text"], true, true, "unknown", "unknown", "unknown"],
    ["byte after the end marker", ["text"], true, true, "unknown", "unknown", "unknown"],
    ["whole frame", ["image", "text"], false, true, "device_acknowledged", "consistent", "device_acknowledged"],
    ["two markers only", ["image", "text"], false, true, "device_acknowledged", "consistent", "device_acknowledged"],
    ["wrong first byte", ["text"], true, true, "unknown", "unknown", "unknown"],
    ["wrong penultimate byte", ["text"], true, true, "unknown", "unknown", "unknown"],
    ["wrong last byte", ["text"], true, true, "unknown", "unknown", "unknown"],
  ]);
}, 30000);
