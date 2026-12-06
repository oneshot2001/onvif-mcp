import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toHex } from "aar-kat-harness/harness/cbor";
import { hash } from "aar-kat-harness/harness/crypto";
import { appendJournal, checkAarJournal } from "./journal";

let root: string, path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "onvif-journal-test-"));
  path = join(root, "receipts", "aar", "journal.jsonl");
  mkdirSync(join(root, "receipts", "aar"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function runChild(source: string) {
  const proc = Bun.spawnSync([process.execPath, "-e", `
    import { checkAarJournal } from ${JSON.stringify(join(import.meta.dir, "journal.ts"))};
    import { join } from "node:path";
    import assert from "node:assert/strict";
    const ROOT = process.argv[1];
    const path = join(ROOT, "receipts", "aar", "journal.jsonl");
    ${source}
  `, root], { cwd: root, timeout: 2000, killSignal: "SIGKILL" });
  expect(proc.signalCode).toBeUndefined();
  return proc;
}

function specialJournal(kind: "FIFO" | "symlink to FIFO" | "directory") {
  if (kind === "directory") {
    mkdirSync(path);
  } else {
    const fifo = kind === "FIFO" ? path : join(root, "fifo");
    const proc = Bun.spawnSync(["mkfifo", fifo], { timeout: 2000, killSignal: "SIGKILL" });
    expect(proc.signalCode).toBeUndefined();
    expect(proc.exitCode).toBe(0);
    if (kind === "symlink to FIFO") symlinkSync(fifo, path);
  }
}

for (const kind of ["FIFO", "symlink to FIFO", "directory"] as const) {
  test(`journal regular file: ${kind} throws the corruption diagnostic`, () => {
    specialJournal(kind);
    const proc = runChild(`
      assert.throws(() => checkAarJournal(path), {
        message: "aar journal corrupt: not a regular file (" + path + ")"
      });
      console.log("check completed");
    `);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toBe("check completed\n");
    expect(proc.stderr.toString()).toBe("");
  });

  test(`journal regular file: startup exits 1 for ${kind} without continuing`, () => {
    specialJournal(kind);
    const source = readFileSync(join(import.meta.dir, "..", "index.ts"), "utf8");
    const start = source.indexOf("// Recovery is read-only");
    const end = source.indexOf("const AGENT =", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const proc = runChild(`${source.slice(start, end)} console.log("startup continued");`);
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toBe(`aar journal corrupt: not a regular file (${path})\n`);
    expect(proc.stdout.toString()).toBe("");
  });
}

for (const kind of ["regular journal", "symlink to regular journal"]) {
  test(`journal regular file: ${kind} preserves recovery and validation`, () => {
    const target = kind === "regular journal" ? path : join(root, "regular.jsonl");
    const invocation = "01".repeat(16);
    const pending = JSON.stringify({ event: "attempt_envelope", invocation_id: invocation,
      receipt_id: "02".repeat(32), envelope_cbor: "00", envelope_digest: toHex(hash(new Uint8Array([0]))) }) + "\n";
    writeFileSync(target, pending);
    if (target !== path) symlinkSync(target, path);
    const warning = spyOn(console, "error").mockImplementation(() => {});
    try {
      checkAarJournal(path);
      expect(warning.mock.calls).toEqual([[`aar journal warning: invocation ${invocation} has no completion; never redispatch (${path})`]]);
      expect(readFileSync(target, "utf8")).toBe(pending);
      appendJournal(path, { event: "dispatch_completed", invocation_id: invocation, observed_at: 1 });
      warning.mockClear();
      checkAarJournal(path);
      expect(warning).not.toHaveBeenCalled();
      writeFileSync(target, '{"event":');
      expect(() => checkAarJournal(path)).toThrow(`aar journal corrupt: torn last line (${path})`);
      expect(readFileSync(target, "utf8")).toBe('{"event":');
    } finally { warning.mockRestore(); }
  });
}

test("journal regular file: absent journal stays absent without warnings", () => {
  const warning = spyOn(console, "error").mockImplementation(() => {});
  try {
    checkAarJournal(path);
    expect(warning).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
  } finally { warning.mockRestore(); }
});

const attempt = {
  invocation_id: "01".repeat(16), receipt_id: "02".repeat(32),
  envelope_cbor: "00", envelope_digest: toHex(hash(new Uint8Array([0]))),
};

for (const event of ["attempt_envelope", "attempt_committed"] as const) {
  test(`AAR journal action invariants: ${event} rejects a mismatched envelope digest`, () => {
    const record = { ...attempt, event, envelope_synced_at: 1 };
    const warning = spyOn(console, "error").mockImplementation(() => {});
    try {
      appendJournal(path, record);
      checkAarJournal(path);
      expect(warning).toHaveBeenCalledTimes(1);
      const wrongDigest = (attempt.envelope_digest[0] === "0" ? "1" : "0") + attempt.envelope_digest.slice(1);
      writeFileSync(path, JSON.stringify({ ...record, envelope_digest: wrongDigest }) + "\n");
      expect(() => checkAarJournal(path)).toThrow(`aar journal corrupt: invalid attempt envelope (${path})`);
    } finally { warning.mockRestore(); }
  });
}

for (const event of ["dispatch_completed", "dispatch_ambiguous"] as const) {
  test(`AAR journal action invariants: orphan ${event} is corrupt`, () => {
    appendJournal(path, { event, invocation_id: attempt.invocation_id, observed_at: 2 });
    expect(() => checkAarJournal(path)).toThrow(`aar journal corrupt: completion without attempt (${path})`);
  });

  test(`AAR journal action invariants: valid ${event} clears its attempt`, () => {
    appendJournal(path, { ...attempt, event: "attempt_envelope" });
    const warning = spyOn(console, "error").mockImplementation(() => {});
    try {
      checkAarJournal(path);
      expect(warning.mock.calls).toEqual([[`aar journal warning: invocation ${attempt.invocation_id} has no completion; never redispatch (${path})`]]);
      appendJournal(path, { event, invocation_id: attempt.invocation_id, observed_at: 2 });
      warning.mockClear();
      checkAarJournal(path);
      expect(warning).not.toHaveBeenCalled();
    } finally { warning.mockRestore(); }
  });
}

test("AAR journal recovery: a record with an unknown event, a malformed string id, envelope or sync time, or a non-integer completion or refusal time is corrupt, and recovery leaves the journal bytes unchanged", () => {
  const id = "01".repeat(16);
  const envelope = {
    invocation_id: id, receipt_id: "02".repeat(32), envelope_cbor: "00",
    envelope_digest: toHex(hash(new Uint8Array([0]))),
  };
  const lines = (...records: unknown[]) => records.map(record => JSON.stringify(record) + "\n").join("");
  const recover = (text: string) => {
    writeFileSync(path, text);
    const warning = spyOn(console, "error").mockImplementation(() => {});
    let message = "no error";
    let calls: unknown[][] = [];
    try {
      checkAarJournal(path);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      calls = warning.mock.calls.map(call => [...call]);
      warning.mockRestore();
    }
    return [message, calls, readFileSync(path, "utf8")];
  };

  // 1: Unknown event.
  let text = lines({ event: "dispatch_retried", invocation_id: id, observed_at: 1 });
  expect(recover(text)).toEqual([`aar journal corrupt: unknown journal event (${path})`, [], text]);

  // 2: Short invocation id.
  text = lines({ event: "refusal_persisted", invocation_id: "01".repeat(15), observed_at: 1 });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid invocation_id (${path})`, [], text]);

  // 3: A valid invocation id with an invalid prefix.
  text = lines({ event: "refusal_persisted", invocation_id: "x" + id, observed_at: 1 });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid invocation_id (${path})`, [], text]);

  // 4: Short receipt id.
  text = lines({ ...envelope, event: "attempt_envelope", receipt_id: "02".repeat(31) });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid attempt envelope (${path})`, [], text]);

  // 5: Uppercase envelope hex with a matching digest.
  text = lines({ ...envelope, event: "attempt_envelope", envelope_cbor: "AB",
    envelope_digest: toHex(hash(new Uint8Array([0xab]))) });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid attempt envelope (${path})`, [], text]);

  // 6: Fractional sync time.
  text = lines({ ...envelope, event: "attempt_committed", envelope_synced_at: 1.5 });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid sync time (${path})`, [], text]);

  // 7: String completion time after a valid attempt.
  text = lines({ ...envelope, event: "attempt_envelope" },
    { event: "dispatch_completed", invocation_id: id, observed_at: "1" });
  expect(recover(text)).toEqual([`aar journal corrupt: completion without attempt (${path})`, [], text]);

  // 8: Fractional refusal time.
  text = lines({ event: "refusal_persisted", invocation_id: id, observed_at: 1.5 });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid refusal time (${path})`, [], text]);

  // 9: Every valid event kind, with both attempts completed.
  text = lines(
    { ...envelope, event: "attempt_envelope" },
    { event: "dispatch_completed", invocation_id: id, observed_at: 1 },
    { ...envelope, event: "attempt_committed", invocation_id: "03".repeat(16), envelope_synced_at: 2 },
    { event: "dispatch_ambiguous", invocation_id: "03".repeat(16), observed_at: 3 },
    { event: "refusal_persisted", invocation_id: "04".repeat(16), observed_at: 4 },
  );
  expect(recover(text)).toEqual(["no error", [], text]);
});

