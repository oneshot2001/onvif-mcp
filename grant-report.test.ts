import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hardDenied } from "./commission";
import { grantReport, inGroup, VARIANTS, type Variant } from "./grant-report";
import { allowed, configDenied } from "./policy-check";
import { TOOL_HINTS } from "./tool-hints";

// All offline: fixture files in memory or a temporary directory, and the repository's own two files.
const camera = (extra: Record<string, unknown> = {}) => ({ base: "http://camera.invalid", user: "standin", credKey: "standin-camera", ptz: false, protocol: "vapix", ...extra });
const LONG = "L" + "a".repeat(64); // 65 characters: a valid inventory id that the tool schema rejects
const cameras = { fixed: camera(), dome: camera({ ptz: true }), hall: camera({ ptz: true, protocol: "onvif" }), odd: camera({ ptz: true, protocol: "rtsp" }), [LONG]: camera() };
const everyTool = Object.keys(TOOL_HINTS);
const writers = ["get_snapshot", "clock_check", "ptz_move", "ptz_preset", "config_remediate", "commission_apply", "commission_verify"];
const agents = {
  full: { tools: everyTool, cameras: ["fixed", "dome", "hall", "odd", LONG], ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 6, snapshotPerMin: 30 }, config: { groups: ["Image", "Time"], remediate: true, aoa: true } },
  plain: { tools: ["get_snapshot", "ptz_move", "ptz_preset", "config_drift", "commission_plan", "commission_verify"], cameras: ["dome"], rate: { actuationPerMin: 1 } },
  backward: { tools: ["ptz_move"], cameras: ["dome"], ptz: { maxStep: -1 }, rate: { actuationPerMin: 1 } },
  still: { tools: ["ptz_move", "ptz_preset"], cameras: ["dome"], ptz: { maxStep: 0 }, rate: { actuationPerMin: 0.5 } },
  noremediate: { tools: ["config_remediate", "commission_apply"], cameras: ["dome"], config: { groups: ["Image"] }, rate: { actuationPerMin: 1 } },
  badrate: { tools: writers, cameras: ["dome"], ptz: { maxStep: 30 }, config: { groups: ["Image"], remediate: true }, rate: { actuationPerMin: 5, snapshotPerMin: 5, perHour: 1 } },
  zero: { tools: writers, cameras: ["dome"], ptz: { maxStep: 30 }, config: { groups: ["Image"], remediate: true }, rate: { actuationPerMin: 0, snapshotPerMin: -1 } },
  snapzero: { tools: ["get_snapshot", "ptz_move", "commission_verify"], cameras: ["dome"], ptz: { maxStep: 1 }, config: { groups: ["Image"] }, rate: { actuationPerMin: 3, snapshotPerMin: 0 } },
  actzero: { tools: ["get_snapshot", "ptz_move", "ptz_preset", "config_remediate", "commission_apply"], cameras: ["dome"], ptz: { maxStep: 1 }, config: { groups: ["Image"], remediate: true }, rate: { actuationPerMin: 0, snapshotPerMin: 5 } },
  noptz: { tools: ["commission_apply"], cameras: ["dome"], config: { groups: ["Image"], remediate: true }, rate: { actuationPerMin: 2 } },
  nogroups: { tools: ["config_baseline", "config_drift", "config_remediate", "commission_plan"], cameras: ["dome"], config: { groups: [], remediate: true }, rate: { actuationPerMin: 1 } },
  rebase: { tools: ["config_baseline", "commission_verify", "get_snapshot"], cameras: ["fixed"], config: { groups: ["Image"], rebaseline: true } },
  nocheck: { tools: ["commission_plan", "commission_apply", "commission_verify"], cameras: ["fixed", "dome"], config: { groups: ["Time"], remediate: true }, rate: { actuationPerMin: 1 } },
  presetsonly: { tools: ["commission_apply"], cameras: ["dome"], ptz: { maxStep: 1 }, config: { groups: [], remediate: true }, rate: { actuationPerMin: 1 } },
  scenesonly: { tools: ["commission_plan"], cameras: ["fixed"], config: { groups: [], aoa: true } },
  // JSON can hold an unpaired surrogate and a YAML spec cannot, so this group supplies a parameter to config_remediate only.
  unpaired: { tools: ["commission_plan", "config_remediate"], cameras: ["fixed"], config: { groups: ["\ud800"] }, rate: { actuationPerMin: 1 } },
  astral: { tools: ["commission_plan"], cameras: ["fixed"], config: { groups: ["\ud83d\ude00"] } },
  "bad id": { tools: ["get_receipts"], cameras: [] },
};
const files = (policy: unknown, inventory: unknown) => grantReport(Buffer.from(JSON.stringify(policy)), JSON.stringify(inventory));
function report(policy: unknown, inventory: unknown) {
  const result = files(policy, inventory);
  if ("problem" in result) throw new Error(result.problem);
  return result;
}
type Asked = [agent: string, variant: Variant, camera?: string];
const cells = (r: ReturnType<typeof report>, asked: Asked[]) => asked.map(([agent, variant, camera]) => {
  const row = r.row(agent, variant, camera);
  return [agent, variant, camera ?? null, row?.label ?? null, row?.rule ?? null];
});

