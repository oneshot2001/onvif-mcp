// Offline grant report: what policy.json and cameras.json grant each agent, for a person at a shell.
// It reads those two files and prints. It loads no credential and no signing key, sends no camera request, touches
// no rate limiter and writes no receipt and no file. A row describes authority to perform the named operation with
// some arguments the tool schema accepts; it does not predict a receipt decision, a dispatch or a result.
// Never import index.ts here: importing it starts the server.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cameraPinProblem } from "./camera-pins";
import { hardDenied } from "./commission";
import { hasLineBreakOrNul } from "./curl-args";
import { escapeInvisible } from "./device-text";
import { policyShapeProblem, ptzBound, ptzGranted, unknownAgentKey, unknownPolicyCamera, unratedActuation, unsafeAgentId, unsafeCameraId, type Policy } from "./policy-check";
import { cameraId, paramName } from "./schemas";
import { TOOL_HINTS } from "./tool-hints";

type Tool = keyof typeof TOOL_HINTS;
type Camera = { base?: unknown; pin?: unknown; ptz?: unknown; protocol?: unknown; user?: unknown; accounts?: { viewer?: { user?: unknown }; operator?: { user?: unknown } } | null };
export type Variant = Exclude<Tool, "config_remediate" | "commission_apply"> | `${"config_remediate" | "commission_apply"} (${"dry run" | "approve"})`;
export type Row = { agent: string; variant: Variant; camera: string | null; label: "granted" | "conditional" | "not_granted"; rule: number; name: string; limits: string[] };

// Registration order; the two write tools appear as a dry run and as an approved call.
export const VARIANTS = (Object.keys(TOOL_HINTS) as Tool[]).flatMap((tool): Variant[] =>
  tool === "config_remediate" || tool === "commission_apply" ? [`${tool} (dry run)`, `${tool} (approve)`] : [tool]);

// The server's group rule (inGroup in index.ts), written a second time so the report can call hardDenied
// without importing index.ts. grant-report.test.ts pins this copy.
export const inGroup = (param: string, groups: string[]) => groups.some((g) => param === g || param.startsWith(`${g}.`));

// Every string from either file or the command line is printed this way, on one line.
const quote = (text: string) => escapeInvisible(JSON.stringify(text));
const isObject = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
const toolOf = (variant: Variant) => variant.split(" ")[0] as Tool;
const takesCamera = (tool: Tool) => tool !== "list_cameras" && tool !== "get_receipts";

const GRANTED = "granted by these two files";
const FORM = "the server requires an MCP form acceptance naming this camera, then a recheck under the camera lock. The client supplies the answer; the server cannot establish that a person saw the form";
const BASELINE = "needs a readable baseline holding the parameter";
const GROUP_REFUSAL = "refuses a parameter outside the granted groups or one the hard-deny list matches";
const READ = "the write hard-deny list does not apply to this read";

const input = (text: string) => ({ problem: `grant report input problem: ${text}` });
const refusal = (text: string) => ({ problem: `${text}; the server would not start with these files` });
function parse(text: string, file: string): { value: unknown } | { problem: string } {
  try { return { value: JSON.parse(text) }; } catch { return input(`the ${file} file is ${text === "" ? "empty" : "not JSON"}`); }
}

// The cameras file alone, which the server checks before it opens the policy file.
export function inventory(camerasText: string): { problem: string } | { cameras: Record<string, Camera> } {
  const parsed = parse(camerasText, "cameras");
  if ("problem" in parsed) return parsed;
  // The server's startup and its handlers disagree about entries that are not objects, so the report describes
  // nothing for such an inventory and makes no startup claim about it.
  if (!isObject(parsed.value)) return input("the cameras file is not a plain object");
  const cameras = parsed.value as Record<string, Camera>;
  for (const [id, entry] of Object.entries(cameras)) {
    if (!isObject(entry)) return input(`camera ${quote(id)} is not an object`);
  }
  const problem = unsafeCameraId(cameras) ?? cameraPinProblem(cameras);
  return problem === null ? { cameras } : refusal(quote(problem));
}

