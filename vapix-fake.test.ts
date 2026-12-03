import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSeed, startVapixFake, type FakeAuth, type VapixFake } from "./vapix-fake";
import { differences, request, seedParams, type Reply } from "./vapix-fake-compare";
import { parseParams } from "./vapix-params";

const seed = loadSeed(new URL("./fixtures/twin/p3285.json", import.meta.url).pathname);
const PASSWORD = "fake-test-pw-7f3a";
const NAME = "action=list&group=ImageSource.I0.Name";
let fake: VapixFake | undefined;
afterEach(() => { fake?.stop(); fake = undefined; });
const start = (auth: FakeAuth) => (fake = startVapixFake({ seed, auth, user: "root", password: PASSWORD }));
const call = (client: "anonymous" | "basic" | "digest" | "wrong-password", query: string) => request(fake!.url, undefined, client, "root", PASSWORD, query);

describe("basic-only (P3285 over HTTPS since 2026-11-28)", () => {
  test("anonymous and digest clients get the Basic challenge; Basic reads", async () => {
    start("basic-only");
    for (const client of ["anonymous", "digest", "wrong-password"] as const) {
      const r = await call(client, NAME);
      expect(r.status).toBe("401");
      expect(r.wwwAuthenticate).toBe(`Basic realm="${seed.realm}"`);
    }
    expect(await call("basic", NAME)).toMatchObject({ status: "200", body: "ImageSource.I0.Name=Camera\n" });
  });

  test("an update persists and reads back; group listings parse with the server's own parser", async () => {
    start("basic-only");
    expect((await call("basic", "action=update&ImageSource.I0.Name=Camera+FK1")).body).toBe("OK\n");
    expect((await call("basic", NAME)).body).toBe("ImageSource.I0.Name=Camera FK1\n");
    expect(parseParams((await call("basic", "action=list&group=Brand")).body)["Brand.ProdNbr"]).toBe("P3285-LVE");
  });

  test("an update naming an unknown parameter changes nothing", async () => {
    start("basic-only");
    const r = await call("basic", "action=update&ImageSource.I0.Name=X&Nope.Missing=1");
    expect(r.body).toStartWith("# Error:");
    expect(fake!.params.get("ImageSource.I0.Name")).toBe("Camera");
  });

  test("read-only groups refuse updates; unsupported requests say so", async () => {
    start("basic-only");
    expect((await call("basic", "action=update&Properties.Firmware.Version=99.0")).body).toStartWith("# Error: read-only");
    expect((await call("basic", "action=update&Brand.ProdNbr=X")).body).toStartWith("# Error: read-only");
    expect(fake!.params.get("Properties.Firmware.Version")).toBe("12.7.61");
    expect((await call("basic", "action=list&group=ImageSource.*.Name")).body).toContain("not supported by the fake");
    const auth = `Basic ${Buffer.from(`root:${PASSWORD}`).toString("base64")}`;
    expect((await fetch(`${fake!.url}/axis-cgi/param.cgi`, { method: "POST", headers: { authorization: auth }, body: "action=list&group=Brand" })).status).toBe(405);
  });
});

describe("anonymous-view (P3285 before 2026-11-28)", () => {
  test("reproduces the fleet-keeper fault-write failure: digest never authenticates, the update is dropped", async () => {
    start("anonymous-view");
    expect(await call("digest", NAME)).toMatchObject({ status: "200", body: "ImageSource.I0.Name=Camera\n" });
    expect((await call("digest", "action=update&ImageSource.I0.Name=Camera+FK1")).body).toBe("");
    expect(fake!.params.get("ImageSource.I0.Name")).toBe("Camera");
    expect((await call("basic", "action=update&ImageSource.I0.Name=Camera+FK1")).body).toBe("OK\n");
    expect(fake!.params.get("ImageSource.I0.Name")).toBe("Camera FK1");
  });
});

describe("digest", () => {
  test("curl --digest authenticates; Basic gets a Digest challenge", async () => {
    start("digest");
    expect(await call("digest", NAME)).toMatchObject({ status: "200", body: "ImageSource.I0.Name=Camera\n" });
    const r = await call("basic", NAME);
    expect(r.status).toBe("401");
    expect(r.wwwAuthenticate).toStartWith(`Digest realm="${seed.realm}"`);
    expect(await request(fake!.url, undefined, "digest", "root", "not-the-password", NAME)).toMatchObject({ status: "401" });
  });
});

