import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantReport, type Row, type Variant } from "./grant-report";
import { SERVER_INSTRUCTIONS } from "./server-instructions";
import { ElicitRequestSchema, type ElicitRequest, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";

type Elicit = (request: ElicitRequest["params"]) => ElicitResult;
// Stands in for the person: types the camera id the form asks for.
const typeCameraId: Elicit = (request) => ({ action: "accept", content: { camera: /^Type (\S+) to confirm$/.exec(String((request as unknown as { requestedSchema: { properties: { camera: { description: string } } } }).requestedSchema.properties.camera.description))![1]! } });

// A client that can show a form (null = a headless client without the elicitation capability).
function confirmingClient(name: string, elicit: Elicit | null, asked: string[]) {
  const client = new Client({ name, version: "1.0.0" }, elicit === null ? {} : { capabilities: { elicitation: { form: {} } } });
  if (elicit !== null) client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return elicit(request.params); });
  return client;
}

const servers: Array<{ dir: string; client: Client }> = [];
const password = "standin-password";

// ONVIF PTZ replies in the form an AXIS camera sends them (see onvif-ptz.ts): no line end after the envelope.
const soapDeclaration = '<?xml version="1.0" encoding="UTF-8"?>';
const soapReply = (body: string) => `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:SOAP-ENC="http://www.w3.org/2003/05/soap-encoding" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:c14n="http://www.w3.org/2001/10/xml-exc-c14n#" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsa5="http://www.w3.org/2005/08/addressing" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:ter="http://www.onvif.org/ver10/error"><SOAP-ENV:Body>${body}</SOAP-ENV:Body></SOAP-ENV:Envelope>`;

function writeCurl(bin: string, logs: string, curlExit: number) {
  for (const name of ["hits", "argv", "stdin"]) writeFileSync(join(logs, name), "");
  writeFileSync(join(bin, "curl"), `#!/bin/sh
logs='${logs.replace(/'/g, "'\\''")}'
printf '%s\\n' "$@" >> "$logs/argv"
url=''
out=''
data=''
previous=''
for arg do
  if [ "$previous" = '-o' ]; then out="$arg"; fi
  if [ "$previous" = '--data-raw' ]; then data="$arg"; fi
  case "$arg" in http*) printf '%s\\n' "$arg" >> "$logs/hits"; url="$arg" ;; esac
  previous="$arg"
done
# The sentinel preserves trailing LF bytes through command substitution.
input="$(cat; printf '.')"
expected='user = "standin:${password}"
.'
if [ "$input" = "$expected" ]; then
  printf '%s\\n' stdin-ok >> "$logs/stdin"
else
  printf '%s\\n' stdin-other >> "$logs/stdin"
fi
case "$url" in
  */axis-cgi/jpg/image.cgi) if [ ${curlExit} -eq 0 ]; then printf '\\377\\330stand-in-frame\\377\\331' > "$out"; fi ;;
  */axis-cgi/com/ptz.cgi\\?query=position) printf '%s\\r\\n' 'pan=12.50' 'tilt=-3.00' 'zoom=1' 'focus=5000' ;;
  */axis-cgi/param.cgi*) printf '%s\\n' 'root.Brand.ProdShortName=AXIS STANDIN' 'root.Properties.PTZ.PTZ=no' ;;
  */onvif/services) case "$data" in
    *'<tptz:GetPresets '*) printf '%s\\n%s' '${soapDeclaration}' '${soapReply('<tptz:GetPresetsResponse><tptz:Preset token="4"><tt:Name>Gate – North</tt:Name></tptz:Preset><tptz:Preset token="5"><tt:Name>Doors:Fault</tt:Name></tptz:Preset></tptz:GetPresetsResponse>')}' ;;
    *'<tptz:GotoPreset '*) printf '%s\\n%s' '${soapDeclaration}' '${soapReply("<tptz:GotoPresetResponse></tptz:GotoPresetResponse>")}' ;;
    *'<tptz:RelativeMove '*) printf '%s' '<tptz:RelativeMoveResponse/>' ;;
    *'<tptz:GetStatus '*) printf '%s\\n%s' '${soapDeclaration}' '${soapReply('<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace" y="0.5" x="0.25"></tt:PanTilt><tt:Zoom space="http://www.onvif.org/ver10/tptz/ZoomSpaces/PositionGenericSpace" x="0"></tt:Zoom></tt:Position><tt:MoveStatus><tt:PanTilt>IDLE</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom></tt:MoveStatus><tt:UtcTime>2026-12-07T05:04:18Z</tt:UtcTime></tptz:PTZStatus></tptz:GetStatusResponse>')}' ;;
    *) printf '%s\\n' '<tds:GetDeviceInformationResponse><tds:Manufacturer>Standin</tds:Manufacturer><tds:Model>E2E-1</tds:Model><tds:FirmwareVersion>0.0.0</tds:FirmwareVersion></tds:GetDeviceInformationResponse>' ;;
  esac ;;
  */axis-cgi/time.cgi) printf '{"apiVersion":"1.0","method":"getDateTimeInfo","data":{"dateTime":"%s"}}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
  */axis-cgi/ntp.cgi) ;;
esac
exit ${curlExit}
`, { mode: 0o755 });
}

afterEach(async () => {
  for (const { dir, client } of servers.splice(0)) {
    try { await client.close(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

// fixture: agents merged into the policy and camera ids added to the inventory, for the grant report agreement tests.
async function startServer(agent: string | undefined, curlExit = 7, cameraOverrides: Record<string, Record<string, unknown>> = {}, elicit: Elicit | null = typeCameraId, fixture: { agents?: Record<string, unknown>; cameras?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "onvif-server-e2e-"));
  const asked: string[] = [];
  const client = confirmingClient("server-e2e", elicit, asked);
  servers.push({ dir, client });
  const root = join(dir, "root");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  mkdirSync(root);
  mkdirSync(join(home, ".claude", "bin"), { recursive: true });
  mkdirSync(bin);
  for (const file of readdirSync(import.meta.dir)) {
    if (file.endsWith(".ts") && !file.endsWith(".test.ts")) {
      copyFileSync(join(import.meta.dir, file), join(root, file));
    }
  }
  cpSync(join(import.meta.dir, "receipts-aar"), join(root, "receipts-aar"), {
    recursive: true, filter: (file) => !file.endsWith(".test.ts"),
  });
  symlinkSync(join(import.meta.dir, "node_modules"), join(root, "node_modules"), "dir");
  writeFileSync(join(root, "cameras.json"), JSON.stringify(Object.fromEntries(
    ["lobby", "gate", "dome", "hall", ...(fixture.cameras ?? [])].map((id) => [id, {
      base: `http://${id}.invalid`, user: "standin", credKey: "standin-camera",
      protocol: id === "hall" ? "onvif" : "vapix", ptz: id === "dome",
      ...cameraOverrides[id],
    }]),
  )));
  writeFileSync(join(root, "policy.json"), JSON.stringify({ agents: {
    "claude-main": { tools: ["get_receipts"], cameras: ["lobby"] },
    viewer: { tools: ["get_receipts", "ptz_move"], cameras: ["lobby", "dome"], ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 1000 } },
    ops: { tools: ["list_cameras", "clock_check"], cameras: ["lobby", "hall"] },
    snapper: { tools: ["get_snapshot"], cameras: ["lobby"] },
    commissioner: { tools: ["commission_verify"], cameras: ["lobby"], config: { groups: ["Image"] } },
    applier: { tools: ["commission_apply"], cameras: ["lobby"], config: { groups: ["Image"], remediate: true }, rate: { actuationPerMin: 1000 } },
    configurer: { tools: ["config_baseline", "config_drift", "config_remediate", "commission_plan", "commission_apply", "commission_verify"], cameras: ["lobby"], config: { groups: ["Image"], remediate: true }, rate: { actuationPerMin: 1000 } },
    budgeted: { tools: ["commission_apply", "commission_verify", "get_snapshot", "ptz_move"], cameras: ["lobby", "dome"], config: { groups: ["Image"], remediate: true }, ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 1, snapshotPerMin: 1 } },
    presetter: { tools: ["ptz_preset"], cameras: ["dome"], ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 1000 } },
    ...fixture.agents,
  } }, null, 2) + "\n");
  writeFileSync(join(home, ".claude", "bin", "cred"), `#!/bin/sh\nprintf '%s\\n' '${password}'\n`, { mode: 0o755 });
  const hits = join(dir, "hits");
  writeCurl(bin, dir, curlExit);
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: home };
  if (agent !== undefined) env.AGENT_ID = agent;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["index.ts"], cwd: root, env }));
  const texts: string[] = [];
  async function callRaw(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    texts.push((result.content as Array<{ type: string; text?: string }>).filter((part) => part.type === "text").map((part) => part.text).join("\n"));
    return result;
  }
  return {
    root, env, texts, asked,
    instructions: () => client.getInstructions(),
    callRaw,
    hits: () => readFileSync(hits, "utf8"),
    argv: () => readFileSync(join(dir, "argv"), "utf8"),
    stdin: () => readFileSync(join(dir, "stdin"), "utf8"),
    chain: () => readFileSync(join(root, "receipts", "chain.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)),
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await callRaw(name, args);
      const text = (result.content as Array<{ type: string; text?: string }>).filter((part) => part.type === "text").map((part) => part.text).join("\n");
      expect(result.isError === true).toBe(text.startsWith("DENIED: "));
      return text;
    },
  };
}

