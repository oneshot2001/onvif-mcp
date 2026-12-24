import { expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeInvisible } from "./device-text";

test("fleet report: refusals, rows and states for clock_check and config_drift over signed stand-in chains", async () => {
  const expected = [
    ["sweep", 0, ["report", "from ok", "expected cameras: 2", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 2, fail 0, could not read 0, not applicable 0, not run 2", 1, "seq 6 hash h6", "not checked", true,
      "q1 clock_check pass seq 2 ts 2026-12-18T00:00:00.000Z hash h2 entry abababababab earlier -",
      "q1 config_drift pass seq 3 ts 2026-12-18T00:00:00.001Z hash h3 entry none earlier -",
      "q2 clock_check not run", "q2 config_drift not run"]],
    ["detail-edited", 1, ["refused", "chain-verify", "2"]],
    ["cut-after-pass", 1, ["refused", "expect-head", "-"]],
    ["expect-head-ok", 0, ["report", "from ok", "expected cameras: 1", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 0, fail 1, could not read 0, not applicable 0, not run 1", 0, "seq 2 hash h2", "checked 2", true,
      "q1 clock_check fail seq 2 ts 2026-12-18T02:00:00Z hash h2 entry none earlier -", "q1 config_drift not run"]],
    ["expect-head-wrong-hash", 1, ["refused", "expect-head", "-"]],
    ["expect-head-earlier", 0, ["report", "from ok", "expected cameras: 1", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 0, fail 1, could not read 0, not applicable 0, not run 1", 0, "seq 2 hash h2", "checked 1", true,
      "q1 clock_check fail seq 2 ts 2026-12-18T02:00:00Z hash h2 entry none earlier -", "q1 config_drift not run"]],
    ["empty-chain", 0, ["report", "from ok", "expected cameras: 1", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 0, fail 0, could not read 0, not applicable 0, not run 2", 0, "seq 0 hash genesis", "not checked", true,
      "q1 clock_check not run", "q1 config_drift not run"]],
    ["key-text", 1, ["refused", "key-pem", "-"]],
    ["key-private", 1, ["refused", "key-pem", "-"]],
    ["key-plus-x", 1, ["refused", "key-pem", "-"]],
    ["key-plus-zero", 1, ["refused", "key-spki", "-"]],
    ["key-split", 1, ["refused", "key-read", "-"]],
    ["key-fifo", 1, ["refused", "key-read", "-"]],
    ["key-symlink", 1, ["refused", "key-read", "-"]],
    ["key-extra-padding", 1, ["refused", "key-type", "-"]],
    ["cameras-fifo", 1, ["refused", "cameras", "-"]],
    ["chain-missing", 1, ["refused", "chain-read", "-"]],
    ["chain-fifo", 1, ["refused", "chain-read", "-"]],
    ["bogus-ts-later", 1, ["refused", "chain-record", "2"]],
    ["entry-number", 1, ["refused", "chain-record", "1"]],
    ["entry-short", 1, ["refused", "chain-record", "1"]],
    ["entry-array", 1, ["refused", "chain-record", "1"]],
    ["clock", 0, ["report", "from ok", "expected cameras: 8", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 2, fail 2, could not read 4, not applicable 0, not run 8", 0, "seq 8 hash h8", "not checked", true,
      "k1 clock_check pass seq 1 ts 2026-12-18T01:00:00Z hash h1 entry none earlier -", "k1 config_drift not run",
      "k2 clock_check fail seq 2 ts 2026-12-18T01:00:00Z hash h2 entry none earlier -", "k2 config_drift not run",
      "k3 clock_check fail seq 3 ts 2026-12-18T01:00:00Z hash h3 entry none earlier -", "k3 config_drift not run",
      "k4 clock_check could not read seq 4 ts 2026-12-18T01:00:00Z hash h4 entry none earlier -", "k4 config_drift not run",
      "k5 clock_check could not read seq 5 ts 2026-12-18T01:00:00Z hash h5 entry none earlier -", "k5 config_drift not run",
      "k6 clock_check could not read seq 6 ts 2026-12-18T01:00:00Z hash h6 entry none earlier -", "k6 config_drift not run",
      "k7 clock_check could not read seq 7 ts 2026-12-18T01:00:00Z hash h7 entry none earlier -", "k7 config_drift not run",
      "k8 clock_check pass seq 8 ts 2026-12-18T01:00:00Z hash h8 entry none earlier -", "k8 config_drift not run"]],
    ["drift", 0, ["report", "from ok", "expected cameras: 7", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 1, fail 2, could not read 2, not applicable 2, not run 7", 0, "seq 7 hash h7", "not checked", true,
      "d1 clock_check not run", "d1 config_drift pass seq 1 ts 2026-12-18T02:00:00Z hash h1 entry none earlier -",
      "d2 clock_check not run", "d2 config_drift fail seq 2 ts 2026-12-18T02:00:00Z hash h2 entry none earlier -",
      "d3 clock_check not run", "d3 config_drift fail seq 3 ts 2026-12-18T02:00:00Z hash h3 entry none earlier -",
      "d4 clock_check not run", "d4 config_drift not applicable seq 4 ts 2026-12-18T02:00:00Z hash h4 entry none earlier -",
      "d5 clock_check not run", "d5 config_drift could not read seq 5 ts 2026-12-18T02:00:00Z hash h5 entry none earlier -",
      "d6 clock_check not run", "d6 config_drift not applicable seq 6 ts 2026-12-18T02:00:00Z hash h6 entry none earlier -",
      "d7 clock_check not run", "d7 config_drift could not read seq 7 ts 2026-12-18T02:00:00Z hash h7 entry none earlier -"]],
    ["earlier", 0, ["report", "from ok", "expected cameras: 1", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 1, fail 1, could not read 0, not applicable 0, not run 0", 0, "seq 5 hash h5", "not checked", true,
      "q1 clock_check pass seq 2 ts 2026-12-18T02:00:00Z hash h2 entry none earlier could not read/1/2026-12-18T01:00:00Z/none",
      "q1 config_drift fail seq 5 ts 2026-12-18T05:00:00Z hash h5 entry none earlier fail/3/2026-12-18T03:00:00Z/cdcdcdcdcdcd"]],
    ["seq-not-ts", 0, ["report", "from ok", "expected cameras: 1", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 0, fail 1, could not read 0, not applicable 0, not run 1", 0, "seq 2 hash h2", "not checked", true,
      "q1 clock_check fail seq 2 ts 2026-12-18T01:00:00Z hash h2 entry none earlier -", "q1 config_drift not run"]],
    ["other-deny", 0, ["report", "from ok", "expected cameras: 1", 'agent: "sweep"', "window: ts >= 2026-12-18T00:00:00Z", "checks ok",
      "states: pass 1, fail 0, could not read 0, not applicable 0, not run 1", 0, "seq 2 hash h2", "not checked", true,
      "q1 clock_check pass seq 1 ts 2026-12-18T01:00:00Z hash h1 entry none earlier -", "q1 config_drift not run"]],
    ["since-feb30", 1, ["refused", "since", "-"]],
    ["since-no-z", 1, ["refused", "since", "-"]],
    ["bad-cameras", 1, ["refused", "cameras", "-"]],
    ["usage-missing-value", 2, ["usage"]],
    ["usage-unknown", 2, ["usage"]],
    ["usage-duplicate", 2, ["usage"]],
    ["usage-no-since", 2, ["usage"]],
  ];

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const der = publicKey.export({ type: "spki", format: "der" });
  const body = der.toString("base64");
  const since = "2026-12-18T00:00:00Z";
  const hour = (n: number) => `2026-12-18T0${n}:00:00Z`;
  const record = (tool: string, camera: string, detail: string, ts: string, id = "sweep", decision = "allow") => ({
    ts, principal: { role: "agent", type: "service", id }, action: { tool, params: { camera } },
    camera_entry_sha256: null, decision, detail,
  });
  const clock = (camera = "q1", reading = "+0.5 s (±1 s)", ts = hour(1), id = "sweep") =>
    record("clock_check", camera, `${camera} clock: observed ${reading} against this host's system clock (host sync not checked; ± covers the request round trip and whole-second camera time only)`, ts, id);
  const zero = "drift: 0 changed, 0 added, 0 removed";
  const drift = (camera: string, detail = zero, ts = hour(2)) => record("config_drift", camera, detail, ts);
  const sweep = [
    { ts: "2026-12-18T00:30:00Z", agent: "sweep", tool: "list_cameras", params: {}, decision: "allow", detail: "returned 2 cameras" },
    { ...clock(), ts: "2026-12-18T00:00:00.000Z", camera_entry_sha256: "ab".repeat(32) },
    drift("q1", zero, "2026-12-18T00:00:00.001Z"),
    clock("q2", "+0.5 s (±1 s)", "2026-12-17T23:00:00Z"),
    drift("Q2", zero, hour(3)), clock("q2", "+0.5 s (±1 s)", hour(4), "other"),
  ];
  const pair = [clock(), clock("q1", "+9 s (±1 s)", hour(2))];
  const readings = ["+4 s (±1 s)", "+4.001 s (±1 s)", "-4.5 s (±1 s)", "+0.1 s (±0.5 s)", "+1e999 s (±1 s)", "+1 s (±1 s) extra", "0.5 s (±1 s)", "+4e-1 s (±1 s)"];
  const details = [zero, "drift: 0 changed, 0 added, 231 removed", "drift: 0 changed, 3 added, 0 removed",
    "no baseline", "fetch FAILED", "camera not in policy", "drift: 00 changed, 0 added, 0 removed"];
  type Case = {
    name: string; cameras?: string[]; records?: object[]; edit?: boolean; cut?: boolean;
    checkpoint?: [number, number]; key?: string; fifo?: "key" | "cameras" | "chain"; symlink?: boolean;
    missing?: boolean; since?: string; flags?: string[]; args?: string[];
  };
  const cases: Case[] = [
    { name: "sweep", cameras: ["q1", "q2"], records: sweep },
    { name: "detail-edited", cameras: ["q1", "q2"], records: sweep, edit: true },
    { name: "cut-after-pass", records: pair, cut: true, checkpoint: [2, 2] },
    { name: "expect-head-ok", records: pair, checkpoint: [2, 2] },
    { name: "expect-head-wrong-hash", records: pair, checkpoint: [2, 1] },
    { name: "expect-head-earlier", records: pair, checkpoint: [1, 1] },
    { name: "empty-chain" },
    { name: "key-text", key: "not a key\n" },
    { name: "key-private", key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
    { name: "key-plus-x", key: pem + "x\n" },
    { name: "key-plus-zero", key: pem.replace(body, Buffer.concat([der, Buffer.alloc(1)]).toString("base64")) },
    { name: "key-split", key: pem.replace(body, body.slice(0, 48).replace(/.{3}/g, "$&\n") + body.slice(48)) },
    { name: "key-fifo", fifo: "key" },
    { name: "key-symlink", symlink: true },
    { name: "key-extra-padding", key: pem.replace(body, body + "=") },
    { name: "cameras-fifo", fifo: "cameras" },
    { name: "chain-missing", missing: true },
    { name: "chain-fifo", fifo: "chain" },
    { name: "bogus-ts-later", records: [clock(), clock("q1", "+9 s (±1 s)", "bogus")] },
    { name: "entry-number", records: [{ ...clock(), camera_entry_sha256: 42 }] },
    { name: "entry-short", records: [{ ...clock(), camera_entry_sha256: "abc" }] },
    { name: "entry-array", records: [{ ...clock(), camera_entry_sha256: ["ab".repeat(32)] }] },
    { name: "clock", cameras: readings.map((_, i) => `k${i + 1}`), records: readings.map((r, i) => clock(`k${i + 1}`, r)) },
    { name: "drift", cameras: details.map((_, i) => `d${i + 1}`), records: details.map((d, i) =>
      record("config_drift", `d${i + 1}`, d, hour(2), "sweep", i === 5 ? "deny" : "allow")) },
    { name: "earlier", records: [
      record("clock_check", "q1", "q1 clock read FAILED: timeout", hour(1)), clock("q1", "+0.5 s (±1 s)", hour(2)),
      { ...drift("q1", "drift: 1 changed, 0 added, 0 removed", hour(3)), camera_entry_sha256: "cd".repeat(32) },
      drift("q1", zero, hour(4)), drift("q1", "drift: 2 changed, 0 added, 0 removed", hour(5)),
    ] },
    { name: "seq-not-ts", records: [clock("q1", "+0.5 s (±1 s)", hour(5)), clock("q1", "+9 s (±1 s)")] },
    { name: "other-deny", records: [clock(), record("clock_check", "q1", "camera not in policy", hour(2), "other", "deny")] },
    { name: "since-feb30", since: "2026-02-30T00:00:00Z" },
    { name: "since-no-z", since: "2026-12-18T00:00:00" },
    { name: "bad-cameras", cameras: ["bad id"] },
    { name: "usage-missing-value", args: ["--agent", "--key", "--since", since] },
    { name: "usage-unknown", flags: ["--verbose"] },
    { name: "usage-duplicate", flags: ["--agent", "sweep"] },
    { name: "usage-no-since", args: ["--agent", "sweep"] },
  ];

  const quote = (s: string) => escapeInvisible(JSON.stringify(s));
  const footer = "A snapshot shows what the camera returned at that moment. It does not show that the camera ran the whole time or that recordings are intact. Clock offsets were measured by the onvif-mcp server against its own host clock at capture time; that host's sync was not checked. Rows join on camera id; a camera replaced under the same id inherits its history.";
  const malformed = (line: string) => `malformed: ${line}`;
  function report(stdout: string, from: string, hashes: string[], checkpoint?: string) {
    const lines = stdout.split("\n");
    const [source = "", cameras = "", agent = "", window = "", checks = "", states = "", old = "", head = "", completeness = ""] = lines;
    const hashName = (hash: string) => {
      const index = hashes.indexOf(hash);
      return index < 0 ? hash : `h${index + 1}`;
    };
    const three = checks === "checks: clock_check, config_drift, get_snapshot";
    const two = checks === "checks: clock_check, config_drift (get_snapshot is not reported by this version)";
    const count = /^expected cameras: (\d+)$/.exec(cameras);
    const totals = /^states: pass (\d+), fail (\d+), could not read (\d+), not applicable (\d+), not run (\d+)$/.exec(states);
    const legacy = /^old-format records in window, not read: (\d+)$/.exec(old);
    const tip = /^chain head: seq (\d+) hash ([0-9a-f]{64}|genesis)$/.exec(head);
    const complete = checkpoint === undefined
      ? completeness === "completeness not checked" ? "not checked" : malformed(completeness)
      : completeness === `chain contains ${checkpoint}; completeness after seq ${checkpoint.split(":")[0]} not checked` ? `checked ${checkpoint.split(":")[0]}` : malformed(completeness);

    const rows: string[] = [];
    const snapshots = new Set<string>();
    const state = /^(pass|fail|could not read|not applicable)$/;
    const entry = /^entry ([0-9a-f]{12}|none)$/;
    let earlierAllowed = false;
    let pending: string | undefined;
    for (const line of lines.slice(10, -3)) {
      const fields = line.split("  ");
      const [camera = "", check = "", result = "", seq = "", ts = "", hash = "", digest = ""] = fields;
      if (earlierAllowed && fields.length === 6 && camera === "" && check === "earlier" && state.test(result)
          && /^seq \d+$/.test(seq) && /^ts .+$/.test(ts) && entry.test(hash)) {
        const last = rows.pop()!;
        const item = [result, seq.slice(4), ts.slice(3), hash.slice(6)].join("/");
        rows.push((last.endsWith(" -") ? last.slice(0, -1) : last + ";") + item);
        continue;
      }
      earlierAllowed = false;
      if (pending !== undefined) {
        const wanted = pending;
        pending = undefined;
        if (line === `${wanted}  get_snapshot  not run` && !snapshots.has(wanted)) {
          snapshots.add(wanted);
          continue;
        }
        rows.push(`malformed: no get_snapshot row for ${wanted}`);
      }
      if (!camera || (check !== "clock_check" && check !== "config_drift")) {
        rows.push(malformed(line));
        continue;
      }
      if (fields.length === 3 && result === "not run") {
        rows.push(`${camera} ${check} not run`);
      } else if (fields.length >= 8 && state.test(result) && /^seq \d+$/.test(seq) && /^ts .+$/.test(ts)
          && /^hash [0-9a-f]{64}$/.test(hash) && entry.test(digest) && fields.slice(7).join("  ").length > 0) {
        rows.push(`${camera} ${check} ${result} ${seq} ${ts} hash ${hashName(hash.slice(5))} ${digest} earlier -`);
        earlierAllowed = true;
      } else {
        rows.push(malformed(line));
        continue;
      }
      if (three && check === "config_drift") pending = camera;
    }
    if (pending !== undefined) rows.push(`malformed: no get_snapshot row for ${pending}`);
    if (three && snapshots.size !== Number(count?.[1])) rows.push(`malformed: ${snapshots.size} get_snapshot rows`);
    return [
      "report", source === from ? "from ok" : malformed(source), count ? cameras : malformed(cameras),
      agent === 'agent: "sweep"' ? agent : malformed(agent), window === "window: ts >= 2026-12-18T00:00:00Z" ? window : malformed(window),
      two || three ? "checks ok" : malformed(checks),
      totals ? `states: pass ${totals[1]}, fail ${totals[2]}, could not read ${totals[3]}, not applicable ${totals[4]}, not run ${Number(totals[5]) - snapshots.size}` : malformed(states),
      legacy ? Number(legacy[1]) : malformed(old), tip ? `seq ${tip[1]} hash ${hashName(tip[2]!)}` : malformed(head), complete,
      lines[9] === "" && lines.at(-3) === "" && lines.at(-2) === footer && lines.at(-1) === "", ...rows,
    ];
  }

  const fifo = (file: string) => {
    const made = Bun.spawnSync(["mkfifo", file]);
    if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);
  };
  async function run(root: string, c: Case) {
    const dir = join(root, c.name);
    mkdirSync(dir);
    const cameras = join(dir, "cameras.json"), chain = join(dir, "chain.jsonl"), key = join(dir, "receipt.pub");
    const entry = { base: "http://camera.invalid", user: "standin", credKey: "standin-camera", ptz: false, protocol: "vapix" };
    if (c.fifo === "cameras") fifo(cameras);
    else writeFileSync(cameras, JSON.stringify(Object.fromEntries((c.cameras ?? ["q1"]).map(id => [id, entry]))));
    if (c.fifo === "key") fifo(key);
    else if (c.symlink) {
      writeFileSync(join(dir, "target"), pem);
      symlinkSync("target", key);
    } else writeFileSync(key, c.key ?? pem);

    const hashes: string[] = [];
    const lines = (c.records ?? []).map((body, i) => {
      const unsigned = { seq: i + 1, ...body, prev: hashes.at(-1) ?? "genesis" };
      const hash = createHash("sha256").update(JSON.stringify(unsigned)).digest("hex");
      const sig = sign(null, Buffer.from(hash), privateKey).toString("base64");
      hashes.push(hash);
      return JSON.stringify({ ...unsigned, hash, sig }) + "\n";
    });
    if (c.edit) lines[1] = lines[1]!.replace("+0.5 s", "+0.2 s");
    if (c.cut) lines.pop();
    if (c.fifo === "chain") fifo(chain);
    else if (!c.missing) writeFileSync(chain, lines.join(""));

    const checkpoint = c.checkpoint && `${c.checkpoint[0]}:${hashes[c.checkpoint[1] - 1]}`;
    const args = c.args ?? ["--agent", "sweep", "--since", c.since ?? since, "--cameras", cameras, "--chain", chain, "--key", key,
      ...(checkpoint ? ["--expect-head", checkpoint] : []), ...c.flags ?? []];
    const child = Bun.spawn([process.execPath, "--no-install", join(import.meta.dir, "fleet-report.ts"), ...args],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, TZ: "UTC" } });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    try {
      const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (child.signalCode === "SIGKILL") return [c.name, "timeout", []];
      if (exit === 2 && out === "" && /^fleet-report: .+\n$/.test(err)) return [c.name, exit, ["usage"]];
      const refusal = /^fleet report refused: ([a-z-]+): (.+)\n$/.exec(err);
      if (exit === 1 && out === "" && refusal) {
        const [, code, reason] = refusal;
        const seq = code === "chain-verify" ? /^broken at seq (\d+)/.exec(reason!)?.[1] ?? "no seq"
          : code === "chain-record" ? /^seq (\d+)/.exec(reason!)?.[1] ?? "no seq" : "-";
        return [c.name, exit, ["refused", code, seq]];
      }
      if (exit === 0 && err === "") {
        const from = `onvif-mcp fleet report: from ${quote(cameras)}, ${quote(chain)} and ${quote(key)} (key sha256 ${createHash("sha256").update(der).digest("hex")}); no camera was contacted.`;
        return [c.name, exit, report(out, from, hashes, checkpoint)];
      }
      return [c.name, exit, ["malformed", out, err]];
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  }

  const root = mkdtempSync(join(tmpdir(), "fleet-report-a,b\u200b-"));
  try {
    const settled = await Promise.allSettled(cases.map(c => run(root, c)));
    const results = settled.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    expect(results).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("fleet report: key SHA-256 on the first line, checkpoint wording and cameras refusal text", async () => {
  const digestA = "fd110d301d2f077de1414b8f99f441b1403fab207b2052fbd2c065e4ee8e7dc2";
  const digestB = "47dea58ea00fae9417ee19d76755bfef690899021132effb04fe1f9e4f0c8059";
  const h1 = "f77a6e39563e263725e003ee6c81acf82f282e7548c205d055f310788e55a382";
  const h2 = "1450a53fa84720147e10bae448800f8fa9318d6792d3fdf60c48e613c8cc049f";
  const entry = { base: "http://camera.invalid", user: "standin", credKey: "standin-camera", ptz: false, protocol: "vapix" };
  type Case = { name: string; seed: 1 | 2; cut?: boolean; checkpoint?: string; camerasText?: string };
  const cases: Case[] = [
    { name: "key-a", seed: 1 },
    { name: "key-b", seed: 2 },
    { name: "older-checkpoint", seed: 1, checkpoint: `1:${h1}` },
    { name: "head-checkpoint", seed: 1, checkpoint: `2:${h2}` },
    { name: "cut-older-checkpoint", seed: 1, cut: true, checkpoint: `1:${h1}` },
    { name: "cameras-not-json", seed: 1, camerasText: "not json" },
    { name: "cameras-empty", seed: 1, camerasText: "" },
    { name: "cameras-array", seed: 1, camerasText: "[]" },
    { name: "cameras-entry", seed: 1, camerasText: '{"q1":1}' },
    { name: "cameras-bad-id", seed: 1, camerasText: JSON.stringify({ "bad id": entry }) },
  ];

  const root = mkdtempSync(join(tmpdir(), "fleet-report-key-\u200b-"));
  const quote = (text: string) => escapeInvisible(JSON.stringify(text));
  function report(name: string, digest: string, head: string, completeness: string) {
    const dir = join(root, name);
    const cameras = quote(join(dir, "cameras.json")), chain = quote(join(dir, "chain.jsonl")), key = quote(join(dir, "receipt.pub"));
    const from = `onvif-mcp fleet report: from ${cameras}, ${chain} and ${key} (key sha256 ${digest}); no camera was contacted.`;
    return [name, 0, [from, head, completeness], ""];
  }
  const refused = (name: string, problem: string) => [name, 1, [], `fleet report refused: cameras: ${problem}\n`];

  async function run(c: Case) {
    const dir = join(root, c.name);
    mkdirSync(dir);
    const cameras = join(dir, "cameras.json"), chain = join(dir, "chain.jsonl"), key = join(dir, "receipt.pub");
    writeFileSync(cameras, c.camerasText ?? JSON.stringify({ q1: entry }));
    const privateKey = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, c.seed)]),
      format: "der", type: "pkcs8",
    });
    writeFileSync(key, createPublicKey(privateKey).export({ type: "spki", format: "pem" }));
    const receipt = (seq: number, ts: string, offset: string, prev: string) => {
      const unsigned = {
        seq, ts, principal: { role: "agent", type: "service", id: "sweep" },
        action: { tool: "clock_check", params: { camera: "q1" } },
        camera_entry_sha256: null, decision: "allow",
        detail: `q1 clock: observed ${offset} s (±1 s) against this host's system clock`, prev,
      };
      const hash = createHash("sha256").update(JSON.stringify(unsigned)).digest("hex");
      const sig = sign(null, Buffer.from(hash), privateKey).toString("base64");
      return JSON.stringify({ ...unsigned, hash, sig }) + "\n";
    };
    const first = receipt(1, "2026-12-18T01:00:00Z", "+0.5", "genesis");
    writeFileSync(chain, c.cut ? first : first + receipt(2, "2026-12-18T02:00:00Z", "+9", h1));

    const args = ["--agent", "sweep", "--since", "2026-12-18T00:00:00Z", "--cameras", cameras, "--chain", chain, "--key", key,
      ...(c.checkpoint ? ["--expect-head", c.checkpoint] : [])];
    const child = Bun.spawn([process.execPath, "--no-install", join(import.meta.dir, "fleet-report.ts"), ...args],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, TZ: "UTC" } });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    try {
      const [exit, out, err] = await Promise.all([
        child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(),
      ]);
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const stdout = decoder.decode(out), stderr = decoder.decode(err);
      if (child.signalCode === "SIGKILL") return [c.name, "timeout", [], stderr];
      const lines = stdout.split("\n");
      return [c.name, exit, stdout === "" ? [] : [lines[0], lines[7], lines[8]], stderr];
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  }

  try {
    const head = `chain head: seq 2 hash ${h2}`;
    const older = `chain contains 1:${h1}; completeness after seq 1 not checked`;
    const badId = quote('cameras.json camera id "bad id" must start with a letter and use only letters, digits, ".", "_" or "-"');
    const expected = [
      report("key-a", digestA, head, "completeness not checked"),
      report("key-b", digestB, head, "completeness not checked"),
      report("older-checkpoint", digestA, head, older),
      report("head-checkpoint", digestA, head, `chain contains 2:${h2}; completeness after seq 2 not checked`),
      report("cut-older-checkpoint", digestA, `chain head: seq 1 hash ${h1}`, older),
      refused("cameras-not-json", "the cameras file is not JSON"),
      refused("cameras-empty", "the cameras file is empty"),
      refused("cameras-array", "the cameras file is not a plain object"),
      refused("cameras-entry", 'camera "q1" is not an object'),
      refused("cameras-bad-id", `${badId}; the server would not start with these files`),
    ];
    const settled = await Promise.allSettled(cases.map(run));
    const results = settled.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    expect(results).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("fleet report: get_snapshot rows reread each kept file named by a signed receipt", async () => {
  const { realpathSync } = await import("node:fs");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-report-snapshots-")));
  try {
    const dir = join(root, "receipts");
    const cameras = join(root, "cameras.json"), chain = join(dir, "chain.jsonl"), key = join(root, "receipt.pub");
    mkdirSync(dir);
    mkdirSync(join(dir, "sub"));
    mkdirSync(join(root, "other"));
    const jpeg = (size: number) => {
      const bytes = Buffer.alloc(size, 0x20);
      bytes.writeUInt16BE(0xffd8, 0);
      bytes.writeUInt16BE(0xffd9, size - 2);
      return bytes;
    };
    const good = jpeg(8), cap = jpeg(7340032), over = jpeg(7340033);
    const changed = Buffer.from(good);
    changed[2] = 0x21;
    const fragment = Buffer.from("ffd8ffe00010", "hex");
    const odd = join(dir, "odd\n\u202e.jpg");
    const path = join(dir, "good.jpg");
    writeFileSync(path, good);
    writeFileSync(join(dir, "sub", "good.jpg"), good);
    writeFileSync(join(root, "other", "good.jpg"), good);
    writeFileSync(join(dir, "cap.jpg"), cap);
    writeFileSync(join(dir, "over.jpg"), over);
    writeFileSync(odd, good);
    writeFileSync(join(dir, "frame-\ufffd.jpg"), good);
    writeFileSync(join(dir, "changed.jpg"), changed);
    writeFileSync(join(dir, "fragment.jpg"), fragment);
    symlinkSync("good.jpg", join(dir, "link.jpg"));
    const made = Bun.spawnSync(["mkfifo", join(dir, "fifo.jpg")]);
    if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);

    const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
    const digest = sha256(good);
    const saved = (file: string, result_sha256: unknown = digest) => ({
      detail: `saved ${file}`, outcome_evidence: "device_acknowledged", result_sha256,
    });
    const ok = saved(path), gone = saved(`${dir}/gone.jpg`), failed = { detail: "capture FAILED" };
    type Receipt = { detail: string; outcome_evidence?: string; result_sha256?: unknown; decision?: "deny" };
    type Case = [camera: string, receipts: Receipt[], state: string, reason: string, earlier?: [index: number, state: string]];
    const cases: Case[] = [
      ["acknowledged", [ok], "pass", ""],
      ["sensed", [{ ...ok, outcome_evidence: "independently_sensed" }], "pass", ""],
      ["at-cap", [saved(`${dir}/cap.jpg`, sha256(cap))], "pass", ""],
      ["odd-name", [saved(odd)], "pass", ""],
      ["later-pass", [failed, ok], "pass", "", [0, "could not read"]],
      ["earlier-lost", [ok, gone, ok], "pass", "", [1, "could not read"]],
      ["later-fail", [ok, failed], "could not read", ""],
      ["not-dispatched", [{ detail: "capture not dispatched" }], "could not read", ""],
      ["bare-saved", [{ ...ok, detail: "saved" }], "could not read", ""],
      ["unknown", [{ ...ok, outcome_evidence: "unknown" }], "could not read", "the receipt records no acknowledged reply: "],
      ["no-evidence", [{ detail: ok.detail, result_sha256: digest }], "could not read", "the receipt records no acknowledged reply: "],
      ["surrogate", [saved(`${dir}/frame-\ud800.jpg`)], "could not read", "the signed path is not well-formed text: "],
      ["relative", [saved("good.jpg")], "could not read", "the signed path's folder is not the chain's folder, compared as text: "],
      ["dot-dot", [saved(`${dir}/nosuchfolder/../good.jpg`)], "could not read", "the signed path's folder is not the chain's folder, compared as text: "],
      ["dot", [saved(`${dir}/./good.jpg`)], "could not read", "the signed path's folder is not the chain's folder, compared as text: "],
      ["double-slash", [saved(`${dir}//good.jpg`)], "could not read", "the signed path's folder is not the chain's folder, compared as text: "],
      ["elsewhere", [saved(`${root}/other/good.jpg`)], "could not read", "the signed path's folder is not the chain's folder, compared as text: "],
      ["subfolder", [saved(`${dir}/sub/good.jpg`)], "could not read", "the signed path's folder is not the chain's folder, compared as text: "],
      ["last-slash", [saved(`${path}/`)], "could not read", 'cannot read the kept file ("ENOTDIR"): '],
      ["missing", [gone], "could not read", 'cannot read the kept file ("ENOENT"): '],
      ["symlink", [saved(`${dir}/link.jpg`)], "could not read", 'cannot read the kept file ("ELOOP"): '],
      ["folder", [saved(`${dir}/.`)], "could not read", 'cannot read the kept file ("not a regular file"): '],
      ["fifo", [saved(`${dir}/fifo.jpg`)], "could not read", 'cannot read the kept file ("not a regular file"): '],
      ["over-cap", [saved(`${dir}/over.jpg`, sha256(over))], "could not read", 'cannot read the kept file ("file exceeds 7340032 bytes"): '],
      ["changed", [saved(`${dir}/changed.jpg`)], "could not read", "the kept file does not match the signed SHA-256: "],
      ["no-hash-field", [{ detail: ok.detail, outcome_evidence: ok.outcome_evidence }], "could not read", "the receipt has no valid result_sha256: "],
      ["no-hash", [saved(path, null)], "could not read", "the receipt has no valid result_sha256: "],
      ["hash-array", [saved(path, [digest])], "could not read", "the receipt has no valid result_sha256: "],
      ["short-hash", [saved(path, "a".repeat(63))], "could not read", "the receipt has no valid result_sha256: "],
      ["upper-hash", [saved(path, "A".repeat(64))], "could not read", "the receipt has no valid result_sha256: "],
      ["long-hash", [saved(path, "a".repeat(65))], "could not read", "the receipt has no valid result_sha256: "],
      ["fragment", [saved(`${dir}/fragment.jpg`, sha256(fragment))], "could not read", "the kept file lacks the JPEG start or end marker: "],
      ["denied", [{ decision: "deny", detail: "camera not in policy" }], "not applicable", "denied: "],
      ["never", [], "not run", ""],
    ];

    const entry = { base: "http://camera.invalid", user: "standin", credKey: "standin-camera", ptz: false, protocol: "vapix" };
    writeFileSync(cameras, JSON.stringify(Object.fromEntries(cases.map(([camera]) => [camera, entry]))));
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(key, publicKey.export({ type: "spki", format: "pem" }));
    const fingerprint = sha256(publicKey.export({ type: "spki", format: "der" }));
    const quote = (text: string) => escapeInvisible(JSON.stringify(text));
    const records: string[] = [], rows: string[] = [];
    let prev = "genesis";
    for (const [camera, receipts, state, reason, earlier] of cases) {
      const history = receipts.map(({ decision = "allow", detail, ...fields }) => {
        const seq = records.length + 1;
        const ts = `2026-12-18T01:00:00.${String(seq).padStart(3, "0")}Z`;
        const unsigned = {
          seq, ts, principal: { role: "agent", type: "service", id: "sweep" },
          action: { tool: "get_snapshot", params: { camera } },
          camera_entry_sha256: null, decision, detail, ...fields, prev,
        };
        const hash = sha256(JSON.stringify(unsigned));
        const sig = sign(null, Buffer.from(hash), privateKey).toString("base64");
        records.push(JSON.stringify({ ...unsigned, hash, sig }) + "\n");
        prev = hash;
        return { seq, ts, hash, detail };
      });
      rows.push(`${camera}  clock_check  not run`, `${camera}  config_drift  not run`);
      const latest = history.at(-1);
      const row = `${camera}  get_snapshot  ${state}`;
      rows.push(latest ? `${row}  seq ${latest.seq}  ts ${latest.ts}  hash ${latest.hash}  entry none  ${reason}${quote(latest.detail)}` : row);
      if (earlier) {
        const [index, prior] = earlier;
        const { seq, ts } = history[index]!;
        rows.push(`  earlier  ${prior}  seq ${seq}  ts ${ts}  entry none`);
      }
    }
    writeFileSync(chain, records.join(""));
    const runs = [["absolute", chain], ["relative", "chain.jsonl"]] as const;
    const expected = runs.map(([name, file]) => [name, 0, [
      `onvif-mcp fleet report: from ${quote(cameras)}, ${quote(file)} and ${quote(key)} (key sha256 ${fingerprint}); no camera was contacted.`,
      "expected cameras: 34",
      'agent: "sweep"',
      "window: ts >= 2026-12-18T00:00:00Z",
      "checks: clock_check, config_drift, get_snapshot",
      "states: pass 6, fail 0, could not read 26, not applicable 1, not run 69",
      "old-format records in window, not read: 0",
      `chain head: seq 37 hash ${prev}`,
      "completeness not checked",
      "", ...rows, "",
      "A snapshot shows what the camera returned at that moment. It does not show that the camera ran the whole time or that recordings are intact. Clock offsets were measured by the onvif-mcp server against its own host clock at capture time; that host's sync was not checked. Rows join on camera id; a camera replaced under the same id inherits its history.",
      "",
    ], ""]);

    async function run(name: string, file: string) {
      const args = ["--agent", "sweep", "--since", "2026-12-18T00:00:00Z", "--cameras", cameras, "--chain", file, "--key", key];
      const child = Bun.spawn([process.execPath, "--no-install", join(import.meta.dir, "fleet-report.ts"), ...args],
        { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, TZ: "UTC" } });
      const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
      try {
        const [exit, out, err] = await Promise.all([
          child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(),
        ]);
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        const stdout = decoder.decode(out), stderr = decoder.decode(err);
        if (child.signalCode === "SIGKILL") return [name, "timeout", [], stderr];
        const lines = stdout.split("\n").map(line => line.replace(/"(ENOENT|ENOTDIR|ELOOP):(?:[^"\\]|\\.)*"/, '"$1"'));
        return [name, exit, lines, stderr];
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    }

    const settled = await Promise.allSettled(runs.map(([name, file]) => run(name, file)));
    const results = settled.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    expect(results).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
