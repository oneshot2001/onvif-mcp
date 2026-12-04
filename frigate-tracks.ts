// Export Frigate event paths as an onvif-mcp track file (tracks/<name>.json) for commission replay.
// Reads the database read-only; point it at a stopped Frigate's frigate.db or a SQLite backup, not a live copy.
// Frigate path_data points are box bottom-centers in [0,1] with y down; AOA vertices are ONVIF [-1,1] with y up,
// so (u, v) → (2u − 1, 1 − 2v). This assumes Frigate's detect frame shows the same full image, rotation and
// crop as the camera view the scenarios are drawn on.
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

const OBJECTS = new Map<string, string[]>(Object.entries({
  person: ["human"], car: ["vehicle", "car"], truck: ["vehicle", "truck"], bus: ["vehicle", "bus"],
  motorcycle: ["vehicle", "bike"], bicycle: ["vehicle", "bike"],
}));
const unit = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
// Epoch seconds whose enclosing whole seconds fit a four-digit-year ISO time (a timestamp in milliseconds does not).
// The window is widened to whole seconds: Math.floor/ceil are exact on a double, so no sample falls outside it.
const seconds = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && Math.floor(n) >= -62167219200 && Math.ceil(n) <= 253402300799;

export function frigateTracks(db: string, frigateCamera: string, camera: string, view: { pan: number; tilt: number; zoom: number } | null) {
  const conn = new Database(db, { readonly: true });
  try {
    const rows = conn.query("SELECT label, start_time, end_time, data FROM event WHERE camera = ? ORDER BY start_time").all(frigateCamera) as Array<{ label: string; start_time: number; end_time: number | null; data: string | null }>;
    const skipped: Record<string, number> = {};
    const items: Array<{ objects: string[]; points: Array<[number, number]> }> = [];
    let from = Infinity, to = -Infinity;
    for (const row of rows) {
      const objects = OBJECTS.get(row.label);
      let data: unknown = null;
      try { data = JSON.parse(row.data ?? "null"); } catch { /* malformed: skipped below */ }
      const raw = data && typeof data === "object" ? (data as { path_data?: unknown }).path_data : undefined;
      const path = Array.isArray(raw) ? raw : [];
      const valid = path.every((s) => Array.isArray(s) && Array.isArray(s[0]) && unit(s[0][0]) && unit(s[0][1]) && seconds(s[1]));
      const ordered = valid && path.every((s, i) => i === 0 || s[1] >= path[i - 1][1]);
      const reason = !objects ? `label ${JSON.stringify(row.label)}` : !path.length ? "no path" : !valid ? "malformed path point" : !ordered ? "path times out of order"
        : !seconds(row.start_time) || (row.end_time !== null && !seconds(row.end_time)) ? "malformed event time" : null;
      if (reason) { skipped[reason] = (skipped[reason] ?? 0) + 1; continue; }
      const samples = path as Array<[[number, number], number]>;
      items.push({ objects: objects!, points: samples.map(([[u, v]]) => [2 * u - 1, 1 - 2 * v] as [number, number]) });
      // The window covers the event and every path sample's own frame time.
      from = Math.min(from, row.start_time);
      to = Math.max(to, row.end_time ?? row.start_time);
      for (const [, time] of samples) { from = Math.min(from, time); to = Math.max(to, time); }
    }
    if (!items.length) throw new Error(`no exportable tracks for Frigate camera '${frigateCamera}'`);
    const file = { tracks: "onvif-mcp-tracks/0.1", camera, view, source: `frigate events (${db.split("/").pop()}, camera ${frigateCamera})`, from: new Date(Math.floor(from) * 1000).toISOString(), to: new Date(Math.ceil(to) * 1000).toISOString(), items };
    return { file, skipped };
  } finally { conn.close(); }
}

if (import.meta.main) {
  const [db, frigateCamera, camera, out, flag, value, ...extra] = process.argv.slice(2);
  if (!db || !frigateCamera || !camera || !out || extra.length || (flag !== undefined && (flag !== "--view" || !value))) {
    console.error("usage: bun frigate-tracks.ts <frigate.db> <frigate-camera> <camera-id> <out.json> [--view pan,tilt,zoom]");
    process.exit(2);
  }
  const raw = value?.split(",");
  if (raw && (raw.length !== 3 || raw.some((n) => !/^-?\d+(\.\d+)?$/.test(n)))) { console.error("--view needs three numbers: pan,tilt,zoom"); process.exit(2); }
  const parts = raw?.map(Number);
  if (parts?.some((n) => !Number.isFinite(n))) { console.error("--view needs three finite numbers: pan,tilt,zoom"); process.exit(2); }
  const { file, skipped } = frigateTracks(db, frigateCamera, camera, parts ? { pan: parts[0]!, tilt: parts[1]!, zoom: parts[2]! } : null);
  // Never overwrites: an existing file (the source database included, under any alias) stops the export.
  try { writeFileSync(out, JSON.stringify(file), { flag: "wx" }); } catch (e) {
    console.error((e as { code?: string }).code === "EEXIST" ? `${out} already exists; not overwritten` : String(e));
    process.exit(1);
  }
  console.error(`wrote ${file.items.length} tracks to ${out}${Object.keys(skipped).length ? `; skipped ${JSON.stringify(skipped)}` : ""}`);
}