test("server e2e: the policy gate refuses an ungranted tool, an unlisted camera, an over-bound zoom and a missing identity before any camera request", async () => {
  const server = await startServer("viewer");
  const toolReason = "tool 'get_snapshot' not allowlisted for agent 'viewer'";
  const cameraReason = "camera 'gate' not allowlisted for agent 'viewer'";
  const zoomReason = "zoom step exceeds policy maxZoomStep 5";
  expect(await server.call("get_snapshot", { camera: "lobby" })).toStartWith(`DENIED: ${toolReason}\naar-bundle: `);
  expect(await server.call("ptz_move", { camera: "gate", pan: 1 })).toBe(`DENIED: ${cameraReason}`);
  expect(await server.call("ptz_move", { camera: "dome", zoom: 10 })).toBe(`DENIED: ${zoomReason}`);
  await server.call("get_receipts", { n: 10 });
  expect(server.hits()).toBe("");
  expect(server.chain().map((r) => [r.principal.id, r.action.tool, r.decision, r.node_kind, r.detail])).toEqual([
    ["viewer", "get_snapshot", "deny", "authorization", toolReason],
    ["viewer", "ptz_move", "deny", "authorization", cameraReason],
    ["viewer", "ptz_move", "deny", "authorization", zoomReason],
    ["viewer", "get_receipts", "allow", "observation", "returned 3"],
  ]);

  const anonymous = await startServer(undefined);
  expect(await anonymous.call("get_receipts")).toBe("DENIED: agent 'unknown' not in policy (fail closed)");
  expect(anonymous.hits()).toBe("");
  expect(anonymous.chain().map((r) => [r.principal.id, r.action.tool, r.decision, r.node_kind])).toEqual([
    ["unknown", "get_receipts", "deny", "authorization"],
  ]);
}, 60_000);

test("server e2e: --verify passes the chain the server wrote and fails naming an edited receipt", async () => {
  const server = await startServer("viewer");
  await server.call("ptz_move", { camera: "gate", pan: 1 });
  await server.call("get_receipts");
  await server.call("ptz_move", { camera: "dome", zoom: 10 });
  const verified = Bun.spawnSync([process.execPath, "index.ts", "--verify"], { cwd: server.root, env: server.env });
  expect(verified.exitCode).toBe(0);
  expect(verified.stdout.toString()).toBe("chain OK — 3 receipts, every hash linked + signature valid; 0 handoff signatures valid, heads present\n");

  const log = join(server.root, "receipts", "chain.jsonl");
  const lines = readFileSync(log, "utf8").split("\n");
  expect(JSON.parse(lines[1]!).decision).toBe("allow");
  lines[1] = lines[1]!.replace('"decision":"allow"', '"decision":"deny"');
  writeFileSync(log, lines.join("\n"));
  const broken = Bun.spawnSync([process.execPath, "index.ts", "--verify"], { cwd: server.root, env: server.env });
  expect(broken.exitCode).toBe(1);
  expect(broken.stdout.toString()).toStartWith("BROKEN at seq 2: ");
  expect(broken.stdout.toString()).toEndWith("\n1 broken receipts or handoffs\n");
  expect(server.hits()).toBe("");
}, 60_000);

test("server e2e: initialize carries the server instructions and a case-only camera miss names the granted id before any camera request", async () => {
  const server = await startServer("viewer");
  expect(server.instructions()).toBe(SERVER_INSTRUCTIONS);
  expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(2048); // older Claude Code cut server instructions at 2,048 characters (4,096 now)
  expect(await server.call("ptz_move", { camera: "DOME", pan: 1 }))
    .toBe("DENIED: camera 'DOME' not allowlisted for agent 'viewer' (camera ids are case-sensitive; did you mean 'dome'?)");
  expect(await server.call("ptz_move", { camera: "GATE", pan: 1 })).toBe("DENIED: camera 'GATE' not allowlisted for agent 'viewer'");
  expect(server.hits()).toBe("");
  expect(server.chain().map((r) => [r.principal.id, r.action.tool, r.decision, r.node_kind]))
    .toEqual([["viewer", "ptz_move", "deny", "authorization"], ["viewer", "ptz_move", "deny", "authorization"]]);
}, 60_000);

test("server e2e: ptz_preset without a preset name is rejected before any policy decision, receipt or camera request", async () => {
  const server = await startServer("viewer");
  const result = await server.callRaw("ptz_preset", { camera: "dome" });
  expect(result.isError).toBe(true);
  expect(server.hits()).toBe("");
  expect(existsSync(join(server.root, "receipts", "chain.jsonl")) ? server.chain() : []).toEqual([]);
}, 60_000);

test("server e2e: ptz_preset on an ONVIF camera resolves the name to its token, marks only the recall, reads the position back, and sends nothing for a name the camera does not list", async () => {
  const server = await startServer("presetter", 0, { dome: { protocol: "onvif" } });
  const recalled = await server.call("ptz_preset", { camera: "dome", preset: "Gate – North" });
  expect(recalled.split("\n").slice(0, 2)).toEqual(["dome → preset 'Gate – North'", 'settled position: "onvif-generic x=0.25 y=0.5 zoom=0 move=IDLE/IDLE"']);
  expect(recalled.split("\n")[2]).toStartWith("aar-bundle: ");
  // One curl run per "-q"; the SOAP operation is the first element of the body the server sent.
  const requests = () => server.argv().split("\n-q\n").map((run) => ({
    operation: /<s:Body><(?:tptz|tds):(\w+)/.exec(run)?.[1],
    token: /<tptz:PresetToken>([^<]*)</.exec(run)?.[1],
    marks: run.split("\n").filter((line) => /^X-AAR-(Action-Bearing|Command-Digest):/.test(line)).map((line) => line.replace(/[0-9a-f]{64}$/, "<digest>")),
  }));
  const recall = [
    { operation: "GetPresets", token: undefined, marks: [] },
    { operation: "GetDeviceInformation", token: undefined, marks: [] },
    { operation: "GotoPreset", token: "4", marks: ["X-AAR-Action-Bearing: 1", "X-AAR-Command-Digest: <digest>"] },
    { operation: "GetStatus", token: undefined, marks: [] },
    { operation: "GetStatus", token: undefined, marks: [] },
  ];
  expect(requests()).toEqual(recall);

  const missing = await server.call("ptz_preset", { camera: "dome", preset: "Gate - North" });
  expect(missing).toStartWith("preset not sent: no preset with that name\naar-bundle: ");
  expect(requests()).toEqual([...recall,
    { operation: "GetPresets", token: undefined, marks: [] },
    { operation: "GetDeviceInformation", token: undefined, marks: [] },
  ]);
  expect(server.chain().map((r) => [r.action.tool, r.action.params.preset, r.decision, r.detail, r.outcome_evidence])).toEqual([
    ["ptz_preset", "Gate – North", "allow", "preset recalled (onvif)", "device_acknowledged"],
    ["ptz_preset", "Gate - North", "allow", "preset not sent: no preset with that name", null],
  ]);
  expect(server.hits().trim().split("\n").every((url) => url === "http://dome.invalid/onvif/services")).toBe(true);

  // A list read that fails sends no recall, even though this stand-in still prints the list before it exits 7.
  const failing = await startServer("presetter", 7, { dome: { protocol: "onvif" } });
  expect(await failing.call("ptz_preset", { camera: "dome", preset: "Gate – North" })).toStartWith("preset not sent: preset list unreadable\n");
  expect(failing.argv()).toContain("<tptz:GetPresets ");
  expect(failing.argv()).not.toContain("<tptz:GotoPreset ");
  expect(failing.chain().map((r) => [r.decision, r.detail])).toEqual([["allow", "preset not sent: preset list unreadable"]]);
}, 60_000);