// Returns a problem (one line for stderr) or the validated files with a row lookup. Cameras are checked first,
// then the policy, in the server's order. Passing does not establish that the server will start: credentials,
// keys and the AAR journal are not read.
export function grantReport(policyBytes: Buffer, camerasText: string) {
  const checked = inventory(camerasText);
  if ("problem" in checked) return checked;
  const { cameras } = checked;

  const parsed = parse(policyBytes.toString("utf8"), "policy");
  if ("problem" in parsed) return parsed;
  const policy = (parsed.value as { agents?: unknown } | null)?.agents as Policy;
  const policyProblem = policyShapeProblem(policy) ?? unknownAgentKey(policy) ?? unratedActuation(policy) ?? unknownPolicyCamera(policy, cameras);
  if (policyProblem !== null) return refusal(quote(policyProblem));

  // The accounts unsafeCredentials walks. The username and credKey are never printed.
  for (const [id, cam] of Object.entries(cameras)) {
    for (const [role, account] of [["main", cam], ["viewer", cam.accounts?.viewer], ["operator", cam.accounts?.operator]] as const) {
      if (!account) continue;
      let unsafe: boolean;
      try { unsafe = hasLineBreakOrNul(account.user as string); } catch { return input(`camera ${id} ${role} account user cannot be checked`); }
      if (unsafe) return refusal(`camera ${id} ${role} account user holds a CR, LF or NUL`);
    }
  }

  // First match wins. null: the server refuses this AGENT_ID at startup, so the agent has no rows.
  // camera is required for every variant except list_cameras and get_receipts, which ignore it.
  const row = (agent: string, variant: Variant, camera?: string): Row | null => {
    if (unsafeAgentId(agent) !== null) return null;
    const tool = toolOf(variant);
    const approve = variant.endsWith("(approve)");
    const result = (label: Row["label"], rule: number, name: string, limits: string[] = []): Row =>
      ({ agent, variant, camera: takesCamera(tool) ? camera ?? null : null, label, rule, name, limits });
    const no = (rule: number, name: string) => result("not_granted", rule, name);

    const p = Object.hasOwn(policy, agent) ? policy[agent] : undefined;
    if (!p) return no(1, "agent not in policy");
    if (!p.tools.includes(tool)) return no(2, "tool not in the agent's tools");
    if (tool === "list_cameras") return result("granted", 20, GRANTED, ["requests live device information for the cameras listed above"]);
    if (tool === "get_receipts") return result("granted", 20, GRANTED, ["selects this agent's own past receipts, including receipts naming other cameras"]);
    if (camera === undefined || !p.cameras.includes(camera)) return no(3, "camera not in the agent's cameras");
    if (!cameraId.safeParse(camera).success) return no(4, "camera id cannot be submitted to this tool (the schema rejects it before the handler; no receipt)");
    const cam = cameras[camera]!;

    const ptzTool = tool === "ptz_move" || tool === "ptz_preset";
    if (ptzTool && !cam.ptz) return no(5, "camera is not PTZ");
    if (tool === "ptz_move") {
      const bound = ptzBound(p.ptz, 0, 0, 0);
      if (bound !== null) return no(6, `${bound} (a refused zero move means every move is refused)`);
    }
    if (tool === "ptz_preset") {
      if (!ptzGranted(p.ptz)) return no(7, "no ptz grant");
      if (cam.protocol !== "vapix" && cam.protocol !== "onvif") return no(8, "no preset recall for this protocol");
    }

    const config = p.config;
    const configTool = tool === "config_baseline" || tool === "config_drift" || tool === "config_remediate";
    const commissionTool = tool === "commission_plan" || tool === "commission_apply" || tool === "commission_verify";
    if ((configTool || commissionTool) && !config) return no(9, "no config grant");
    if (approve && config!.remediate !== true) return no(10, "no remediation grant");

    const rate = p.rate;
    const unknownRateKey = rate !== undefined && Object.keys(rate).some((key) => key !== "actuationPerMin" && key !== "snapshotPerMin");
    const budget = tool === "get_snapshot" ? "snapshotPerMin" : ptzTool || approve ? "actuationPerMin" : null;
    if (budget !== null && unknownRateKey) return no(11, "unknown rate key (the server refuses both budgets)");
    if (budget !== null && rate?.[budget] !== undefined && rate[budget] <= 0) return no(12, "budget permits no calls");

    if (configTool) {
      if (config!.groups.length === 0) return no(13, tool !== "config_drift" ? "no config groups granted"
        : "no config groups granted; no comparison is possible. With a missing or unreadable baseline the handler attempts an allow receipt without contacting the camera, and gateway signing can refuse that receipt");
      // A group that is not hard-denied can supply itself as the parameter, unless the schema rejects its length.
      if (tool === "config_remediate" && !config!.groups.some((g) => !hardDenied(g, inGroup) && paramName.safeParse(g === "" ? "." : g).success)) return no(14, "no granted group can supply a parameter");
    }
    // A spec that checks nothing is refused (ruling 2026-12-15), so a commission call needs one kind of check open
    // to it: a parameter, a scenario, or a preset this call can use. A spec parameter name has no length limit, but
    // a spec is YAML, which cannot hold a name with an unpaired surrogate.
    if (commissionTool && !config!.groups.some((g) => !hardDenied(g, inGroup) && g.isWellFormed()) && config!.aoa !== true && !(cam.ptz && (!approve || ptzGranted(p.ptz)))) {
      return no(21, `no spec can pass: no granted group can supply a parameter, scenarios need config.aoa and presets need ${cam.ptz ? "a ptz grant" : "a PTZ camera"}; a spec that checks nothing is refused`);
    }

    // The limiter allows a call while fewer than the configured number were made in the last 60 seconds.
    const perMinute = (n: number, unit: string) => `${n} ${unit} per 60 s${Number.isInteger(n) ? "" : ` (a fraction rounds up: ${Math.ceil(n)})`}`;
    const snapshots = rate?.snapshotPerMin === undefined ? "no snapshot limit" : perMinute(rate.snapshotPerMin, "snapshots");
    // Startup refuses an agent that holds an actuation tool without rate.actuationPerMin.
    const actuations = perMinute(rate?.actuationPerMin ?? NaN, "actuations");
    const approved = `${actuations}, drawn before any later refusal and before the form`;

    switch (tool) {
      case "clock_check": return result("granted", 20, GRANTED);
      case "get_snapshot": return result("granted", 20, GRANTED, [snapshots]);
      case "ptz_preset": return result("granted", 20, GRANTED, ["no confirmation form", "no preset-name allowlist and no step bound",
        ...(cam.protocol === "onvif" ? ["the name must resolve to exactly one stored preset"] : []), actuations]);
      case "ptz_move": {
        const { maxStep, maxZoomStep = 0 } = p.ptz!;
        return result("granted", 20, GRANTED, ["no confirmation form",
          maxStep === 0 && maxZoomStep === 0 ? "only a zero-valued move passes" : `pan and tilt at most ${maxStep} and zoom at most ${maxZoomStep} per call, as absolute values`, actuations]);
      }
      case "config_baseline": return config!.rebaseline === true
        ? result("granted", 20, GRANTED, ["creates or replaces the baseline", "no confirmation form", `requests the granted groups; ${READ}`])
        : result("conditional", 15, "needs no baseline on file for this camera", [`requests the granted groups; ${READ}`]);
      case "config_drift": return result("conditional", 16, "needs a readable baseline that shares a group with the grant", [`requests the groups the baseline and the grant share; ${READ}`]);
      case "config_remediate": return approve
        ? result("conditional", 18, `${BASELINE}; before a change ${FORM}`, [GROUP_REFUSAL, approved])
        : result("conditional", 17, BASELINE, [GROUP_REFUSAL]);
      case "commission_plan": case "commission_apply": case "commission_verify": {
        const limits = [tool === "commission_verify" ? "takes a spec, which the report does not read" : "takes a spec and an optional track file, and the report reads neither",
          GROUP_REFUSAL, `scenarios ${config!.aoa === true ? "eligible" : "not eligible (a spec with scenarios needs config.aoa)"}`];
        if (tool === "commission_plan" || (tool === "commission_apply" && !approve)) return result("granted", 20, GRANTED, limits);
        if (approve && cam.ptz) limits.push(`presets ${ptzGranted(p.ptz) ? "eligible, and their moves go to absolute positions not bounded by maxStep" : "not eligible (a spec with presets needs a ptz grant)"}`);
        limits.push(`writes a signed handoff and attempts a reference frame, a clock check${cam.ptz ? " and a position read" : ""}, with no separate get_snapshot or clock_check grant`,
          unknownRateKey || (rate?.snapshotPerMin !== undefined && rate.snapshotPerMin <= 0) ? "reference frame unavailable under this policy" : `reference frame budget: ${snapshots}`,
          "a refused snapshot skips the frame and does not refuse the call");
        return approve
          ? result("conditional", 19, `before a camera write ${FORM}`, [...limits, `${approved}; one approved apply draws one actuation however many parameters, preset moves and scenarios it changes`])
          : result("granted", 20, GRANTED, limits);
      }
    }
  };

  return { policy, cameras, sha256: createHash("sha256").update(policyBytes).digest("hex"), row };
}