test("grant report: each rule 1 to 21 decides its row, an unknown agent and camera are not granted, and an unusable identity gets no row", () => {
  const r = report({ agents }, cameras);
  expect(cells(r, [
    ["ghost", "get_receipts"], ["ghost", "clock_check", "dome"],
    ["plain", "clock_check", "dome"], ["plain", "list_cameras"],
    ["full", "clock_check", "nowhere"], ["plain", "get_snapshot", "fixed"],
    ["full", "clock_check", LONG],
    ["full", "ptz_move", "fixed"], ["full", "ptz_preset", "fixed"],
    ["plain", "ptz_move", "dome"], ["backward", "ptz_move", "dome"],
    ["plain", "ptz_preset", "dome"], ["still", "ptz_preset", "dome"],
    ["full", "ptz_preset", "odd"],
    ["plain", "config_drift", "dome"], ["plain", "commission_plan", "dome"], ["plain", "commission_verify", "dome"],
    ["noremediate", "config_remediate (approve)", "dome"], ["noremediate", "commission_apply (approve)", "dome"],
    ["badrate", "get_snapshot", "dome"], ["badrate", "ptz_move", "dome"], ["badrate", "ptz_preset", "dome"], ["badrate", "config_remediate (approve)", "dome"], ["badrate", "commission_apply (approve)", "dome"],
    ["zero", "get_snapshot", "dome"], ["zero", "ptz_move", "dome"], ["zero", "ptz_preset", "dome"], ["zero", "config_remediate (approve)", "dome"], ["zero", "commission_apply (approve)", "dome"],
    ["snapzero", "get_snapshot", "dome"], ["actzero", "ptz_move", "dome"], ["actzero", "ptz_preset", "dome"], ["actzero", "config_remediate (approve)", "dome"], ["actzero", "commission_apply (approve)", "dome"],
    ["nogroups", "config_baseline", "dome"], ["nogroups", "config_drift", "dome"], ["nogroups", "config_remediate (dry run)", "dome"], ["nogroups", "config_remediate (approve)", "dome"],
    ["full", "config_baseline", "dome"],
    ["full", "config_drift", "dome"],
    ["full", "config_remediate (dry run)", "dome"], ["badrate", "config_remediate (dry run)", "dome"], ["zero", "config_remediate (dry run)", "dome"],
    ["full", "config_remediate (approve)", "dome"],
    ["full", "commission_apply (approve)", "dome"],
    ["full", "list_cameras"], ["full", "get_receipts"], ["full", "clock_check", "fixed"], ["full", "get_snapshot", "fixed"], ["full", "ptz_preset", "dome"], ["full", "ptz_preset", "hall"], ["full", "ptz_move", "dome"],
    ["still", "ptz_move", "dome"], ["rebase", "config_baseline", "fixed"], ["full", "commission_plan", "dome"], ["nogroups", "commission_plan", "dome"], ["full", "commission_apply (dry run)", "dome"], ["zero", "commission_apply (dry run)", "dome"],
    ["full", "commission_verify", "dome"], ["badrate", "commission_verify", "dome"], ["badrate", "clock_check", "dome"],
    ["snapzero", "ptz_move", "dome"], ["snapzero", "commission_verify", "dome"], ["actzero", "get_snapshot", "dome"],
    ["nocheck", "commission_plan", "fixed"], ["nocheck", "commission_apply (dry run)", "fixed"], ["nocheck", "commission_apply (approve)", "fixed"], ["nocheck", "commission_verify", "fixed"], ["nocheck", "commission_apply (approve)", "dome"],
    ["nocheck", "commission_plan", "dome"], ["nocheck", "commission_apply (dry run)", "dome"], ["nocheck", "commission_verify", "dome"], ["presetsonly", "commission_apply (approve)", "dome"], ["scenesonly", "commission_plan", "fixed"],
    ["unpaired", "commission_plan", "fixed"], ["unpaired", "config_remediate (dry run)", "fixed"], ["astral", "commission_plan", "fixed"],
    ["bad id", "get_receipts"], ["toString", "get_receipts"],
  ])).toEqual([
    ["ghost", "get_receipts", null, "not_granted", 1], ["ghost", "clock_check", "dome", "not_granted", 1],
    ["plain", "clock_check", "dome", "not_granted", 2], ["plain", "list_cameras", null, "not_granted", 2],
    ["full", "clock_check", "nowhere", "not_granted", 3], ["plain", "get_snapshot", "fixed", "not_granted", 3],
    ["full", "clock_check", LONG, "not_granted", 4],
    ["full", "ptz_move", "fixed", "not_granted", 5], ["full", "ptz_preset", "fixed", "not_granted", 5],
    ["plain", "ptz_move", "dome", "not_granted", 6], ["backward", "ptz_move", "dome", "not_granted", 6],
    ["plain", "ptz_preset", "dome", "not_granted", 7], ["still", "ptz_preset", "dome", "not_granted", 7],
    ["full", "ptz_preset", "odd", "not_granted", 8],
    ["plain", "config_drift", "dome", "not_granted", 9], ["plain", "commission_plan", "dome", "not_granted", 9], ["plain", "commission_verify", "dome", "not_granted", 9],
    ["noremediate", "config_remediate (approve)", "dome", "not_granted", 10], ["noremediate", "commission_apply (approve)", "dome", "not_granted", 10],
    ["badrate", "get_snapshot", "dome", "not_granted", 11], ["badrate", "ptz_move", "dome", "not_granted", 11], ["badrate", "ptz_preset", "dome", "not_granted", 11], ["badrate", "config_remediate (approve)", "dome", "not_granted", 11], ["badrate", "commission_apply (approve)", "dome", "not_granted", 11],
    ["zero", "get_snapshot", "dome", "not_granted", 12], ["zero", "ptz_move", "dome", "not_granted", 12], ["zero", "ptz_preset", "dome", "not_granted", 12], ["zero", "config_remediate (approve)", "dome", "not_granted", 12], ["zero", "commission_apply (approve)", "dome", "not_granted", 12],
    ["snapzero", "get_snapshot", "dome", "not_granted", 12], ["actzero", "ptz_move", "dome", "not_granted", 12], ["actzero", "ptz_preset", "dome", "not_granted", 12], ["actzero", "config_remediate (approve)", "dome", "not_granted", 12], ["actzero", "commission_apply (approve)", "dome", "not_granted", 12],
    ["nogroups", "config_baseline", "dome", "not_granted", 13], ["nogroups", "config_drift", "dome", "not_granted", 13], ["nogroups", "config_remediate (dry run)", "dome", "not_granted", 13], ["nogroups", "config_remediate (approve)", "dome", "not_granted", 13],
    ["full", "config_baseline", "dome", "conditional", 15],
    ["full", "config_drift", "dome", "conditional", 16],
    ["full", "config_remediate (dry run)", "dome", "conditional", 17], ["badrate", "config_remediate (dry run)", "dome", "conditional", 17], ["zero", "config_remediate (dry run)", "dome", "conditional", 17],
    ["full", "config_remediate (approve)", "dome", "conditional", 18],
    ["full", "commission_apply (approve)", "dome", "conditional", 19],
    ["full", "list_cameras", null, "granted", 20], ["full", "get_receipts", null, "granted", 20], ["full", "clock_check", "fixed", "granted", 20], ["full", "get_snapshot", "fixed", "granted", 20], ["full", "ptz_preset", "dome", "granted", 20], ["full", "ptz_preset", "hall", "granted", 20], ["full", "ptz_move", "dome", "granted", 20],
    ["still", "ptz_move", "dome", "granted", 20], ["rebase", "config_baseline", "fixed", "granted", 20], ["full", "commission_plan", "dome", "granted", 20], ["nogroups", "commission_plan", "dome", "granted", 20], ["full", "commission_apply (dry run)", "dome", "granted", 20], ["zero", "commission_apply (dry run)", "dome", "granted", 20],
    ["full", "commission_verify", "dome", "granted", 20], ["badrate", "commission_verify", "dome", "granted", 20], ["badrate", "clock_check", "dome", "granted", 20],
    ["snapzero", "ptz_move", "dome", "granted", 20], ["snapzero", "commission_verify", "dome", "granted", 20], ["actzero", "get_snapshot", "dome", "granted", 20],
    ["nocheck", "commission_plan", "fixed", "not_granted", 21], ["nocheck", "commission_apply (dry run)", "fixed", "not_granted", 21], ["nocheck", "commission_apply (approve)", "fixed", "not_granted", 21], ["nocheck", "commission_verify", "fixed", "not_granted", 21], ["nocheck", "commission_apply (approve)", "dome", "not_granted", 21],
    ["nocheck", "commission_plan", "dome", "granted", 20], ["nocheck", "commission_apply (dry run)", "dome", "granted", 20], ["nocheck", "commission_verify", "dome", "granted", 20], ["presetsonly", "commission_apply (approve)", "dome", "conditional", 19], ["scenesonly", "commission_plan", "fixed", "granted", 20],
    ["unpaired", "commission_plan", "fixed", "not_granted", 21], ["unpaired", "config_remediate (dry run)", "fixed", "conditional", 17], ["astral", "commission_plan", "fixed", "granted", 20],
    ["bad id", "get_receipts", null, null, null], ["toString", "get_receipts", null, null, null],
  ]);
  // Rule 21 names the one thing presets still need on this camera.
  expect([r.row("nocheck", "commission_verify", "fixed")!.name, r.row("nocheck", "commission_apply (approve)", "dome")!.name]).toEqual([
    "no spec can pass: no granted group can supply a parameter, scenarios need config.aoa and presets need a PTZ camera; a spec that checks nothing is refused",
    "no spec can pass: no granted group can supply a parameter, scenarios need config.aoa and presets need a ptz grant; a spec that checks nothing is refused",
  ]);
  // A granted commission_verify under an unknown rate key still runs, without its reference frame.
  expect(r.row("badrate", "commission_verify", "dome")!.limits).toContain("reference frame unavailable under this policy");
});

