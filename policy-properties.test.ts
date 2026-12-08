import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import ts from "typescript";
import { makeConfirm } from "./confirm";
import { ACTUATION_TOOLS, allowed, configDenied, policyShapeProblem, ptzBound, unratedActuation, unsafeAgentId, type Policy } from "./policy-check";
import { makeLimiter } from "./rate-limit";

// The policy decision written as properties (2026-12-07 rulings in AGENTS.md).
// Not covered here, by design: a denied call sends nothing to the camera and
// approved writes to one camera never interleave. Those live in the handlers
// and camera-lock.ts and are held by the e2e and lock tests.

// Read source only: importing index.ts would start the server. Every NODE_KIND
// entry must be a plain `name: "kind"` pair; anything else fails loudly here
// rather than dropping a tool from the drift guard and the generators.
function readNodeKinds(): { tool: string; kind: string }[] {
  const file = ts.createSourceFile("index.ts", readFileSync(join(import.meta.dir, "index.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const found = file.statements.flatMap((statement) => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.filter((d) => ts.isIdentifier(d.name) && d.name.text === "NODE_KIND") : []);
  if (found.length !== 1 || !found[0]!.initializer || !ts.isObjectLiteralExpression(found[0]!.initializer)) {
    throw new Error("index.ts must declare NODE_KIND once, at top level, as an object literal");
  }
  return found[0]!.initializer.properties.map((property) => {
    if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      || !ts.isStringLiteral(property.initializer)) {
      throw new Error(`NODE_KIND entry not read as name: "kind": ${property.getText(file)}`);
    }
    return { tool: property.name.text, kind: property.initializer.text };
  });
}
const nodeKinds = readNodeKinds();
const tools = nodeKinds.map(({ tool }) => tool);
const cameras = ["lobby", "dome", "hall"];

// The server's policy always comes from JSON.parse, so normalize generated
// records (fast-check may build null-prototype objects) the same way.
const asParsed = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const agentId = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/).filter((id) => unsafeAgentId(id) === null);
// A budget as a policy file may hold it: mostly whole numbers, sometimes a value
// the shape check must refuse (JSON turns NaN and the infinities into null).
const budgetArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 4, arbitrary: fc.nat(10) },
  { weight: 1, arbitrary: fc.constantFrom("6", null, true, [6], {}, NaN, Infinity) },
);
const grantArb = fc.record({
  tools: fc.subarray(tools),
  cameras: fc.subarray(cameras),
  rate: fc.option(fc.record({ actuationPerMin: fc.option(budgetArb, { nil: undefined }), snapshotPerMin: fc.option(budgetArb, { nil: undefined }) }, { requiredKeys: [] }), { nil: undefined }),
  config: fc.option(fc.record({ groups: fc.constant(["Image"]), remediate: fc.option(fc.boolean(), { nil: undefined }) }, { requiredKeys: ["groups"] }), { nil: undefined }),
}, { requiredKeys: ["tools", "cameras"] });
const policyArb = fc.dictionary(fc.constantFrom("a", "b", "c"), grantArb).map((agents) => asParsed(agents) as Policy);
// Tool arguments reach these checks after the schema: a camera id is a
// non-empty string (`cameraId`, schemas.ts) or absent.
const cameraArg = fc.option(fc.oneof(fc.constantFrom(...cameras), fc.string({ minLength: 1 })), { nil: undefined });

test("drift guard: the actuation tools are exactly the tools index.ts records as action attempts", () => {
  expect(tools.length).toBeGreaterThan(0);
  expect([...ACTUATION_TOOLS].sort()).toEqual(nodeKinds.filter(({ kind }) => kind === "action_attempt").map(({ tool }) => tool).sort());
});

test("T1 fail closed: an agent id that is not in the policy is denied every tool, on every camera", () => {
  fc.assert(fc.property(policyArb, agentId, fc.constantFrom(...tools), cameraArg, (policy, agent, tool, camera) => {
    fc.pre(!Object.hasOwn(policy, agent));
    expect(allowed(policy, agent, tool, camera)).toBe(`agent '${agent}' not in policy (fail closed)`);
  }));
});

test("T2 allowlist: an allowed call's tool, and its camera when it names one, are in that agent's own grant", () => {
  fc.assert(fc.property(policyArb, fc.constantFrom("a", "b", "c"), fc.constantFrom(...tools), cameraArg, (policy, agent, tool, camera) => {
    if (allowed(policy, agent, tool, camera) !== null) return;
    const grant = policy[agent]!;
    expect(grant.tools).toContain(tool);
    if (camera !== undefined) expect(grant.cameras).toContain(camera);
  }));
});

