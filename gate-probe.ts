// gate-probe: deterministic Streamable HTTP client for the gateway (physec network plan P1 gate).
// Usage: GW_TOKEN=... bun gate-probe.ts https://<gateway>:<port>/mcp <agent> '[["list_cameras",{}]]'  (CA via NODE_EXTRA_CA_CERTS). The token is read from the environment; where a listed tool name, tool text or the error of a failed connect, tool list or call repeats it exactly, its match is replaced with [token]. Gateway URL matches and overlapping matches that include one are replaced with [gateway].
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const [url, agent] = [process.argv[2]!, process.argv[3]!];
const token = process.env.GW_TOKEN!;
if (!/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
  console.error("gate-probe: GW_TOKEN has characters a bearer token cannot carry");
  process.exit(2);
}
const calls: Array<[string, Record<string, unknown>]> = JSON.parse(process.argv[4] ?? "[]");
const target = new URL(url);
const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(target.hostname);
if (target.protocol !== "https:" && !(target.protocol === "http:" && loopback)) {
  console.error("gate-probe: the gateway URL must be https (http only on loopback)");
  process.exit(2);
}
const tlsCheck = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
if (tlsCheck !== undefined && tlsCheck !== "1") {
  console.error("gate-probe: refusing to send the token with NODE_TLS_REJECT_UNAUTHORIZED set (only 1 is accepted)");
  process.exit(2);
}
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "BUN_CONFIG_VERBOSE_FETCH",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_USE_SYSTEM_CA", "BUN_OPTIONS"]) {
  if (process.env[name]) {
    console.error(`gate-probe: refusing to send the token with ${name} set`);
    process.exit(2);
  }
}
const transport = new StreamableHTTPClientTransport(target, {
  requestInit: { headers: { authorization: `Bearer ${token}` } },
  // A redirect can resend a call's arguments to wherever it points and print that server's answers as the gateway's.
  // A debug logLevel in a bunfig.toml would make fetch print the authorization header.
  fetch: (input, init) => fetch(input, { ...init, redirect: "error", verbose: false }),
});
const client = new Client({ name: `gate-probe-${agent}`, version: "0" });
// Replace before cutting: a cut through the token or the URL would leave part of it. When fetch refuses a redirect, its
// message holds the URL as target.href writes it (Bun 1.3.5), not as typed. Matches are looked for in the text as it
// came, never in a placeholder, and matches that overlap are replaced as one.
const hidden = [[target.href, "[gateway]"], [url, "[gateway]"], [token, "[token]"]] as const;
const scrub = (text: string) => {
  let out = "";
  for (let at = 0, end = 0; at < text.length; at = end) {
    let label = "";
    end = at + 1;
    // Each match moves the end, so one that starts before it joins the same stretch.
    for (let i = at; i < end; i++) for (const [value, name] of hidden) {
      if (!value || !text.startsWith(value, i)) continue; // an unset token matches nothing
      end = Math.max(end, i + value.length);
      if (label !== "[gateway]") label = name;
    }
    out += label || text[at];
  }
  return out;
};
let tools: string[] = [];
try {
  await client.connect(transport);
  tools = (await client.listTools()).tools.map((t) => scrub(t.name));
} catch (e) {
  // Only the error's string form: uncaught, its stack, cause and other fields would be printed too.
  console.error(`gate-probe: ${scrub(String(e))}`);
  process.exit(1);
}
console.log(`${agent}: connected, ${tools.length} tools: ${tools.join(",")}`);
for (const [name, args] of calls) {
  const t0 = Date.now();
  try {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    const text = (r.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join(" ").replace(/\s+/g, " ");
    const image = (r.content as any[]).find((c) => c.type === "image");
    console.log(`${agent}: ${name}(${JSON.stringify(args)}) ${Date.now() - t0}ms -> ${scrub(text).slice(0, 160)}${image ? ` [image ${image.data.length} b64 chars]` : ""}`);
  } catch (e) { console.log(`${agent}: ${name}(${JSON.stringify(args)}) ERROR ${scrub(String(e)).slice(0, 200)}`); }
}
await client.close();
