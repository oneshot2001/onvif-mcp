import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createSessionRouter } from "./gateway-listen";

// The gateway's own session router and bearer check in front of a stand-in tool set;
// no camera, no onvif-mcp handlers. cli.ts runs as a child process against it.
const TOKEN = "cli-test-token";
const server = new McpServer({ name: "stand-in", version: "0.0.0" });
const anything = { a: z.unknown().optional(), c: z.unknown().optional(), x: z.unknown().optional() };
server.tool("echo", "returns its arguments as JSON", anything, async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }));
server.tool("refuse", "a policy denial", anything, async () => ({ content: [{ type: "text", text: "DENIED: camera 'gate' not allowlisted for agent 'cli'" }], isError: true }));
server.tool("break", "a failure that is not a denial", anything, async () => ({ content: [{ type: "text", text: "baseline unreadable" }], isError: true }));
server.tool("flagfalse", "an explicit isError: false", anything, async () => ({ content: [{ type: "text", text: "ok" }], isError: false }));
server.tool("unflagged", "an allowed reply that did not carry out the action", anything, async () => ({ content: [{ type: "text", text: "move failed: Error: PTZ unavailable" }] }));
const route = createSessionRouter(server, {
  token: { agent: "cli", sha256: createHash("sha256").update(TOKEN).digest("hex"), expires: "2099-01-01T00:00:00Z" }, log: () => {},
});
let url = "";
let reached = 0; // requests that got past the redirect stand-in
// A call to "vanish" is lost in transit: the gateway answers 502 instead of the reply.
// The night builder's sandbox refuses a loopback bind; there the listener tests skip. The morning gate sets
// ONVIF_TEST_REQUIRE_LOOPBACK=1, so a failed bind there fails the file instead of skipping.
let listener: ReturnType<typeof Bun.serve> | undefined;
try {
  listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    if (new URL(request.url).pathname === "/hop") return new Response(null, { status: 307, headers: { location: url } });
    reached++;
    if (request.method === "POST" && (await request.clone().text()).includes('"name":"vanish"')) return new Response("bad gateway", { status: 502 });
    return route(request);
  } });
  url = `http://127.0.0.1:${listener.port}/mcp`;
} catch (error) {
  if (process.env.ONVIF_TEST_REQUIRE_LOOPBACK === "1") throw error;
}
const canListen = listener !== undefined;
afterAll(() => listener?.stop(true));