test("T3 step bound: ptzBound allows exactly the finite moves within maxStep and maxZoomStep (0 when unset), NaN and infinities included", () => {
  const limit = fc.double({ min: 0, max: 360, noNaN: true });
  // fc.double() includes NaN and the infinities but rarely draws them in one run,
  // so each axis also draws them directly.
  const axis = fc.oneof(fc.double(), fc.constantFrom(NaN, Infinity, -Infinity, -0));
  fc.assert(fc.property(limit, fc.option(limit, { nil: undefined }), axis, axis, axis, (maxStep, maxZoomStep, pan, tilt, zoom) => {
    const within = [pan, tilt, zoom].every(Number.isFinite)
      && Math.abs(pan) <= maxStep && Math.abs(tilt) <= maxStep && Math.abs(zoom) <= (maxZoomStep ?? 0);
    expect(ptzBound({ maxStep, maxZoomStep }, pan, tilt, zoom) === null).toBe(within);
  }));
});

test("T4 rate: the limiter matches a reference count of allowed calls in the trailing 60 s, per key, and a denied call spends nothing", () => {
  const call = fc.record({ gap: fc.nat(40_000), key: fc.constantFrom("actuation", "snapshot") });
  // The policy shape admits any finite budget, so fractions and negatives are generated too.
  const budget = fc.oneof(fc.nat(8), fc.double({ min: -8, max: 8, noNaN: true }));
  fc.assert(fc.property(budget, fc.array(call, { maxLength: 120 }), (perMinute, calls) => {
    let now = 0;
    const limiter = makeLimiter(() => now);
    const granted: Record<string, number[]> = { actuation: [], snapshot: [] };
    for (const { gap, key } of calls) {
      now += gap;
      const recent = granted[key]!.filter((at) => at > now - 60_000).length;
      const expectAllow = recent < perMinute;
      expect(limiter.check(key, perMinute) === null).toBe(expectAllow);
      if (expectAllow) granted[key]!.push(now);
    }
    // Found by this property on 2026-12-07: a fractional budget rounds up (0.5/min
    // allows one call a minute), so the window bound is the ceiling, not the budget.
    // Whether the policy should refuse a fractional budget is open for a ruling.
    const bound = Math.max(0, Math.ceil(perMinute));
    for (const times of Object.values(granted)) {
      for (const t of times) expect(times.filter((at) => at > t - 60_000 && at <= t).length).toBeLessThanOrEqual(bound);
    }
  }));
});

test("T5 rate required: a policy passes the startup rate check exactly when every agent granted an actuation tool names actuationPerMin", () => {
  fc.assert(fc.property(policyArb, (policy) => {
    const rated = Object.values(policy).every((grant) =>
      !grant.tools.some((tool) => ACTUATION_TOOLS.includes(tool)) || grant.rate?.actuationPerMin !== undefined);
    expect(unratedActuation(policy) === null).toBe(rated);
  }));
});

test("T5b startup: a policy that passes both the shape and the rate gates gives every actuation agent a finite actuationPerMin", () => {
  fc.assert(fc.property(policyArb, (policy) => {
    if (policyShapeProblem(policy) !== null || unratedActuation(policy) !== null) return;
    for (const grant of Object.values(policy)) {
      if (grant.tools.some((tool) => ACTUATION_TOOLS.includes(tool))) expect(Number.isFinite(grant.rate!.actuationPerMin)).toBe(true);
    }
  }));
});

test("T6a approval grant: an approved config_remediate passes the policy only for an allowed camera and an explicit remediation grant", () => {
  fc.assert(fc.property(policyArb, fc.constantFrom("a", "b", "c"), fc.constantFrom(...cameras), (policy, agent, camera) => {
    if (configDenied(policy, agent, "config_remediate", camera, true) !== null) return;
    expect(allowed(policy, agent, "config_remediate", camera)).toBeNull();
    expect(policy[agent]!.config?.remediate).toBe(true);
  }));
});

test("T6b confirmation: the person's answer clears an approved write only when it accepts, names this camera, and the call was not cancelled meanwhile", async () => {
  const answer = fc.record({
    action: fc.constantFrom("accept", "decline", "cancel"),
    content: fc.option(fc.record({ camera: fc.oneof(fc.constant("dome"), fc.string()) }), { nil: undefined }),
  }, { requiredKeys: ["action"] });
  await fc.assert(fc.asyncProperty(answer, fc.boolean(), async (result, cancelMeanwhile) => {
    const controller = new AbortController();
    const confirm = makeConfirm({
      getClientCapabilities: () => ({ elicitation: { form: {} } }),
      elicitInput: async () => { if (cancelMeanwhile) controller.abort(); return result; },
    } as never);
    const cleared = await confirm("dome", "Set X on camera dome", { requestId: 1, signal: controller.signal }) === null;
    expect(cleared).toBe(result.action === "accept" && result.content?.camera === "dome" && !cancelMeanwhile);
  }));
});
