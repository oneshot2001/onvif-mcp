#!/usr/bin/env bun
// Shell client for an onvif-mcp gateway actor: one tool call per run, the exit status taken
// from the reply. It never starts a server: the gateway's one process per agent keeps the
// rate limiter and AAR state that a per-run server would reset.
// Exit 0 = the call succeeded, 1 = the reply has isError (every DENIED reply, and tool
// failures), 2 = usage, input, auth, connection or timeout error.
// Needs ONVIF_GATEWAY_URL and ONVIF_GATEWAY_TOKEN; a private CA goes in NODE_EXTRA_CA_CERTS.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { gatewayScrub, scrubbedValidator } from "./gateway-scrub";

const USAGE = "usage: bun cli.ts                              list the tools\n" +
  "       bun cli.ts <tool> [--name value | --name=value ...]   (a value that parses as JSON is sent as JSON, else as text)\n" +
  "       bun cli.ts <tool> '<json object>' | -            (JSON object as an argument or on stdin)\n" +
  "env:   ONVIF_GATEWAY_URL, ONVIF_GATEWAY_TOKEN (required); NODE_EXTRA_CA_CERTS for a private CA";
const fail = (message: string): never => { console.error(message); process.exit(2); };

const url = process.env.ONVIF_GATEWAY_URL, token = process.env.ONVIF_GATEWAY_TOKEN;
if (!url || !token) fail(USAGE);
// The tool list and tool text hide the exact token only. A connect error, a list or call error other than a timeout (fixed text),
// and what the schema library logs about a listed tool's schema go through scrub, below.
const hideToken = (text: string) => text.split(token!).join("[token]");
if (!/^[A-Za-z0-9._~+/=-]+$/.test(token!)) fail("ONVIF_GATEWAY_TOKEN has characters a bearer token cannot carry");
let target: URL;
try { target = new URL(url!); } catch { fail("ONVIF_GATEWAY_URL is not a URL"); }
const scrub = gatewayScrub(target!.href, url!, token!);
// The token goes out with the first request, so the CLI, not the gateway, refuses an
// unprotected channel: https off loopback, and never with certificate checks turned off.
const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(target!.hostname);
if (target!.protocol !== "https:" && !(target!.protocol === "http:" && loopback)) fail("ONVIF_GATEWAY_URL must be https (http only on loopback)");
// Any value but unset or "1" may turn certificate checks off ("0" and "false" both do in Bun).
const tlsCheck = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
if (tlsCheck !== undefined && tlsCheck !== "1") fail("refusing to send the token with NODE_TLS_REJECT_UNAUTHORIZED set (only 1 is accepted)");
// Settings that route fetch through a proxy, swap or widen the trusted CAs, or print request
// headers would carry the token past the checks above (Bun 1.3.5; NODE_EXTRA_CA_CERTS is the
// documented way to trust the gateway's CA). BUN_OPTIONS can select any of them.
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "BUN_CONFIG_VERBOSE_FETCH",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_USE_SYSTEM_CA", "BUN_OPTIONS"]) {
  if (process.env[name]) fail(`refusing to send the token with ${name} set`);
}

const [tool, ...rest] = process.argv.slice(2);
let args: Record<string, unknown> = {};
if (rest.length === 1 && (rest[0] === "-" || rest[0]!.trimStart().startsWith("{"))) {
  let parsed: unknown;
  try { parsed = JSON.parse(rest[0] === "-" ? await Bun.stdin.text() : rest[0]!); } catch { fail("input is not valid JSON"); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) fail("input must be a JSON object");
  args = parsed as Record<string, unknown>;
} else {
  const entries: Array<[string, unknown]> = [];
  for (let i = 0; i < rest.length; i++) {
    const option = rest[i]!;
    const eq = option.indexOf("=");
    const name = eq === -1 ? option.slice(2) : option.slice(2, eq);
    const value = eq === -1 ? rest[++i] : option.slice(eq + 1);
    // A space-separated value may not look like the next option; --name=--literal sends one.
    if (!option.startsWith("--") || name === "" || value === undefined || (eq === -1 && value.startsWith("--"))) fail(USAGE);
    let parsedValue: unknown = value;
    try { parsedValue = JSON.parse(value!); } catch { /* not JSON: send as text */ }
    entries.push([name, parsedValue]);
  }
  args = Object.fromEntries(entries);
}

const client = new Client({ name: "onvif-cli", version: "0.1.0" }, { jsonSchemaValidator: scrubbedValidator(scrub) });
try {
  await client.connect(new StreamableHTTPClientTransport(target!, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    // A redirect would resend the call's arguments to wherever it points; verbose: false keeps
    // a debug logLevel (bunfig.toml) from printing the Authorization header.
    fetch: (input, init) => fetch(input, { ...init, redirect: "error", verbose: false }),
  }));
} catch (e) { fail(`could not connect to the gateway: ${scrub((e as Error).message)}`); }

let code = 0;
try {
  if (tool === undefined) {
    for (const t of (await client.listTools()).tools) console.log(hideToken(`${t.name}\t${(t.description ?? "").split("\n")[0]}`));
  } else {
    // A preset recall can poll the camera for ~50 s before replying (gate-probe.ts uses the same 120 s).
    const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000 });
    console.log(hideToken((result.content as Array<{ type: string; text?: string }>).filter((part) => part.type === "text").map((part) => part.text).join("\n")));
    if (result.isError === true) code = 1;
  }
} catch (e) {
  // Once a tool call is sent, a lost reply does not mean it did not run: never retry blind.
  const after = tool === undefined ? "" : "; the call may have run: check get_receipts before retrying";
  console.error(`${e instanceof McpError && e.code === ErrorCode.RequestTimeout ? "no reply in time" : scrub((e as Error).message)}${after}`);
  code = 2;
} finally {
  await client.close();
}
process.exit(code);