async function cli(args: string[], env: Record<string, string> = { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: TOKEN }, shell?: string, stdin?: string) {
  // Bun would load a local .env, and with it the settings a run leaves out, without --no-env-file.
  const cmd = shell === undefined ? [process.execPath, "--no-env-file", "cli.ts", ...args] : ["/bin/sh", "-c", shell];
  const child = Bun.spawn(cmd, { cwd: import.meta.dir, env: { PATH: process.env.PATH ?? "", ...env }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

test.skipIf(!canListen)("cli: lists tools, sends typed arguments, and exits 0 on a reply without isError", async () => {
  const listed = await cli([]);
  expect(listed.code).toBe(0);
  expect(listed.out).toBe("echo\treturns its arguments as JSON\nrefuse\ta policy denial\nbreak\ta failure that is not a denial\nflagfalse\tan explicit isError: false\nunflagged\tan allowed reply that did not carry out the action\n");
  expect(await cli(["echo", "--a=5", "--c", "text", "--x", '{"k":[1,true]}'])).toEqual({ code: 0, out: '{"a":5,"c":"text","x":{"k":[1,true]}}\n', err: "" });
  expect(await cli(["echo", '  {"a":"spaced"}'])).toEqual({ code: 0, out: '{"a":"spaced"}\n', err: "" });
  expect(await cli(["echo", "--a=--literal"])).toEqual({ code: 0, out: '{"a":"--literal"}\n', err: "" });
  expect(await cli(["echo", "-"], undefined, undefined, '{"a":"piped"}')).toEqual({ code: 0, out: '{"a":"piped"}\n', err: "" });
  expect(await cli(["flagfalse"])).toEqual({ code: 0, out: "ok\n", err: "" });
  expect(await cli(["unflagged"])).toEqual({ code: 0, out: "move failed: Error: PTZ unavailable\n", err: "" });
}, 30_000);

test.skipIf(!canListen)("cli: exits 1 on any reply with isError, denial or not, and a denial stops a shell chain", async () => {
  expect(await cli(["refuse", "--x", "1"])).toEqual({ code: 1, out: "DENIED: camera 'gate' not allowlisted for agent 'cli'\n", err: "" });
  expect(await cli(["break"])).toEqual({ code: 1, out: "baseline unreadable\n", err: "" });
  const chained = await cli([], { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: TOKEN }, `"${process.execPath}" cli.ts refuse && echo next`);
  expect([chained.code, chained.out]).toEqual([1, "DENIED: camera 'gate' not allowlisted for agent 'cli'\n"]);
}, 30_000);

test.skipIf(!canListen)("cli: exits 2 with nothing on stdout for bad usage, bad JSON, a missing setting or a refused token", async () => {
  for (const args of [["echo", "--a"], ["echo", "a"], ["echo", "--=1"], ["echo", "--a", "--x=5"], ["echo", "{not json"], ["echo", "[1]"]]) {
    const run = await cli(args);
    expect([args, run.code, run.out]).toEqual([args, 2, ""]);
  }
  for (const env of [{ ONVIF_GATEWAY_URL: url }, { ONVIF_GATEWAY_TOKEN: TOKEN }] as Array<Record<string, string>>) {
    const run = await cli(["echo"], env);
    expect([run.code, run.out]).toEqual([2, ""]);
    expect(run.err).toStartWith("usage: bun cli.ts");
  }
  const refused = await cli(["echo"], { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: "wrong" });
  expect([refused.code, refused.out]).toEqual([2, ""]);
  expect(refused.err).toContain("invalid token");
}, 30_000);

test.skipIf(!canListen)("cli: the token never reaches stderr, goes only over https or loopback http with certificate checks on, and a lost reply warns against a blind retry", async () => {
  const secret = "sentinel-secret-7f3a";
  const lines: string[] = [];
  for (const env of [
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: `${secret}\nx` },
    { ONVIF_GATEWAY_URL: `http://gateway.invalid:8443/mcp`, ONVIF_GATEWAY_TOKEN: secret },
    { ONVIF_GATEWAY_URL: `https://127.0.0.1:1/mcp?${secret}`, ONVIF_GATEWAY_TOKEN: secret },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret },
    { ONVIF_GATEWAY_URL: url.replace("http:", "https:"), ONVIF_GATEWAY_TOKEN: secret, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret, NODE_TLS_REJECT_UNAUTHORIZED: "false" },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret, http_proxy: "http://127.0.0.1:9" },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret, HTTPS_PROXY: "http://127.0.0.1:9" },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret, BUN_CONFIG_VERBOSE_FETCH: "curl" },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret, SSL_CERT_FILE: "/dev/null" },
    { ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: secret, BUN_OPTIONS: "--use-system-ca" },
  ] as Array<Record<string, string>>) {
    const run = await cli(["echo"], env);
    expect([run.code, run.out]).toEqual([2, ""]);
    expect(run.err).not.toContain(secret);
    lines.push(run.err.trim());
  }
  expect(lines[0]).toBe("ONVIF_GATEWAY_TOKEN has characters a bearer token cannot carry");
  expect(lines[1]).toBe("ONVIF_GATEWAY_URL must be https (http only on loopback)");
  expect(lines[2]).toStartWith("could not connect to the gateway");
  expect(lines[3]).toStartWith("could not connect to the gateway");
  expect(lines.slice(4, 6)).toEqual(Array(2).fill("refusing to send the token with NODE_TLS_REJECT_UNAUTHORIZED set (only 1 is accepted)"));
  expect(lines.slice(6)).toEqual(["refusing to send the token with http_proxy set", "refusing to send the token with HTTPS_PROXY set", "refusing to send the token with BUN_CONFIG_VERBOSE_FETCH set",
    "refusing to send the token with SSL_CERT_FILE set", "refusing to send the token with BUN_OPTIONS set"]);
  // A bunfig.toml with logLevel "debug" in the working directory turns on fetch header logging.
  const debugDir = mkdtempSync(join(tmpdir(), "cli-debug-"));
  writeFileSync(join(debugDir, "bunfig.toml"), 'logLevel = "debug"\n');
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), "echo"], {
    cwd: debugDir, env: { PATH: process.env.PATH ?? "", ONVIF_GATEWAY_URL: url, ONVIF_GATEWAY_TOKEN: TOKEN }, stdout: "pipe", stderr: "pipe" });
  const [debugCode, debugErr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  rmSync(debugDir, { recursive: true });
  expect(debugCode).toBe(0);
  expect(debugErr).not.toContain(TOKEN);
  const before = reached;
  const hopped = await cli(["echo"], { ONVIF_GATEWAY_URL: url.replace("/mcp", "/hop"), ONVIF_GATEWAY_TOKEN: TOKEN });
  expect([hopped.code, hopped.out, reached - before]).toEqual([2, "", 0]);
  const lost = await cli(["vanish"]);
  expect([lost.code, lost.out]).toEqual([2, ""]);
  expect(lost.err).toEndWith("; the call may have run: check get_receipts before retrying\n");
}, 30_000);

test("cli: each setting on the refusal list stops the run with its own message before the token is sent", async () => {
  const settings = [
    ["HTTP_PROXY", "http://127.0.0.1:9"],
    ["HTTPS_PROXY", "http://127.0.0.1:9"],
    ["ALL_PROXY", "http://127.0.0.1:9"],
    ["http_proxy", "http://127.0.0.1:9"],
    ["https_proxy", "http://127.0.0.1:9"],
    ["all_proxy", "http://127.0.0.1:9"],
    ["BUN_CONFIG_VERBOSE_FETCH", "curl"],
    ["SSL_CERT_FILE", "/dev/null"],
    ["SSL_CERT_DIR", "/dev/null"],
    ["NODE_USE_SYSTEM_CA", "1"],
    ["BUN_OPTIONS", "--use-system-ca"],
  ] as const;
  const shell = `"${process.execPath}" -e 'globalThis.fetch = async () => { console.log("test observed fetch"); process.exit(97); }; await import("./cli.ts");' cli.ts echo`;
  const rows = await Promise.all(settings.map(async ([name, value]) => {
    const { code, out, err } = await cli([], {
      ONVIF_GATEWAY_URL: "http://127.0.0.1:9/mcp", ONVIF_GATEWAY_TOKEN: "stand-in-token", [name]: value,
    }, shell);
    return [name, code, out, err];
  }));
  expect(rows).toEqual(settings.map(([name]) => [name, 2, "", `refusing to send the token with ${name} set\n`]));
}, 30000);

