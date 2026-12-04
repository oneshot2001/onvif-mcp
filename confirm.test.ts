import { expect, test } from "bun:test";
import { makeConfirm } from "./confirm";
import { lockCamera } from "./camera-lock";

function fakeServer(capabilities: object | undefined, answer: () => Promise<{ action: string; content?: Record<string, unknown> }>) {
  const requests: Array<{ params: any; options: any }> = [];
  const server = {
    getClientCapabilities: () => capabilities,
    elicitInput: async (params: any, options?: any) => { requests.push({ params, options }); return answer(); },
  };
  return { confirm: makeConfirm(server as never), requests };
}

test("confirm: a client without form elicitation is denied before anything is asked", async () => {
  for (const capabilities of [undefined, {}, { elicitation: {} }, { elicitation: { url: {} } }]) {
    const { confirm, requests } = fakeServer(capabilities, async () => ({ action: "accept", content: { camera: "cam" } }));
    expect(await confirm("cam", "Set X", { requestId: 7 })).toBe("this client cannot ask the person to confirm (no form elicitation); approved writes need an interactive client");
    expect(requests).toEqual([]);
  }
});

test("confirm: the form shows the message, requires the camera id with no default, and rides the originating request", async () => {
  const { confirm, requests } = fakeServer({ elicitation: { form: {} } }, async () => ({ action: "accept", content: { camera: "cam" } }));
  const signal = new AbortController().signal;
  expect(await confirm("cam", "Set X on camera cam", { requestId: 7, signal })).toBeNull();
  expect(requests).toEqual([{
    params: { mode: "form", message: "Set X on camera cam", requestedSchema: { type: "object", properties: { camera: { type: "string", title: "Camera id", description: "Type cam to confirm" } }, required: ["camera"] } },
    options: { relatedRequestId: 7, signal },
  }]);
  expect(JSON.stringify(requests[0]!.params.requestedSchema)).not.toContain("default");
});

test("confirm: only an accept naming this exact camera confirms", async () => {
  for (const [answer, reason] of [
    [{ action: "decline" }, "the person did not confirm (decline)"],
    [{ action: "cancel" }, "the person did not confirm (cancel)"],
    [{ action: "accept" }, "the confirmation did not name this camera"],
    [{ action: "accept", content: {} }, "the confirmation did not name this camera"],
    [{ action: "accept", content: { camera: "Cam" } }, "the confirmation did not name this camera"],
    [{ action: "accept", content: { camera: "other" } }, "the confirmation did not name this camera"],
  ] as const) {
    const { confirm } = fakeServer({ elicitation: { form: {} } }, async () => answer as never);
    expect(await confirm("cam", "Set X")).toBe(reason);
  }
});

test("confirm: a call cancelled while the form was open is a denial even after an accept", async () => {
  const cancel = new AbortController();
  const { confirm } = fakeServer({ elicitation: { form: {} } }, async () => { cancel.abort(); return { action: "accept", content: { camera: "cam" } }; });
  expect(await confirm("cam", "Set X", { signal: cancel.signal })).toBe("the call was cancelled after the person confirmed");
});

test("confirm: a failed or closed request is a denial, not a yes", async () => {
  const { confirm } = fakeServer({ elicitation: { form: {} } }, async () => { throw new Error("Connection closed"); });
  expect(await confirm("cam", "Set X")).toBe("confirmation failed: Connection closed");
});

test("camera lock: writers to one camera run one at a time, other cameras are not held", async () => {
  const order: string[] = [];
  const first = await lockCamera("cam");
  const second = lockCamera("cam").then((release) => { order.push("second"); return release; });
  const other = await lockCamera("other");
  order.push("other");
  await Promise.resolve();
  expect(order).toEqual(["other"]);
  order.push("first-done");
  first();
  (await second)();
  other();
  expect(order).toEqual(["other", "first-done", "second"]);
  (await lockCamera("cam"))();
});

test("camera lock: a writer that arrives while a queued writer holds the camera waits for it", async () => {
  const camera = "lock-test-third-writer";
  const order: string[] = [];
  const first = await lockCamera(camera);
  let second: Promise<() => void>;
  try {
    second = lockCamera(camera).then((release) => { order.push("second"); return release; });
  } finally {
    first();
  }
  const releaseSecond = await second;
  const third = lockCamera(camera).then((release) => { order.push("third"); return release; });
  let whileSecondHeld: string[];
  try {
    await new Promise((resolve) => setImmediate(resolve));
    whileSecondHeld = [...order];
    order.push("second-done");
  } finally {
    releaseSecond();
    (await third)();
  }
  expect(whileSecondHeld).toEqual(["second"]);
  expect(order).toEqual(["second", "second-done", "third"]);
});
