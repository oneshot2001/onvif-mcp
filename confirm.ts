import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";

// An approved write asks the person through MCP form elicitation; the model's
// approve flag alone is not a yes. The client relays the answer, so a receipt
// records it as client-confirmed, not as proof that a person saw it.
// Returns null when confirmed, otherwise the denial reason.
export type Confirm = (camera: string, message: string, request?: { requestId?: RequestId; signal?: AbortSignal }) => Promise<string | null>;

type ElicitingServer = Pick<Server, "getClientCapabilities" | "elicitInput">;

export function makeConfirm(server: ElicitingServer): Confirm {
  return async (camera, message, request) => {
    if (!server.getClientCapabilities()?.elicitation?.form) return "this client cannot ask the person to confirm (no form elicitation); approved writes need an interactive client";
    let result: Awaited<ReturnType<ElicitingServer["elicitInput"]>>;
    try {
      result = await server.elicitInput({
        mode: "form", message,
        requestedSchema: { type: "object", properties: { camera: { type: "string", title: "Camera id", description: `Type ${camera} to confirm` } }, required: ["camera"] },
      }, request === undefined ? undefined : { relatedRequestId: request.requestId, signal: request.signal });
    } catch (error) {
      return `confirmation failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (result.action !== "accept") return `the person did not confirm (${result.action})`;
    if (result.content?.camera !== camera) return "the confirmation did not name this camera";
    if (request?.signal?.aborted) return "the call was cancelled after the person confirmed";
    return null;
  };
}