test("a Digest authorization is bound to the request it was computed for", async () => {
  start("digest");
  const nonce = /nonce="([^"]+)"/.exec((await fetch(`${fake!.url}/axis-cgi/param.cgi?${NAME}`)).headers.get("www-authenticate") ?? "")![1]!;
  const md5 = (s: string) => new Bun.CryptoHasher("md5").update(s).digest("hex");
  const uri = `/axis-cgi/param.cgi?${NAME}`;
  const response = md5(`${md5(`root:${seed.realm}:${PASSWORD}`)}:${nonce}:00000001:c0ffee:auth:${md5(`GET:${uri}`)}`);
  const authorization = `Digest username="root", realm="${seed.realm}", nonce="${nonce}", uri="${uri}", qop=auth, nc=00000001, cnonce="c0ffee", response="${response}"`;
  expect((await fetch(`${fake!.url}${uri}`, { headers: { authorization } })).status).toBe(200);
  const replay = await fetch(`${fake!.url}/axis-cgi/param.cgi?action=update&ImageSource.I0.Name=X`, { headers: { authorization } });
  expect(replay.status).toBe(401);
  const noUri = authorization.replace(` uri="${uri}",`, "");
  expect((await fetch(`${fake!.url}${uri}`, { headers: { authorization: noUri } })).status).toBe(401);
  const lookalike = authorization.replace(` uri="${uri}",`, ` example-uri="${uri}",`);
  expect((await fetch(`${fake!.url}${uri}`, { headers: { authorization: lookalike } })).status).toBe(401);
  expect(fake!.params.get("ImageSource.I0.Name")).toBe("Camera");
});

describe("compare script guards", () => {
  const script = new URL("./vapix-fake-compare.ts", import.meta.url).pathname;
  test("refuses a camera base that is not a bare pinned-HTTPS origin, before any request", async () => {
    for (const base of ["https://192.0.2.1/axis-cgi/param.cgi?action=update&a=b#", "http://192.0.2.1", "https://u:p@192.0.2.1", "https://192.0.2.1/#x"]) {
      const p = Bun.spawn(["bun", script, "capture", "--base", base, "--pin", "sha256//AAAA"], { env: { ...process.env, CAM_PASSWORD: "x" }, stdout: "pipe", stderr: "pipe" });
      expect(await p.exited).toBe(2);
    }
    const noPin = Bun.spawn(["bun", script, "capture", "--base", "https://192.0.2.1"], { env: { ...process.env, CAM_PASSWORD: "x" }, stdout: "pipe", stderr: "pipe" });
    expect(await noPin.exited).toBe(2);
  });

  test("diff never counts a probe with no reply as a match", () => {
    const none: Reply = { curlExit: 7, status: "000", wwwAuthenticate: "", contentType: "", body: "" };
    expect(differences(none, { ...none })).toEqual(["curlExit"]);
    const ok: Reply = { ...none, curlExit: 0, status: "200" };
    expect(differences(ok, { ...ok })).toEqual([]);
  });

  test("curl gets the password on stdin only: not in argv or its environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "curl-shim-"));
    const pathBefore = process.env.PATH;
    try {
      writeFileSync(join(dir, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\nenv > "${dir}/env"\ncat > "${dir}/stdin"\nprintf 200\n`, { mode: 0o755 });
      process.env.PATH = `${dir}:${pathBefore}`;
      process.env.CAM_PASSWORD = "env-marker-91c2";
      await request("https://192.0.2.1", "sha256//AAAA", "basic", "root", "stdin-marker-5d7e", NAME);
      expect(readFileSync(join(dir, "argv"), "utf8")).not.toContain("stdin-marker-5d7e");
      expect(readFileSync(join(dir, "env"), "utf8")).not.toContain("marker");
      expect(readFileSync(join(dir, "stdin"), "utf8")).toContain("stdin-marker-5d7e");
      await expect(request("https://192.0.2.1", "sha256//AAAA", "basic", "root", "a\nb", NAME)).rejects.toThrow("CR, LF or NUL");
    } finally {
      process.env.PATH = pathBefore;
      delete process.env.CAM_PASSWORD;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("capture refuses a reply that is not valid UTF-8 and keeps UTF-8 text intact", () => {
  expect(seedParams(Buffer.from("Image.I0.Name=Caf\u00e9\n", "utf8").toString("latin1"))).toEqual({ "Image.I0.Name": "Caf\u00e9" });
  expect(() => seedParams(Buffer.from([...Buffer.from("Image.I0.Name=Caf"), 0xe9, 0x0a]).toString("latin1"))).toThrow();
});

describe("faults", () => {
  test("unauthorized refuses good credentials", async () => {
    start("basic-only").fault = "unauthorized";
    expect((await call("basic", NAME)).status).toBe("401");
  });

  test("malformed cuts the reply in half", async () => {
    start("basic-only").fault = "malformed";
    expect(await call("basic", NAME)).toMatchObject({ status: "200", body: "ImageSource.I" });
  });

  test("timeout never answers, past Bun's default ~12 s drop", async () => {
    start("basic-only").fault = "timeout";
    const p = Bun.spawn(["curl", "-q", "-s", "--max-time", "14", `${fake!.url}/axis-cgi/param.cgi?${NAME}`]);
    expect(await p.exited).toBe(28); // 52 = connection dropped, not a hang
  }, 20_000);
});

test("the fake's password never appears in a reply", async () => {
  for (const auth of ["basic-only", "anonymous-view", "digest"] as const) {
    start(auth);
    for (const client of ["anonymous", "basic", "digest", "wrong-password"] as const) {
      for (const q of [NAME, "action=list", "action=update&Image.I0.Name=x", "action=bogus", ""]) {
        expect(JSON.stringify(await call(client, q))).not.toContain(PASSWORD);
      }
    }
    fake!.stop(); fake = undefined;
  }
});