test("grant report: the limits printed with a row are the policy's own numbers", () => {
  const r = report({ agents }, cameras);
  const limits = (asked: Asked[]) => asked.map(([agent, variant, camera]) => [agent, variant, r.row(agent, variant, camera)!.limits]);
  const refusal = "refuses a parameter outside the granted groups or one the hard-deny list matches";
  expect(limits([
    ["full", "get_snapshot", "dome"], ["rebase", "get_snapshot", "fixed"], ["full", "ptz_move", "dome"], ["still", "ptz_move", "dome"],
    ["full", "ptz_preset", "dome"], ["full", "ptz_preset", "hall"], ["full", "config_remediate (approve)", "dome"],
    ["full", "commission_apply (approve)", "dome"], ["rebase", "commission_verify", "fixed"], ["zero", "commission_verify", "dome"],
    ["snapzero", "commission_verify", "dome"], ["noptz", "commission_apply (approve)", "dome"],
  ])).toEqual([
    ["full", "get_snapshot", ["30 snapshots per 60 s"]],
    ["rebase", "get_snapshot", ["no snapshot limit"]],
    ["full", "ptz_move", ["no confirmation form", "pan and tilt at most 30 and zoom at most 5 per call, as absolute values", "6 actuations per 60 s"]],
    ["still", "ptz_move", ["no confirmation form", "only a zero-valued move passes", "0.5 actuations per 60 s (a fraction rounds up: 1)"]],
    ["full", "ptz_preset", ["no confirmation form", "no preset-name allowlist and no step bound", "6 actuations per 60 s"]],
    ["full", "ptz_preset", ["no confirmation form", "no preset-name allowlist and no step bound", "the name must resolve to exactly one stored preset", "6 actuations per 60 s"]],
    ["full", "config_remediate (approve)", [refusal, "6 actuations per 60 s, drawn before any later refusal and before the form"]],
    ["full", "commission_apply (approve)", ["takes a spec and an optional track file, and the report reads neither", refusal, "scenarios eligible",
      "presets eligible, and their moves go to absolute positions not bounded by maxStep",
      "writes a signed handoff and attempts a reference frame, a clock check and a position read, with no separate get_snapshot or clock_check grant",
      "reference frame budget: 30 snapshots per 60 s", "a refused snapshot skips the frame and does not refuse the call",
      "6 actuations per 60 s, drawn before any later refusal and before the form; one approved apply draws one actuation however many parameters, preset moves and scenarios it changes"]],
    ["rebase", "commission_verify", ["takes a spec, which the report does not read", refusal, "scenarios not eligible (a spec with scenarios needs config.aoa)",
      "writes a signed handoff and attempts a reference frame, a clock check, with no separate get_snapshot or clock_check grant",
      "reference frame budget: no snapshot limit", "a refused snapshot skips the frame and does not refuse the call"]],
    ["zero", "commission_verify", ["takes a spec, which the report does not read", refusal, "scenarios not eligible (a spec with scenarios needs config.aoa)",
      "writes a signed handoff and attempts a reference frame, a clock check and a position read, with no separate get_snapshot or clock_check grant",
      "reference frame unavailable under this policy", "a refused snapshot skips the frame and does not refuse the call"]],
    ["snapzero", "commission_verify", ["takes a spec, which the report does not read", refusal, "scenarios not eligible (a spec with scenarios needs config.aoa)",
      "writes a signed handoff and attempts a reference frame, a clock check and a position read, with no separate get_snapshot or clock_check grant",
      "reference frame unavailable under this policy", "a refused snapshot skips the frame and does not refuse the call"]],
    ["noptz", "commission_apply (approve)", ["takes a spec and an optional track file, and the report reads neither", refusal, "scenarios not eligible (a spec with scenarios needs config.aoa)",
      "presets not eligible (a spec with presets needs a ptz grant)",
      "writes a signed handoff and attempts a reference frame, a clock check and a position read, with no separate get_snapshot or clock_check grant",
      "reference frame budget: no snapshot limit", "a refused snapshot skips the frame and does not refuse the call",
      "2 actuations per 60 s, drawn before any later refusal and before the form; one approved apply draws one actuation however many parameters, preset moves and scenarios it changes"]],
  ]);
});