test("server e2e: an acknowledged ptz_move signs the camera-reported position before and after it, on VAPIX and on ONVIF", async () => {
  const vapix = await startServer("viewer", 0);
  const line = "camera-reported position before: pan=12.5 tilt=-3 zoom=1; after: pan=12.5 tilt=-3 zoom=1";
  expect(await vapix.call("ptz_move", { camera: "dome", pan: 1 })).toBe(`move sent to dome: pan=1° tilt=0° zoom=0 (vapix); request succeeded; ${line}`);
  expect(vapix.chain().map((r) => [r.action.tool, r.decision, r.detail, r.outcome_evidence])).toEqual([["ptz_move", "allow", `moved via vapix; ${line}`, "device_acknowledged"]]);
  const ptz = "http://dome.invalid/axis-cgi/com/ptz.cgi?";
  expect(vapix.hits()).toBe([`${ptz}query=position`, `${ptz}rpan=1&rtilt=0&rzoom=0`, `${ptz}query=position`].join("\n") + "\n");

  const onvif = await startServer("viewer", 0, { dome: { protocol: "onvif" } });
  const status = "onvif-generic x=0.25 y=0.5 zoom=0 move=IDLE/IDLE";
  expect(await onvif.call("ptz_move", { camera: "dome", pan: 1 }))
    .toBe(`move sent to dome: pan=1° tilt=0° zoom=0 (onvif); request succeeded; camera-reported position before: ${status}; after: ${status}`);
  expect(onvif.chain().map((r) => [r.decision, r.detail, r.outcome_evidence]))
    .toEqual([["allow", `moved via onvif; camera-reported position before: ${status}; after: ${status}`, "device_acknowledged"]]);
  expect(onvif.argv().split("\n-q\n").map((run) => /<s:Body><tptz:(\w+)/.exec(run)?.[1])).toEqual(["GetStatus", "RelativeMove", "GetStatus"]);
  for (const server of [vapix, onvif]) {
    expect(Bun.spawnSync([process.execPath, "index.ts", "--verify"], { cwd: server.root, env: server.env }).exitCode).toBe(0);
  }
}, 60_000);

test("server e2e: a curl exit other than 0 fails the camera read even when a reply body arrived, and the password reaches curl on stdin only", async () => {
  const controls = mkdtempSync(join(tmpdir(), "onvif-curl-controls-"));
  try {
    writeCurl(controls, controls, 0);
    for (const terminator of ["", "\n", "\n\n"]) {
      const result = Bun.spawnSync([join(controls, "curl")], {
        cwd: controls, stdin: Buffer.from(`user = "standin:${password}"${terminator}`),
      });
      expect(result.exitCode).toBe(0);
    }
    expect(readFileSync(join(controls, "stdin"), "utf8")).toBe("stdin-other\nstdin-ok\nstdin-other\n");
  } finally {
    rmSync(controls, { recursive: true, force: true });
  }

  const success = await startServer("ops", 0);
  expect(await success.call("list_cameras")).toBe('id=lobby | "root.Brand.ProdShortName=AXIS STANDIN root.Properties.PTZ.PTZ=no" | protocol=vapix\nid=hall | Model="Standin E2E-1" | Firmware="0.0.0" | protocol=onvif');
  expect(await success.call("clock_check", { camera: "lobby" })).toMatch(/^lobby clock: observed [+-]\d+(\.\d+)? s .*\nNTP: unavailable$/);

  const failed = await startServer("ops", 28);
  expect(await failed.call("list_cameras")).toBe("id=lobby | device info unavailable (request failed) | protocol=vapix\nid=hall | device info unavailable (request failed) | protocol=onvif");
  expect(await failed.call("clock_check", { camera: "lobby" })).toBe("lobby clock read FAILED: time read failed");

  const readHits = [
    "http://lobby.invalid/axis-cgi/param.cgi?action=list&group=Brand.ProdShortName,Properties.PTZ.PTZ",
    "http://hall.invalid/onvif/services",
    "http://lobby.invalid/axis-cgi/time.cgi",
  ];
  expect(failed.hits()).toBe(readHits.join("\n") + "\n");
  expect(success.hits()).toBe([...readHits, "http://lobby.invalid/axis-cgi/ntp.cgi"].join("\n") + "\n");
  expect(failed.chain().map((r) => [r.action.tool, r.decision, r.detail, r.outcome_evidence])).toEqual([
    ["list_cameras", "allow", "returned 2 cameras", null],
    ["clock_check", "allow", "lobby clock read FAILED: time read failed", "unknown"],
  ]);
  expect(success.chain().find((r) => r.action.tool === "clock_check").outcome_evidence).toBe("device_acknowledged");
  expect(success.stdin()).toBe("stdin-ok\n".repeat(4));
  expect(failed.stdin()).toBe("stdin-ok\n".repeat(3));
  for (const server of [success, failed]) {
    for (const output of [server.argv(), server.hits(), readFileSync(join(server.root, "receipts", "chain.jsonl"), "utf8"), ...server.texts]) {
      expect(output).not.toContain(password);
    }
  }
}, 60_000);

