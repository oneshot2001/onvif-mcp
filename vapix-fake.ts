// Seeded, stateful fake of an Axis camera's VAPIX param.cgi, for tests that need a
// camera whose state they control (planted drift, auth quirks, broken replies).
// Wire format and auth behaviour were diffed against a P3285-LVE on AXIS OS 12.7.61
// (vapix-fake-compare.ts); anything marked "not measured" was not. Not supported: POST,
// group wildcards ("ImageSource.*.Name"), and any CGI other than param.cgi; each answers
// with a line saying so rather than a reply that looks like the camera's.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

// basic-only: the P3285 over HTTPS since 2026-11-28 (anonymous 401, Basic 200, Digest 401).
// anonymous-view: the P3285 before 2026-11-28. A request without credentials is answered,
//   so curl --digest never authenticates; an anonymous update gets an empty body.
// digest: a camera that offers Digest only. Nonces never go stale (not modelled).
export type FakeAuth = "basic-only" | "anonymous-view" | "digest";
// unauthorized: 401 even with good credentials. timeout: never answers.
// malformed: the normal reply cut in half, as a truncated read would leave it.
export type FakeFault = "none" | "unauthorized" | "timeout" | "malformed";
export type FakeSeed = { realm: string; params: Record<string, string> };
export type VapixFake = { url: string; params: Map<string, string>; fault: FakeFault; stop(): void };

const UNAUTHORIZED_HTML = `<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">
<html><head>
<title>401 Unauthorized</title>
</head><body>
<h1>Unauthorized</h1>
<p>This server could not verify that you
are authorized to access the document
requested.  Either you supplied the wrong
credentials (e.g., bad password), or your
browser doesn't understand how to supply
the credentials required.</p>
</body></html>
`;

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function loadSeed(path: string): FakeSeed {
  return JSON.parse(readFileSync(path, "utf8")) as FakeSeed;
}