test("grant report: the group rule written a second time matches the server's, and rule 14 follows it", () => {
  expect([
    inGroup("Image", ["Image"]), inGroup("Image.I0.Appearance.Rotation", ["Image"]), inGroup("ImageSource.I0", ["Image"]), inGroup("Image", ["ImageSource"]),
    inGroup("", [""]), inGroup(".X", [""]), inGroup("X", [""]), inGroup("Image", []),
  ]).toEqual([true, true, false, false, true, true, false, false]);
  expect(["Time", "Time.X", "Timekeeper", "System.BoxRebootAction.X", "Properties.User"].map((group) => hardDenied(group, inGroup)))
    .toEqual([true, true, false, true, true]);
  const grants: Record<string, string[]> = {
    empty: [""], longest: ["a".repeat(128)], toolong: ["a".repeat(129)], denied: ["Time", "Network.Eth0", "Properties.User"], mixed: ["Time", "Image"],
  };
  const r = report({ agents: Object.fromEntries(Object.entries(grants).map(([agent, groups]) =>
    [agent, { tools: ["config_remediate", "commission_plan"], cameras: ["dome", "fixed"], config: { groups, remediate: true }, rate: { actuationPerMin: 1 } }])) }, cameras);
  expect(cells(r, Object.keys(grants).flatMap((agent): Asked[] => [[agent, "config_remediate (dry run)", "dome"], [agent, "config_remediate (approve)", "dome"]]))).toEqual([
    ["empty", "config_remediate (dry run)", "dome", "conditional", 17], ["empty", "config_remediate (approve)", "dome", "conditional", 18],
    ["longest", "config_remediate (dry run)", "dome", "conditional", 17], ["longest", "config_remediate (approve)", "dome", "conditional", 18],
    ["toolong", "config_remediate (dry run)", "dome", "not_granted", 14], ["toolong", "config_remediate (approve)", "dome", "not_granted", 14],
    ["denied", "config_remediate (dry run)", "dome", "not_granted", 14], ["denied", "config_remediate (approve)", "dome", "not_granted", 14],
    ["mixed", "config_remediate (dry run)", "dome", "conditional", 17], ["mixed", "config_remediate (approve)", "dome", "conditional", 18],
  ]);
  // A spec parameter name has no length limit, so the 129-character group that rule 14 rules out still passes rule 21.
  expect(cells(r, Object.keys(grants).map((agent): Asked => [agent, "commission_plan", "fixed"]))).toEqual([
    ["empty", "commission_plan", "fixed", "granted", 20], ["longest", "commission_plan", "fixed", "granted", 20], ["toolong", "commission_plan", "fixed", "granted", 20],
    ["denied", "commission_plan", "fixed", "not_granted", 21], ["mixed", "commission_plan", "fixed", "granted", 20],
  ]);
});

