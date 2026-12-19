import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createSessionRouter, type TokenRecord } from "./gateway-listen";
import { currentClientCall, currentInvocationId, runWithInvocation, setInvocationRecorder, withInvocations, type InvocationRecord } from "./invocation";
import { cameraEntrySha256, appendLocked, outcomeEvidence, verifyChain } from "./receipt-chain";

// Execute the real writer without index.ts startup, credentials, keys or MCP.
const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
const writer = source.slice(source.indexOf("const NODE_KIND:"), source.indexOf("function allowed("));
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(writer);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function harness() {
  const root = mkdtempSync(join(tmpdir(), "invocation-receipt-"));
  roots.push(root);
  const log = join(root, "chain.jsonl");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const dependencies = {
    POLICY_SHA256: "stand-in-policy-sha256", cameraEntrySha256,
    appendLocked, currentClientCall, currentInvocationId, outcomeEvidence, createHash, edSign,
    cameras: {}, policy: {},
    LOG: log, PRIV: privateKey, AGENT: "test-agent",
    signer: { sign: (_kind: string, body: unknown) => edSign(null, Buffer.from(createHash("sha256").update(JSON.stringify(body)).digest("hex")), privateKey).toString("base64") },
  };
  const receipt = new Function(...Object.keys(dependencies), code + "\nreturn receipt;")(...Object.values(dependencies));
  const lines = () => readFileSync(log, "utf8").trim().split("\n");
  return { receipt, lines, log, privateKey, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

test("actual receipt writer signs null outside a run and the shared ID within each run", async () => {
  const h = harness();
  expect(currentInvocationId()).toBeUndefined();
  h.receipt("list_cameras", {}, "allow", "outside before");
  const ids: string[] = [];
  for (let run = 0; run < 2; run++) {
    await runWithInvocation(async () => {
      const id = currentInvocationId()!;
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      ids.push(id);
      for (const [tool, decision] of [["commission_apply", "allow"], ["get_snapshot", "deny"], ["aar_emit", "allow"]]) {
        await Promise.resolve();
        h.receipt(tool, {}, decision, "test receipt");
        expect(JSON.parse(h.lines().at(-1)!).invocation_id).toBe(currentInvocationId());
        expect(currentInvocationId()).toBe(id);
      }
    });
  }
  expect(currentInvocationId()).toBeUndefined();
  h.receipt("list_cameras", {}, "allow", "outside after");
  expect(ids[0]).not.toBe(ids[1]);
  expect(h.lines().map(line => JSON.parse(line).invocation_id)).toEqual([
    null, ids[0], ids[0], ids[0], ids[1], ids[1], ids[1], null,
  ]);
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 8, bad: [] });
});

test("new receipts append to a valid legacy chain without rewriting its bytes", () => {
  const h = harness();
  const body = { seq: 1, ts: "2026-10-20T00:00:00.000Z", action: { tool: "list_cameras", params: {} }, decision: "allow", prev: "genesis" };
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const sig = edSign(null, Buffer.from(hash), h.privateKey).toString("base64");
  const legacy = JSON.stringify({ ...body, hash, sig }) + "\n";
  writeFileSync(h.log, legacy);
  runWithInvocation(() => h.receipt("commission_apply", {}, "allow", "new receipt"));
  h.receipt("list_cameras", {}, "allow", "outside");
  expect(readFileSync(h.log, "utf8").startsWith(legacy)).toBe(true);
  expect(JSON.parse(h.lines()[0]!)).not.toHaveProperty("invocation_id");
  expect(JSON.parse(h.lines()[1]!).invocation_id).toMatch(/^[0-9a-f]{32}$/);
  expect(JSON.parse(h.lines()[2]!).invocation_id).toBeNull();
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 3, bad: [] });
});