test("server e2e: every receipt binds the startup policy bytes and the configured entry of a granted camera, null for an ungranted or unknown camera", async () => {
  const server = await startServer("viewer", 7, {
    lobby: { base: "https://lobby.invalid", pin: "sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
  });
  const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const policyBytes = readFileSync(join(server.root, "policy.json"));
  const policyDigest = sha256(policyBytes);
  expect(policyDigest).not.toBe(sha256(JSON.stringify(JSON.parse(policyBytes.toString("utf8")))));
  const cameras = JSON.parse(readFileSync(join(server.root, "cameras.json"), "utf8"));
  const domeDigest = sha256(JSON.stringify(cameras.dome));
  const lobbyDigest = sha256(JSON.stringify(cameras.lobby));
  expect(domeDigest).not.toBe(lobbyDigest);
  const { pin, ...lobbyWithoutPin } = cameras.lobby;
  expect(lobbyDigest).not.toBe(sha256(JSON.stringify(lobbyWithoutPin)));

  // Disk edits after startup must not change what the running server receipts.
  writeFileSync(join(server.root, "policy.json"), '{"agents":{"viewer":{"tools":[],"cameras":[]}}}');
  cameras.dome.base = "http://elsewhere.invalid";
  writeFileSync(join(server.root, "cameras.json"), JSON.stringify(cameras));
  await server.call("ptz_move", { camera: "dome", pan: 1 });
  await server.call("ptz_move", { camera: "dome", zoom: 10 });
  for (const camera of ["gate", "hall", "nope"]) {
    await server.call("ptz_move", { camera, pan: 1 });
  }
  expect(await server.call("commission_plan", { camera: "lobby", spec: "stand-in" }))
    .toBe("DENIED: tool 'commission_plan' not granted to agent 'viewer'");
  const receiptsText = await server.call("get_receipts", { n: 10 });
  const chain = server.chain();
  expect(chain.map((r) => [r.action.tool, r.decision, r.detail, r.policy_sha256, r.camera_entry_sha256])).toEqual([
    ["ptz_move", "allow", "transport error", policyDigest, domeDigest],
    ["ptz_move", "deny", "zoom step exceeds policy maxZoomStep 5", policyDigest, domeDigest],
    ["ptz_move", "deny", "camera 'gate' not allowlisted for agent 'viewer'", policyDigest, null],
    ["ptz_move", "deny", "camera 'hall' not allowlisted for agent 'viewer'", policyDigest, null],
    ["ptz_move", "deny", "camera 'nope' not allowlisted for agent 'viewer'", policyDigest, null],
    ["commission_plan", "deny", "tool 'commission_plan' not granted to agent 'viewer'", policyDigest, lobbyDigest],
    ["get_receipts", "allow", "returned 6", policyDigest, null],
  ]);
  for (const receipt of chain) {
    const keys = Object.keys(receipt);
    const actionIndex = keys.indexOf("action");
    expect(keys.slice(actionIndex + 1, actionIndex + 3)).toEqual(["policy_sha256", "camera_entry_sha256"]);
  }
  expect(receiptsText).toContain(`"policy_sha256":"${policyDigest}","camera_entry_sha256":"${domeDigest}"`);
  expect(receiptsText).toContain(`"policy_sha256":"${policyDigest}","camera_entry_sha256":null`);
  // The allowed move reads the position once, then sends; the move failed, so nothing is read after it. Denials sent nothing.
  expect(server.hits()).toBe("http://dome.invalid/axis-cgi/com/ptz.cgi?query=position\nhttp://dome.invalid/axis-cgi/com/ptz.cgi?rpan=1&rtilt=0&rzoom=0\n");
  const verified = Bun.spawnSync([process.execPath, "index.ts", "--verify"], { cwd: server.root, env: server.env });
  expect(verified.exitCode).toBe(0);
  expect(verified.stdout.toString()).toBe("chain OK — 7 receipts, every hash linked + signature valid; 0 handoff signatures valid, heads present\n");

  const ops = await startServer("ops", 0);
  const opsPolicyDigest = sha256(readFileSync(join(ops.root, "policy.json")));
  expect(await ops.call("list_cameras")).toStartWith("id=lobby | ");
  const opsChain = ops.chain();
  expect(opsChain.map((r) => [r.action.tool, r.decision, r.detail, r.policy_sha256, r.camera_entry_sha256])).toEqual([
    ["list_cameras", "allow", "returned 2 cameras", opsPolicyDigest, null],
  ]);
  const keys = Object.keys(opsChain[0]);
  const actionIndex = keys.indexOf("action");
  expect(keys.slice(actionIndex + 1, actionIndex + 3)).toEqual(["policy_sha256", "camera_entry_sha256"]);
}, 60_000);

test("server e2e: a saved snapshot frame is created without group or other permission bits under umask 022", async () => {
  const incoming = process.umask(0o022);
  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    server = await startServer("snapper", 0);
  } finally {
    process.umask(incoming);
  }
  const result = await server.callRaw("get_snapshot", { camera: "lobby" });
  expect(result.isError).not.toBe(true);
  const chain = server.chain();
  expect(chain).toHaveLength(1);
  expect(chain.map((r) => [r.action.tool, r.decision])).toEqual([["get_snapshot", "allow"]]);
  const args = server.argv().trimEnd().split("\n");
  expect(args.filter((arg) => arg === "-o")).toHaveLength(1);
  const frame = args[args.indexOf("-o") + 1]!;
  const frameName = frame.slice(frame.lastIndexOf("/") + 1);
  expect(frameName).toMatch(/^snap-lobby-\d+-[0-9a-f]{32}\.jpg$/);
  expect(realpathSync(frame)).toBe(join(realpathSync(server.root), "receipts", frameName));
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from("stand-in-frame"), Buffer.from([0xff, 0xd9])]);
  expect(readFileSync(frame)).toEqual(bytes);
  expect(chain[0].result_sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(statSync(frame).mode & 0o777).toBe(0o600);
  expect(server.stdin()).toBe("stdin-ok\n".repeat(2));
  for (const output of [server.argv(), readFileSync(join(server.root, "receipts", "chain.jsonl"), "utf8"), JSON.stringify(result)]) {
    expect(output).not.toContain(password);
  }
  const verified = Bun.spawnSync([process.execPath, "index.ts", "--verify"], { cwd: server.root, env: server.env });
  expect(verified.exitCode).toBe(0);
  expect(verified.stdout.toString()).toBe("chain OK — 1 receipts, every hash linked + signature valid; 0 handoff signatures valid, heads present\n");
}, 60_000);

test("server e2e: a commissioning reference frame is created without group or other permission bits under umask 022", async () => {
  for (const [agent, tool] of [["commissioner", "commission_verify"], ["applier", "commission_apply"]] as const) {
    const incoming = process.umask(0o022);
    let server: Awaited<ReturnType<typeof startServer>>;
    try {
      server = await startServer(agent, 0);
    } finally {
      process.umask(incoming);
    }
    mkdirSync(join(server.root, "specs"));
    writeFileSync(join(server.root, "specs", "e2e-frame.yaml"), 'spec: camspec/0.1\nname: e2e-frame\nparams:\n  Image.I0.Appearance.Rotation: "0"\n');
    const result = await server.callRaw(tool, { camera: "lobby", spec: "e2e-frame", ...(tool === "commission_apply" ? { approve: true } : {}) });
    expect(result.isError).not.toBe(true);
    const handoffPath = JSON.parse(server.texts.at(-1)!).handoff as string;
    const stem = handoffPath.slice(handoffPath.lastIndexOf("/") + 1, -".json".length);
    expect(stem).toMatch(/^lobby-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const dir = join(realpathSync(server.root), "handoff");
    expect(realpathSync(handoffPath)).toBe(join(dir, `${stem}.json`));
    expect(readdirSync(dir).sort()).toEqual([`${stem}.jpg`, `${stem}.json`]);
    const args = server.argv().trimEnd().split("\n");
    expect(args.filter((arg) => arg === "-o")).toHaveLength(1);
    const capture = args[args.indexOf("-o") + 1]!;
    const captureName = capture.slice(capture.lastIndexOf("/") + 1);
    expect(captureName).toMatch(/^\.capture-lobby-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/);
    expect(capture).toBe(join(dir, captureName));
    const frame = join(dir, `${stem}.jpg`);
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from("stand-in-frame"), Buffer.from([0xff, 0xd9])]);
    expect(readFileSync(frame)).toEqual(bytes);
    const handoffText = readFileSync(handoffPath, "utf8");
    const handoff = JSON.parse(handoffText);
    expect(handoff.scene.reference_frame.file).toBe(`${stem}.jpg`);
    expect(handoff.scene.reference_frame.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect([tool, statSync(frame).mode & 0o777]).toEqual([tool, 0o600]);
    expect(server.stdin().trimEnd().split("\n").every((line) => line === "stdin-ok")).toBe(true);
    for (const output of [server.argv(), readFileSync(join(server.root, "receipts", "chain.jsonl"), "utf8"), handoffText, JSON.stringify(result)]) {
      expect(output).not.toContain(password);
    }
  }
}, 60_000);