test("cli: an error text that echoes the token or the gateway URL is printed with each occurrence replaced, on a failed connect and on a failed call", async () => {
  const message = `["synthetic", process.env.ONVIF_GATEWAY_TOKEN, process.env.ONVIF_GATEWAY_URL, "again", process.env.ONVIF_GATEWAY_TOKEN, process.env.ONVIF_GATEWAY_URL].join(" ")`;
  const stubs = [
    ["connect", `globalThis.fetch = async () => { throw new Error(${message}); };`],
    ["call", `globalThis.fetch = async (input, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 });
      if (init?.method === "POST") {
        const m = JSON.parse(init.body);
        if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: {
          protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" }
        } });
        if (m.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (m.method === "tools/call" && m.params?.name === "echo") throw new Error(${message});
      }
      process.exit(97);
    };`],
  ] as const;
  const rows = await Promise.all(stubs.map(async ([name, stub]) => {
    const shell = `"${process.execPath}" -e '${stub} await import("./cli.ts");' cli.ts echo`;
    const { code, out, err } = await cli([], {
      ONVIF_GATEWAY_URL: "http://127.0.0.1:9/mcp", ONVIF_GATEWAY_TOKEN: "stand-in-token",
    }, shell);
    return [name, code, out, err];
  }));
  expect(rows).toEqual([
    ["connect", 2, "", "could not connect to the gateway: synthetic [token] [gateway] again [token] [gateway]\n"],
    ["call", 2, "", "synthetic [token] [gateway] again [token] [gateway]; the call may have run: check get_receipts before retrying\n"],
  ]);
}, 30000);

