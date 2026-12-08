import { escapeInvisible } from "./device-text";
export type Policy = Record<string, { tools: string[]; cameras: string[]; ptz?: { maxStep: number; maxZoomStep?: number }; config?: { groups: string[]; remediate?: boolean; aoa?: boolean; rebaseline?: boolean }; rate?: { actuationPerMin?: number; snapshotPerMin?: number } }>;

export function unknownAgentKey(policy: Policy): string | null {
  for (const [agent, grants] of Object.entries(policy)) {
    for (const key of Object.keys(grants)) {
      if (!["tools", "cameras", "ptz", "rate", "config"].includes(key)) {
        return `policy agent '${agent}' has unknown key '${key}'`;
      }
    }
  }
  return null;
}

// AGENT_ID names an AAR key directory, a public-keys file and a policy entry.
export function unsafeAgentId(agent: string): string | null {
  if (/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(agent) && !(agent in Object.prototype)) return null;
  return `AGENT_ID ${escapeInvisible(JSON.stringify(agent))} must start with a letter, digit or "_", use only letters, digits, ".", "_" or "-", and not be a built-in object property name`;
}

// list_cameras prints `id=<id> | <device info>` one camera per line, so an id
// holding whitespace, "|", "=", quotes or control characters could read as a
// different id. Gateway mode uses the id as a URL host (`http://<id>`), so no
// ":", and a leading letter keeps curl from reading "42" or "0.0.0.42" as the
// same IPv4 host. Ids that differ only in letter case would let the denial hint
// name the wrong camera. Checked once at startup.
export function unsafeCameraId(cameras: Record<string, unknown>): string | null {
  const seen = new Map<string, string>();
  for (const id of Object.keys(cameras)) {
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(id)) return `cameras.json camera id ${escapeInvisible(JSON.stringify(id))} must start with a letter and use only letters, digits, ".", "_" or "-"`;
    const folded = asciiLower(id);
    const other = seen.get(folded);
    if (other !== undefined) return `cameras.json camera ids "${other}" and "${id}" differ only in letter case`;
    seen.set(folded, id);
  }
  return null;
}

export function unknownPolicyCamera(policy: Policy, cameras: Record<string, unknown>): string | null {
  for (const [agent, grants] of Object.entries(policy)) {
    for (const camera of grants.cameras) {
      if (!Object.hasOwn(cameras, camera)) {
        return `policy agent '${agent}' names camera '${camera}' that is not in cameras.json`;
      }
    }
  }
  return null;
}

// The tools that can move a camera or write to it; each draws on the actuation rate.
export const ACTUATION_TOOLS: readonly string[] = ["ptz_move", "ptz_preset", "config_remediate", "commission_apply"];

// A missing actuationPerMin would mean no limit at call time, so an agent that
// can actuate must name one. Checked once at startup, after the policy shape.
export function unratedActuation(policy: Policy): string | null {
  for (const [agent, grants] of Object.entries(policy)) {
    const tool = grants.tools.find((name) => ACTUATION_TOOLS.includes(name));
    if (tool !== undefined && grants.rate?.actuationPerMin === undefined) {
      return `policy agent '${agent}' is granted actuation tool '${tool}' without rate.actuationPerMin`;
    }
  }
  return null;
}

export function baselineDenied(config: { agent: string; rebaseline?: boolean }, exists: boolean): string | null {
  if (exists && config.rebaseline !== true) return `baseline exists; agent '${config.agent}' has no rebaseline grant`;
  return null;
}

export function ptzBound(ptz: { maxStep: number; maxZoomStep?: number } | undefined, pan: number, tilt: number, zoom: number): string | null {
  if (!ptz) return "agent has no ptz grant";
  if (!Number.isFinite(pan) || !Number.isFinite(tilt) || !Number.isFinite(zoom)) return "pan, tilt and zoom must be finite numbers";
  if (typeof ptz.maxStep !== "number" || !Number.isFinite(ptz.maxStep) || Math.abs(pan) > ptz.maxStep || Math.abs(tilt) > ptz.maxStep) return `step exceeds policy maxStep ${ptz.maxStep}°`;
  const maxZoomStep = ptz.maxZoomStep === undefined ? 0 : ptz.maxZoomStep;
  if (typeof maxZoomStep !== "number" || !Number.isFinite(maxZoomStep) || Math.abs(zoom) > maxZoomStep) return `zoom step exceeds policy maxZoomStep ${maxZoomStep}`;
  return null;
}

