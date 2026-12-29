import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import fixture from "./handoff/p3285-2026-09-18T21:45:04.914Z.json";

const scope = "PASS/FAIL covers camspec conformance only. Clock and scene observations are not part of it and do not establish time accuracy or physical location.";

test("renders scenario rows and the receipt hash from an offline handoff without PDF", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-handoff-"));
  try {
    const file = join(root, "handoff.json");
    copyFileSync(join(import.meta.dir, "handoff/p3285-2026-09-18T21:45:04.914Z.json"), file);
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");

    const html = readFileSync(join(root, "handoff.html"), "utf8");
    expect(html).toContain("<h2>Analytics scenarios</h2>");
    expect(fixture.scenarios.length).toBeGreaterThan(0);
    for (const scenario of fixture.scenarios) {
      expect(html).toContain(`<tr><td>${scenario.name}</td><td>${scenario.id}</td><td>${scenario.type}</td><td>${scenario.deployed}</td><td>${scenario.readback_diff.length}</td></tr>`);
    }
    expect(html).toContain(`chain head ${fixture.receipts.chain_head_hash}<br>`);
    expect(html).not.toContain("Camera clock (observed at handoff time)");
    expect(html).not.toContain("Scene reference");
    expect(html).toContain(scope);
    expect(existsSync(join(root, "handoff.pdf"))).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function renderClock(clock: unknown, passed = true): string {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-clock-"));
  try {
    const file = join(root, "handoff.json");
    writeFileSync(file, JSON.stringify({ ...fixture, clock, verify: { passed, failed: [] } }));
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], {
      cwd: root, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(existsSync(join(root, "handoff.pdf"))).toBeFalse();
    return readFileSync(join(root, "handoff.html"), "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([
  [580.512, 1.181, "9 min 40.5 s fast (±1.2 s)"],
  [-33.6, 1.201, "33.6 s slow (±1.3 s)"],
  [59.96, 1.2, "1 min 0.0 s fast (±1.2 s)"],
] as const)("renders clock offset %s with uncertainty rounded up", (offset_s, uncertainty_s, expected) => {
  const html = renderClock({ state: "ok", offset_s, uncertainty_s, ntp: null });
  const heading = "<h2>Camera clock (observed at handoff time)</h2>";
  expect(html).toContain(heading);
  expect(html.indexOf(heading)).toBeGreaterThan(html.indexOf("<h2>Device</h2>"));
  expect(html.indexOf(heading)).toBeLessThan(html.indexOf("<h2>Plan (live → desired)</h2>"));
  expect(html).toContain(expected);
  expect(html).toContain("Measured against the commissioning host's system clock; the host's own sync was not checked.");
  expect(html).toContain("NTP: unavailable");
  expect(html).toContain(scope);
});

test("renders escaped device-reported NTP fields", () => {
  const html = renderClock({ state: "ok", offset_s: 0, uncertainty_s: 1, ntp: {
    enabled: true, synced_since_restart: false, nts_enabled: false,
    servers_source: "<script>source</script>&", static_servers: ["<static>&", "two"], advertised_servers: ["<advertised>&"],
  } });
  expect(html).toContain("NTP (device-reported): enabled true, synced since restart false, NTS false, source &lt;script&gt;source&lt;/script&gt;&amp;, static &lt;static&gt;&amp;, two, advertised &lt;advertised&gt;&amp;");
  expect(html).not.toContain("<script>");
});

test.each(["clock check threw", "time read failed", "<script>&"])("renders escaped clock failure %s without changing FAIL", (reason) => {
  const html = renderClock({ state: "failed", reason }, false);
  expect(html).toContain('<span class="badge">FAIL</span>');
  expect(html).toContain(scope);
  expect(html).toContain(`Clock read failed: ${reason === "<script>&" ? "&lt;script&gt;&amp;" : reason}`);
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("NTP:");
});

test("escapes the spec name and plan desired value in HTML without PDF", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-handoff-"));
  try {
    const file = join(root, "handoff.json");
    copyFileSync(join(import.meta.dir, "handoff/p3285-2026-09-18T21:46:19.264Z.json"), file);
    const handoff = JSON.parse(readFileSync(file, "utf8"));
    handoff.spec.name = "spec <script>alert(1)</script> & name";
    handoff.plan[0].desired = "desired <script>alert(2)</script> & value";
    writeFileSync(file, JSON.stringify(handoff));

    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");

    const html = readFileSync(join(root, "handoff.html"), "utf8");
    expect(html).toContain("<b>spec &lt;script&gt;alert(1)&lt;/script&gt; &amp; name</b>");
    expect(html).toContain("<td>desired &lt;script&gt;alert(2)&lt;/script&gt; &amp; value</td>");
    expect(html).not.toContain("<script>");
    expect(existsSync(join(root, "handoff.pdf"))).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


function renderScene(scene: unknown, sidecar?: Buffer) {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-scene-"));
  try {
    const file = join(root, "handoff.json");
    writeFileSync(file, JSON.stringify({ ...fixture, scene }));
    if (sidecar) writeFileSync(join(root, "handoff.jpg"), sidecar);
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    return readFileSync(join(root, "handoff.html"), "utf8");
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test.each(["match", "missing", "changed"])("renders scene sidecar %s against the signed hash", (mode) => {
  const bytes = readFileSync(join(import.meta.dir, "fixtures/scene/synthetic-8x8.jpg"));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const sidecar = Buffer.from(bytes);
  if (mode === "changed") sidecar[10] = sidecar[10]! ^ 1;
  const html = renderScene({
    reference_frame: { file: "handoff.jpg", sha256: hash },
    ptz_position: { pan: 143.25, tilt: -31.81, zoom: 100 },
    location: { text: "<gate>&", source: "installer-entered, not verified" },
  }, mode === "missing" ? undefined : sidecar);
  expect(html).toContain("<h2>Scene reference (observed at handoff time; not proof of location)</h2>");
  expect(html).toContain("handoff.jpg");
  expect(html).toContain(hash);
  expect(html).toContain(mode === "match" ? "frame file matches the signed hash" : mode === "missing" ? "frame file missing" : "frame file does not match the signed hash");
  expect(html).toContain("PTZ position read after the frame (device-reported): pan 143.25° tilt -31.81° zoom 100 (VAPIX zoom units)");
  expect(html).toContain("Location (entered by the installer, not verified): &lt;gate&gt;&amp;");
  expect(html).not.toContain("<gate>");
});

test("render-handoff scene: a frame this account may not read renders as unreadable and the run exits nonzero, and other read errors are not hidden", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "onvif-render-unreadable-")));
  try {
    const file = join(root, "handoff.json");
    const frame = join(root, "handoff.jpg");
    const htmlFile = join(root, "handoff.html");
    const pdfFile = join(root, "handoff.pdf");
    const bytes = readFileSync(join(import.meta.dir, "fixtures/scene/synthetic-8x8.jpg"));
    const hash = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(file, JSON.stringify({ ...fixture, scene: {
      reference_frame: { file: "handoff.jpg", sha256: hash }, ptz_position: null, location: null,
    } }));
    writeFileSync(frame, bytes);
    const emptyPath = join(root, "empty-path");
    const home = join(root, "home");
    const temp = join(root, "tmp");
    mkdirSync(emptyPath);
    mkdirSync(temp);
    const browserDir = join(home, "Library/Caches/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-mac-arm64");
    mkdirSync(browserDir, { recursive: true });
    writeFileSync(join(browserDir, "chrome-headless-shell"), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --print-to-pdf=*) printf '%s' stand-in-pdf > "\${arg#--print-to-pdf=}" ;;
  esac
done
`, { mode: 0o755 });
    const stub = join(root, "frame-error.ts");
    writeFileSync(stub, `import * as fs from "node:fs";
import { mock } from "bun:test";
const original = { ...fs };
mock.module("node:fs", () => ({
  ...original,
  readFileSync(path, ...args) {
    if (path === process.env.FRAME_PATH) {
      const code = process.env.FRAME_ERROR;
      throw Object.assign(new Error(code + ": stand-in error"), { code });
    }
    return original.readFileSync(path, ...args);
  },
  existsSync(path) {
    if (path === process.env.FRAME_PATH && process.env.FRAME_HIDE === "1") return false;
    return original.existsSync(path);
  },
}));
`);
    function run(code?: string, hide = false, pdf = false) {
      rmSync(htmlFile, { force: true });
      rmSync(pdfFile, { force: true });
      const env = { HOME: home, PATH: emptyPath, TMPDIR: temp };
      return Bun.spawnSync([
        process.execPath, ...(code ? ["--preload", stub] : []),
        join(import.meta.dir, "render-handoff.ts"), file, ...(pdf ? ["--pdf"] : []),
      ], {
        cwd: root, stdout: "pipe", stderr: "pipe",
        env: code ? { ...env, FRAME_PATH: frame, FRAME_ERROR: code, FRAME_HIDE: hide ? "1" : "0" } : env,
      });
    }
    function checkUnreadable(result: ReturnType<typeof run>, code: string, pdf = false) {
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe(`${htmlFile}\n${pdf ? `${pdfFile}\n` : ""}`);
      expect(result.stderr.toString()).toBe(`render-handoff: frame file unreadable (${code}: ${frame}); its hash was not checked\n`);
      const html = readFileSync(htmlFile, "utf8");
      expect(html).toContain(`Frame: handoff.jpg<br>sha256 ${hash}<br>frame file unreadable; not checked against the hash recorded in the handoff</p>`);
      for (const state of ["frame file matches the signed hash", "frame file does not match the signed hash", "frame file missing"]) {
        expect(html).not.toContain(state);
      }
      if (pdf) expect(readFileSync(pdfFile, "utf8")).toBe("stand-in-pdf");
    }

    checkUnreadable(run("EACCES"), "EACCES");
    checkUnreadable(run("EPERM"), "EPERM");
    checkUnreadable(run("EACCES", true), "EACCES");
    checkUnreadable(run("EACCES", true, true), "EACCES", true);

    const ioError = run("EIO");
    expect(ioError.exitCode).not.toBe(0);
    expect(ioError.stderr.toString()).toContain("EIO: stand-in error");
    expect(ioError.stdout.toString()).toBe("");
    expect(existsSync(htmlFile)).toBeFalse();

    const missing = run("ENOENT");
    expect(missing.exitCode).toBe(0);
    expect(missing.stderr.toString()).toBe("");
    expect(missing.stdout.toString()).toBe(`${htmlFile}\n`);
    const html = readFileSync(htmlFile, "utf8");
    expect(html).toContain(`Frame: handoff.jpg<br>sha256 ${hash}<br>frame file missing</p>`);
    expect(html).not.toContain("unreadable");

    chmodSync(frame, 0o000);
    try {
      let denied = false;
      try { readFileSync(frame); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
        denied = true;
      }
      if (denied) checkUnreadable(run(), "EACCES");
    } finally { chmodSync(frame, 0o600); }

    rmSync(frame);
    mkdirSync(frame);
    const directory = run();
    expect(directory.exitCode).not.toBe(0);
    expect(directory.stderr.toString()).toContain("EISDIR");
    expect(directory.stdout.toString()).toBe("");
    expect(existsSync(htmlFile)).toBeFalse();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["snapshot rate limited", "snapshot failed", "not a complete JPEG"])("renders frame failure %s and absent location", (reason) => {
  const html = renderScene({ reference_frame: { state: "failed", reason }, ptz_position: null, location: null });
  expect(html).toContain(reason);
  expect(html).toContain("Location: not entered");
  expect(html).not.toContain("PTZ position read after the frame");
});
test.each(["position read failed", "position reply malformed"])("renders PTZ failure %s", (reason) => {
  expect(renderScene({ reference_frame: { state: "failed", reason: "snapshot failed" }, ptz_position: { state: "failed", reason }, location: null })).toContain(reason);
});

function renderChanges(scene_changes: unknown) {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-changes-"));
  try {
    const file = join(root, "handoff.json");
    writeFileSync(file, JSON.stringify({ ...fixture, scene_changes }));
    // The renderer must use the signed fields even if the prior JSON is invalid.
    writeFileSync(join(root, "previous<&>.json"), "{invalid JSON");
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    return readFileSync(join(root, "handoff.html"), "utf8");
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const changes = {
  previous_handoff: { file: "previous<&>.json", sha256: "abc123" },
  previous_reference_frame: { file: "previous<&>.jpg", sha256: "def456" },
  ptz_coordinate_difference: { pan: 6.75, tilt: -1.25, zoom: 0 },
  entered_location_text_changed: true,
  observed_offset_difference_s: 0.5,
  observed_offset_difference_allowance_s: 2.381,
};

test("renders signed differences and previous frame for human comparison without reopening previous JSON", () => {
  const html = renderChanges(changes);
  expect(html).toContain("<h2>Changes since previous handoff previous&lt;&amp;&gt;.json</h2>");
  expect(html).toContain("PTZ coordinate difference (not distance moved): pan +6.75° tilt -1.25° zoom +0 (VAPIX zoom units)");
  expect(html).toContain("Entered location text changed: yes");
  expect(html).toContain("Observed camera-minus-host offset difference: +0.5 s (±2.381 s; host reference changes can contribute; not a measure of camera clock drift)");
  expect(html).toContain("Previous reference frame: previous&lt;&amp;&gt;.jpg def456");
  expect(html.replace("not distance moved", "")).not.toMatch(/\b(moved|unchanged|drifted)\b/);
});

test("renders all null differences as unavailable, with no numerical zero or verdict", () => {
  const html = renderChanges({ ...changes, previous_reference_frame: null, ptz_coordinate_difference: null,
    entered_location_text_changed: null, observed_offset_difference_s: null, observed_offset_difference_allowance_s: null });
  expect(html).toContain("PTZ coordinate difference (not distance moved): unavailable");
  expect(html).toContain("Entered location text changed: unavailable (not comparable)");
  expect(html).toContain("Observed camera-minus-host offset difference: unavailable (±unavailable;");
  expect(html).toContain("Previous reference frame: unavailable");
  const section = html.split("<h2>Changes since previous handoff")[1]!.split("<h2>")[0]!;
  expect(section).not.toMatch(/[+-]?0(?:[. ]|°)/);
  expect(section.replace("not distance moved", "")).not.toMatch(/\b(moved|unchanged|drifted)\b/);
});

test.each([null, undefined])("omits changes section when scene_changes is %s", (value) => {
  expect(renderChanges(value)).not.toContain("Changes since previous handoff");
});

test("renders false as no and a negative offset with its sign", () => {
  const html = renderChanges({ ...changes, entered_location_text_changed: false, observed_offset_difference_s: -0.5 });
  expect(html).toContain("Entered location text changed: no");
  expect(html).toContain("offset difference: -0.5 s (±2.381 s;");
});

test("render-handoff rollback line: no rollback write renders as not applicable and an older handoff renders as signed", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-rollback-"));
  try {
    const older = JSON.parse(readFileSync(join(import.meta.dir, "handoff/q6358-2026-08-30T03:34:12.538Z.json"), "utf8"));
    expect(older.rollback).toEqual({ performed: true, verified: true });
    for (const [handoff, line] of [
      [{ ...fixture, rollback: { performed: false, verified: null } }, "Rollback performed: <b>false</b> · rollback verified: <b>not applicable</b>"],
      [{ ...fixture, rollback: { performed: false, verified: false } }, "Rollback performed: <b>false</b> · rollback verified: <b>false</b>"],
      [{ ...fixture, rollback: { performed: true, verified: false } }, "Rollback performed: <b>true</b> · rollback verified: <b>false</b>"],
      [{ ...fixture, rollback: null }, null],
      [older, "Rollback performed: <b>true</b> · rollback verified: <b>true</b>"],
    ] as const) {
      const file = join(root, "handoff.json");
      writeFileSync(file, JSON.stringify(handoff));
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], { cwd: root, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe("");
      const html = readFileSync(join(root, "handoff.html"), "utf8");
      if (line === null) expect(html).not.toContain("Rollback performed:");
      else expect(html).toContain(line);
      expect(existsSync(join(root, "handoff.pdf"))).toBeFalse();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("render-handoff rollback line: markup in either rollback field is escaped", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-rollback-"));
  try {
    for (const [rollback, line] of [
      [{ performed: "<img src=x onerror=alert(1)>", verified: "</b><script>x()</script>&" }, "Rollback performed: <b>&lt;img src=x onerror=alert(1)&gt;</b> · rollback verified: <b>&lt;/b&gt;&lt;script&gt;x()&lt;/script&gt;&amp;</b>"],
      [{ performed: "<i>&", verified: null }, "Rollback performed: <b>&lt;i&gt;&amp;</b> · rollback verified: <b>not applicable</b>"],
    ] as const) {
      const file = join(root, "handoff.json");
      writeFileSync(file, JSON.stringify({ ...fixture, rollback }));
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], { cwd: root, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe("");
      const html = readFileSync(join(root, "handoff.html"), "utf8");
      expect(html).toContain(line);
      expect(html).not.toContain("<img");
      expect(html).not.toContain("<script");
      expect(html).not.toContain("<i>");
      expect(existsSync(join(root, "handoff.pdf"))).toBeFalse();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("render-handoff pdf: the browser runs without a shell on a path holding shell metacharacters", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "onvif-render-pdf-")));
  try {
    const emptyPath = join(root, "empty-path");
    mkdirSync(emptyPath);
    const handoffDir = join(root, 'hand"off $(: > pwned) `: > tick`');
    mkdirSync(handoffDir);
    const file = join(handoffDir, "h.json");
    const out = join(handoffDir, "h");
    copyFileSync(join(import.meta.dir, "handoff/p3285-2026-09-18T21:45:04.914Z.json"), file);

    function browserDir(home: string, version: string) {
      const dir = join(home, "Library/Caches/ms-playwright", `chromium_headless_shell-${version}`, "chrome-headless-shell-mac-arm64");
      mkdirSync(dir, { recursive: true });
      return dir;
    }
    function browser(home: string, version: string, exitCode = 0) {
      const bin = join(browserDir(home, version), "chrome-headless-shell");
      writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$@" > "$0.argv"
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) profile="\${arg#--user-data-dir=}" ;;
    --print-to-pdf=*) pdf="\${arg#--print-to-pdf=}" ;;
  esac
done
if [ -d "$profile" ]; then printf '%s\\n' profile-present >> "$0.argv"; fi
${exitCode === 0 ? 'printf \'%s\' stand-in-pdf > "$pdf"' : ""}
exit ${exitCode}
`, { mode: 0o755 });
      return bin;
    }
    function run(home: string | undefined, cwd: string, input: string, invalidTmp = false) {
      const temp = mkdtempSync(join(root, "profiles-"));
      if (invalidTmp) {
        rmSync(temp, { recursive: true });
        writeFileSync(temp, "not a directory");
      }
      const env = home === undefined ? { PATH: emptyPath, TMPDIR: temp } : { HOME: home, PATH: emptyPath, TMPDIR: temp };
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), input, "--pdf"], {
        cwd, env, stdout: "pipe", stderr: "pipe",
      });
      return { result, temp };
    }
    function checkBrowser(bin: string, temp: string, output: string) {
      const lines = readFileSync(`${bin}.argv`, "utf8").trimEnd().split("\n");
      const profile = lines[1]!.slice("--user-data-dir=".length);
      expect(lines).toEqual([
        "--no-pdf-header-footer", `--user-data-dir=${profile}`, "--virtual-time-budget=3000",
        `--print-to-pdf=${output}.pdf`, pathToFileURL(`${out}.html`).href, "profile-present",
      ]);
      expect(profile.startsWith(join(temp, "render-handoff-"))).toBeTrue();
      expect(existsSync(profile)).toBeFalse();
      expect(readdirSync(temp)).toEqual([]);
    }
    function checkNoShellEffects() {
      for (const dir of [root, handoffDir]) {
        for (const marker of ["pwned", "tick"]) expect(existsSync(join(dir, marker))).toBeFalse();
      }
    }

    const home = join(root, "home");
    const selected = browser(home, "999");
    const numericLatest = browser(home, "1100");
    browserDir(home, "9999");
    for (const [cwd, input, output] of [[root, file, out], [handoffDir, "h.json", "h"]] as const) {
      const { result, temp } = run(home, cwd, input);
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe(`${output}.html\n${output}.pdf\n`);
      expect(existsSync(`${numericLatest}.argv`)).toBeFalse();
      checkBrowser(selected, temp, output);
      expect(readFileSync(`${out}.pdf`, "utf8")).toBe("stand-in-pdf");
      checkNoShellEffects();
      rmSync(`${selected}.argv`);
      rmSync(`${out}.pdf`);
    }

    const failingHome = join(root, "failing-home");
    const failing = browser(failingHome, "1200", 23);
    const failed = run(failingHome, root, file);
    expect(failed.result.exitCode).not.toBe(0);
    expect(failed.result.stdout.toString()).toBe(`${out}.html\n`);
    checkBrowser(failing, failed.temp, out);
    expect(existsSync(`${out}.pdf`)).toBeFalse();
    checkNoShellEffects();

    const missingHome = join(root, "missing-home");
    mkdirSync(missingHome);
    const incompleteHome = join(root, "incomplete-home");
    browserDir(incompleteHome, "1300");
    const cwdBrowser = browser(root, "1200");
    for (const absentHome of [missingHome, incompleteHome, undefined, ""]) {
      for (const invalidTmp of [false, true]) {
        const { result, temp } = run(absentHome, root, file, invalidTmp);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain("chrome-headless-shell not found (bunx playwright install chromium)");
        expect(result.stdout.toString()).toBe(`${out}.html\n`);
        if (invalidTmp) expect(readFileSync(temp, "utf8")).toBe("not a directory");
        else expect(readdirSync(temp)).toEqual([]);
        expect(existsSync(`${cwdBrowser}.argv`)).toBeFalse();
        expect(existsSync(`${out}.pdf`)).toBeFalse();
        checkNoShellEffects();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("render-handoff pdf: the frame check and the browser use the files beside the handoff when the input path leaves a symlinked directory, and a profile the browser wrote into is removed", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "onvif-render-symlink-")));
  try {
    const emptyPath = join(root, "empty-path");
    const site = join(root, "archive/site");
    const jobs = join(root, "jobs");
    mkdirSync(emptyPath);
    mkdirSync(join(site, "run"), { recursive: true });
    mkdirSync(jobs);
    symlinkSync(join(site, "run"), join(jobs, "current"));
    const bytes = readFileSync(join(import.meta.dir, "fixtures/scene/synthetic-8x8.jpg"));
    const hash = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(site, "h.json"), JSON.stringify({ ...fixture, scene: {
      reference_frame: { file: "h.jpg", sha256: hash }, ptz_position: null, location: null,
    } }));
    writeFileSync(join(site, "h.jpg"), bytes);
    const changed = Buffer.from(bytes);
    changed[10] = changed[10]! ^ 1;
    writeFileSync(join(jobs, "h.jpg"), changed);
    const older = "<!doctype html><h1>Older stand-in page</h1>\n";
    writeFileSync(join(jobs, "h.html"), older);
    const absolute = `${root}/jobs/current/../h.json`;
    const relative = "jobs/current/../h.json";
    const htmlFile = join(site, "h.html");
    const pdfFile = join(site, "h.pdf");

    function browser(name: string, exitCode = 0) {
      const home = join(root, name);
      const dir = join(home, "Library/Caches/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-mac-arm64");
      mkdirSync(dir, { recursive: true });
      const bin = join(dir, "chrome-headless-shell");
      writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$@" > "$0.argv"
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) profile="\${arg#--user-data-dir=}" ;;
    --print-to-pdf=*) pdf="\${arg#--print-to-pdf=}" ;;
  esac