test("AAR journal recovery: an id with trailing or leading characters, an empty envelope, a fractional completion time or a string refusal time is corrupt", () => {
  const id = "01".repeat(16);
  const envelope = {
    invocation_id: id, receipt_id: "02".repeat(32), envelope_cbor: "00",
    envelope_digest: toHex(hash(new Uint8Array([0]))),
  };
  const completion = { event: "dispatch_completed", invocation_id: id, observed_at: 1 };
  const lines = (...records: unknown[]) => records.map(record => JSON.stringify(record) + "\n").join("");
  const recover = (text: string) => {
    writeFileSync(path, text);
    const warning = spyOn(console, "error").mockImplementation(() => {});
    let message = "no error";
    let calls: unknown[][] = [];
    try {
      checkAarJournal(path);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      calls = warning.mock.calls.map(call => [...call]);
      warning.mockRestore();
    }
    return [message, calls, readFileSync(path, "utf8")];
  };

  // 1: A valid invocation id with trailing hex characters.
  let text = lines({ event: "refusal_persisted", invocation_id: id + "ff", observed_at: 1 });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid invocation_id (${path})`, [], text]);

  // 2: A valid receipt id with an invalid suffix.
  text = lines({ ...envelope, event: "attempt_envelope", receipt_id: "02".repeat(32) + "x" }, completion);
  expect(recover(text)).toEqual([`aar journal corrupt: invalid attempt envelope (${path})`, [], text]);

  // 3: A valid receipt id with an invalid prefix.
  text = lines({ ...envelope, event: "attempt_envelope", receipt_id: "x" + "02".repeat(32) }, completion);
  expect(recover(text)).toEqual([`aar journal corrupt: invalid attempt envelope (${path})`, [], text]);

  // 4: Empty envelope hex with a matching digest.
  text = lines({ ...envelope, event: "attempt_envelope", envelope_cbor: "",
    envelope_digest: toHex(hash(new Uint8Array(0))) }, completion);
  expect(recover(text)).toEqual([`aar journal corrupt: invalid attempt envelope (${path})`, [], text]);

  // 5: Fractional completion time after a valid attempt.
  text = lines({ ...envelope, event: "attempt_envelope" }, { ...completion, observed_at: 1.5 });
  expect(recover(text)).toEqual([`aar journal corrupt: completion without attempt (${path})`, [], text]);

  // 6: String refusal time.
  text = lines({ event: "refusal_persisted", invocation_id: id, observed_at: "1" });
  expect(recover(text)).toEqual([`aar journal corrupt: invalid refusal time (${path})`, [], text]);
});