export function ptzGranted(ptz: unknown): boolean {
  if (ptz === null || typeof ptz !== "object") return false;
  const { maxStep, maxZoomStep } = ptz as { maxStep?: unknown; maxZoomStep?: unknown };
  return typeof maxStep === "number" && Number.isFinite(maxStep) && maxStep > 0 &&
    (maxZoomStep === undefined || (typeof maxZoomStep === "number" && Number.isFinite(maxZoomStep)));
}

export function policyShapeProblem(agents: unknown): string | null {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const isStrings = (value: unknown): boolean =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");
  const isFiniteNumber = (value: unknown): boolean =>
    typeof value === "number" && Number.isFinite(value);
  if (!isObject(agents)) return "policy 'agents' must be an object";
  for (const [agent, grants] of Object.entries(agents)) {
    if (!isObject(grants)) return `policy agent '${agent}' must be an object`;
    const problem = (field: string, shape: string) => `policy agent '${agent}' field '${field}' must be ${shape}`;
    for (const field of ["tools", "cameras"]) {
      if (!isStrings(grants[field])) return problem(field, "an array of strings");
    }
    const { ptz, rate, config } = grants;
    if (ptz !== undefined) {
      if (!isObject(ptz)) return problem("ptz", "an object");
      if (!isFiniteNumber(ptz.maxStep)) return problem("ptz.maxStep", "a finite number");
      if (ptz.maxZoomStep !== undefined && !isFiniteNumber(ptz.maxZoomStep)) return problem("ptz.maxZoomStep", "a finite number");
    }
    if (rate !== undefined) {
      if (!isObject(rate)) return problem("rate", "an object");
      for (const field of ["actuationPerMin", "snapshotPerMin"]) {
        if (rate[field] !== undefined && !isFiniteNumber(rate[field])) return problem(`rate.${field}`, "a finite number");
      }
    }
    if (config !== undefined) {
      if (!isObject(config)) return problem("config", "an object");
      if (!isStrings(config.groups)) return problem("config.groups", "an array of strings");
      for (const field of ["remediate", "aoa", "rebaseline"]) {
        if (config[field] !== undefined && typeof config[field] !== "boolean") return problem(`config.${field}`, "a boolean");
      }
    }
  }
  return null;
}

export function allowed(policy: Policy, agent: string, tool: string, camera?: string): string | null {
  const p = policy[agent];
  if (!p) return `agent '${agent}' not in policy (fail closed)`;
  if (!p.tools.includes(tool)) return `tool '${tool}' not allowlisted for agent '${agent}'`;
  if (camera && !p.cameras.includes(camera)) return cameraNotAllowlisted(agent, p.cameras, camera);
  return null;
}

// Camera ids are case-sensitive. Agents copied the case from the model string that
// list_cameras printed beside the id (`q6325: Model="AXIS Q6325-LE"`, before the
// line was labelled `id=q6325 | …`), so an
// ASCII-case-only miss names the agent's own granted id when exactly one
// matches. ASCII folding only: toLowerCase would map U+212A KELVIN SIGN onto
// "k". Still a denial; the hint never covers another agent's cameras.
const asciiLower = (id: string) => id.replace(/[A-Z]/g, (c) => c.toLowerCase());
export function cameraNotAllowlisted(agent: string, granted: string[], camera: string): string {
  const matches = granted.filter((id) => asciiLower(id) === asciiLower(camera));
  const hint = matches.length === 1 ? ` (camera ids are case-sensitive; did you mean '${matches[0]}'?)` : "";
  return `camera '${camera}' not allowlisted for agent '${agent}'${hint}`;
}

export function configDenied(policy: Policy, agent: string, tool: string, camera: string, approve = false): string | null {
  const deny = allowed(policy, agent, tool, camera);
  if (deny) return deny;
  const config = policy[agent]?.config;
  if (!config) return `agent '${agent}' has no config grant`;
  if (tool === "config_remediate" && approve && !config.remediate) return `agent '${agent}' has no config remediation grant`;
  return null;
}