test("server e2e: config and commissioning tools send the stand-in password on curl stdin only and write it to no tool text, receipt or file", async () => {
  const server = await startServer("configurer", 0);
  const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const policyPath = join(server.root, "policy.json");
  const policyBytes = readFileSync(policyPath);
  const policyDigest = sha256(policyBytes);
  writeFileSync(policyPath, Buffer.concat([policyBytes, Buffer.from(" \n")]));
  expect(sha256(readFileSync(policyPath))).not.toBe(policyDigest);

  const dir = join(server.root, "..");
  const bin = join(dir, "bin");
  const param = "Image.I0.Appearance.Rotation";
  const valueFile = join(dir, "rotation");
  writeFileSync(valueFile, "0");
  copyFileSync(join(bin, "curl"), join(bin, "curl-base"));
  writeFileSync(join(bin, "curl"), `#!/bin/sh
bin='${bin.replace(/'/g, "'\\''")}'
value_file='${valueFile.replace(/'/g, "'\\''")}'
url=''
for arg do
  case "$arg" in http*) url="$arg" ;; esac
done
case "$url" in
  'http://lobby.invalid/axis-cgi/param.cgi?action=update&${param}='*)
    "$bin/curl-base" "$@" > /dev/null
    result=$?
    printf '%s' "\${url##*=}" > "$value_file"
    printf '%s\\n' OK
    exit "$result" ;;
  'http://lobby.invalid/axis-cgi/param.cgi?action=list&group=Image'|'http://lobby.invalid/axis-cgi/param.cgi?action=list&group=${param}')
    "$bin/curl-base" "$@" > /dev/null
    result=$?
    printf 'root.${param}=%s\\n' "$(cat "$value_file")"
    exit "$result" ;;
  *) exec "$bin/curl-base" "$@" ;;
esac
`, { mode: 0o755 });

  const list = "/axis-cgi/param.cgi?action=list&group=Image";
  const listParam = `/axis-cgi/param.cgi?action=list&group=${param}`;
  const update = (value: string) => `/axis-cgi/param.cgi?action=update&${param}=${value}`;
  const metadata = "/axis-cgi/param.cgi?action=list&group=Brand.ProdShortName,Brand.ProdFullName,Brand.ProdNbr,Properties.Firmware.Version,Properties.System.SerialNumber";
  const finish = ["/axis-cgi/time.cgi", "/axis-cgi/ntp.cgi", "/axis-cgi/jpg/image.cgi"];
  const requests: string[] = [];
  async function call(tool: string, args: Record<string, unknown>, paths: string[]) {
    const before = server.hits();
    const text = await server.call(tool, { camera: "lobby", ...args });
    const urls = paths.map((path) => `http://lobby.invalid${path}`);
    expect(server.hits().slice(before.length)).toBe(urls.join("\n") + "\n");
    requests.push(...urls);
    return text;
  }
  expect(await call("config_baseline", {}, [list])).toMatch(/^baselined lobby: 1 params sha256:[0-9a-f]{64}$/);
  writeFileSync(valueFile, "90");
  const summary = "drift: 1 changed, 0 added, 0 removed";
  expect(await call("config_drift", {}, [list])).toEndWith(summary);
  // preview read, re-read after the person confirms, write, read-back
  expect(await call("config_remediate", { param, approve: true }, [listParam, listParam, update("0"), listParam]))
    .toBe(`remediated ${param}: "90" → "0"`);
  expect(readFileSync(valueFile, "utf8")).toBe("0");

  mkdirSync(join(server.root, "specs"));
  const specPath = join(server.root, "specs", "e2e-canary.yaml");
  writeFileSync(specPath, `spec: camspec/0.1\nname: e2e-canary\nparams:\n  ${param}: "180"\n`);
  const plan = JSON.parse(await call("commission_plan", { spec: "e2e-canary" }, [metadata, list]));
  expect(plan.diff).toEqual([{ param, current: "0", desired: "180" }]);
  const applied = JSON.parse(await call("commission_apply", { spec: "e2e-canary", approve: true }, [metadata, list, metadata, list, update("180"), list, ...finish]));
  expect([applied.passed, applied.failed, applied.rolled_back]).toEqual([true, [], false]);
  expect(readFileSync(valueFile, "utf8")).toBe("180");
  const verified = JSON.parse(await call("commission_verify", { spec: "e2e-canary" }, [metadata, list, list, ...finish]));
  expect([verified.passed, verified.failed]).toEqual([true, []]);
  expect(verified.handoff).not.toBe(applied.handoff);

  const handoffPaths: string[] = [applied.handoff, verified.handoff];
  const handoffBytes = handoffPaths.map((path) => readFileSync(path));
  const handoffs = handoffBytes.map((bytes) => JSON.parse(bytes.toString("utf8")));
  expect(handoffs.map((handoff) => handoff.verify)).toEqual([{ passed: true, failed: [] }, { passed: true, failed: [] }]);
  expect(handoffs.map((handoff) => handoff.applied)).toEqual([[{ param, previous: "0", desired: "180" }], []]);
  const handoffNames = handoffPaths.map((path) => path.slice(path.lastIndexOf("/") + 1));
  const chain = server.chain();
  expect(chain.map((r) => [r.action.tool, r.decision, r.detail])).toEqual([
    ["config_baseline", "allow", "baselined 1 params"],
    ["config_drift", "allow", summary],
    ["config_remediate", "allow", `preview: would set ${param}: 90 → 0`],
    ["config_remediate", "allow", "client-confirmed preview seq 3"],
    ["config_remediate", "allow", "remediated"],
    ["commission_plan", "allow", "planned 1 params, 0 presets, and 0 scenarios"],
    ["commission_apply", "allow", "preview: 1 params, 0 presets, and 0 scenarios"],
    ["commission_apply", "allow", "client-confirmed preview seq 7"],
    ["commission_apply", "allow", `wrote ${param}`],
    ["commission_apply", "allow", "verification passed"],
    ["commission_apply", "allow", `handoff ${handoffNames[0]}`],
    ["commission_verify", "allow", "verification passed"],
    ["commission_verify", "allow", `handoff ${handoffNames[1]}`],
  ]);
  expect([chain[10].result_sha256, chain[12].result_sha256]).toEqual(handoffBytes.map(sha256));
  const spec = { name: "e2e-canary", sha256: sha256(readFileSync(specPath)) };
  expect(handoffs.map((handoff) => [handoff.agent, handoff.policy_sha256, handoff.spec, handoff.receipts])).toEqual([
    ["configurer", policyDigest, spec, { first_seq: 7, last_seq: 10, chain_head_hash: chain[9].hash }],
    ["configurer", policyDigest, spec, { first_seq: 12, last_seq: 12, chain_head_hash: chain[11].hash }],
  ]);
  expect(server.stdin()).toBe("stdin-ok\n".repeat(requests.length));
  expect(server.argv().trimEnd().split("\n").filter((arg) => arg.startsWith("http"))).toEqual(requests);

  const files: string[] = [];
  function collect(relative: string) {
    for (const entry of readdirSync(join(server.root, relative), { withFileTypes: true })) {
      const name = join(relative, entry.name);
      if (entry.isDirectory()) collect(name);
      else files.push(name);
    }
  }
  for (const directory of ["receipts", "baselines", "handoff", ".keys"]) collect(directory);
  expect(files).toContain("baselines/lobby.json");
  expect(files).toContain("receipts/chain.jsonl");
  expect(files.filter((name) => name.startsWith("handoff/")).sort()).toEqual(
    handoffNames.flatMap((name) => [`handoff/${name}`, `handoff/${name.replace(/\.json$/, ".jpg")}`]).sort(),
  );
  for (const name of handoffNames) expect(name).toMatch(/^lobby-.*\.json$/);
  expect(JSON.parse(readFileSync(join(server.root, "baselines", "lobby.json"), "utf8")).params).toEqual({ [param]: "0" });
  const outputs: Array<[string, string]> = [
    ["argv", server.argv()], ["URLs", server.hits()],
    ...server.texts.map((text, index): [string, string] => [`tool text ${index}`, text]),
    ...files.sort().map((name): [string, string] => [name, readFileSync(join(server.root, name), "latin1")]),
  ];
  for (const [name, text] of outputs) expect([name, text.includes(password)]).toEqual([name, false]);
}, 60_000);