const UNUSABLE = "unusable identity: server startup refuses this AGENT_ID";
const CLOSING = [
  "Not evaluated: server startup and which identity is active; the deployed files; budget left in this minute (budgets are in-memory 60-second windows, one per server process, shared across cameras, reset on restart); credentials and gateway authorization; the actual arguments, baselines, specs and tracks; the confirmation; cancellation and concurrent changes; camera state and replies; transport, signing and storage. A grant does not guarantee dispatch, execution, verification or a receipt.",
  "The sha256 above equals policy_sha256 in a JSONL chain receipt signed by this server version after it started from the same bytes. That covers the policy file only.",
];

function render(report: Extract<ReturnType<typeof grantReport>, { row: unknown }>, files: { policy: string; cameras: string }, question?: { agent: string; tool: Tool; camera?: string }): string[] {
  const { policy, cameras, row } = report;
  const lines = [
    `onvif-mcp grant report: static, from ${files.policy} and ${files.cameras} only. The running server was not evaluated.`,
    `policy.json sha256: ${report.sha256}`,
    "",
  ];
  // Policy camera ids are inventory ids, which unsafeCameraId has passed. One push per line: a tools list can be any length.
  const header = (agent: string) => {
    const p = policy[agent]!;
    lines.push(`agent ${quote(agent)}   cameras: ${p.cameras.join(", ") || "(none)"}`);
    for (const name of p.tools) if (!Object.hasOwn(TOOL_HINTS, name)) lines.push(`  ${quote(name)} names a tool the server does not register`);
    if (p.config) lines.push(`  config groups: ${p.config.groups.map((g) => quote(g) + (hardDenied(g, inGroup) ? " (reads only)" : "")).join(", ") || "(none)"}; a group not marked can still hold individually hard-denied parameters`);
  };

  if (question !== undefined) {
    const { agent, tool, camera } = question;
    if (Object.hasOwn(policy, agent)) header(agent); else lines.push(`agent ${quote(agent)}`);
    if (unsafeAgentId(agent) !== null) lines.push(`  ${UNUSABLE}`);
    else for (const variant of VARIANTS.filter((variant) => toolOf(variant) === tool)) {
      const r = row(agent, variant, camera)!;
      const shown = camera === undefined ? "" : `  ${Object.hasOwn(cameras, camera) ? camera : quote(camera)}`;
      lines.push(`${r.label}  ${variant}${shown}  rule ${r.rule}: ${r.name}`, ...r.limits.map((limit) => `    ${limit}`));
    }
    lines.push("", ...CLOSING);
    return lines;
  }

  for (const [id, cam] of Object.entries(cameras)) {
    const protocol = cam.protocol === "vapix" || cam.protocol === "onvif" ? cam.protocol : cam.protocol === undefined ? "protocol unspecified" : "protocol unrecognized";
    const accounts = ["main", ...(cam.accounts?.viewer ? ["viewer"] : []), ...(cam.accounts?.operator ? ["operator"] : [])];
    lines.push(`camera ${id}: ${cam.ptz ? "PTZ" : "fixed"}, ${protocol}, accounts: ${accounts.join(", ")}`);
  }
  for (const agent of Object.keys(policy)) {
    lines.push("");
    header(agent);
    if (unsafeAgentId(agent) !== null) { lines.push(`  ${UNUSABLE}`); continue; }
    // Cameras that share a row's text go on one row. A row's first item sits beside it, the rest below.
    const shown = new Map<string, { label: string; variant: Variant; text: string[]; cameras: string[] }>();
    for (const variant of VARIANTS) {
      for (const camera of takesCamera(toolOf(variant)) ? Object.keys(cameras) : [undefined]) {
        const r = row(agent, variant, camera)!;
        if (r.label === "not_granted") continue;
        const text = [...(r.label === "conditional" ? [r.name] : []), ...r.limits];
        const key = JSON.stringify([variant, r.label, text]);
        const line = shown.get(key) ?? { label: r.label, variant, text, cameras: [] };
        if (camera !== undefined) line.cameras.push(camera);
        shown.set(key, line);
      }
    }
    const width = Math.max(0, ...[...shown.values()].map((line) => line.cameras.join(",").length));
    for (const line of shown.values()) {
      lines.push(`  ${line.label.padEnd(11)}  ${line.variant.padEnd(26)}  ${line.cameras.join(",").padEnd(width)}  ${line.text[0] ?? ""}`.trimEnd(),
        ...line.text.slice(1).map((item) => `      ${item}`));
    }
    lines.push("  every other registered tool and listed camera: not granted");
  }
  lines.push("", ...CLOSING);
  return lines;
}

