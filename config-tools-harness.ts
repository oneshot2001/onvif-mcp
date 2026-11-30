import { TOOL_HINTS } from "./tool-hints";
import * as fs from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { cameraId, paramName } from "./schemas";
import { expect } from "bun:test";
import { baselineDenied, configDenied as policyConfigDenied, type Policy } from "./policy-check";
import { hardDenied } from "./commission";
import { formatDriftLines } from "./config-drift";
import { deviceText, escapeInvisible } from "./device-text";
import { parseParams } from "./vapix-params";
import { lockCamera } from "./camera-lock";
import type { Confirm } from "./confirm";

// Run the actual helpers and registrations without importing index.ts (startup
// would fetch credentials, touch .keys and connect MCP).
const source = fs.readFileSync(join(import.meta.dir, "index.ts"), "utf8");
const helpers = source.slice(source.indexOf("type Baseline ="), source.indexOf("async function configParams("));
const registrations = source.slice(source.indexOf('server.tool("config_baseline"'), source.indexOf('server.tool("get_receipts"'));
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(helpers + registrations);
const configParamsStart = source.indexOf("async function configParams(");
const configParamsEnd = source.indexOf("// ONVIF SOAP call.", configParamsStart);
if (configParamsStart < 0 || configParamsEnd <= configParamsStart) throw new Error("configParams slice boundaries missing");
const readCode = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(configParamsStart, configParamsEnd));

export function configHarness(root: string, options: {
  statSync?: typeof fs.statSync;
  readFileSync?: typeof fs.readFileSync;
  fs?: Partial<typeof fs>;
  randomUUID?: () => string;
  policy?: Policy;
  rateDenied?: (kind: string) => string | null;
  tierDenied?: (tool: string, camera: string) => string | null;
  liveParams?: Record<string, string>;
  readReply?: { ok: boolean; body: string };
  writeReply?: { ok: boolean; body: string };
  writeSticks?: boolean;
  onFetch?: () => void;
  confirm?: Confirm;
} = {}) {
  const chain: any[][] = [], calls: any[][] = [];
  const handlers: Record<string, (input: any, extra?: any) => Promise<any>> = {};
  const policy: Policy = structuredClone(options.policy ?? { test: {
    tools: ["config_baseline", "config_drift", "config_remediate"], cameras: ["cam"],
    config: { groups: ["Image"], remediate: true },
  } });
  const liveParams = { ...(options.liveParams ?? { "Image.X": "live" }) };
  const io = { ...fs, ...options.fs };
  const dependencies = {
    TOOL_HINTS,
    ROOT: root, AGENT: "test", policy, join, createHash, z, cameraId, paramName,
    baselineDenied, policyConfigDenied, hardDenied, formatDriftLines, deviceText, escapeInvisible,
    existsSync: fs.existsSync, statSync: options.statSync ?? fs.statSync,
    readFileSync: options.readFileSync ?? fs.readFileSync,
    mkdirSync: io.mkdirSync, openSync: io.openSync, writeFileSync: io.writeFileSync,
    fsyncSync: io.fsyncSync, closeSync: io.closeSync, linkSync: io.linkSync,
    renameSync: io.renameSync, rmSync: io.rmSync,
    randomUUID: options.randomUUID ?? randomUUID,
    rateDenied: options.rateDenied ?? (() => null),
    tierDenied: options.tierDenied ?? (() => null),
    receipt: (...args: any[]) => chain.push(args),
    lastReceipt: () => ({ seq: chain.length, hash: `hash-${chain.length}` }),
    lockCamera,
    confirm: async (camera: string, message: string, relatedRequestId?: unknown) => {
      calls.push(["confirm", camera, message]);
      return options.confirm ? options.confirm(camera, message, relatedRequestId as never) : null;
    },
    server: { tool: (name: string, ...args: any[]) => { const handler = args[args.length - 1]; handlers[name] = handler; } },
    configParams: async (tool: string, camera: string, groups: string[]) => {
      calls.push(["configParams", tool, camera, [...groups]]);
      options.onFetch?.();
      return { ok: true, params: Object.fromEntries(Object.entries(liveParams)
        .filter(([param]) => groups.some(g => param === g || param.startsWith(`${g}.`)))) };
    },
    vapix: async (tool: string, camera: string, path: string) => {
      calls.push(["vapix", tool, camera, path]);
      for (const [param, value] of new URL(path, "https://camera.invalid").searchParams) {
        if (param !== "action" && (options.writeSticks ?? true)) liveParams[param] = value;
      }
      return options.writeReply ?? { ok: true, body: "OK" };
    },
  };
  if (options.readReply) {
    const readParams = new Function("vapix", "parseParams", `${readCode}\nreturn configParams;`)(
      async (tool: string, camera: string, path: string) => {
        calls.push(["vapix", tool, camera, path]);
        options.onFetch?.();
        return options.readReply;
      }, parseParams,
    );
    dependencies.configParams = readParams;
  }
  new Function(...Object.keys(dependencies), code)(...Object.values(dependencies));
  return { handlers, chain, calls, liveParams, configParams: dependencies.configParams };
}

// What an approved config_remediate records before its write: the preview the person confirms, then the confirmation.
export function confirmedReceipts(input: { camera: string; param: string; approve?: boolean }, before: string | null, target: string, change = `${input.param}: ${before ?? "(missing)"} → ${target}`) {
  const binding = createHash("sha256").update(JSON.stringify({ camera: input.camera, param: input.param, before, target })).digest("hex");
  return [
    ["config_remediate", input, "allow", `preview: would set ${change}`, binding],
    ["config_remediate", input, "allow", "client-confirmed preview seq 1"],
  ];
}

// The calls an approved config_remediate makes before its write: the preview read, the confirmation, the re-read.
export function confirmedCalls(camera: string, param: string) {
  return [
    ["configParams", "config_remediate", camera, [param]],
    ["confirm", camera, expect.any(String)],
    ["configParams", "config_remediate", camera, [param]],
  ];
}
