import { describe, expect, test } from "bun:test";
import { emptyChainConflict, formatReceiptsText, lastReceiptFrom, outcomeEvidence, selectReceipts } from "./receipt-chain";

describe("receipt outcome evidence", () => {
  const resultHash = "a".repeat(64);
  const tools = ["ptz_move", "ptz_preset", "get_snapshot", "config_baseline", "config_drift", "config_remediate", "commission_plan", "commission_apply", "commission_verify", "list_cameras", "get_receipts", "aar_emit", "unrecognized"];

  test("denial overrides inferred and explicit evidence", () => {
    expect(outcomeEvidence("ptz_move", "deny", "moved via vapix", resultHash)).toBeNull();
    expect(outcomeEvidence("get_snapshot", "deny", "denied", resultHash, "device_acknowledged")).toBeNull();
  });

  test("successful PTZ movement is device acknowledged", () => {
    expect(outcomeEvidence("ptz_move", "allow", "moved via vapix")).toBe("device_acknowledged");
  });

  test("PTZ transport failure has unknown evidence", () => {
    expect(outcomeEvidence("ptz_move", "allow", "transport error")).toBe("unknown");
  });

  test("a snapshot result hash alone supplies no outcome evidence", () => {
    expect(outcomeEvidence("get_snapshot", "allow", "saved snapshot", resultHash)).toBeNull();
  });

  test.each(["get_snapshot", "config_baseline", "config_drift", "config_remediate"])("%s passes explicit device acknowledgement through", (tool) => {
    expect(outcomeEvidence(tool, "allow", "completed", resultHash, "device_acknowledged")).toBe("device_acknowledged");
  });

  test("explicit evidence takes precedence over the PTZ detail", () => {
    expect(outcomeEvidence("ptz_move", "allow", "moved via vapix", undefined, "unknown")).toBe("unknown");
    expect(outcomeEvidence("ptz_move", "allow", "transport error", undefined, "device_acknowledged")).toBe("device_acknowledged");
  });

  test("no tool, decision, detail or hash infers independently sensed evidence", () => {
    for (const tool of tools) {
      for (const decision of ["allow", "deny"] as const) {
        for (const detail of ["", "moved via vapix", "transport error", "saved snapshot"]) {
          for (const hash of [undefined, "", resultHash]) {
            for (const evidence of [undefined, "device_acknowledged", "unknown"]) {
              expect(outcomeEvidence(tool, decision, detail, hash, evidence)).not.toBe("independently_sensed");
            }
          }
        }
      }
    }
  });
});

describe("get_receipts text", () => {
  test("escapes Unicode separators while preserving raw receipt details", () => {
    const detail = "FAILED: spec does not apply to model 'AXIS\u2028DENIED:\u2029override'";
    const receipt = { principal: { id: "caller" }, detail, hash: "hash", sig: "signature" };
    const line = JSON.stringify(receipt);
    const lines = selectReceipts([line], "caller", 5);
    const output = { content: [{ type: "text", text: formatReceiptsText(lines) }] };
    const text = output.content[0]!.text;

    expect(text).not.toMatch(/[\u2028\u2029]/);
    expect(text).toContain("\\u2028");
    expect(text).toContain("\\u2029");
    expect(JSON.parse(text)).toEqual(receipt);
    expect(JSON.parse(text).detail).toBe(detail);
    expect(lines).toEqual([line]);
    expect(lines[0]).toContain("\u2028");
    expect(lines[0]).toContain("\u2029");
  });

  test("shows invisible code points as escapes while JSON still parses to the raw receipt", () => {
    const detail = "dry-run: would set Image.I0.Text.String: Lobby\ufe0f\u{e0141}\u200b\u0085 → Lobby";
    const receipt = { principal: { id: "caller" }, detail };
    const text = formatReceiptsText([JSON.stringify(receipt)]);

    expect(text).not.toMatch(/[\u007f-\u009f]|\p{Default_Ignorable_Code_Point}/u);
    expect(text).toContain("Lobby\\ufe0f\\udb40\\udd41\\u200b\\u0085 →");
    expect(JSON.parse(text)).toEqual(receipt);
  });

  test("preserves ordinary JSONL and the empty-chain message", () => {
    const lines = ["one", "two"].map((detail) => JSON.stringify({ detail }));
    expect(formatReceiptsText(lines)).toBe(lines.join("\n"));
    expect(formatReceiptsText([])).toBe("(empty chain)");
  });
});

