// Seed the VAPIX fake from a real camera and diff the two, read-only (param.cgi list only;
// this script never sends an update to the camera).
//   CAM_PASSWORD=… bun vapix-fake-compare.ts capture --base https://<ip> --pin sha256//… --out fixtures/twin/p3285.json
//   CAM_PASSWORD=… bun vapix-fake-compare.ts diff --base https://<ip> --pin sha256//… --seed fixtures/twin/p3285.json --auth basic-only
// The camera password comes from CAM_PASSWORD and reaches curl on stdin only; the fake
// gets a random password of its own. Basic-auth cameras only: the content probes and
// capture log in with Basic, so a Digest-only camera is not supported here.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadSeed, startVapixFake, type FakeAuth } from "./vapix-fake";
import { hasLineBreakOrNul, validatePin } from "./curl-args";

type Client = "anonymous" | "basic" | "digest" | "wrong-password";
export type Reply = { curlExit: number; status: string; wwwAuthenticate: string; contentType: string; body: string };

const SEED_GROUPS = ["Brand", "Properties.Firmware.Version", "ImageSource.I0.Name", "Image.I0.Name"];
const PROBES: Array<[Client, string]> = [
  ["anonymous", "action=list&group=ImageSource.I0.Name"],
  ["basic", "action=list&group=ImageSource.I0.Name"],
  ["digest", "action=list&group=ImageSource.I0.Name"],
  ["wrong-password", "action=list&group=Brand"],
  ["basic", "action=list&group=Image.I0.Name"],
  ["basic", "action=list&group=Brand"],
  ["basic", "action=list&group=Brand.ProdNbr,Properties.Firmware.Version"],
  ["basic", "action=list&group=Nope.Missing"],
  ["basic", "action=list&group=ImageSource.I0.Name,Nope.Missing"],
  ["basic", "action=bogus"],
  ["basic", ""],
];