test("server e2e: an approved commission_apply spends the actuation budget and a handoff reference frame spends the snapshot budget", async () => {
  const server = await startServer("budgeted", 0);
  const dir = join(server.root, "..");
  const bin = join(dir, "bin");
  const param = "Image.I0.Appearance.Rotation";
  const valueFile = join(dir, "rotation");
  writeFileSync(valueFile, "0");
  copyFileSync(join(bin, "curl"), join(bin, "curl-base"));
  writeFileSync(join(bin, "curl"), `#!/bin/sh
bin='${bin.replace(/'/g, "'\\''")}'
value_file='${valueFile.replace(/'/g, "'\\''")}'
url=''
for arg do
  case "$arg" in http*) url="$arg" ;; esac
done
case "$url" in
  'http://lobby.invalid/axis-cgi/param.cgi?action=update&${param}='*)
    "$bin/curl-base" "$@" > /dev/null
    result=$?
    printf '%s' "\${url##*=}" > "$value_file"
    printf '%s\\n' OK
    exit "$result" ;;
  'http://lobby.invalid/axis-cgi/param.cgi?action=list&group=Image')
    "$bin/curl-base" "$@" > /dev/null
    result=$?
    printf 'root.${param}=%s\\n' "$(cat "$value_file")"
    exit "$result" ;;
  *) exec "$bin/curl-base" "$@" ;;
esac
`, { mode: 0o755 });

  mkdirSync(join(server.root, "specs"));
  for (const [name, value] of [["e2e-budget", "180"], ["e2e-budget-90", "90"]]) {
    writeFileSync(join(server.root, "specs", `${name}.yaml`), `spec: camspec/0.1\nname: ${name}\nparams:\n  ${param}: "${value}"\n`);
  }
  const frameUrl = "http://lobby.invalid/axis-cgi/jpg/image.cgi";
  const writesAndFrames = (hits: string) => hits.trimEnd().split("\n").filter((url) =>
    url.includes("action=update") || /\/com\/ptz(config)?\.cgi/.test(url) || url === frameUrl,
  );

  const applied = JSON.parse(await server.call("commission_apply", { camera: "lobby", spec: "e2e-budget", approve: true }));
  expect([applied.passed, applied.failed]).toEqual([true, []]);
  expect(readFileSync(valueFile, "utf8")).toBe("180");
  expect(writesAndFrames(server.hits())).toEqual([
    `http://lobby.invalid/axis-cgi/param.cgi?action=update&${param}=180`,
    frameUrl,
  ]);
  const handoff = JSON.parse(readFileSync(applied.handoff, "utf8"));
  expect(handoff.scene.reference_frame.file).toMatch(/^lobby-.*\.jpg$/);

  const beforeTools = server.hits();
  expect(await server.call("ptz_move", { camera: "dome", pan: 1 })).toBe("DENIED: rate limit: 1/min for actuation");
  expect(await server.call("get_snapshot", { camera: "lobby" })).toStartWith("DENIED: rate limit: 1/min for snapshot\naar-bundle: ");
  expect(server.hits()).toBe(beforeTools);

  const beforeDeniedApply = server.hits();
  expect(await server.call("commission_apply", { camera: "lobby", spec: "e2e-budget-90", approve: true }))
    .toBe("DENIED: rate limit: 1/min for actuation");
  expect(readFileSync(valueFile, "utf8")).toBe("180");
  expect(writesAndFrames(server.hits().slice(beforeDeniedApply.length))).toEqual([]);

  const beforeVerify = server.hits();
  const verified = JSON.parse(await server.call("commission_verify", { camera: "lobby", spec: "e2e-budget" }));
  expect([verified.passed, verified.failed]).toEqual([true, []]);
  expect(server.hits().slice(beforeVerify.length)).not.toContain("image.cgi");
  const verifiedHandoff = JSON.parse(readFileSync(verified.handoff, "utf8"));
  expect(verifiedHandoff.scene.reference_frame).toEqual({ state: "failed", reason: "snapshot rate limited" });
  expect(server.chain().filter((r) => r.decision === "deny").map((r) => [r.action.tool, r.detail])).toEqual([
    ["ptz_move", "rate limit: 1/min for actuation"],
    ["get_snapshot", "rate limit: 1/min for snapshot"],
    ["commission_apply", "rate limit: 1/min for actuation"],
  ]);
  const requests = server.hits().trimEnd().split("\n");
  expect(server.stdin()).toBe("stdin-ok\n".repeat(requests.length));
  expect(server.argv().trimEnd().split("\n").filter((arg) => arg.startsWith("http"))).toEqual(requests);
}, 60_000);

test("server e2e: device info, AAR device metadata and a commissioning handoff clock read use the account of the calling tool on a camera with accounts", async () => {
  const accounts = {
    viewer: { user: "standin-viewer", credKey: "standin-viewer" },
    operator: { user: "standin-operator", credKey: "standin-operator" },
  };
  async function start(agent: string) {
    const server = await startServer(agent, 0, { lobby: { accounts }, dome: { accounts } });
    const dir = join(server.root, "..");
    const bin = join(dir, "bin");
    writeFileSync(join(dir, "home", ".claude", "bin", "cred"), `#!/bin/sh
[ "$1" = get ] || exit 1
case "$2" in
  standin-camera) printf '%s\\n' standin-camera-password ;;
  standin-viewer) printf '%s\\n' standin-viewer-password ;;
  standin-operator) printf '%s\\n' standin-operator-password ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    copyFileSync(join(bin, "curl"), join(bin, "curl-base"));
    writeFileSync(join(bin, "curl"), `#!/bin/sh
bin='${bin.replace(/'/g, "'\\''")}'
users='${join(dir, "users").replace(/'/g, "'\\''")}'
url=''
for arg do
  case "$arg" in http*) url="$arg" ;; esac
done
# Preserve all trailing newlines while checking and forwarding the config.
input="$(cat; printf '.')"
user="$(printf '%s' "$input" | sed -n 's/^user = "\\([^:]*\\):.*/\\1/p')"
case "$user" in
  standin) password=standin-camera-password ;;
  standin-viewer) password=standin-viewer-password ;;
  standin-operator) password=standin-operator-password ;;
  *) password='' ;;
esac
expected="$(printf 'user = "%s:%s"\\n.' "$user" "$password")"
status=mismatch
if [ -n "$password" ] && [ "$input" = "$expected" ]; then status=ok; fi
printf '%s %s %s\\n' "$user" "$url" "$status" >> "$users"
printf '%s' "\${input%.}" | "$bin/curl-base" "$@"
`, { mode: 0o755 });
    // Restart after replacing cred so each tier's startup fetch is exercised.
    const client = confirmingClient("server-e2e-accounts", typeCameraId, []);
    servers.push({ dir, client });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["index.ts"], cwd: server.root, env: server.env }));
    return {
      root: server.root,
      users: () => readFileSync(join(dir, "users"), "utf8").trimEnd().split("\n"),
      async call(name: string, args: Record<string, unknown> = {}) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        return (result.content as Array<{ type: string; text?: string }>).filter((part) => part.type === "text").map((part) => part.text).join("\n");
      },
    };
  }

  const ops = await start("ops");
  await ops.call("list_cameras");
  expect(ops.users()).toEqual([
    "standin-viewer http://lobby.invalid/axis-cgi/param.cgi?action=list&group=Brand.ProdShortName,Properties.PTZ.PTZ ok",
    "standin http://hall.invalid/onvif/services ok",
  ]);

  const snapper = await start("snapper");
  await snapper.call("get_snapshot", { camera: "lobby" });
  expect(snapper.users()).toEqual([
    "standin-viewer http://lobby.invalid/axis-cgi/param.cgi?action=list&group=Brand.ProdNbr,Properties.Firmware.Version ok",
    "standin-viewer http://lobby.invalid/axis-cgi/jpg/image.cgi ok",
  ]);

  const presetter = await start("presetter");
  await presetter.call("ptz_preset", { camera: "dome", preset: "Home" });
  expect(presetter.users()[0]).toBe("standin-operator http://dome.invalid/axis-cgi/param.cgi?action=list&group=Brand.ProdNbr,Properties.Firmware.Version ok");
  for (const line of presetter.users()) expect(line).toMatch(/^standin-operator http:\/\/dome\.invalid\/.* ok$/);

  for (const [agent, tool, user] of [
    ["commissioner", "commission_verify", "standin-viewer"],
    ["applier", "commission_apply", "standin"],
  ] as const) {
    const server = await start(agent);
    mkdirSync(join(server.root, "specs"));
    writeFileSync(join(server.root, "specs", "e2e-account.yaml"), 'spec: camspec/0.1\nname: e2e-account\nparams:\n  Image.I0.Appearance.Rotation: "0"\n');
    const result = JSON.parse(await server.call(tool, { camera: "lobby", spec: "e2e-account", ...(tool === "commission_apply" ? { approve: true } : {}) }));
    const handoff = JSON.parse(readFileSync(result.handoff, "utf8"));
    expect(handoff.clock.state).toBe("ok");
    expect(server.users().filter((line) => /\/(time|ntp)\.cgi /.test(line))).toEqual([
      `${user} http://lobby.invalid/axis-cgi/time.cgi ok`,
      `${user} http://lobby.invalid/axis-cgi/ntp.cgi ok`,
    ]);
    for (const line of server.users()) {
      expect(line).toStartWith(`${user} http://lobby.invalid/`);
      expect(line).toEndWith(" ok");
    }
  }
}, 60_000);

test("server e2e: an approved config_remediate reaches the camera only after the person confirms through the client", async () => {
  const update = "http://lobby.invalid/axis-cgi/param.cgi?action=update&Image.X=1";
  const outcomes: Array<[string, Elicit | null, RegExp, boolean]> = [
    ["headless", null, /^DENIED: this client cannot ask the person to confirm/, false],
    ["declined", () => ({ action: "decline" }), /^DENIED: the person did not confirm \(decline\)$/, false],
    ["wrong camera", () => ({ action: "accept", content: { camera: "gate" } }), /^DENIED: the confirmation did not name this camera$/, false],
    ["confirmed", typeCameraId, /^write acked but postcondition FAILED/, true],
  ];
  for (const [label, elicit, reply, wrote] of outcomes) {
    const server = await startServer("configurer", 0, {}, elicit);
    mkdirSync(join(server.root, "baselines"));
    writeFileSync(join(server.root, "baselines", "lobby.json"), JSON.stringify({ groups: ["Image"], params: { "Image.X": "1" } }));
    const result = await server.callRaw("config_remediate", { camera: "lobby", param: "Image.X", approve: true });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect([label, text]).toEqual([label, expect.stringMatching(reply)]);
    expect([label, server.hits().includes(update)]).toEqual([label, wrote]);
    expect([label, server.asked]).toEqual([label, elicit === null ? [] : ['Set "Image.X" on camera lobby\nfrom: (missing)\nto:   "1" (the saved baseline value)']]);
    const details = server.chain().map((r: { decision: string; detail: string }) => [r.decision, r.detail]);
    expect(details[0]).toEqual(["allow", "preview: would set Image.X: (missing) → 1"]);
    expect(details[1]![0]).toBe(wrote ? "allow" : "deny");
  }
});