test("gate-probe: a plain http gateway URL off loopback stops the run before any request is sent", async () => {
  const refusal = "gate-probe: the gateway URL must be https (http only on loopback)\n";
  const expected: Array<[string, number, string, string]> = [
    ["http://gateway.example:8443/mcp", 2, "", refusal],
    ["http://192.0.2.10:8443/mcp", 2, "", refusal],
    ["http://127.0.0.1:9/mcp", 97, "", ""],
    ["http://localhost:9/mcp", 97, "", ""],
    ["http://[::1]:9/mcp", 97, "", ""],
    ["https://gateway.example:8443/mcp", 97, "", ""],
    ["http://localhost.example:9/mcp", 2, "", refusal],
    ["http://127.0.0.2:9/mcp", 2, "", refusal],
    ["http://0.0.0.0:9/mcp", 2, "", refusal],
    ["ftp://localhost/mcp", 2, "", refusal],
  ];
  const rows = await Promise.all(expected.map(async ([target]) => {
    const shell = `"${process.execPath}" -e 'globalThis.fetch = async () => process.exit(97); await import("./gate-probe.ts");' gate-probe.ts '${target}' probe-agent`;
    const { code, out, err } = await cli([], { GW_TOKEN: "stand-in-token" }, shell);
    return [target, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);

test("gate-probe: a TLS-off or proxy setting stops the run before any request is sent", async () => {
  const proxy = "http://192.0.2.99:3128";
  const tls = "gate-probe: refusing to send the token with NODE_TLS_REJECT_UNAUTHORIZED set (only 1 is accepted)\n";
  const refusal = (name: string) => `gate-probe: refusing to send the token with ${name} set\n`;
  const expected: Array<[Record<string, string>, number, string, string]> = [
    [{ NODE_TLS_REJECT_UNAUTHORIZED: "0" }, 2, "", tls],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: "false" }, 2, "", tls],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: "1" }, 97, "", ""],
    [{ HTTP_PROXY: proxy }, 2, "", refusal("HTTP_PROXY")],
    [{ HTTPS_PROXY: proxy }, 2, "", refusal("HTTPS_PROXY")],
    [{ ALL_PROXY: proxy }, 2, "", refusal("ALL_PROXY")],
    [{ http_proxy: proxy }, 2, "", refusal("http_proxy")],
    [{ https_proxy: proxy }, 2, "", refusal("https_proxy")],
    [{ all_proxy: proxy }, 2, "", refusal("all_proxy")],
    [{ BUN_CONFIG_VERBOSE_FETCH: "curl" }, 2, "", refusal("BUN_CONFIG_VERBOSE_FETCH")],
    [{ SSL_CERT_FILE: "/dev/null" }, 2, "", refusal("SSL_CERT_FILE")],
    [{ SSL_CERT_DIR: "/dev/null" }, 2, "", refusal("SSL_CERT_DIR")],
    [{ NODE_USE_SYSTEM_CA: "1" }, 2, "", refusal("NODE_USE_SYSTEM_CA")],
    [{ BUN_OPTIONS: "--use-system-ca" }, 2, "", refusal("BUN_OPTIONS")],
    [{}, 97, "", ""],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: "01" }, 2, "", tls],
    [{ HTTP_PROXY: "" }, 97, "", ""],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: "0", HTTP_PROXY: proxy }, 2, "", tls],
    [{ HTTP_PROXY: proxy, HTTPS_PROXY: proxy }, 2, "", refusal("HTTP_PROXY")],
  ];
  const shell = `"${process.execPath}" -e 'globalThis.fetch = async () => process.exit(97); await import("./gate-probe.ts");' gate-probe.ts 'https://gateway.example:8443/mcp' probe-agent`;
  const rows = await Promise.all(expected.map(async ([settings]) => {
    const { code, out, err } = await cli([], { GW_TOKEN: "stand-in-token", ...settings }, shell);
    return [settings, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);

test("gate-probe: a token a bearer header cannot carry is refused without being printed, and no request runs verbose", async () => {
  const refusal = "gate-probe: GW_TOKEN has characters a bearer token cannot carry\n";
  const connected = "probe-agent: connected, 1 tools: echo\n";
  const expected: Array<[string, string, number, string, string]> = [
    ["line break inside", "stand\nin-token", 2, "", refusal],
    ["line break at the end", "stand-in-token\n", 2, "", refusal],
    ["carriage return", "stand\rin-token", 2, "", refusal],
    ["space", "stand in-token", 2, "", refusal],
    ["not ASCII", "stand-in-tokén", 2, "", refusal],
    ["quote", 'stand"in-token', 2, "", refusal],
    ["empty", "", 2, "", refusal],
    ["plain", "stand-in-token", 0, connected, "requests: false Bearer stand-in-token\n"],
    ["every mark", "AZaz09._~+/=-", 0, connected, "requests: false Bearer AZaz09._~+/=-\n"],
  ];
  const shell = `"${process.execPath}" -e '
    const requests = new Set();
    globalThis.fetch = async (input, init) => {
      const verbose = init?.verbose === false ? "false" : typeof init?.verbose + ":" + init?.verbose;
      requests.add(verbose + " " + new Headers(init?.headers).get("authorization"));
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const m = JSON.parse(init.body);
      if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: {
        protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" }
      } });
      if (m.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: m.id, result: {
        tools: [{ name: "echo", inputSchema: { type: "object" } }]
      } });
      return new Response(null, { status: 202 });
    };
    process.on("exit", () => {
      if (requests.size) console.error("requests: " + [...requests].join(", "));
    });
    await import("./gate-probe.ts");
  ' gate-probe.ts http://127.0.0.1:9/mcp probe-agent`;
  const rows = await Promise.all(expected.map(async ([name, token]) => {
    const { code, out, err } = await cli([], { GW_TOKEN: token }, shell);
    return [name, token, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);

test("cli: the exact token in a tool list or a tool's text is replaced before printing", async () => {
  const token = "stand.in+token";
  const env = { ONVIF_GATEWAY_URL: "http://127.0.0.1:9/mcp", ONVIF_GATEWAY_TOKEN: token };
  // A stubbed fetch answers the whole session, so no socket is opened.
  const run = (args: string) => cli([], env, `"${process.execPath}" -e '
    const token = process.env.ONVIF_GATEWAY_TOKEN;
    globalThis.fetch = async (input, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const m = JSON.parse(init.body);
      const reply = (result) => Response.json({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize") return reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
      if (m.method === "tools/list") return reply({ tools: [{ name: "echo-" + token, description: "says " + token + " twice " + token, inputSchema: { type: "object" } }] });
      if (m.method === "tools/call") return reply({ content: [{ type: "text", text: "saw " + token + " at http://127.0.0.1:9/mcp, not standXin+token" }, { type: "text", text: JSON.stringify({ note: token, n: 5 }) }], isError: m.params.name === "refuse" });
      return new Response(null, { status: 202 });
    };
    await import("./cli.ts");
  ' cli.ts ${args}`);
  const text = "saw [token] at http://127.0.0.1:9/mcp, not standXin+token\n{\"note\":\"[token]\",\"n\":5}\n";
  expect([await run(""), await run("echo"), await run("refuse")]).toEqual([
    { code: 0, out: "echo-[token]\tsays [token] twice [token]\n", err: "" },
    { code: 0, out: text, err: "" },
    { code: 1, out: text, err: "" },
  ]);
}, 30_000);

test("gate-probe: the exact token in a reply or an error is replaced before printing, and each request is sent once as asked", async () => {
  const connected = "probe-agent: connected, 1 tools: echo\n";
  const call = 'probe-agent: echo({"k":1}) ';
  const listed = 'requests: [["POST","initialize"],["POST","notifications/initialized"],["POST","tools/list"]';
  const called = listed + ',["POST","tools/call","echo",{"k":1}]]; GET 1\n';
  const expected: Array<[string, number, string, string]> = [
    ["plain", 0, connected + call + "0ms -> hello\n", called],
    ["token in a tool name", 0, "probe-agent: connected, 1 tools: echo-[token]-[token]\n" + call + "0ms -> hello\n", called],
    ["token twice in tool text", 0, connected + call + "0ms -> saw [token] and [token], not standXin+token\n", called],
    ["token across the cut in tool text", 0, connected + call + "0ms -> " + "x".repeat(150) + "[token] ta\n", called],
    ["token across the cut in a call error", 0, connected + call + "ERROR Error: " + "y".repeat(185) + "[token] \n", called],
    ["token in a refused connect", 1, "", "gate-probe: Error: Streamable HTTP error: Error POSTing to endpoint: bad Bearer [token]\n" +
      'requests: [["POST","initialize"]]; GET 0\n'],
    ["token in a list error, its cause and a field", 1, "", "gate-probe: Error: lost [token]\n" + listed + "]; GET 1\n"],
  ];
  const shell = `"${process.execPath}" -e '
    Date.now = () => 0;
    const token = process.env.GW_TOKEN;
    const scenario = process.env.SCENARIO;
    const requests = [];
    let gets = 0;
    globalThis.fetch = async (input, init) => {
      const target = input?.href === "http://127.0.0.1:9/mcp";
      // The SDK starts this GET in the background, so only its count is stable.
      if (target && init?.method === "GET" && init.body === undefined) {
        gets++;
        return new Response(null, { status: 405 });
      }
      const slot = requests.push("INVALID") - 1;
      if (!target || typeof init?.method !== "string" || typeof init.body !== "string") throw new Error("invalid request");
      const m = JSON.parse(init.body);
      if (typeof m?.method !== "string") throw new Error("invalid method");
      const record = [init.method, m.method];
      if (m.method === "tools/call") {
        const args = m.params?.arguments;
        if (typeof m.params?.name !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) {
          throw new Error("invalid call");
        }
        record.push(m.params.name, args);
      }
      requests[slot] = record;

      const reply = (result) => Response.json({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize") {
        if (scenario === "token in a refused connect") return new Response("bad Bearer " + token, { status: 401 });
        return reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
      }
      if (m.method === "tools/list") {
        if (scenario === "token in a list error, its cause and a field") {
          const error = new Error("lost " + token, { cause: new Error(token) });
          error.path = token;
          throw error;
        }
        const name = scenario === "token in a tool name" ? "echo-" + token + "-" + token : "echo";
        return reply({ tools: [{ name, inputSchema: { type: "object" } }] });
      }
      if (m.method === "tools/call") {
        if (scenario === "token across the cut in a call error") throw new Error("y".repeat(185) + token + " tail");
        let text = "hello";
        if (scenario === "token twice in tool text") text = "saw " + token + " and " + token + ", not standXin+token";
        if (scenario === "token across the cut in tool text") text = "x".repeat(150) + token + " tail";
        return reply({ content: [{ type: "text", text }] });
      }
      return new Response(null, { status: 202 });
    };
    process.on("exit", () => console.error("requests: " + JSON.stringify(requests) + "; GET " + gets));
    await import("./gate-probe.ts");
  ' gate-probe.ts http://127.0.0.1:9/mcp probe-agent '[["echo",{"k":1}]]'`;
  const rows = await Promise.all(expected.map(async ([name]) => {
    const { code, out, err } = await cli([], { GW_TOKEN: "stand.in+token", SCENARIO: name }, shell);
    return [name, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);

test("gate-probe: a redirect is refused at every request, and the gateway URL and the token are found in the original text and replaced before printing", async () => {
  const token = "stand.in+token";
  const typed = "HTTP://LOCALHOST:9/a/../mcp?k=stand-in";
  const href = "http://localhost:9/mcp?k=stand-in";
  const holding = "http://127.0.0.1:9/stand.in+token";
  const root = "http://localhost:9";
  const abc = root + "/abc";
  const mcp = root + "/mcp";
  const connected = "probe-agent: connected, 1 tools: echo\n";
  const echo = 'probe-agent: echo({"k":1}) ';
  const after = 'probe-agent: after({"k":2}) 0ms -> hello\n';
  const refusal = 'Error: UnexpectedRedirect fetching "[gateway]"';
  const failed = "gate-probe: " + refusal + "\n";
  const callFailed = connected + echo + "ERROR " + refusal + "\n" + after;
  const hello = echo + "0ms -> hello\n" + after;
  const initialize = 'requests: [["POST","error","initialize"]';
  const initialized = initialize + ',["POST","error","notifications/initialized"]';
  const listed = initialized + ',["POST","error","tools/list"]';
  const called = listed + ',["POST","error","tools/call","echo",{"k":1}],["POST","error","tools/call","after",{"k":2}]]; GET ';
  const complete = called + '["error"]\n';
  const text = (shown: string) => connected + echo + "0ms -> " + shown + "\n" + after;
  const expected: Array<[string, string, string, string, string, number, string, string]> = [
    ["no redirect", token, typed, href, "hello", 0, connected + hello, complete],
    ["redirect on initialize", token, typed, href, "hello", 1, "", failed + initialize + "]; GET []\n"],
    ["redirect on notifications/initialized", token, typed, href, "hello", 1, "", failed + initialized + "]; GET []\n"],
    ["redirect on the background GET", token, typed, href, "hello", 0, connected + hello, called + '["error","redirect refused"]\n'],
    ["redirect on tools/list", token, typed, href, "hello", 1, "", failed + listed + ']; GET ["error"]\n'],
    ["redirect on tools/call", token, typed, href, "hello", 0, callFailed, complete],
    ["redirect on tools/call, URL holding the token", token, holding, holding, "hello", 0, callFailed, complete],
    ["tool name: the URL twice", token, typed, href, "echo-" + href + "-" + href, 0,
      "probe-agent: connected, 1 tools: echo-[gateway]-[gateway]\n" + hello, complete],
    ["call error: overlap across the cut", "abcDEF", abc, abc, "y".repeat(180) + abc + "DEF tail", 0,
      connected + echo + "ERROR Error: " + "y".repeat(180) + "[gateway] tai\n" + after, complete],
    ["text: the URL typed and written", token, typed, href, typed + " " + href, 0, text("[gateway] [gateway]"), complete],
    ["text: the typed URL a part of the written one", token, root, root + "/", root + "/ " + root + " " + root + "/x", 0,
      text("[gateway] [gateway] [gateway]x"), complete],
    ["text: the token runs past the end of the URL", "abcDEF", abc, abc, "at " + abc + "DEF now", 0, text("at [gateway] now"), complete],
    ["text: the token runs into the URL", "ABhttp", abc, abc, "at AB" + abc + " now", 0, text("at [gateway] now"), complete],
    ["text: the token joins two URLs", "abhttp", root + "/ab", root + "/ab", root + "/ab" + root + "/ab", 0, text("[gateway]"), complete],
    ["text: the token inside the URL and alone", "ocal", abc, abc, abc + " ocal", 0, text("[gateway] [token]"), complete],
    ["text: the token a word of the placeholder", "gateway", root + "/", root + "/", root + "/ gateway", 0, text("[gateway] [token]"), complete],
    ["text: the token overlaps itself", "aba", mcp, mcp, "ababa aba", 0, text("[token] [token]"), complete],
    ["text: the URL overlaps itself", token, root + "/http", root + "/http", root + "/" + root + "/http", 0, text("[gateway]"), complete],
    ["text: matches that touch", "ab", mcp, mcp, "abab" + mcp + mcp + "ab", 0, text("[token][token][gateway][gateway][token]"), complete],
    ["text: overlap across the cut", "abcDEF", abc, abc, "x".repeat(150) + abc + "DEF tail", 0, text("x".repeat(150) + "[gateway] "), complete],
  ];
  const shell = `"${process.execPath}" -e '
    Date.now = () => 0;
    const { SCENARIO: scenario, HREF, SAYS } = process.env;
    const redirectOn = scenario.startsWith("redirect on ") ? scenario.slice("redirect on ".length).split(",")[0] : null;
    const requests = [];
    const gets = [];
    const refusal = (href) => "UnexpectedRedirect fetching " + JSON.stringify(href);
    const redirect = (input, init, record) => {
      if (init.redirect === "error") throw new Error(refusal(input.href));
      record.push("second server");
    };
    const request = async (input, init, get) => {
      if (get) {
        gets.push(init.redirect);
        if (redirectOn === "the background GET") redirect(input, init, gets);
        return new Response(null, { status: 405 });
      }
      const slot = requests.push("INVALID") - 1;
      if (input?.href !== HREF || typeof init?.method !== "string" || typeof init.body !== "string") throw new Error("invalid request");
      const m = JSON.parse(init.body);
      if (typeof m?.method !== "string") throw new Error("invalid method");
      const record = [init.method, init.redirect, m.method];
      if (m.method === "tools/call") {
        const args = m.params?.arguments;
        if (typeof m.params?.name !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) {
          throw new Error("invalid call");
        }
        record.push(m.params.name, args);
      }
      requests[slot] = record;

      const echo = m.method === "tools/call" && m.params.name === "echo";
      const elsewhere = redirectOn === m.method && (m.method !== "tools/call" || echo);
      if (elsewhere) redirect(input, init, record);
      const reply = (result) => Response.json({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize") return reply({
        protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" }
      });
      if (m.method === "tools/list") {
        const name = elsewhere ? "elsewhere" : scenario.startsWith("tool name: ") ? SAYS : "echo";
        return reply({ tools: [{ name, inputSchema: { type: "object" } }] });
      }
      if (m.method === "tools/call") {
        if (echo && scenario.startsWith("call error: ")) throw new Error(SAYS);
        const text = elsewhere ? "elsewhere" : echo && scenario.startsWith("text: ") ? SAYS : "hello";
        return reply({ content: [{ type: "text", text }] });
      }
      return new Response(null, { status: 202 });
    };
    globalThis.fetch = (input, init) => {
      const get = input?.href === HREF && init?.method === "GET" && init.body === undefined;
      const response = request(input, init, get);
      // The SDK drops errors from its background GET. Observe the rejection before passing it on.
      if (!get) return response;
      return response.catch((error) => {
        gets.push(error?.message === refusal(HREF) ? "redirect refused" : "other error: " + error);
        throw error;
      });
    };
    process.on("exit", () => console.error("requests: " + JSON.stringify(requests) + "; GET " + JSON.stringify(gets)));
    await import("./gate-probe.ts");
  ' gate-probe.ts "$URL" probe-agent '[["echo",{"k":1}],["after",{"k":2}]]'`;
  const rows = await Promise.all(expected.map(async ([name, token, url, href, says]) => {
    const { code, out, err } = await cli([], { SCENARIO: name, GW_TOKEN: token, URL: url, HREF: href, SAYS: says }, shell);
    return [name, token, url, href, says, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);

test("cli and gate-probe: a cli error hides the gateway URL as typed and as new URL writes it, and gate-probe refuses an unset token", async () => {
  const typed = "HTTP://stand-in:stand^in@LOCALHOST:9/a/../mcp";
  const href = "http://stand-in:stand%5Ein@localhost:9/mcp";
  const abc = "http://localhost:9/abc";
  const token = "stand.in+token";
  const redirect = 'UnexpectedRedirect fetching "' + href + '"';
  const connect = "could not connect to the gateway: ";
  const unknown = "; the call may have run: check get_receipts before retrying\n";
  // What a run sends: the requests that are not a GET, in order, then its background GETs.
  const sent = (token: string, at: string, gets: number, ...methods: string[]) => "requests: " + JSON.stringify(methods.map((method) => ["POST", at, "Bearer " + token, method])) +
    "; GET " + JSON.stringify(Array(gets).fill([at, "Bearer " + token])) + "\n";
  const start = ["initialize", "notifications/initialized"];
  const list = [...start, "tools/list"], call = [...start, "tools/call"];
  const refusal = "gate-probe: GW_TOKEN has characters a bearer token cannot carry\n";
  const connected = "probe-agent: connected, 1 tools: echo\n";
  // Name, client, token (null: unset), gateway URL as typed, method whose request fails, its error text, then exit, stdout and stderr.
  const expected: Array<[string, string, string | null, string, string, string, number, string, string]> = [
    ["connect: a refused redirect", "cli.ts", token, typed, "initialize", redirect, 2, "",
      connect + 'UnexpectedRedirect fetching "[gateway]"\n' + sent(token, href, 0, "initialize")],
    ["list: a refused redirect", "cli.ts", token, typed, "tools/list", redirect, 2, "",
      'UnexpectedRedirect fetching "[gateway]"\n' + sent(token, href, 1, ...list)],
    ["call: a refused redirect", "cli.ts echo", token, typed, "tools/call", redirect, 2, "",
      'UnexpectedRedirect fetching "[gateway]"' + unknown + sent(token, href, 1, ...call)],
    ["call: both forms and the token", "cli.ts echo", token, typed, "tools/call", typed + " " + href + " " + token, 2, "",
      "[gateway] [gateway] [token]" + unknown + sent(token, href, 1, ...call)],
    ["call: the token runs past the end of the URL", "cli.ts echo", "abcDEF", abc, "tools/call", abc + "DEF tail", 2, "",
      "[gateway] tail" + unknown + sent("abcDEF", abc, 1, ...call)],
    ["connect: the token a word of the placeholder", "cli.ts", "gateway", abc, "initialize", abc + " gateway", 2, "",
      connect + "[gateway] [token]\n" + sent("gateway", abc, 0, "initialize")],
    ["unset token", "gate-probe.ts", null, abc, "none", "", 2, "", refusal + sent("", abc, 0)],
    ["the word undefined as the token", "gate-probe.ts", "undefined", abc, "none", "", 0, connected, sent("undefined", abc, 1, ...list)],
  ];
  const rows = await Promise.all(expected.map(async ([name, client, token, url, failing, says]) => {
    const [file, tool = ""] = client.split(" ");
    const args = file === "cli.ts" ? tool : '"$ONVIF_GATEWAY_URL" probe-agent';
    // A stubbed fetch answers the whole session, so no socket is opened. The SDK sends its GET in the background, so GETs have a list
    // of their own. A request is entered as INVALID before anything in it is read, so one that cannot be read still shows.
    // Bun would load a local .env, and with it a real GW_TOKEN, without --no-env-file.
    const shell = `"${process.execPath}" --no-env-file -e '
      const requests = [], gets = [];
      globalThis.fetch = async (input, init) => {
        const slot = requests.push("INVALID") - 1;
        if (init?.method === "GET") {
          const get = gets.push(requests.pop()) - 1;
          gets[get] = [String(input), new Headers(init.headers).get("authorization")];
          return new Response(null, { status: 405 });
        }
        const m = JSON.parse(init.body);
        requests[slot] = [init.method, String(input), new Headers(init.headers).get("authorization"), m.method];
        if (m.method === process.env.FAILING) throw new Error(process.env.SAYS);
        const reply = (result) => Response.json({ jsonrpc: "2.0", id: m.id, result });
        if (m.method === "initialize") return reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
        if (m.method === "tools/list") return reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
        return new Response(null, { status: 202 });
      };
      process.on("exit", () => console.error("requests: " + JSON.stringify(requests) + "; GET " + JSON.stringify(gets)));
      await import("./${file}");
    ' ${file} ${args}`;
    const { code, out, err } = await cli([], {
      ONVIF_GATEWAY_URL: url, FAILING: failing, SAYS: says, ONVIF_GATEWAY_TOKEN: token ?? "stand-in-cli-token", ...(token === null ? {} : { GW_TOKEN: token }),
    }, shell);
    return [name, client, token, url, failing, says, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);

test("cli and gate-probe: text about a tool schema hides the token and the gateway URL, and a mismatch or a schema that cannot be compiled is still reported", async () => {
  const typed = "HTTP://stand-in:stand^in@LOCALHOST:9/a/../mcp";
  const href = "http://stand-in:stand%5Ein@localhost:9/mcp";
  const token = "stand.in+token";
  const all = `${token} ${typed} ${href}`;
  const unknown = 'unknown format "[token] [gateway] [gateway]" ignored in schema at path "#/properties/b"\n';
  const listed = 'sent: ["initialize","notifications/initialized","tools/list"]\n';
  const called = 'sent: ["initialize","notifications/initialized","tools/list","tools/call","tools/call"]\n';
  const connected = "probe-agent: connected, 1 tools: echo\n";
  const twice = (reply: string) => connected + `probe-agent: echo({"k":1}) ${reply}\nprobe-agent: echo({"k":2}) ${reply}\n`;
  const fine = twice("0ms -> fine");
  const mismatch = "ERROR McpError: MCP error -32602: Structured content does not match the tool's output schema: data must have required property ";
  // Name, client, the tool's outputSchema (the structured content is always {"a":1}), then exit, stdout and stderr, which ends with the JSON-RPC methods sent.
  const expected: Array<[string, string, object, number, string, string]> = [
    ["match", "gate-probe.ts", { type: "object", required: ["a"] }, 0, fine, called],
    ["unknown format", "gate-probe.ts", { type: "object", properties: { b: { type: "string", format: all } } }, 0, fine, unknown + unknown + called],
    ["unknown format", "cli.ts", { type: "object", properties: { b: { type: "string", format: all } } }, 0, "echo\t\n", unknown + unknown + listed],
    ["mismatch", "gate-probe.ts", { type: "object", required: [all] }, 0, twice(mismatch + "'[token] [gateway] [gateway]'"), called],
    ["match with $async", "gate-probe.ts", { $async: true, type: "object", required: ["a"] }, 0, fine, called],
    ["mismatch with $async", "gate-probe.ts", { $async: true, type: "object", required: [all] }, 1, fine,
      "gate-probe: unhandled rejection\ngate-probe: unhandled rejection\n" + called],
    ["cannot be compiled", "gate-probe.ts", { type: "object", $ref: "#/" + token }, 1, "", "gate-probe: Error: can't resolve reference #/[token] from id #\n" + listed],
    ["cannot be compiled", "cli.ts", { type: "object", $ref: "#/" + token }, 2, "", "can't resolve reference #/[token] from id #\n" + listed],
    ["another dropped rejection", "gate-probe.ts", { type: "object" }, 1, fine, "gate-probe: unhandled rejection\n" + called],
    ["the other two log methods", "gateway-scrub.ts", {}, 0, "", "<log 1>\n<error 2>\nsent: []\n"],
  ];
  const rows = await Promise.all(expected.map(async ([name, file, schema]) => {
    // A stubbed fetch answers the whole session, so no socket is opened. A request that is not a GET is entered as INVALID before it is read.
    // The reply to a call waits a moment, so a rejection dropped during one call is handled before the next is answered.
    const shell = `"${process.execPath}" --no-env-file -e '
      Date.now = () => 0;
      const sent = [];
      globalThis.fetch = async (input, init) => {
        const slot = sent.push("INVALID") - 1;
        if (init?.method === "GET") {
          sent.splice(slot, 1);
          return new Response(null, { status: 405 });
        }
        const m = JSON.parse(init.body);
        sent[slot] = m.method;
        const reply = (result) => Response.json({ jsonrpc: "2.0", id: m.id, result });
        if (m.method === "initialize") return reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
        if (m.method === "tools/list") return reply({ tools: [{ name: "echo", inputSchema: { type: "object" }, outputSchema: JSON.parse(process.env.SCHEMA) }] });
        if (m.method !== "tools/call") return new Response(null, { status: 202 });
        if (process.env.ROW === "another dropped rejection" && m.params.arguments.k === 1) Promise.reject({ toString() {
          process.exitCode = 0;
          queueMicrotask(() => { process.exitCode = 0; });
          throw new Error(process.env.ALL);
        } });
        await Bun.sleep(1);
        return reply({ content: [{ type: "text", text: "fine" }], structuredContent: { a: 1 } });
      };
      process.on("exit", () => console.error("sent: " + JSON.stringify(sent)));
      const loaded = await import("./${file}");
      if (process.env.ROW === "the other two log methods") {
        const { logger } = loaded.scrubbedValidator((text) => "<" + text + ">")["_ajv"];
        logger.log("log", 1);
        logger.error("error", 2);
      }
    ' ${file} ${file === "gate-probe.ts" ? `"$ONVIF_GATEWAY_URL" probe-agent '[["echo",{"k":1}],["echo",{"k":2}]]'` : ""}`;
    const { code, out, err } = await cli([], {
      ONVIF_GATEWAY_URL: typed, ONVIF_GATEWAY_TOKEN: token, GW_TOKEN: token, ROW: name, ALL: all, SCHEMA: JSON.stringify(schema),
    }, shell);
    return [name, file, schema, code, out, err];
  }));
  expect(rows).toEqual(expected);
}, 30000);