// Async: the fake runs in this process, so a blocking spawn would starve its server.
export async function request(base: string, pin: string | undefined, client: Client, user: string, password: string, query: string): Promise<Reply> {
  const dir = mkdtempSync(join(tmpdir(), "vapix-compare-"));
  try {
    const args = ["curl", "-q", "-sk", "--globoff", "--noproxy", "*", "--max-time", "10", "-D", join(dir, "h"), "-o", join(dir, "b"), "-w", "%{http_code}"];
    if (pin !== undefined) args.push("--pinnedpubkey", pin);
    let stdin = "";
    if (hasLineBreakOrNul(user) || hasLineBreakOrNul(password)) throw new Error("credential refused: CR, LF or NUL");
    if (client !== "anonymous") {
      const pw = client === "wrong-password" ? `${password}-wrong` : password;
      args.push(client === "digest" ? "--digest" : "--basic", "--config", "-");
      stdin = `user = "${`${user}:${pw}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\n`;
    }
    args.push(`${base}/axis-cgi/param.cgi${query === "" ? "" : `?${query}`}`);
    // Explicit env: curl must not inherit CAM_PASSWORD.
    const p = Bun.spawn(args, { stdin: Buffer.from(stdin), stdout: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    const status = await new Response(p.stdout).text();
    const curlExit = await p.exited;
    // -D holds every response of a digest exchange; the last block is the answer.
    let raw = "";
    try { raw = readFileSync(join(dir, "h"), "utf8"); } catch { /* no response: curl failed before headers */ }
    const blocks = raw.split(/\r?\n\r?\n/).filter((b) => b.startsWith("HTTP/"));
    // Every instance of a header, joined; bodies as latin1 so each byte compares as itself.
    const header = (name: string) => (blocks.at(-1) ?? "").split(/\r?\n/).filter((l) => l.toLowerCase().startsWith(`${name}:`)).map((l) => l.slice(name.length + 1).trim()).join("\n");
    let body = "";
    try { body = readFileSync(join(dir, "b"), "latin1"); } catch { /* no body written */ }
    return { curlExit, status, wwwAuthenticate: header("www-authenticate"), contentType: header("content-type"), body };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Fields that differ; a probe where either side got no reply never counts as a match.
export function differences(real: Reply, mock: Reply): Array<keyof Reply> {
  const bad = (Object.keys(real) as Array<keyof Reply>).filter((k) => real[k] !== mock[k]);
  if ((real.curlExit !== 0 || mock.curlExit !== 0) && !bad.includes("curlExit")) bad.push("curlExit");
  return bad;
}

// The seed holds text and the fake serves it as UTF-8, so a reply that isn't valid UTF-8
// can't be replayed byte for byte: refuse it rather than write a lossy seed.
export function seedParams(latin1Body: string): Record<string, string> {
  return parseList(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(latin1Body, "latin1")));
}

export function parseList(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0 && !line.startsWith("#")) out[line.slice(0, i).replace(/^root\./, "")] = line.slice(i + 1);
  }
  return out;
}

if (import.meta.main) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const mode = process.argv[2], pin = arg("pin"), auth = arg("auth") ?? "basic-only";
  const user = process.env.CAM_USER ?? "root", password = process.env.CAM_PASSWORD ?? "";
  // The camera is reached over pinned HTTPS only (Basic is sent preemptively), at a bare
  // origin, so nothing a caller passes can turn a probe into another request.
  let base: string | undefined;
  try {
    const u = new URL(arg("base") ?? "");
    validatePin(pin);
    if (u.protocol === "https:" && pin !== undefined && u.pathname === "/" && u.search === "" && u.hash === "" && u.username === "" && u.password === "") base = u.origin;
  } catch { /* usage below */ }
  if ((mode !== "capture" && mode !== "diff") || base === undefined || password === "" || !["basic-only", "anonymous-view"].includes(auth)) {
    console.error("usage: CAM_PASSWORD=… bun vapix-fake-compare.ts capture|diff --base https://<camera> --pin sha256//… (--out <file> | --seed <file> [--auth basic-only|anonymous-view])");
    process.exit(2);
  }
  if (mode === "capture") {
    // The realm comes from a 401 Basic challenge. Ask anonymously first; only a camera that
    // answers anonymous reads costs a failed login (which counts toward Axis login blocking).
    let probe = await request(base, pin, "anonymous", user, password, "action=list&group=Brand");
    if (probe.status === "200") probe = await request(base, pin, "wrong-password", user, password, "action=list&group=Brand");
    const realm = probe.curlExit === 0 && probe.status === "401" ? /realm="([^"]*)"/.exec(probe.wwwAuthenticate)?.[1] : undefined;
    const r = await request(base, pin, "basic", user, password, `action=list&group=${SEED_GROUPS.join(",")}`);
    let params: Record<string, string>;
    try { params = seedParams(r.body); } catch { console.error("capture failed: reply is not valid UTF-8; seed not written"); process.exit(1); }
    const missing = SEED_GROUPS.filter((g) => !Object.keys(params).some((k) => k === g || k.startsWith(`${g}.`)));
    if (r.curlExit !== 0 || r.status !== "200" || realm === undefined || r.body.includes("# Error") || missing.length > 0
        || !r.body.endsWith("\n") || r.body.includes("\r")) { // a cut-off last line or CRLF would seed wrong values
      console.error(`capture failed: curl exit ${r.curlExit}, status ${r.status}, realm ${realm ?? "none"}, missing ${missing.join(",") || "none"}, complete LF lines ${r.body.endsWith("\n") && !r.body.includes("\r")}; seed not written`);
      process.exit(1);
    }
    writeFileSync(arg("out") ?? "fixtures/twin/seed.json", `${JSON.stringify({ realm, params }, null, 2)}\n`);
    console.log(`captured ${Object.keys(params).length} params, realm ${realm}`);
  } else {
    const firmware = parseList((await request(base, pin, "basic", user, password, "action=list&group=Properties.Firmware.Version")).body)["Properties.Firmware.Version"] ?? "unknown";
    const fakePassword = randomBytes(12).toString("hex");
    const fake = startVapixFake({ seed: loadSeed(arg("seed") ?? "fixtures/twin/seed.json"), auth: auth as FakeAuth, user, password: fakePassword });
    let diffs = 0;
    try {
      console.log(`camera ${base} firmware ${firmware} vs fake (${auth})`);
      for (const [client, query] of PROBES) {
        const real = await request(base, pin, client, user, password, query);
        const mock = await request(fake.url, undefined, client, user, fakePassword, query);
        const bad = differences(real, mock);
        diffs += bad.length === 0 ? 0 : 1;
        console.log(`${bad.length === 0 ? "MATCH" : "DIFF "} ${client.padEnd(14)} ${query || "(no query)"}`);
        for (const k of bad) console.log(`        ${k}: camera ${JSON.stringify(real[k])} | fake ${JSON.stringify(mock[k])}`);
      }
    } finally {
      fake.stop();
    }
    console.log(`${PROBES.length - diffs}/${PROBES.length} probes match`);
    process.exit(diffs === 0 ? 0 : 1);
  }
}