describe("receipt selection", () => {
  const own = [1, 2, 3, 4, 5, 6].map((seq) => JSON.stringify({ seq, principal: { id: "caller" } }));
  const other = JSON.stringify({ seq: 7, principal: { id: "other" }, params: { private: true } });
  const mixed = own.flatMap((line) => [line, other]);

  test.each([1, 5])("returns the caller's last %i receipts in chain order", (n) => {
    expect(selectReceipts(mixed, "caller", n)).toEqual(own.slice(-n));
  });

  test("skips malformed lines without throwing", () => {
    expect(selectReceipts([own[0]!, '{"principal":', "null", "{}", other, own[1]!], "caller", 5))
      .toEqual(own.slice(0, 2));
  });

  test("returns no receipts for an absent caller or empty chain", () => {
    expect(selectReceipts(mixed, "unknown", 5)).toEqual([]);
    expect(selectReceipts([], "caller", 5)).toEqual([]);
  });

  test("zero does not return the entire chain", () => {
    expect(selectReceipts(mixed, "caller", 0)).toEqual([]);
  });
});

describe("empty receipt chain conflict", () => {
  test("allows a fresh install with no handoffs", () => {
    expect(emptyChainConflict({ seq: 0, hash: "genesis" }, [])).toBeNull();
  });

  test("reports two handoffs referencing an empty chain", () => {
    expect(emptyChainConflict({ seq: 0, hash: "genesis" }, ["hash-1", "hash-2"]))
      .toBe("receipt chain is empty but 2 handoff(s) reference earlier receipts — chain truncated?");
  });

  test("allows a non-empty chain with handoffs", () => {
    expect(emptyChainConflict({ seq: 2, hash: "hash-2" }, ["hash-1", "hash-2"])).toBeNull();
  });
});

describe("last receipt parsing", () => {
  test("returns genesis for empty text", () => {
    expect(lastReceiptFrom("")).toEqual({ seq: 0, hash: "genesis" });
  });

  test("returns genesis for whitespace-only text", () => {
    expect(lastReceiptFrom(" \t\r\n\n ")).toEqual({ seq: 0, hash: "genesis" });
  });

  test("returns the sequence and hash from one line", () => {
    const line = JSON.stringify({ seq: 1, hash: "hash-1", prev: "genesis", sig: "signature" });
    expect(lastReceiptFrom(line)).toEqual({ seq: 1, hash: "hash-1" });
    expect(lastReceiptFrom(line + "\n")).toEqual({ seq: 1, hash: "hash-1" });
  });

  test("returns the last receipt from many lines", () => {
    const lines = [1, 2, 3].map((seq) => JSON.stringify({ seq, hash: `hash-${seq}` }));
    expect(lastReceiptFrom(lines.join("\n"))).toEqual({ seq: 3, hash: "hash-3" });
    expect(lastReceiptFrom(lines.join("\r\n") + "\r\n \t")).toEqual({ seq: 3, hash: "hash-3" });
  });

  test.each([
    ['{"seq":2,"hash":', "truncated JSON"],
    ["{}", "missing sequence and hash"],
    ['{"seq":0,"hash":"x"}', "zero sequence"],
    ['{"seq":2,"hash":""}', "empty hash"],
  ])("rejects corrupt last line %s (%s)", (line) => {
    expect(() => lastReceiptFrom('{"seq":1,"hash":"hash-1"}\n' + line + "\n \t\n"))
      .toThrow(/^receipt chain corrupt:/);
  });
});

test("camera entry digest: null and undefined params give null instead of throwing", async () => {
  const { cameraEntrySha256 } = await import("./receipt-chain");
  const cameras = { cam: { base: "http://stand-in.invalid", user: "stand-in" } };
  function digest(params: unknown, granted: readonly string[] | undefined) {
    try {
      return cameraEntrySha256(cameras, granted, params);
    } catch (error) {
      return `threw ${(error as Error).name}`;
    }
  }

  const rows = [
    ["null", digest(null, ["cam"])],
    ["undefined", digest(undefined, ["cam"])],
    ["{}", digest({}, ["cam"])],
    ["granted camera", digest({ camera: "cam" }, ["cam"])],
    ["case-changed camera", digest({ camera: "CAM" }, ["cam"])],
    ["no grant list", digest({ camera: "cam" }, undefined)],
    ["string params", digest("cam", ["cam"])],
    ["number params", digest(7, ["cam"])],
    ["non-string camera", digest({ camera: ["cam"] }, ["cam"])],
  ];
  expect(rows).toEqual([
    ["null", null],
    ["undefined", null],
    ["{}", null],
    ["granted camera", "84fb92521fd127f6937cb1bccd04d32f9f17991bbf463c8c428c07c79998082a"],
    ["case-changed camera", null],
    ["no grant list", null],
    ["string params", null],
    ["number params", null],
    ["non-string camera", null],
  ]);
}, 30000);
