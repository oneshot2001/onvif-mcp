import { deviceText } from "./device-text";

export function formatPresetRecall(camera: string, preset: string, pos: { body: string }): string {
  return `${camera} → preset '${preset}'\nsettled position: ${deviceText(pos.body.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, ""))}`;
}

// ptz_move's two position samples, each a line this server wrote from a validated reply, or null for an unreadable one.
export function formatMovePositions(before: string | null, after: string | null): string {
  return `camera-reported position before: ${before ?? "unreadable"}; after: ${after ?? "unreadable"}`;
}