if (import.meta.main) {
  const fail = (code: number, line: string): never => { console.error(line); process.exit(code); };
  const usage = (why: string) => fail(2, `grant-report: ${why}. Usage: bun --no-install grant-report.ts [--policy <file>] [--cameras <file>] [<agent> <tool> [<camera>]]`);
  const paths = new Map<string, string>();
  const words: string[] = [];
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--policy" || arg === "--cameras") {
      if (paths.has(arg)) usage(`${arg} is repeated`);
      const file = args[++i];
      if (file === undefined || file.startsWith("-")) usage(`${arg} needs a file`);
      paths.set(arg, file!);
    } else if (arg.startsWith("-")) usage(`unknown flag ${quote(arg)}`);
    else words.push(arg);
  }
  let question: Parameters<typeof render>[2];
  if (words.length > 0) {
    const [agent, tool, camera] = words as [string, string | undefined, string | undefined];
    if (words.length > 3) usage("too many arguments");
    if (tool === undefined) usage("an agent needs a tool");
    if (!Object.hasOwn(TOOL_HINTS, tool!)) usage(`${quote(tool!)} is not a registered tool`);
    if (takesCamera(tool as Tool) !== (camera !== undefined)) usage(camera === undefined ? `${tool} needs a camera` : `${tool} takes no camera`);
    question = { agent, tool: tool as Tool, camera };
  }

  // Read whole and decoded as the server does; the digest covers the policy bytes as read.
  const read = (flag: string, name: string) => {
    const path = paths.get(flag);
    try { return readFileSync(path ?? join(import.meta.dir, name)); } catch (error) {
      return fail(1, `grant report input problem: cannot read ${path === undefined ? name : quote(path)} (${(error as NodeJS.ErrnoException).code})`);
    }
  };
  const camerasText = read("--cameras", "cameras.json").toString("utf8");
  const early = inventory(camerasText);
  if ("problem" in early) fail(1, early.problem);
  const report = grantReport(read("--policy", "policy.json"), camerasText);
  if ("problem" in report) fail(1, report.problem);
  else {
    const shown = (flag: string, name: string) => paths.has(flag) ? quote(paths.get(flag)!) : name;
    console.log(render(report, { policy: shown("--policy", "policy.json"), cameras: shown("--cameras", "cameras.json") }, question).join("\n"));
  }
}