test.each(["edit", "remove"])("%s invocation_id breaks the body hash and cannot be repaired without signing", change => {
  const h = harness();
  runWithInvocation(() => h.receipt("commission_apply", {}, "allow", "new receipt"));
  expect(verifyChain(h.lines(), h.publicKey).bad).toEqual([]);
  const receipt = JSON.parse(h.lines()[0]!);
  if (change === "remove") delete receipt.invocation_id;
  else receipt.invocation_id = receipt.invocation_id === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32);
  expect(verifyChain([JSON.stringify(receipt)], h.publicKey).bad).toEqual([{ seq: 1, reason: "hash mismatch" }]);
  const { hash, sig, ...body } = receipt;
  receipt.hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  expect(verifyChain([JSON.stringify(receipt)], h.publicKey).bad).toEqual([{ seq: 1, reason: "invalid signature" }]);
});

const SOURCE = "claudecode/toolUseId, client-supplied, not verified";

test("createSessionRouter hands the client's call id to the receipt writer; absent or malformed ids sign null", async () => {
  const h = harness();
  const server = new McpServer({ name: "t", version: "0" });
  withInvocations(server);
  server.tool("echo", "echo", { text: z.string() }, async ({ text }) => {
    h.receipt("echo", { text }, "allow", "test receipt");
    return { content: [{ type: "text", text }] };
  });
  const token: TokenRecord = { agent: "claude-main", sha256: createHash("sha256").update("s").digest("hex"), expires: "2099-01-01T00:00:00Z" };
  const handle = createSessionRouter(server, { token, now: () => 0, log: () => {}, schedule: () => {} });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer s" };
  const init = await handle(new Request("http://g/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) }));
  const sid = init.headers.get("mcp-session-id")!;
  await init.text();
  const metas = [{ "claudecode/toolUseId": "toolu_test_1" }, undefined, { "claudecode/toolUseId": { id: "toolu_test_3" } }, { "claudecode/toolUseId": "a".repeat(200) }];
  for (const [index, _meta] of metas.entries()) {
    const call = await handle(new Request("http://g/mcp", { method: "POST", headers: { ...headers, "mcp-session-id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name: "echo", arguments: { text: `served ${index}` }, _meta } }) }));
    expect(await call.text()).toContain(`"text":"served ${index}"`);
  }
  expect(h.lines().map(line => JSON.parse(line).client_call)).toEqual([{ id: "toolu_test_1", source: SOURCE }, null, null, null]);
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 4, bad: [] });
});

test("receipts with client_call append to a chain whose first lines lack it without rewriting their bytes", () => {
  const h = harness();
  let legacy = "", prev = "genesis";
  for (const extra of [{}, { invocation_id: "0".repeat(32) }]) {
    const body = { seq: prev === "genesis" ? 1 : 2, ts: "2026-10-20T00:00:00.000Z", ...extra, action: { tool: "list_cameras", params: {} }, decision: "allow", prev };
    prev = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    legacy += JSON.stringify({ ...body, hash: prev, sig: edSign(null, Buffer.from(prev), h.privateKey).toString("base64") }) + "\n";
  }
  writeFileSync(h.log, legacy);
  runWithInvocation(() => h.receipt("commission_apply", {}, "allow", "new receipt"), "toolu_test_1");
  runWithInvocation(() => h.receipt("list_cameras", {}, "allow", "no client id"));
  expect(readFileSync(h.log, "utf8").startsWith(legacy)).toBe(true);
  const receipts = h.lines().map(line => JSON.parse(line));
  expect(receipts[0]).not.toHaveProperty("client_call");
  expect(receipts[1]).not.toHaveProperty("client_call");
  expect(receipts[2].client_call).toEqual({ id: "toolu_test_1", source: SOURCE });
  expect(receipts[3].client_call).toBeNull();
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 4, bad: [] });
});

test.each(["edit", "remove"])("%s client_call breaks the body hash and cannot be repaired without signing", change => {
  const h = harness();
  runWithInvocation(() => h.receipt("commission_apply", {}, "allow", "new receipt"), "toolu_test_1");
  expect(verifyChain(h.lines(), h.publicKey).bad).toEqual([]);
  const receipt = JSON.parse(h.lines()[0]!);
  if (change === "remove") delete receipt.client_call;
  else receipt.client_call.id = "toolu_test_2";
  expect(verifyChain([JSON.stringify(receipt)], h.publicKey).bad).toEqual([{ seq: 1, reason: "hash mismatch" }]);
  const { hash, sig, ...body } = receipt;
  receipt.hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  expect(verifyChain([JSON.stringify(receipt)], h.publicKey).bad).toEqual([{ seq: 1, reason: "invalid signature" }]);
});

// A real McpServer behind withInvocations, called by a real SDK client in memory.
const sessions: Array<() => Promise<void>> = [];
afterEach(async () => {
  setInvocationRecorder(undefined);
  for (const close of sessions.splice(0)) await close();
});
async function connect(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "t", version: "0" });
  withInvocations(server);
  register(server);
  const client = new Client({ name: "t", version: "0" });
  sessions.push(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return (name: string, toolUseId: string, args?: Record<string, unknown>) =>
    client.callTool({ name, arguments: args, _meta: { "claudecode/toolUseId": toolUseId } });
}

test("a tool registered without an input schema still sees the client's call id", async () => {
  let seen: unknown, argCount = 0;
  const call = await connect(server => server.tool("bare", async (...args: unknown[]) => {
    argCount = args.length;
    seen = currentClientCall();
    return { content: [] };
  }));
  expect((await call("bare", "toolu_schemaless_1")).isError).not.toBe(true);
  expect(argCount).toBe(1); // the SDK passed only its request extra
  expect(seen).toEqual({ id: "toolu_schemaless_1", source: SOURCE });
});

test("overlapping invocations each sign their own client call id", async () => {
  const h = harness();
  let started = 0, release!: () => void;
  const bothStarted = new Promise<void>(resolve => { release = resolve; });
  const call = await connect(server => server.tool("echo", "echo", { label: z.string() }, async ({ label }) => {
    if (++started === 2) release();
    await bothStarted;
    h.receipt("echo", { label }, "allow", "test receipt");
    return { content: [{ type: "text", text: label }] };
  }));
  await Promise.all(["one", "two"].map(label => call("echo", `toolu_${label}`, { label })));
  const receipts = h.lines().map(line => JSON.parse(line));
  expect(receipts.map(r => [r.action.params.label, r.client_call]).sort()).toEqual([
    ["one", { id: "toolu_one", source: SOURCE }], ["two", { id: "toolu_two", source: SOURCE }],
  ]);
  expect(receipts[0].invocation_id).not.toBe(receipts[1].invocation_id);
  expect(verifyChain(h.lines(), h.publicKey)).toEqual({ count: 2, bad: [] });
});

test("a client call id shaped like the server's invocation id never replaces it", async () => {
  const h = harness();
  const clientId = "0123456789abcdef0123456789abcdef";
  const records: InvocationRecord[] = [];
  setInvocationRecorder(entry => { records.push(entry); });
  const call = await connect(server => server.tool("echo", "echo", { label: z.string() }, async ({ label }) => {
    h.receipt("echo", { label }, "allow", "test receipt");
    return { content: [{ type: "text", text: label }] };
  }));
  expect((await call("echo", clientId, { label: "x" })).isError).not.toBe(true);
  const receipt = JSON.parse(h.lines()[0]!);
  expect(receipt.client_call).toEqual({ id: clientId, source: SOURCE });
  expect(receipt.invocation_id).toMatch(/^[0-9a-f]{32}$/);
  expect(receipt.invocation_id).not.toBe(clientId);
  expect(records.map(entry => entry.invocation_id)).toEqual([receipt.invocation_id]);
});

test("revocation window: camera requests, vault calls, receipt and exit after a token expiry that lands during the first camera request", async () => {
  const { copyFileSync, cpSync, mkdirSync, readdirSync, symlinkSync } = await import("node:fs");
  const T0 = Date.parse("2026-12-18T12:00:00.000Z");
  const expiry = T0 + 500;
  const password = "rev1-camera-password";
  const token = "rev1-bearer-token";
  const passwordForms = [password, Buffer.from(password).toString("base64"), Buffer.from("standin:" + password).toString("base64")];

  // Times are relative to expiry. Only synchronous camera requests advance the clock.
  const param = "/axis-cgi/param.cgi?action=list&group=Brand.ProdShortName,Properties.PTZ.PTZ";
  const position = "/axis-cgi/com/ptz.cgi?query=position";
  const end = (t: number) => [
    ["vault /sign", t], ["reply result", t], ["expiry log", t], ["close completed", t], ["exit 0", t],
  ];
  const scenarios = [
    {
      ids: ["lobby"], ptz: false, call: { name: "list_cameras", arguments: {} }, texts: ["id=lobby |"],
      expected: {
        events: [["call sent", -500], ["camera lobby " + param, -500], ["timer due", 500], ...end(500)],
        receipts: [["list_cameras allow returned 1 cameras", 500, "stand-in signature", 1]],
        passwordSeen: false,
      },
    },
    {
      ids: ["dome"], ptz: true,
      call: { name: "ptz_move", arguments: { camera: "dome", pan: 10, tilt: -5, zoom: 0 } },
      texts: ["move sent to dome"],
      expected: {
        events: [
          ["call sent", -500], ["camera dome " + position, -500], ["timer due", 500],
          ["camera dome /axis-cgi/com/ptz.cgi?rpan=10&rtilt=-5&rzoom=0", 500],
          ["camera dome " + position, 1500], ...end(2500),
        ],
        receipts: [["ptz_move allow moved via vapix", 2500, "stand-in signature", 1]],
        passwordSeen: false,
      },
    },
    {
      ids: ["lobby", "gate", "hall"], ptz: false, call: { name: "list_cameras", arguments: {} },
      texts: ["id=lobby |", "id=gate |", "id=hall |"],
      expected: {
        events: [
          ["call sent", -500], ["camera lobby " + param, -500], ["timer due", 500],
          ["camera gate " + param, 500], ["camera hall " + param, 1500], ...end(2500),
        ],
        receipts: [["list_cameras allow returned 3 cameras", 2500, "stand-in signature", 1]],
        passwordSeen: false,
      },
    },
  ];

  // Isolate the gateway's globals and startup state in one child per call.
  const runner = String.raw`
import { existsSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  JSONRPCMessageSchema, JSONRPCResultResponseSchema, InitializeResultSchema, CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";

const { ROOT, PEM: pem, PASSWORD: password } = process.env;
const { T0, expiry, token, passwordForms, call, texts } = JSON.parse(process.env.INPUT);
let clock = T0, initialized = false, passwordSeen = false;
const events = [];
const record = label => events.push([label, clock - expiry]);
function checkPassword(text) {
  if (passwordForms.some(form => text.includes(form))) passwordSeen = true;
}

globalThis.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : [clock])); }
  static now() { return clock; }
};
const realTimeout = globalThis.setTimeout, realClear = globalThis.clearTimeout;
const held = new Set();
globalThis.setTimeout = (fn, ms, ...args) => {
  if (clock + ms !== expiry) return realTimeout(fn, ms, ...args);
  const timer = {
    cancelled: false, handed: false, referenced: true,
    unref() { this.referenced = false; return this; },
    hasRef() { return this.referenced; },
    fire() { if (!this.cancelled) fn(...args); },
  };
  held.add(timer);
  return timer;
};
globalThis.clearTimeout = timer => {
  if (held.has(timer)) timer.cancelled = true;
  else realClear(timer);
};

const success = body => ({ exitCode: 0, stdout: Buffer.from(body), stderr: Buffer.alloc(0) });
Bun.spawnSync = argv => {
  const command = JSON.stringify(argv);
  checkPassword(command);
  if (command === '["sysctl","-n","kern.boottime"]') return success("standin-boot\n");
  if (argv[0] !== "curl") throw new Error("unexpected command " + argv[0]);
  const url = new URL(argv.at(-1));
  const path = url.pathname + url.search;
  if (url.host === "vault") {
    if (initialized) record("vault " + path);
    const reply = value => success(JSON.stringify(value) + "\n200");
    if (path === "/credential") return reply({ password });
    if (path === "/public-key") return reply({ pem });
    if (path === "/sign") return reply({ sig: "standin-signature" });
    throw new Error("unexpected vault path " + path);
  }
  record("camera " + url.host + " " + path);
  clock += 1000;
  // A due timer must still wait for the event loop, as it would during spawnSync.
  for (const timer of held) {
    if (clock < expiry || timer.cancelled || timer.handed) continue;
    timer.handed = true;
    realTimeout(() => timer.fire(), 0);
    record("timer due");
  }
  if (url.pathname.endsWith("/param.cgi")) return success("root.Brand.ProdShortName=AXIS STANDIN\nroot.Properties.PTZ.PTZ=yes\n");
  if (url.search === "?query=position") return success("pan=12.50\ntilt=-3.00\nzoom=1\n");
  return success("");
};

const realError = console.error, realClose = McpServer.prototype.close, realExit = process.exit;
console.error = (...args) => {
  realError(...args);
  if (typeof args[0] === "string" && args[0].startsWith("gateway: token")) record("expiry log");
};
McpServer.prototype.close = async function (...args) {
  await realClose.apply(this, args);
  if (initialized) record("close completed");
};
process.exit = code => { record("exit " + code); };
let handle;
Bun.serve = options => {
  handle = options.fetch;
  return { stop() {} };
};
await import(ROOT + "/index.ts");

const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token };
async function send(id, method, params, schema) {
  const response = await handle(new Request("http://g/mcp", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }));
  const body = await response.text();
  checkPassword(body);
  if (response.status !== 200) throw new Error("HTTP " + response.status);

  // The final split field has no line ending. It cannot complete an SSE event.
  const lines = body.split(/\r\n|\r|\n/);
  const tail = lines.pop();
  const matches = [];
  let data = [];
  for (const line of lines) {
    if (line === "data" || line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    if (line !== "" || !data.length) continue;
    const message = JSONRPCMessageSchema.parse(JSON.parse(data.join("\n")));
    if (message.id === id && ("result" in message || "error" in message)) matches.push(message);
    data = [];
  }
  if (data.length || tail === "data" || tail.startsWith("data:")) throw new Error("unfinished data event");
  if (matches.length !== 1) throw new Error(matches.length + " responses for id " + id);
  const result = schema.parse(JSONRPCResultResponseSchema.parse(matches[0]).result);
  return { result, session: response.headers.get("mcp-session-id") };
}

function finish(report) {
  console.log(JSON.stringify({ ...report, passwordSeen }));
  realExit(0);
}
try {
  const { session } = await send(1, "initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "rev1", version: "0" },
  }, InitializeResultSchema);
  if (!session) throw new Error("missing mcp-session-id");
  headers["mcp-session-id"] = session;
  initialized = true;
} catch (error) {
  finish({ failure: "initialize: " + error.message });
}

record("call sent");
try {
  const { result } = await send(2, "tools/call", call, CallToolResultSchema);
  if (result.isError !== undefined && result.isError !== false) throw new Error("isError");
  const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
  const missing = texts.filter(expected => !text.includes(expected));
  if (!text || missing.length) throw new Error("text lacks " + missing.join(", "));
  record("reply result");
} catch (error) {
  record("reply bad: " + error.message);
}
for (let i = 0; i < 40 && !events.some(([label]) => label.startsWith("exit ")); i++) {
  await new Promise(resolve => realTimeout(resolve, 5));
}

function linesOf(name) {
  const path = ROOT + "/receipts/" + name + ".jsonl";
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  checkPassword(text);
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}
const invocations = linesOf("invocations").map(line => JSON.parse(line));
const receipts = linesOf("chain").map(line => {
  const invalid = ["invalid receipt", line.slice(0, 120)];
  let entry;
  try { entry = JSON.parse(line); } catch { return invalid; }
  const { action, decision, detail, ts, invocation_id, sig } = entry ?? {};
  const tool = action?.tool;
  if (![tool, decision, detail, ts, invocation_id].every(x => typeof x === "string") || !Number.isFinite(Date.parse(ts))) return invalid;
  return [
    tool + " " + decision + " " + detail.split(";")[0], Date.parse(ts) - expiry,
    sig === "standin-signature" ? "stand-in signature" : "other signature: " + sig,
    invocations.filter(row => row.invocation_id === invocation_id && row.tool === tool).length,
  ];
});
finish({ events, receipts });
`;

  const expected = scenarios.map(scenario => scenario.expected);
  const actual = scenarios.map(({ ids, ptz, call, texts }) => {
    const root = mkdtempSync(join(tmpdir(), "rev1-"));
    try {
      for (const file of readdirSync(import.meta.dir)) {
        if (file.endsWith(".ts") && !file.endsWith(".test.ts")) copyFileSync(join(import.meta.dir, file), join(root, file));
      }
      cpSync(join(import.meta.dir, "receipts-aar"), join(root, "receipts-aar"), {
        recursive: true, filter: path => !path.endsWith(".test.ts"),
      });
      symlinkSync(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "dir");
      const runnerFile = join(root, "runner.mjs");
      writeFileSync(runnerFile, runner);
      const agent = "rev1-agent";
      const tokenFile = join(root, "token.json");
      writeFileSync(tokenFile, JSON.stringify({
        agent, sha256: createHash("sha256").update(token).digest("hex"), expires: new Date(expiry).toISOString(),
      }));
      writeFileSync(join(root, "cameras.json"), JSON.stringify(Object.fromEntries(ids.map(id => [id, {
        base: `http://${id}.invalid`, user: "standin", credKey: "standin-camera", protocol: "vapix", ptz,
      }]))));
      writeFileSync(join(root, "policy.json"), JSON.stringify({
        agents: { [agent]: {
          tools: ["list_cameras", "ptz_move"], cameras: ids,
          ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 1000 },
        } },
      }));
      const home = join(root, "home");
      mkdirSync(home);
      const env = {
        PATH: process.env.PATH, HOME: home, AGENT_ID: agent, GATEWAY_LISTEN: "8443",
        GATEWAY_TOKEN_FILE: tokenFile, GATEWAY_WITNESS_SOCKET: join(root, "witness.sock"),
        GATEWAY_VAULT_SOCKET: join(root, "vault.sock"), ROOT: root, PASSWORD: password,
        PEM: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString(),
        INPUT: JSON.stringify({ T0, expiry, token, passwordForms, call, texts }),
      };
      const child = Bun.spawnSync([process.execPath, runnerFile], {
        cwd: root, timeout: 8000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, env,
      });
      const stderr = child.stderr.toString();
      if (child.exitCode !== 0 || child.signalCode) {
        return { exitCode: child.exitCode, signal: child.signalCode, stderr: stderr.slice(0, 500) };
      }
      let report;
      try { report = JSON.parse(child.stdout.toString()); } catch { return { failure: "invalid report JSON" }; }
      if (typeof report?.passwordSeen !== "boolean") return { failure: "invalid report: passwordSeen" };
      return { ...report, passwordSeen: report.passwordSeen || passwordForms.some(form => stderr.includes(form)) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  expect(actual).toEqual(expected);
}, 30000);