// The grant report against the handlers. Each case names the report's label and rule for one call, then makes the
// call and reads what the server did: receipt decisions in order, the last receipt's detail where one is written
// here, camera requests sent and confirmation forms asked. This pins the decisions exercised here; it does not
// promise that every future refusal fails it.
type Agreement = {
  name: string; variant: Variant; camera?: string; args?: Record<string, unknown>;
  label: Row["label"]; rule: number; decisions: string[]; detail?: string; reply?: string; error: boolean; requests: number; forms: number;
};
async function agrees(server: Awaited<ReturnType<typeof startServer>>, agent: string, cases: Agreement[]) {
  const report = grantReport(readFileSync(join(server.root, "policy.json")), readFileSync(join(server.root, "cameras.json"), "utf8"));
  if ("problem" in report) throw new Error(report.problem);
  const chain = () => existsSync(join(server.root, "receipts", "chain.jsonl")) ? server.chain() : [];
  const requests = () => server.hits().split("\n").length - 1;
  for (const c of cases) {
    const row = report.row(agent, c.variant, c.camera)!;
    const before = { receipts: chain().length, requests: requests(), forms: server.asked.length };
    const tool = c.variant.split(" ")[0]!;
    const result = await server.callRaw(tool, { ...(c.camera === undefined ? {} : { camera: c.camera }), ...(c.variant.endsWith("(approve)") ? { approve: true } : {}), ...c.args });
    const receipts = chain().slice(before.receipts);
    expect({
      name: c.name, label: row.label, rule: row.rule, decisions: receipts.map((r) => r.decision), detail: c.detail === undefined ? undefined : receipts.at(-1)?.detail,
      reply: c.reply === undefined ? undefined : server.texts.at(-1)!.includes(c.reply) ? c.reply : server.texts.at(-1),
      error: result.isError === true, requests: requests() - before.requests, forms: server.asked.length - before.forms,
    }).toEqual({ name: c.name, label: c.label, rule: c.rule, decisions: c.decisions, detail: c.detail, reply: c.reply, error: c.error, requests: c.requests, forms: c.forms });
  }
}

test("server e2e: grant report agreement on a config and commissioning agent, where a conditional row is allowed, refused by its prerequisite, or stopped at the form", async () => {
  const server = await startServer("configurer", 0, {}, () => ({ action: "decline" }));
  mkdirSync(join(server.root, "baselines"));
  writeFileSync(join(server.root, "baselines", "lobby.json"), JSON.stringify({ groups: ["Image", "Storage"], params: { "Image.X": "1", "Storage.X": "2" } }));
  mkdirSync(join(server.root, "specs"));
  writeFileSync(join(server.root, "specs", "agree.yaml"), 'spec: camspec/0.1\nname: agree\nparams:\n  Image.X: "1"\n');
  writeFileSync(join(server.root, "specs", "agree-empty.yaml"), "spec: camspec/0.1\nname: agree-empty\nparams: {}\n");
  const declined = "the person did not confirm (decline)";
  await agrees(server, "configurer", [
    { name: "a dry run on a granted parameter held in the baseline", variant: "config_remediate (dry run)", camera: "lobby", args: { param: "Image.X" },
      label: "conditional", rule: 17, decisions: ["allow"], detail: "dry-run: would set Image.X: (missing) → 1", error: false, requests: 1, forms: 0 },
    { name: "the approved call reaches the form and the person declines", variant: "config_remediate (approve)", camera: "lobby", args: { param: "Image.X" },
      label: "conditional", rule: 18, decisions: ["allow", "deny"], detail: declined, error: true, requests: 1, forms: 1 },
    { name: "a dry run on a baseline parameter outside the granted groups", variant: "config_remediate (dry run)", camera: "lobby", args: { param: "Storage.X" },
      label: "conditional", rule: 17, decisions: ["deny"], detail: "param 'Storage.X' is outside allowed config groups", error: true, requests: 0, forms: 0 },
    { name: "a baseline already on file and no rebaseline grant", variant: "config_baseline", camera: "lobby",
      label: "conditional", rule: 15, decisions: ["deny"], detail: "baseline exists; agent 'configurer' has no rebaseline grant", error: true, requests: 0, forms: 0 },
    { name: "a baseline that shares the Image group with the grant", variant: "config_drift", camera: "lobby",
      label: "conditional", rule: 16, decisions: ["allow"], detail: "drift: 0 changed, 2 added, 1 removed", error: false, requests: 1, forms: 0 },
    { name: "a plan", variant: "commission_plan", camera: "lobby", args: { spec: "agree" },
      label: "granted", rule: 20, decisions: ["allow"], detail: "planned 1 params, 0 presets, and 0 scenarios", error: false, requests: 2, forms: 0 },
    { name: "an apply dry run", variant: "commission_apply (dry run)", camera: "lobby", args: { spec: "agree", approve: false },
      label: "granted", rule: 20, decisions: ["allow"], detail: "dry-run: planned 1 params, 0 presets, and 0 scenarios", error: false, requests: 2, forms: 0 },
    { name: "an approved apply reaches the form and the person declines", variant: "commission_apply (approve)", camera: "lobby", args: { spec: "agree" },
      label: "conditional", rule: 19, decisions: ["allow", "deny"], detail: declined, error: true, requests: 2, forms: 1 },
    // Since the 2026-12-15 ruling a spec that checks nothing is refused before the form (the packet predates it).
    { name: "an approved apply of a spec with no parameters", variant: "commission_apply (approve)", camera: "lobby", args: { spec: "agree-empty" },
      label: "conditional", rule: 19, decisions: ["deny"], detail: `spec "agree-empty" checks nothing on camera 'lobby': no parameters, no scenarios and no presets`, error: true, requests: 0, forms: 0 },
    { name: "a verify runs, then writes its receipt and its handoff", variant: "commission_verify", camera: "lobby", args: { spec: "agree" },
      label: "granted", rule: 20, decisions: ["allow", "allow"], error: false, requests: 6, forms: 0 },
  ]);
  // The grant covers running the check, not its result: the stand-in camera does not hold the spec's value.
  const [verified, handoff] = server.chain().slice(-2).map((r) => r.detail as string);
  expect([verified, handoff]).toEqual(["verification FAILED", expect.stringMatching(/^handoff lobby-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.json$/)]);
  const artifact = JSON.parse(readFileSync(join(server.root, "handoff", handoff!.slice("handoff ".length)), "utf8"));
  expect([artifact.artifact, artifact.spec.name, artifact.verify.passed]).toEqual(["camspec-handoff/0.1", "agree", false]);
}, 60_000);

