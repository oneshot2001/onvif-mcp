import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configHarness, confirmedCalls } from "./config-tools-harness";
import { lockCamera } from "./camera-lock";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "config-confirm-"));
  mkdirSync(join(root, "baselines"));
  writeFileSync(join(root, "baselines", "cam.json"), JSON.stringify({ groups: ["Image"], params: { "Image.X": "saved" } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const input = { camera: "cam", param: "Image.X", approve: true };
const writes = (calls: any[][]) => calls.filter((call) => call[0] === "vapix");

test("config_remediate approval: the person is asked with the full from/to values, after the preview receipt", async () => {
  const long = "x".repeat(250);
  const h = configHarness(root, { liveParams: { "Image.X": long } });
  await h.handlers.config_remediate!(input);
  const asked = h.calls.find((call) => call[0] === "confirm")!;
  expect(asked[2]).toBe(`Set "Image.X" on camera cam\nfrom: "${long}"\nto:   "saved" (the saved baseline value)`);
  expect(h.chain[0]![3]).toStartWith("preview: would set Image.X:");
  expect(h.calls.indexOf(asked)).toBe(1);
});

test("config_remediate approval: a missing live value is shown as missing", async () => {
  const h = configHarness(root, { liveParams: {} });
  await h.handlers.config_remediate!(input);
  expect(h.calls.find((call) => call[0] === "confirm")![2]).toBe('Set "Image.X" on camera cam\nfrom: (missing)\nto:   "saved" (the saved baseline value)');
});

test.each(["the person did not confirm (decline)", "this client cannot ask the person to confirm (no form elicitation); approved writes need an interactive client"])("config_remediate approval: a refusal (%s) writes nothing", async (reason) => {
  const h = configHarness(root, { confirm: async () => reason });
  expect(await h.handlers.config_remediate!(input)).toEqual({ content: [{ type: "text", text: `DENIED: ${reason}` }], isError: true });
  expect(writes(h.calls)).toEqual([]);
  expect(h.chain.map((row) => [row[2], row[3]])).toEqual([["allow", "preview: would set Image.X: live → saved"], ["deny", reason]]);
});

test("config_remediate approval: a value changed while the person is confirming is denied with nothing written", async () => {
  let h: ReturnType<typeof configHarness>;
  h = configHarness(root, { confirm: async () => { h.liveParams["Image.X"] = "other"; return null; } });
  expect(await h.handlers.config_remediate!(input)).toEqual({ content: [{ type: "text", text: "DENIED: Image.X or its baseline changed while waiting for confirmation; nothing written, dry-run again" }], isError: true });
  expect(h.calls).toEqual(confirmedCalls("cam", "Image.X"));
  expect(h.chain.at(-1)!.slice(2, 4)).toEqual(["deny", "Image.X or its baseline changed while waiting for confirmation; nothing written, dry-run again"]);
});

test("config_remediate approval: a dry run and a no-op never ask", async () => {
  const h = configHarness(root);
  await h.handlers.config_remediate!({ camera: "cam", param: "Image.X" });
  const same = configHarness(root, { liveParams: { "Image.X": "saved" } });
  await same.handlers.config_remediate!(input);
  expect([...h.calls, ...same.calls].filter((call) => call[0] === "confirm")).toEqual([]);
});

test("config_remediate approval: a baseline replaced while the person is confirming is denied with nothing written", async () => {
  const h = configHarness(root, { confirm: async () => { writeFileSync(join(root, "baselines", "cam.json"), JSON.stringify({ groups: ["Image"], params: { "Image.X": "newer" } })); return null; } });
  expect((await h.handlers.config_remediate!(input)).content[0].text).toBe("DENIED: Image.X or its baseline changed while waiting for confirmation; nothing written, dry-run again");
  expect(writes(h.calls)).toEqual([]);
});

test("config_remediate approval: hidden characters and tabs are shown, not dropped", async () => {
  const h = configHarness(root, { liveParams: { "Image.X": "sa\u200bved\t" } });
  await h.handlers.config_remediate!(input);
  expect(h.calls.find((call) => call[0] === "confirm")![2]).toBe('Set "Image.X" on camera cam\nfrom: "sa\\u200bved\\t"\nto:   "saved" (the saved baseline value)');
});

test("config_remediate approval: a call cancelled while waiting for the camera lock writes nothing", async () => {
  const cancel = new AbortController();
  const h = configHarness(root);
  const held = await lockCamera("cam");
  const pending = h.handlers.config_remediate!(input, { signal: cancel.signal });
  while (!h.chain.some((row) => String(row[3]).startsWith("client-confirmed"))) await new Promise((resolve) => setTimeout(resolve, 1));
  cancel.abort();
  held();
  const result = await pending;
  expect(result.content[0].text).toBe("DENIED: the call was cancelled while waiting for the camera; nothing written");
  expect(result.isError).toBe(true);
  expect(writes(h.calls)).toEqual([]);
});

test("config_remediate approval: a re-read that fails after the person confirms a missing value is denied with nothing written", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const file = join(root, "baselines", "cam.json");
  const before = readFileSync(file);
  const readReply = { ok: true, body: "root.Image.Y=other" };
  const h = configHarness(root, { readReply, confirm: async () => { readReply.ok = false; return null; } });
  const result = await h.handlers.config_remediate!(input);
  expect(result).toEqual({ content: [{ type: "text", text: "DENIED: live config re-read failed after confirmation; nothing written" }], isError: true });
  expect(h.calls.find((call) => call[0] === "confirm")![2]).toBe('Set "Image.X" on camera cam\nfrom: (missing)\nto:   "saved" (the saved baseline value)');
  expect(writes(h.calls).map((call) => call.slice(1, 4))).toEqual([
    ["config_remediate", "cam", "/axis-cgi/param.cgi?action=list&group=Image.X"],
    ["config_remediate", "cam", "/axis-cgi/param.cgi?action=list&group=Image.X"],
  ]);
  expect(h.chain.map((row) => [row[0], row[2], row[3]])).toEqual([
    ["config_remediate", "allow", "preview: would set Image.X: (missing) → saved"],
    ["config_remediate", "allow", "client-confirmed preview seq 1"],
    ["config_remediate", "deny", "live config re-read failed after confirmation; nothing written"],
  ]);
  expect(readdirSync(join(root, "baselines"))).toEqual(["cam.json"]);
  expect(readFileSync(file)).toEqual(before);
});