done
printf '%s' browser-data > "$profile/data" || exit 24
printf '%s\\n' profile-written >> "$0.argv"
${exitCode === 0 ? 'printf \'%s\' stand-in-pdf > "$pdf"' : ""}
exit ${exitCode}
`, { mode: 0o755 });
      return { home, bin };
    }
    function run(home: string, input: string, pdf = false) {
      rmSync(htmlFile, { force: true });
      rmSync(pdfFile, { force: true });
      const temp = mkdtempSync(join(root, "profiles-"));
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), input, ...(pdf ? ["--pdf"] : [])], {
        cwd: root, env: { HOME: home, PATH: emptyPath, TMPDIR: temp }, stdout: "pipe", stderr: "pipe",
      });
      return { result, temp };
    }
    function checkBrowser(bin: string, temp: string, input: string) {
      expect(existsSync(`${bin}.argv`)).toBeTrue();
      const lines = readFileSync(`${bin}.argv`, "utf8").trimEnd().split("\n");
      const profile = lines[1]!.slice("--user-data-dir=".length);
      expect(lines).toEqual([
        "--no-pdf-header-footer", `--user-data-dir=${profile}`, "--virtual-time-budget=3000",
        `--print-to-pdf=${input.replace(/\.json$/, "")}.pdf`, pathToFileURL(htmlFile).href, "profile-written",
      ]);
      expect(profile.startsWith(join(temp, "render-handoff-"))).toBeTrue();
      expect(existsSync(profile)).toBeFalse();
      expect(readdirSync(temp)).toEqual([]);
    }
    function checkHtml(matches: boolean) {
      const html = readFileSync(htmlFile, "utf8");
      expect(html).toContain("<h1>Camera commissioning handoff");
      expect(html).toContain(`Frame: h.jpg<br>sha256 ${hash}<br>frame file ${matches ? "matches" : "does not match"} the signed hash</p>`);
      expect(readFileSync(join(jobs, "h.html"), "utf8")).toBe(older);
      expect(existsSync(join(jobs, "h.pdf"))).toBeFalse();
    }
    function checkSuccess(result: ReturnType<typeof run>["result"], input: string, pdf = false) {
      const out = input.replace(/\.json$/, "");
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe(`${out}.html\n${pdf ? `${out}.pdf\n` : ""}`);
      if (pdf) expect(existsSync(pdfFile) && readFileSync(pdfFile, "utf8")).toBe("stand-in-pdf");
      else expect(existsSync(pdfFile)).toBeFalse();
    }

    const successful = browser("absolute-home");
    const relativeBrowser = browser("relative-home");
    const failing = browser("failing-home", 23);
    for (const [input, standIn, succeeds] of [
      [absolute, successful, true], [relative, relativeBrowser, true], [absolute, failing, false],
    ] as const) {
      const { result, temp } = run(standIn.home, input, true);
      checkBrowser(standIn.bin, temp, input);
      checkHtml(true);
      if (succeeds) checkSuccess(result, input, true);
      else {
        expect(result.exitCode).not.toBe(0);
        expect(result.stdout.toString()).toBe(`${input.replace(/\.json$/, "")}.html\n`);
        expect(existsSync(pdfFile)).toBeFalse();
      }
    }

    for (const input of [absolute, relative]) {
      checkSuccess(run(successful.home, input).result, input);
      checkHtml(true);
    }
    changed[11] = changed[11]! ^ 1;
    writeFileSync(join(site, "h.jpg"), changed);
    for (const input of [absolute, relative]) {
      checkSuccess(run(successful.home, input).result, input);
      checkHtml(false);
    }

    writeFileSync(join(jobs, "h.jpg"), bytes);
    for (const pdf of [false, true]) {
      if (pdf) rmSync(`${successful.bin}.argv`);
      const { result, temp } = run(successful.home, absolute, pdf);
      checkSuccess(result, absolute, pdf);
      checkHtml(false);
      if (pdf) checkBrowser(successful.bin, temp, absolute);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("render-handoff notes: the page and the PDF print the signed notes as text labelled not verified, and say so when there are none", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "onvif-render-notes-")));
  try {
    const browserDir = join(root, "Library/Caches/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-mac-arm64");
    mkdirSync(browserDir, { recursive: true });
    writeFileSync(join(browserDir, "chrome-headless-shell"), "#!/bin/sh\n/bin/cp h.html h.pdf\n", { mode: 0o755 });

    const cases = [
      ["plain text", "IR CUT FILTER STUCK, do not accept", '"IR CUT FILTER STUCK, do not accept"'],
      ["markup", '</td></tr></table><h2>Verification</h2><script>x()</script> &lt; & "q"', '"&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;&lt;h2&gt;Verification&lt;/h2&gt;&lt;script&gt;x()&lt;/script&gt; &amp;lt; &amp; \\"q\\""'],
      ["line breaks and spaces", " first\n\n  second\n", '" first\\n\\n  second\\n"'],
      ["typed escape beside the real character", "\\u202e\u202e", '"\\\\u202e\\u202e"'],
      ["control characters", "1\u00002\f3\r4\u007f5", '"1\\u00002\\f3\\r4\\u007f5"'],
      ["lone surrogate beside U+FFFD", "\ud800\ufffd", '"\\ud800\ufffd"'],
      ["emoji", "\u{1f4f7}", '"\u{1f4f7}"'],
      ["spaces only", "   ", '"   "'],
      ["longest printed text", "\u200b".repeat(2000), '"' + "\\u200b".repeat(2000) + '"'],
      ["the word none", "none", '"none"'],
      ["false", false, "false"],
      ["object", { text: "x" }, '{"text":"x"}'],
      ["null", null, "none"],
      ["empty text", "", "none"],
      ["no notes field", undefined, "not recorded in this handoff"],
    ] as const;
    const opening = '<table class="notes"><thead><tr><th>Notes (entered by the installer or agent, not verified)</th></tr></thead><tr><td>';
    const closing = "</td></tr></table>\n<h2>Provenance</h2>";
    const styles = new Set<string>();
    const rows = cases.map(([label, notes]) => {
      const cwd = join(root, label);
      mkdirSync(cwd);
      writeFileSync(join(cwd, "h.json"), JSON.stringify({ ...fixture, notes }));
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), "h.json", "--pdf"], {
        cwd, env: { HOME: root, TMPDIR: root }, stdout: "pipe", stderr: "pipe",
      });
      const page = readFileSync(join(cwd, "h.html"), "utf8");
      const lines = page.split("\n").filter((line) => line.startsWith(".notes"));
      if (!lines.length) styles.add("no notes style");
      for (const line of lines) styles.add(line);
      const parts = page.split(opening);
      const end = parts[1]?.indexOf(closing) ?? -1;
      const cell = end < 0 ? "no notes section" : parts[1]!.slice(0, end);
      const pdf = join(cwd, "h.pdf");
      return [label, result.exitCode, result.stderr.toString(), parts.length - 1, cell, existsSync(pdf) && readFileSync(pdf, "utf8") === page];
    });
    expect([[...styles], ...rows]).toEqual([
      [".notes{margin-top:22px}.notes td{white-space:break-spaces;overflow-wrap:anywhere}"],
      ...cases.map(([label, , cell]) => [label, 0, "", 1, cell, true]),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("render-handoff text: every text on the page shows hidden and text-direction characters as codes, and long words wrap", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-render-text-"));
  try {
    const actual: unknown[][] = [];
    const expected: unknown[][] = [];
    const RAW = '\u202e<\u0001&\u200b\ud800"\\';
    const CODE = '\\u202e&lt;\\u0001&amp;\\u200b\\ud800"\\';
    const places: string[] = [];
    function place(name: string) {
      places.push(name);
      return "[" + name + "|" + RAW + "|]";
    }

    function render(name: string, handoff: unknown) {
      const file = join(root, name + ".json");
      const path = join(root, name + ".html");
      writeFileSync(file, JSON.stringify(handoff));
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], {
        cwd: root, stdout: "pipe", stderr: "pipe",
      });
      const html = existsSync(path) ? readFileSync(path, "utf8") : "";
      const hidden = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\ufffd]/u;
      const run = [name, result.exitCode, result.stdout.toString(), result.stderr.toString(), hidden.test(html)];
      const ok = [name, 0, path + "\n", "", false];
      return { html, run, ok };
    }

    function checkPlaces(html: string) {
      const printed = [...html.matchAll(/\[([\w.]+)\|(.*?)\|\]/gs)];
      for (const name of places) {
        actual.push([name, printed.filter((m) => m[1] === name).map((m) => m[2])]);
        expected.push([name, name === "camera.id" ? [CODE, CODE] : [CODE]]);
      }
      places.length = 0;
    }

    const full = render("full", {
      camera: { id: place("camera.id"), model: place("model"), firmware: place("firmware"), serial: place("serial") },
      agent: place("agent"), artifact: place("artifact"),
      spec: { name: place("spec.name"), sha256: place("spec.sha256") },
      run: { started: place("started"), finished: place("finished") },
      policy_sha256: place("policy.sha256"),
      receipts: { first_seq: place("first_seq"), last_seq: place("last_seq"), chain_head_hash: place("chain_head") },
      sig: place("sig"),
      clock: { state: "ok", offset_s: 0, uncertainty_s: 1, ntp: {
        enabled: place("enabled"), synced_since_restart: place("synced"), nts_enabled: place("nts"),
        servers_source: place("source"), static_servers: [place("static")], advertised_servers: [place("advertised")],
      } },
      scene: {
        reference_frame: { state: "ok", file: place("frame.file"), sha256: place("frame.sha256") },
        ptz_position: { state: "ok", pan: place("pan"), tilt: place("tilt"), zoom: place("zoom") },
        location: { text: place("location") },
      },
      scene_changes: {
        previous_handoff: { file: place("previous.handoff") },
        ptz_coordinate_difference: { pan: place("diff.pan"), tilt: place("diff.tilt"), zoom: place("diff.zoom") },
        observed_offset_difference_s: place("diff.offset"), observed_offset_difference_allowance_s: place("allowance"),
        previous_reference_frame: { file: place("previous.file"), sha256: place("previous.sha256") },
      },
      plan: [{ param: place("plan.param"), current: place("plan.current"), desired: place("plan.desired") }],
      applied: [
        { param: place("applied.param"), previous: place("applied.previous"), desired: place("applied.desired") },
        { preset: place("preset"), pan: place("preset.pan"), tilt: place("preset.tilt"), zoom: place("preset.zoom") },
        { scenario: place("applied.scenario"), type: place("applied.type"), id: place("applied.id") },
      ],
      verify: { passed: false, failed: [
        { param: place("failed.param"), desired: place("failed.desired"), observed: place("failed.observed") },
      ] },
      rollback: { performed: place("performed"), verified: place("verified") },
      scenarios: [{ name: place("scenario.name"), id: place("scenario.id"), type: place("scenario.type"), deployed: place("deployed") }],
      observation: {
        window_seconds: place("seconds"),
        fired: { [place("fired.name")]: { count: place("count"), first: place("first"), last: place("last") } },
        warnings: [place("warning")],
      },
      notes: "\u202e\n\\",
    });
    const notes = full.html.match(/<table class="notes">.*?<td>(.*?)<\/td>/s)?.[1];
    actual.push([...full.run, full.html.includes("frame file missing"), notes]);
    expected.push([...full.ok, true, '"\\u202e\\n\\\\"']);
    checkPlaces(full.html);

    const failures = render("failures", {
      ...fixture,
      clock: { state: "failed", reason: place("clock.reason") },
      scene: {
        reference_frame: { state: "failed", reason: place("frame.reason") },
        ptz_position: { state: "failed", reason: place("position.reason") },
      },
    });
    actual.push(failures.run);
    expected.push(failures.ok);
    checkPlaces(failures.html);

    for (const [name, text, shown] of [
      ["controls", "a\u0000b\u001fc", "a\\u0000b\\u001fc"],
      ["short forms", "a\tb\nc\rd", "a\\tb\\nc\\rd"],
      ["space and tilde", " ~", " ~"],
      ["DEL and C1", "a\u007fb\u0080c\u009fd", "a\\u007fb\\u0080c\\u009fd"],
      ["separators", "\u2028\u2029", "\\u2028\\u2029"],
      ["direction", "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069",
        "\\u061c\\u200e\\u200f\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069"],
      ["hidden", "\u00ad\u200b\u200c\u200d\u2060\ufeff", "\\u00ad\\u200b\\u200c\\u200d\\u2060\\ufeff"],
      ["two units", "\u{e0041}", "\\udb40\\udc41"],
      ["warning sign", "\u26a0\ufe0f", "\u26a0\\ufe0f"],
      ["lone surrogates", "\udc00a\ud800", "\\udc00a\\ud800"],
      ["emoji and letters", "📷éאع中", "📷éאع中"],
      ["quotation marks", '"q" \\ \\u202e', '"q" \\ \\u202e'],
    ] as const) {
      const page = render(name, { ...fixture, scene: {
        reference_frame: { state: "failed", reason: "no frame" }, location: { text },
      } });
      const locations = [...page.html.matchAll(/Location \(entered by the installer, not verified\): (.*?)<\/p>/gs)];
      actual.push([...page.run, locations.map((m) => m[1])]);
      expected.push([...page.ok, [shown]]);
    }

    const style = full.html.match(/<style>(.*?)<\/style>/s)?.[1] ?? "";
    actual.push(["style", style.split("\n").filter((line) => line.includes("overflow-wrap"))]);
    expected.push(["style", [
      ".notes{margin-top:22px}.notes td{white-space:break-spaces;overflow-wrap:anywhere}",
      "body{overflow-wrap:anywhere}th{overflow-wrap:normal}",
    ]]);
    expect(actual).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("render-handoff text: interlinear annotation characters show as codes in the title, a heading, the device block, a table cell, the location and the notes", async () => {
  const { escapeInvisible } = await import("./device-text");
  const root = mkdtempSync(join(tmpdir(), "onvif-render-annotation-"));
  try {
    // Name, text in the handoff, then what the page prints for it: in the first five places, and in the notes, which are quoted.
    const cases = [
      ["U+FFF9", "a\ufff9b", "a\\ufff9b", '"a\\ufff9b"'],
      ["U+FFFA", "a\ufffab", "a\\ufffab", '"a\\ufffab"'],
      ["U+FFFB", "a\ufffbb", "a\\ufffbb", '"a\\ufffbb"'],
      ["side by side", "\ufffb\ufff9\ufff9\ufffa", "\\ufffb\\ufff9\\ufff9\\ufffa", '"\\ufffb\\ufff9\\ufff9\\ufffa"'],
      ["the next two characters", "a\ufffc\ufffdb", "a\ufffc\ufffdb", '"a\ufffc\ufffdb"'],
      ["a code that was typed", "a\\ufff9b", "a\\ufff9b", '"a\\\\ufff9b"'],
    ] as const;
    const pages = cases.map(([name, text]) => {
      const file = join(root, name + ".json");
      writeFileSync(file, JSON.stringify({
        ...fixture, camera: { ...fixture.camera, id: text }, plan: [{ param: "p", current: text, desired: "d" }],
        scene: { reference_frame: { state: "failed", reason: "no frame" }, location: { text } },
        scene_changes: { previous_handoff: { file: text } }, notes: text,
      }));
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "render-handoff.ts"), file], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const html = readFileSync(join(root, name + ".html"), "utf8");
      const printed = [
        /<title>Handoff (.*?)<\/title>/gs, /<h2>Changes since previous handoff (.*?)<\/h2>/gs, /<div>Camera: <b>(.*?)<\/b>/gs, /<td>p<\/td><td>(.*?)<\/td>/gs,
        /<p>Location \(entered by the installer, not verified\): (.*?)<\/p>/gs, /not verified\)<\/th><\/tr><\/thead><tr><td>(.*?)<\/td>/gs,
      ].map((place) => [...html.matchAll(place)].map((m) => m[1]));
      // The fifth value is every raw annotation character anywhere on the page.
      return [name, result.exitCode, result.stdout.toString(), result.stderr.toString(), html.match(/[\ufff9-\ufffb]/g) ?? [], ...printed];
    });
    // The shared function also shapes approval forms, tool replies and signed text, so it leaves these characters as they are.
    expect([escapeInvisible("a\ufff9\ufffa\ufffbb"), ...pages]).toEqual([
      "a\ufff9\ufffa\ufffbb",
      ...cases.map(([name, , shown, notes]) => [name, 0, join(root, name + ".html") + "\n", "", [], [shown], [shown], [shown], [shown], [shown], [notes]]),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