const temp = mkdtempSync(join(tmpdir(), "onvif-grant-report-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
function cli(...args: string[]) {
  const run = Bun.spawnSync([process.execPath, "--no-install", join(import.meta.dir, "grant-report.ts"), ...args]);
  return { exit: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}
let written = 0;
function write(text: string) {
  const path = join(temp, `file-${written++}.json`);
  writeFileSync(path, text);
  return path;
}

test("grant report: a startup refusal and an input the report cannot describe are one line each, worded differently, with no supplied secret", () => {
  const lobby = (extra: Record<string, unknown> = {}) => JSON.stringify({ lobby: { ...camera({ user: "SECRET-USER", credKey: "SECRET-KEY" }), ...extra } });
  const agent = (grants: Record<string, unknown>) => JSON.stringify({ agents: { a: { tools: [], cameras: [], ...grants } } });
  const good = agent({});
  const input = (text: string) => `grant report input problem: ${text}`;
  const refusal = (text: string) => `${text}; the server would not start with these files`;
  const cases: Array<[name: string, policy: string, cameras: string, problem: string]> = [
    // Step 0: the report describes nothing and makes no startup claim.
    ["cameras empty", good, "", input("the cameras file is empty")],
    ["cameras not JSON", good, "{", input("the cameras file is not JSON")],
    ["cameras an array", good, "[]", input("the cameras file is not a plain object")],
    ["cameras null", good, "null", input("the cameras file is not a plain object")],
    ["camera entry null", good, '{"lobby":null}', input('camera "lobby" is not an object')],
    ["camera entry 0", good, '{"retired":0}', input('camera "retired" is not an object')],
    ["camera entry array", good, '{"lobby":[]}', input('camera "lobby" is not an object')],
    ["camera entry with a hidden character in its id", good, '{"lob\u202eby":null}', input('camera "lob\\u202eby" is not an object')],
    // Step 1: the server's own message, unchanged, as one JSON-quoted line.
    ["camera id", good, '{"9cam":{}}', refusal(JSON.stringify('cameras.json camera id "9cam" must start with a letter and use only letters, digits, ".", "_" or "-"'))],
    ["camera ids by case", good, '{"Lobby":{},"lobby":{}}', refusal(JSON.stringify('cameras.json camera ids "Lobby" and "lobby" differ only in letter case'))],
    ["camera pin", good, lobby({ pin: "md5//abc" }), refusal('"Invalid camera pin: lobby"')],
    // Step 2
    ["policy empty", "", lobby(), input("the policy file is empty")],
    ["policy not JSON", "agents", lobby(), input("the policy file is not JSON")],
    ["policy without agents", "{}", lobby(), refusal(`"policy 'agents' must be an object"`)],
    ["policy null", "null", lobby(), refusal(`"policy 'agents' must be an object"`)],
    ["policy shape", agent({ tools: "get_snapshot" }), lobby(), refusal(`"policy agent 'a' field 'tools' must be an array of strings"`)],
    ["policy key", agent({ rates: {} }), lobby(), refusal(`"policy agent 'a' has unknown key 'rates'"`)],
    ["policy key under a name with a line break and a hidden character", '{"agents":{"a\\n\u202e":{"tools":[],"cameras":[],"x":1}}}', lobby(), refusal(`"policy agent 'a\\n\\u202e' has unknown key 'x'"`)],
    ["policy actuation rate", agent({ tools: ["ptz_move"] }), lobby(), refusal(`"policy agent 'a' is granted actuation tool 'ptz_move' without rate.actuationPerMin"`)],
    ["policy camera", agent({ cameras: ["nowhere"] }), lobby(), refusal(`"policy agent 'a' names camera 'nowhere' that is not in cameras.json"`)],
    // Step 3: which camera and role, never the username or the credKey.
    ["main user", good, lobby({ user: "SECRET\nUSER" }), refusal("camera lobby main account user holds a CR, LF or NUL")],
    ["viewer user", good, lobby({ accounts: { viewer: { user: "SECRET\u0000USER", credKey: "SECRET-KEY" } } }), refusal("camera lobby viewer account user holds a CR, LF or NUL")],
    ["operator user", good, lobby({ accounts: { operator: { user: ["SECRET\rUSER"], credKey: "SECRET-KEY" } } }), refusal("camera lobby operator account user holds a CR, LF or NUL")],
    ["user whose check throws", good, lobby({ user: { toString: null, SECRET: "SECRET-USER" } }), input("camera lobby main account user cannot be checked")],
  ];
  expect(cases.map(([name, policy, inventory]) => [name, grantReport(Buffer.from(policy), inventory)])).toEqual(cases.map(([name, , , problem]) => [name, { problem }]));
  // Through the command: exit 1, the same line alone on stderr, no report.
  expect(cases.map(([name, policy, inventory]) => [name, cli("--policy", write(policy), "--cameras", write(inventory))]))
    .toEqual(cases.map(([name, , , problem]) => [name, { exit: 1, stdout: "", stderr: `${problem}\n` }]));
});

test("grant report: a file that cannot be read and a wrong command line each stop with one line and no report", () => {
  const policy = write(JSON.stringify({ agents: {} }));
  const inventory = write("{}");
  const sealed = write("{}");
  chmodSync(sealed, 0o000);
  mkdirSync(join(temp, "directory"));
  const cannot = (path: string, code: string) => ({ exit: 1, stdout: "", stderr: `grant report input problem: cannot read ${JSON.stringify(path)} (${code})\n` });
  expect([
    cli("--policy", join(temp, "absent.json"), "--cameras", inventory),
    cli("--policy", policy, "--cameras", join(temp, "absent.json")),
    cli("--policy", join(temp, "directory"), "--cameras", inventory),
    cli("--policy", sealed, "--cameras", inventory),
    cli("--policy", policy, "--cameras", join(temp, "absent\u202e.json")),
    // The server checks the cameras file before it opens the policy file, and so does the command.
    cli("--policy", join(temp, "absent.json"), "--cameras", write(JSON.stringify({ lobby: { pin: 1 } }))),
  ]).toEqual([
    cannot(join(temp, "absent.json"), "ENOENT"), cannot(join(temp, "absent.json"), "ENOENT"), cannot(join(temp, "directory"), "EISDIR"), cannot(sealed, "EACCES"),
    { exit: 1, stdout: "", stderr: `grant report input problem: cannot read ${JSON.stringify(join(temp, "absent"))}`.slice(0, -1) + `\\u202e.json" (ENOENT)\n` },
    { exit: 1, stdout: "", stderr: '"Invalid camera pin: lobby"; the server would not start with these files\n' },
  ]);

  const usage = (why: string) => ({ exit: 2, stdout: "", stderr: `grant-report: ${why}. Usage: bun --no-install grant-report.ts [--policy <file>] [--cameras <file>] [<agent> <tool> [<camera>]]\n` });
  const files = ["--policy", policy, "--cameras", inventory];
  expect([
    cli("--json"), cli(...files, "-v"), cli("--policy", policy, "--policy", policy), cli("--cameras", inventory, "--cameras", inventory),
    cli("--policy"), cli("--policy", policy, "--cameras"), cli("--policy", "--cameras", inventory), cli("--cameras", "--policy", policy),
    cli(...files, "a"), cli(...files, "a", "open_door"), cli(...files, "a", "constructor"),
    cli(...files, "a", "clock_check"), cli(...files, "a", "config_remediate"),
    cli(...files, "a", "list_cameras", "lobby"), cli(...files, "a", "get_receipts", "lobby"),
    cli(...files, "a", "clock_check", "lobby", "extra"),
  ]).toEqual([
    usage('unknown flag "--json"'), usage('unknown flag "-v"'), usage("--policy is repeated"), usage("--cameras is repeated"),
    usage("--policy needs a file"), usage("--cameras needs a file"), usage("--policy needs a file"), usage("--cameras needs a file"),
    usage("an agent needs a tool"), usage('"open_door" is not a registered tool'), usage('"constructor" is not a registered tool'),
    usage("clock_check needs a camera"), usage("config_remediate needs a camera"),
    usage("list_cameras takes no camera"), usage("get_receipts takes no camera"),
    usage("too many arguments"),
  ]);
});

test("grant report: the printed report, whole, for a small pair of files and for one question", () => {
  const policy = write(JSON.stringify({ agents: {
    desk: { tools: ["list_cameras", "get_snapshot", "ptz_move", "config_drift", "open_door"], cameras: ["dome", "hall", "fixed"], ptz: { maxStep: 10 }, rate: { actuationPerMin: 2 }, config: { groups: ["Image", "Time.NTP"] } },
    idle: { tools: [], cameras: [] },
    "bad id": { tools: ["get_receipts", "mystery"], cameras: ["dome"] },
  } }));
  const inventory = write(JSON.stringify({
    dome: camera({ ptz: true, accounts: { viewer: { user: "v", credKey: "v" }, operator: { user: "o", credKey: "o" } } }),
    hall: camera({ ptz: 1, protocol: "rtsp", accounts: { operator: { user: "o", credKey: "o" } } }),
    fixed: { base: "http://camera.invalid", user: "standin", credKey: "standin-camera" },
  }));
  const digest = new Bun.CryptoHasher("sha256").update(readFileSync(policy)).digest("hex");
  const closing = [
    "",
    "Not evaluated: server startup and which identity is active; the deployed files; budget left in this minute (budgets are in-memory 60-second windows, one per server process, shared across cameras, reset on restart); credentials and gateway authorization; the actual arguments, baselines, specs and tracks; the confirmation; cancellation and concurrent changes; camera state and replies; transport, signing and storage. A grant does not guarantee dispatch, execution, verification or a receipt.",
    "The sha256 above equals policy_sha256 in a JSONL chain receipt signed by this server version after it started from the same bytes. That covers the policy file only.",
    "",
  ];
  const head = [
    `onvif-mcp grant report: static, from ${JSON.stringify(policy)} and ${JSON.stringify(inventory)} only. The running server was not evaluated.`,
    `policy.json sha256: ${digest}`,
    "",
  ];
  const desk = [
    'agent "desk"   cameras: dome, hall, fixed',
    '  "open_door" names a tool the server does not register',
    '  config groups: "Image", "Time.NTP" (reads only); a group not marked can still hold individually hard-denied parameters',
  ];
  expect(cli("--policy", policy, "--cameras", inventory)).toEqual({ exit: 0, stderr: "", stdout: [
    ...head,
    "camera dome: PTZ, vapix, accounts: main, viewer, operator",
    "camera hall: PTZ, protocol unrecognized, accounts: main, operator",
    "camera fixed: fixed, protocol unspecified, accounts: main",
    "",
    ...desk,
    "  granted      list_cameras                                 requests live device information for the cameras listed above",
    "  granted      get_snapshot                dome,hall,fixed  no snapshot limit",
    "  granted      ptz_move                    dome,hall        no confirmation form",
    "      pan and tilt at most 10 and zoom at most 0 per call, as absolute values",
    "      2 actuations per 60 s",
    "  conditional  config_drift                dome,hall,fixed  needs a readable baseline that shares a group with the grant",
    "      requests the groups the baseline and the grant share; the write hard-deny list does not apply to this read",
    "  every other registered tool and listed camera: not granted",
    "",
    'agent "idle"   cameras: (none)',
    "  every other registered tool and listed camera: not granted",
    "",
    'agent "bad id"   cameras: dome',
    '  "mystery" names a tool the server does not register',
    "  unusable identity: server startup refuses this AGENT_ID",
    ...closing,
  ].join("\n") });
  const ask = (...question: string[]) => cli("--policy", policy, "--cameras", inventory, ...question);
  expect([ask("desk", "ptz_move", "fixed"), ask("nobody", "clock_check", "no\u202ewhere"), ask("bad id", "get_receipts"), ask("no pe", "get_receipts")]).toEqual([
    { exit: 0, stderr: "", stdout: [...head, ...desk, "not_granted  ptz_move  fixed  rule 5: camera is not PTZ", ...closing].join("\n") },
    { exit: 0, stderr: "", stdout: [...head, 'agent "nobody"', 'not_granted  clock_check  "no\\u202ewhere"  rule 1: agent not in policy', ...closing].join("\n") },
    { exit: 0, stderr: "", stdout: [...head, 'agent "bad id"   cameras: dome', '  "mystery" names a tool the server does not register', "  unusable identity: server startup refuses this AGENT_ID", ...closing].join("\n") },
    { exit: 0, stderr: "", stdout: [...head, 'agent "no pe"', "  unusable identity: server startup refuses this AGENT_ID", ...closing].join("\n") },
  ]);
});

test("grant report: a tools list a million names long prints one note per name, with no size limit and no stack trace", () => {
  const policy = write(JSON.stringify({ agents: { a: { tools: Array(1_000_000).fill("x"), cameras: [] } } }));
  const run = (...question: string[]) => {
    const result = Bun.spawnSync([process.execPath, "--no-install", join(import.meta.dir, "grant-report.ts"), "--policy", policy, "--cameras", write("{}"), ...question]);
    return [result.exitCode, result.stderr.toString(), result.stdout.toString().split("\n").filter((line) => line === '  "x" names a tool the server does not register').length];
  };
  expect([run(), run("a", "get_receipts")]).toEqual([[0, "", 1_000_000], [0, "", 1_000_000]]);
});

test("grant report: the repository's own files give claude-main its rows and untrusted-demo none, and never grant what the policy predicates deny", () => {
  const policyBytes = readFileSync(join(import.meta.dir, "policy.json"));
  const result = grantReport(policyBytes, readFileSync(join(import.meta.dir, "cameras.json"), "utf8"));
  if ("problem" in result) throw new Error(result.problem);
  const digest = new Bun.CryptoHasher("sha256").update(policyBytes).digest("hex");
  expect(result.sha256).toBe(digest);
  // The digest covers the bytes as read, also where decoding changes them (a byte that is not UTF-8).
  const odd = Buffer.concat([Buffer.from('{"agents":{},"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  expect(grantReport(odd, "{}")).toMatchObject({ sha256: new Bun.CryptoHasher("sha256").update(odd).digest("hex") });

  const cameraIds = Object.keys(result.cameras);
  const every = (agent: string) => VARIANTS.flatMap((variant): Asked[] =>
    variant === "list_cameras" || variant === "get_receipts" ? [[agent, variant]] : cameraIds.map((id): Asked => [agent, variant, id]));
  const both = (variant: Variant, label: string, rule: number) => [["claude-main", variant, "q6358", label, rule], ["claude-main", variant, "q6325", label, rule]];
  expect([...cells(result, every("claude-main")), ...cells(result, every("untrusted-demo")).map(([, variant, id, label, rule]) => [variant, id, label, rule])]).toEqual([
    ["claude-main", "list_cameras", null, "granted", 20], ...both("clock_check", "granted", 20), ...both("get_snapshot", "granted", 20),
    ...both("ptz_preset", "granted", 20), ...both("ptz_move", "granted", 20),
    ...both("config_baseline", "conditional", 15), ...both("config_drift", "conditional", 16),
    ...both("config_remediate (dry run)", "conditional", 17), ...both("config_remediate (approve)", "conditional", 18),
    ["claude-main", "get_receipts", null, "granted", 20], ...both("commission_plan", "granted", 20),
    ...both("commission_apply (dry run)", "granted", 20), ...both("commission_apply (approve)", "conditional", 19), ...both("commission_verify", "granted", 20),
    ["list_cameras", null, "not_granted", 2], ["clock_check", "q6358", "not_granted", 2], ["clock_check", "q6325", "not_granted", 2],
    ["get_snapshot", "q6358", "not_granted", 3], ["get_snapshot", "q6325", "not_granted", 3],
    ...VARIANTS.slice(3).flatMap((variant) => variant === "get_receipts" ? [[variant, null, "not_granted", 2]] : cameraIds.map((id) => [variant, id, "not_granted", 2])),
  ]);

  // Whatever allowed() or, for the config tools, configDenied() refuses is never granted or conditional.
  const policy = result.policy;
  const refused: Array<[string, Variant, string | undefined]> = [];
  const wrong: unknown[] = [];
  for (const agent of [...Object.keys(policy), "nobody"]) {
    for (const variant of VARIANTS) {
      const tool = variant.split(" ")[0]!;
      for (const id of tool === "list_cameras" || tool === "get_receipts" ? [undefined] : [...cameraIds, "nowhere"]) {
        const denied = allowed(policy, agent, tool, id) ?? (tool.startsWith("config_") ? configDenied(policy, agent, tool, id!, variant.endsWith("(approve)")) : null);
        if (denied === null) continue;
        refused.push([agent, variant, id]);
        if (result.row(agent, variant, id)?.label !== "not_granted") wrong.push([agent, variant, id, denied]);
      }
    }
  }
  expect([wrong, refused.length > 0]).toEqual([[], true]);

  // The command with no arguments reads the two files beside it, wherever it is run from.
  const run = Bun.spawnSync([process.execPath, "--no-install", join(import.meta.dir, "grant-report.ts")], { cwd: temp });
  expect([run.exitCode, run.stderr.toString(), run.stdout.toString().split("\n")[1]]).toEqual([0, "", `policy.json sha256: ${digest}`]);
});

test("grant report: cameras whose limits differ print on separate rows, and one question prints every limit and both variants of a write tool", () => {
  const policy = write(JSON.stringify({ agents: {
    operator: { tools: ["ptz_preset", "ptz_move", "config_remediate"], cameras: ["dome", "hall"], ptz: { maxStep: 30, maxZoomStep: 5 }, rate: { actuationPerMin: 6 }, config: { groups: ["Image"], remediate: true } },
    zoomer: { tools: ["ptz_move"], cameras: ["dome"], ptz: { maxStep: 0, maxZoomStep: 5 }, rate: { actuationPerMin: 2 } },
    planner: { tools: ["commission_plan", "commission_apply"], cameras: ["dome"], rate: { actuationPerMin: 1 }, config: { groups: ["Image"] } },
  } }));
  const inventory = write(JSON.stringify({ dome: camera({ ptz: true }), hall: camera({ ptz: true, protocol: "onvif" }) }));
  const held = "needs a readable baseline holding the parameter";
  const form = "needs a readable baseline holding the parameter; before a change the server requires an MCP form acceptance naming this camera, then a recheck under the camera lock. The client supplies the answer; the server cannot establish that a person saw the form";
  const refuses = "refuses a parameter outside the granted groups or one the hard-deny list matches";
  // The test of the whole report above pins the three lines before these and the four after them.
  const ask = (name: string, ...question: string[]) => {
    const { exit, stdout, stderr } = cli("--policy", policy, "--cameras", inventory, ...question);
    return [name, exit, stderr, ...stdout.split("\n").slice(3, -4)];
  };
  expect([ask("every agent"), ask("a preset recall", "operator", "ptz_preset", "hall"), ask("a write tool", "operator", "config_remediate", "dome")]).toEqual([
    ["every agent", 0, "",
      "camera dome: PTZ, vapix, accounts: main",
      "camera hall: PTZ, onvif, accounts: main",
      "",
      'agent "operator"   cameras: dome, hall',
      '  config groups: "Image"; a group not marked can still hold individually hard-denied parameters',
      "  granted      ptz_preset                  dome       no confirmation form",
      "      no preset-name allowlist and no step bound",
      "      6 actuations per 60 s",
      "  granted      ptz_preset                  hall       no confirmation form",
      "      no preset-name allowlist and no step bound",
      "      the name must resolve to exactly one stored preset",
      "      6 actuations per 60 s",
      "  granted      ptz_move                    dome,hall  no confirmation form",
      "      pan and tilt at most 30 and zoom at most 5 per call, as absolute values",
      "      6 actuations per 60 s",
      `  conditional  config_remediate (dry run)  dome,hall  ${held}`,
      `      ${refuses}`,
      `  conditional  config_remediate (approve)  dome,hall  ${form}`,
      `      ${refuses}`,
      "      6 actuations per 60 s, drawn before any later refusal and before the form",
      "  every other registered tool and listed camera: not granted",
      "",
      'agent "zoomer"   cameras: dome',
      "  granted      ptz_move                    dome  no confirmation form",
      "      pan and tilt at most 0 and zoom at most 5 per call, as absolute values",
      "      2 actuations per 60 s",
      "  every other registered tool and listed camera: not granted",
      "",
      'agent "planner"   cameras: dome',
      '  config groups: "Image"; a group not marked can still hold individually hard-denied parameters',
      "  granted      commission_plan             dome  takes a spec and an optional track file, and the report reads neither",
      `      ${refuses}`,
      "      scenarios not eligible (a spec with scenarios needs config.aoa)",
      "  granted      commission_apply (dry run)  dome  takes a spec and an optional track file, and the report reads neither",
      `      ${refuses}`,
      "      scenarios not eligible (a spec with scenarios needs config.aoa)",
      "  every other registered tool and listed camera: not granted"],
    ["a preset recall", 0, "",
      'agent "operator"   cameras: dome, hall',
      '  config groups: "Image"; a group not marked can still hold individually hard-denied parameters',
      "granted  ptz_preset  hall  rule 20: granted by these two files",
      "    no confirmation form",
      "    no preset-name allowlist and no step bound",
      "    the name must resolve to exactly one stored preset",
      "    6 actuations per 60 s"],
    ["a write tool", 0, "",
      'agent "operator"   cameras: dome, hall',
      '  config groups: "Image"; a group not marked can still hold individually hard-denied parameters',
      `conditional  config_remediate (dry run)  dome  rule 17: ${held}`,
      `    ${refuses}`,
      `conditional  config_remediate (approve)  dome  rule 18: ${form}`,
      `    ${refuses}`,
      "    6 actuations per 60 s, drawn before any later refusal and before the form"],
  ]);
});