export function startVapixFake(opts: { seed: FakeSeed; auth: FakeAuth; user: string; password: string; port?: number }): VapixFake {
  if (opts.password === "") throw new Error("fake camera password must not be empty");
  const params = new Map(Object.entries(opts.seed.params));
  const nonces = new Set<string>();
  const realm = opts.seed.realm;
  let hang: Array<() => void> = [];

  function authState(req: Request, uri: string): "user" | "anonymous" | "deny" {
    const h = req.headers.get("authorization") ?? "";
    if (opts.auth !== "digest" && h.startsWith("Basic ")) {
      return same(Buffer.from(h.slice(6), "base64").toString(), `${opts.user}:${opts.password}`) ? "user" : "deny";
    }
    if (opts.auth === "digest" && h.startsWith("Digest ")) {
      const f = Object.fromEntries([...h.slice(7).matchAll(/(?:^|,)\s*([\w-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]*))/g)].map((m) => [m[1]!, m[2] ?? m[3] ?? ""]));
      if (f.username !== opts.user || f.realm !== realm || !nonces.has(f.nonce ?? "") || f.uri !== uri || f.qop !== "auth") return "deny";
      // Hashed over the URI actually requested, so an authorization can't be replayed elsewhere.
      const ha1 = md5(`${opts.user}:${realm}:${opts.password}`);
      const expected = md5(`${ha1}:${f.nonce}:${f.nc}:${f.cnonce}:auth:${md5(`${req.method}:${uri}`)}`);
      return same(f.response ?? "", expected) ? "user" : "deny";
    }
    return h === "" && opts.auth === "anonymous-view" ? "anonymous" : "deny";
  }

  function challenge(): Response {
    let scheme = `Basic realm="${realm}"`;
    if (opts.auth === "digest") {
      const nonce = randomBytes(16).toString("hex");
      nonces.add(nonce);
      scheme = `Digest realm="${realm}", nonce="${nonce}", algorithm=MD5, qop="auth"`;
    }
    return new Response(UNAUTHORIZED_HTML, { status: 401, headers: { "www-authenticate": scheme, "content-type": "text/html; charset=iso-8859-1" } });
  }

  function paramReply(q: URLSearchParams, who: "user" | "anonymous"): string {
    const action = q.get("action");
    if (action === null) return "action must be specified\n";
    if (action === "list") {
      const groups = q.get("group")?.split(",") ?? [""];
      if (groups.some((g) => g.includes("*"))) return "# Error: group wildcards are not supported by the fake\n";
      const lines: string[] = [];
      for (const g of groups) {
        const exact = params.get(g);
        if (exact !== undefined) { lines.push(`${g}=${exact}`); continue; }
        const children = [...params].filter(([k]) => g === "" || k.startsWith(`${g}.`));
        if (children.length === 0) lines.push(`# Error: Error -1 getting param in group '${g}'`);
        for (const [k, v] of children) lines.push(`root.${k}=${v}`);
      }
      return lines.map((l) => `${l}\n`).join("");
    }
    if (action === "update") {
      // Not measured on hardware: the anonymous update's status code (the 2026-11 pilot
      // logged only its empty body) and every reply below except "OK".
      if (who === "anonymous") return "";
      const updates = [...q].filter(([k]) => k !== "action");
      const unknown = updates.find(([k]) => !params.has(k));
      if (unknown !== undefined) return `# Error: unknown parameter '${unknown[0]}' (fake reply, not measured)\n`;
      // Brand and Properties are read-only on Axis cameras.
      const readOnly = updates.find(([k]) => k.startsWith("Brand.") || k.startsWith("Properties."));
      if (readOnly !== undefined) return `# Error: read-only parameter '${readOnly[0]}' (fake reply, not measured)\n`;
      for (const [k, v] of updates) params.set(k, v);
      return "OK\n";
    }
    return `# Request failed: No action specified (${action})`; // no trailing newline on 12.7.61
  }

  const fake: VapixFake = {
    url: "",
    params,
    fault: "none",
    stop() {
      for (const release of hang) release();
      hang = [];
      server.stop(true);
    },
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    idleTimeout: 0, // default drops a pending request at ~12 s (curl exit 52); the timeout fault must hang
    fetch(req) {
      const u = new URL(req.url);
      if (fake.fault === "timeout") return new Promise<Response>((resolve) => { hang.push(() => resolve(new Response("", { status: 503 }))); });
      if (u.pathname !== "/axis-cgi/param.cgi") return new Response("Not Found\n", { status: 404 });
      if (req.method !== "GET") return new Response("only GET is supported by the fake\n", { status: 405 });
      const who = authState(req, u.pathname + u.search);
      if (who === "deny" || fake.fault === "unauthorized") return challenge();
      let body = paramReply(u.searchParams, who);
      if (fake.fault === "malformed") body = body.slice(0, Math.floor(body.length / 2));
      return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}

// bun vapix-fake.ts --seed fixtures/twin/p3285.json --auth basic-only [--port N] [--fault F]
// User from FAKE_CAM_USER (default root); password from FAKE_CAM_PASSWORD (required).
if (import.meta.main) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const password = process.env.FAKE_CAM_PASSWORD ?? "";
  if (password === "") { console.error("set FAKE_CAM_PASSWORD (a test password, never a real camera's)"); process.exit(1); }
  const auth = arg("auth") ?? "basic-only", fault = arg("fault") ?? "none";
  if (!["basic-only", "anonymous-view", "digest"].includes(auth) || !["none", "unauthorized", "timeout", "malformed"].includes(fault)) {
    console.error("--auth basic-only|anonymous-view|digest, --fault none|unauthorized|timeout|malformed"); process.exit(1);
  }
  const fake = startVapixFake({
    seed: loadSeed(arg("seed") ?? "fixtures/twin/p3285.json"),
    auth: auth as FakeAuth,
    user: process.env.FAKE_CAM_USER ?? "root",
    password,
    port: arg("port") === undefined ? undefined : Number(arg("port")),
  });
  fake.fault = fault as FakeFault;
  console.log(`vapix fake listening on ${fake.url}`);
}