test("server e2e: grant report agreement on what the two files rule out, each a deny with no camera request and no form", async () => {
  const fixture = { agents: {
    zero: { tools: ["get_snapshot", "clock_check", "ptz_move", "ptz_preset", "config_drift"], cameras: ["lobby", "dome"], rate: { actuationPerMin: 0, snapshotPerMin: 0 } },
    oddrate: { tools: ["get_snapshot", "config_baseline", "config_drift", "config_remediate"], cameras: ["lobby"], config: { groups: [], remediate: true }, rate: { actuationPerMin: 5, snapshotPerMin: 5, perHour: 1 } },
  } };
  const none = { label: "not_granted" as const, decisions: ["deny"], error: true, requests: 0, forms: 0 };
  await agrees(await startServer("ghost", 0, {}, typeCameraId, fixture), "ghost", [
    { name: "an agent the policy does not name", variant: "get_receipts", args: { n: 5 }, ...none, rule: 1, detail: "agent 'ghost' not in policy (fail closed)" },
  ]);
  await agrees(await startServer("zero", 0, {}, typeCameraId, fixture), "zero", [
    { name: "a tool outside the agent's tools", variant: "list_cameras", ...none, rule: 2, detail: "tool 'list_cameras' not allowlisted for agent 'zero'" },
    { name: "a camera outside the agent's cameras", variant: "clock_check", camera: "gate", ...none, rule: 3, detail: "camera 'gate' not allowlisted for agent 'zero'" },
    { name: "a move on a fixed camera", variant: "ptz_move", camera: "lobby", ...none, rule: 5, detail: "camera 'lobby' is not PTZ" },
    { name: "a zero move without a ptz grant", variant: "ptz_move", camera: "dome", ...none, rule: 6, detail: "agent has no ptz grant" },
    { name: "a preset without a ptz grant", variant: "ptz_preset", camera: "dome", args: { preset: "Home" }, ...none, rule: 7, detail: "agent has no ptz grant" },
    { name: "a config tool without a config grant", variant: "config_drift", camera: "lobby", ...none, rule: 9, detail: "agent 'zero' has no config grant" },
    { name: "a snapshot on a budget of zero", variant: "get_snapshot", camera: "lobby", ...none, rule: 12, detail: "rate limit: 0/min for snapshot" },
  ]);
  await agrees(await startServer("oddrate", 0, {}, typeCameraId, fixture), "oddrate", [
    { name: "a snapshot under an unknown rate key", variant: "get_snapshot", camera: "lobby", ...none, rule: 11, detail: "rate limit: policy rate has an unknown key" },
    { name: "an approved write under an unknown rate key", variant: "config_remediate (approve)", camera: "lobby", args: { param: "Image.X" }, ...none, rule: 11, detail: "rate limit: policy rate has an unknown key" },
    { name: "a baseline with no groups granted", variant: "config_baseline", camera: "lobby", ...none, rule: 13, detail: "no config groups are granted for baselining" },
    { name: "a dry run with no groups granted", variant: "config_remediate (dry run)", camera: "lobby", args: { param: "Image.X" }, ...none, rule: 13, detail: "param 'Image.X' is outside allowed config groups" },
    // The one row whose handler does not deny: with no baseline on file it records an allow that compares nothing.
    { name: "a drift check with no groups granted and no baseline", variant: "config_drift", camera: "lobby",
      label: "not_granted", rule: 13, decisions: ["allow"], detail: "no baseline", error: false, requests: 0, forms: 0 },
  ]);
}, 60_000);

test("server e2e: grant report agreement on a PTZ agent: one allowed call per remaining handler, a camera id the schema rejects, and the refusals that need a ptz or config grant to reach, rule 21 among them", async () => {
  const long = "L" + "a".repeat(64);
  const server = await startServer("ranger", 0, { odd: { ptz: true, protocol: "rtsp" } }, typeCameraId, { cameras: ["odd", long], agents: {
    ranger: { tools: ["list_cameras", "clock_check", "get_snapshot", "ptz_preset", "ptz_move", "get_receipts", "config_baseline", "config_remediate", "commission_apply"],
      cameras: ["lobby", "dome", "odd", long], ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 1000 }, config: { groups: ["Time"], rebaseline: true } },
  } });
  mkdirSync(join(server.root, "baselines"));
  writeFileSync(join(server.root, "baselines", "lobby.json"), JSON.stringify({ groups: ["Time"], params: { "Time.Replaced": "1" } }));
  mkdirSync(join(server.root, "specs"));
  writeFileSync(join(server.root, "specs", "presets-only.yaml"), "spec: camspec/0.1\nname: presets-only\npresets:\n  Home: { pan: 0, tilt: 0, zoom: 1 }\n");
  const yes = { label: "granted" as const, rule: 20, decisions: ["allow"], error: false, forms: 0 };
  const none = { label: "not_granted" as const, decisions: ["deny"], error: true, requests: 0, forms: 0 };
  await agrees(server, "ranger", [
    { name: "device information for each of the agent's four cameras", variant: "list_cameras", ...yes, detail: "returned 4 cameras", requests: 4 },
    { name: "a clock read", variant: "clock_check", camera: "lobby", ...yes, requests: 2 },
    { name: "a snapshot with no snapshot limit", variant: "get_snapshot", camera: "lobby", ...yes, requests: 2 },
    { name: "a preset recall", variant: "ptz_preset", camera: "dome", args: { preset: "Home" }, ...yes, detail: "preset recalled (vapix)", requests: 4 },
    { name: "a move inside the bound", variant: "ptz_move", camera: "dome", args: { pan: 1 }, ...yes, requests: 3 },
    { name: "a baseline replaced under a rebaseline grant", variant: "config_baseline", camera: "lobby", ...yes, detail: "baselined 2 params", requests: 1 },
    { name: "a 65-character camera id the tool schema rejects before the handler", variant: "clock_check", camera: long,
      label: "not_granted", rule: 4, decisions: [], reply: "Input validation error: Invalid arguments for tool clock_check", error: true, requests: 0, forms: 0 },
    { name: "a preset on a protocol with no recall", variant: "ptz_preset", camera: "odd", args: { preset: "Home" }, ...none, rule: 8, detail: "preset recall implemented for vapix and onvif protocols only" },
    { name: "an approved remediation without the remediation grant", variant: "config_remediate (approve)", camera: "lobby", args: { param: "Time.X" }, ...none, rule: 10, detail: "agent 'ranger' has no config remediation grant" },
    { name: "an approved apply without the remediation grant", variant: "commission_apply (approve)", camera: "lobby", args: { spec: "agree" }, ...none, rule: 10, detail: "agent 'ranger' has no config remediation grant" },
    { name: "a dry run when every granted group is hard-denied", variant: "config_remediate (dry run)", camera: "lobby", args: { param: "Time.X" }, ...none, rule: 14, detail: "param 'Time.X' is hard-denied" },
    // Rule 21: every granted group is hard-denied, there is no scenario grant, and a fixed camera skips presets.
    { name: "a dry run of a presets-only spec on a fixed camera", variant: "commission_apply (dry run)", camera: "lobby", args: { spec: "presets-only", approve: false }, ...none, rule: 21,
      detail: `spec "presets-only" checks nothing on camera 'lobby': no parameters, no scenarios and only presets, which are skipped because the camera is not registered as PTZ: "Home"` },
    { name: "the agent's own receipts", variant: "get_receipts", args: { n: 100 }, ...yes, detail: "returned 11", requests: 0 },
  ]);
  const replaced = JSON.parse(readFileSync(join(server.root, "baselines", "lobby.json"), "utf8"));
  expect([replaced.camera, replaced.groups, replaced.params]).toEqual(["lobby", ["Time"], { "Brand.ProdShortName": "AXIS STANDIN", "Properties.PTZ.PTZ": "no" }]);
}, 60_000);

test("server e2e: the grant report command reads the two files and nothing leaves: no credential helper run, no camera request, no change under the root", async () => {
  const server = await startServer("viewer", 0);
  const dir = join(server.root, "..");
  const credCalls = join(dir, "cred-calls");
  writeFileSync(join(dir, "home", ".claude", "bin", "cred"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${credCalls.replace(/'/g, "'\\''")}'\nprintf '%s\\n' '${password}'\n`);
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  // Names and contents under the root, symlinks recorded by target and not followed.
  function snapshot(relative = ""): string[] {
    return readdirSync(join(server.root, relative), { withFileTypes: true }).flatMap((entry) => {
      const name = join(relative, entry.name);
      if (entry.isSymbolicLink()) return [`${name} -> ${readlinkSync(join(server.root, name))}`];
      if (entry.isDirectory()) return [`${name}/`, ...snapshot(name)];
      return [`${name} ${sha256(readFileSync(join(server.root, name)))}`];
    }).sort();
  }
  const before = { files: snapshot(), hits: server.hits() };
  expect(before.files).toContain(`policy.json ${sha256(readFileSync(join(server.root, "policy.json")))}`);
  const run = Bun.spawnSync([process.execPath, "--no-install", "grant-report.ts"], { cwd: server.root, env: server.env });
  const lines = run.stdout.toString().split("\n");
  expect([run.exitCode, run.stderr.toString(), lines[1]]).toEqual([0, "", `policy.json sha256: ${sha256(readFileSync(join(server.root, "policy.json")))}`]);
  expect(lines).toContain("  granted      ptz_move                    dome  no confirmation form");
  expect({ files: snapshot(), hits: server.hits(), credentialHelperRuns: existsSync(credCalls) }).toEqual({ ...before, credentialHelperRuns: false });
}, 60_000);
