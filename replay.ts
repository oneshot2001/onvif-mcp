// Replay of proposed AOA scenarios over an integrator-supplied track file, before approval.
// A smoke test over someone else's tracker output, never an accuracy measure (AGENTS.md ruling 2026-12-03).
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { escapeInvisible } from "./device-text";
import { join, resolve } from "node:path";

type Point = [number, number];
type View = { pan: number; tilt: number; zoom: number };
export type ReplayScenarioSpec = { name: string; type: "motion"; objects: string[]; area: Point[] } | { name: string; type: "crosslinecounting"; objects: string[]; line: Point[] };
export type TrackItem = { objects: string[]; points: Point[] };
export type TrackFile = { tracks: "onvif-mcp-tracks/0.1"; camera: string; view: View | null; source: string; from: string; to: string; items: TrackItem[] };
export type ReplayResult =
  | { name: string; type: "motion"; eligible: number; tracks_hit: number }
  | { name: string; type: "crosslinecounting"; eligible: number; tracks_crossed: number | null; crossings: { left_to_right: number; right_to_left: number } | null };

export const REPLAY_NOTE = "smoke test: geometric matches of supplied bottom-center paths in AOA coordinates; ignores AOA filters, size and time thresholds; inherits the source tracker's breaks and misses; not an accuracy measure";

const TOP = ["tracks", "camera", "view", "source", "from", "to", "items"];
// At most millisecond fractions, so Date.parse compares windows exactly.
// Track-file size limit (Matthew 2026-12-03, from measurement): the busiest lab export, Q6325 street, is about
// 177 KB a day, so 16 MiB holds about three months of it. At 16 MiB a read is about 70 ms and a ten-scenario replay
// about 140 ms on the Studio, and an approved apply does both twice while the server waits.
export const MAX_TRACK_BYTES = 16 * 1024 * 1024;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-](\d{2}):(\d{2}))$/;
// File-controlled text in errors and warnings is quoted, never echoed raw.
const q = (value: unknown) => escapeInvisible(JSON.stringify(String(value)));
const validTime = (value: unknown) => {
  const m = typeof value === "string" ? ISO.exec(value) : null;
  if (!m) return false;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  const day = new Date(0);
  day.setUTCFullYear(y, mo - 1, d);
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d && h < 24 && mi < 60 && s < 60
    && (m[9] === undefined || (Number(m[9]) < 24 && Number(m[10]) < 60));
};

const exactKeys = (value: unknown, keys: string[], what: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${what} must be an object`);
  const v = value as Record<string, unknown>;
  const extra = Object.keys(v).filter((key) => !keys.includes(key));
  if (extra.length) throw new Error(`${what} has unknown key(s): ${extra.map(q).join(", ")}`);
  const missing = keys.filter((key) => !(key in v));
  if (missing.length) throw new Error(`${what} is missing key(s): ${missing.join(", ")}`);
  return v;
};

// Basename only; the file must be a regular file (not a symlink) directly inside the real tracks/ directory.
export function readTracks(root: string, ref: string, camera: string): { file: string; sha256: string; tracks: TrackFile } {
  const name = ref.endsWith(".json") ? ref : `${ref}.json`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name)) throw new Error(`tracks ${q(ref)} must be a file name inside tracks/`);
  // tracks/ itself must be a real directory, not a link elsewhere; the file is opened without following a link or
  // blocking (a FIFO is refused, not waited on) and checked through its descriptor, so the bytes hashed and parsed are
  // the bytes of the file that passed the checks. These checks catch a misplaced link, not a writer racing the server:
  // whoever can write the server root can already edit policy.json.
  const dir = resolve(root, "tracks");
  const realDir = join(realpathSync(resolve(root)), "tracks");
  let dirStat;
  try { dirStat = lstatSync(dir); } catch { throw new Error(`tracks ${q(ref)} not found`); }
  if (!dirStat.isDirectory() || realpathSync(dir) !== realDir) throw new Error("tracks/ must be a directory inside the server root, not a link");
  let fd: number;
  try { fd = openSync(join(realDir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    throw new Error((e as { code?: string }).code === "ELOOP" ? `tracks ${q(ref)} is not a regular file` : `tracks ${q(ref)} not found`);
  }
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`tracks ${q(ref)} is not a regular file`);
    if (stat.size > MAX_TRACK_BYTES) throw new Error(`tracks ${q(ref)} is ${stat.size} bytes; the limit is ${MAX_TRACK_BYTES} (16 MiB)`);
    const dirNow = realpathSync(dir);
    const now = lstatSync(join(realDir, name));
    if (dirNow !== realDir || now.ino !== stat.ino || now.dev !== stat.dev) throw new Error(`tracks ${q(ref)} changed while it was opened`);
    // Never read more than the limit plus one byte, even if the file grows after the fstat.
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_TRACK_BYTES) + 1);
    let length = 0;
    for (let n; length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, length)) > 0;) length += n;
    if (length > MAX_TRACK_BYTES) throw new Error(`tracks ${q(ref)} grew past the ${MAX_TRACK_BYTES}-byte limit while it was read`);
    // A size other than the fstat's means the file changed mid-read; hash nothing but a whole, settled file.
    if (length !== stat.size) throw new Error(`tracks ${q(ref)} changed while it was read`);
    bytes = buffer.subarray(0, length);
  } finally { closeSync(fd); }
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString()); } catch { throw new Error(`tracks ${q(ref)} is not valid JSON`); }
  const doc = exactKeys(raw, TOP, "tracks file");
  if (doc.tracks !== "onvif-mcp-tracks/0.1") throw new Error("tracks must be 'onvif-mcp-tracks/0.1'");
  if (typeof doc.camera !== "string" || !doc.camera) throw new Error("tracks camera must be a non-empty string");
  if (doc.camera !== camera) throw new Error(`tracks file is for camera ${q(doc.camera)}, not ${q(camera)}`);
  let view: View | null = null;
  if (doc.view !== null) {
    const v = exactKeys(doc.view, ["pan", "tilt", "zoom"], "tracks view");
    if (![v.pan, v.tilt, v.zoom].every((n) => typeof n === "number" && Number.isFinite(n))) throw new Error("tracks view pan, tilt and zoom must be finite numbers");
    view = { pan: v.pan as number, tilt: v.tilt as number, zoom: v.zoom as number };
  }
  if (typeof doc.source !== "string") throw new Error("tracks source must be a string");
  for (const key of ["from", "to"] as const) if (!validTime(doc[key])) throw new Error(`tracks ${key} must be a valid ISO 8601 time with a zone`);
  if (Date.parse(doc.from as string) > Date.parse(doc.to as string)) throw new Error("tracks from is after to");
  if (!Array.isArray(doc.items)) throw new Error("tracks items must be a list");
  const items = doc.items.map((value, i): TrackItem => {
    const item = exactKeys(value, ["objects", "points"], `track ${i + 1}`);
    if (!Array.isArray(item.objects) || !item.objects.length || item.objects.some((o) => typeof o !== "string" || !o)) throw new Error(`track ${i + 1} objects must be a non-empty string list`);
    if (!Array.isArray(item.points) || !item.points.length) throw new Error(`track ${i + 1} points must be a non-empty list`);
    const points = item.points.map((p): Point => {
      if (!Array.isArray(p) || p.length !== 2 || p.some((n) => typeof n !== "number" || !Number.isFinite(n) || n < -1 || n > 1)) throw new Error(`track ${i + 1} has a point outside [-1, 1]`);
      return [p[0], p[1]];
    });
    return { objects: item.objects as string[], points };
  });
  return { file: `tracks/${name}`, sha256: createHash("sha256").update(bytes).digest("hex"), tracks: { tracks: "onvif-mcp-tracks/0.1", camera: doc.camera, view, source: doc.source, from: doc.from as string, to: doc.to as string, items } };
}

// Every geometric test runs in exact integer arithmetic: coordinates are snapped to a grid of 1e-6 AOA units (the frame
// is 2 wide, so a grid step is 1/2,000,000 of it, far finer than any tracker), and on that grid cross and dot products
// stay below 2^53. Results never depend on float rounding, vertex order, or travel direction; a tie counts as touching.
const GRID = 1e6;
const snap = (p: Point): Point => [Math.round(p[0] * GRID), Math.round(p[1] * GRID)];
const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const dot = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[0] - o[0]) + (a[1] - o[1]) * (b[1] - o[1]);
const onSegment = (a: Point, b: Point, p: Point) => cross(a, b, p) === 0
  && Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);
const meets = (p: Point, q: Point, a: Point, b: Point) => {
  const d1 = Math.sign(cross(a, b, p)), d2 = Math.sign(cross(a, b, q)), d3 = Math.sign(cross(p, q, a)), d4 = Math.sign(cross(p, q, b));
  return (d1 * d2 < 0 && d3 * d4 < 0) || onSegment(a, b, p) || onSegment(a, b, q) || onSegment(p, q, a) || onSegment(p, q, b);
};
// Even-odd ray cast; "left of the edge's crossing point" is decided by the sign of a cross product, never a division.
const inside = (p: Point, poly: Point[]) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const vi = poly[i]!, vj = poly[j]!;
    if ((vi[1] > p[1]) !== (vj[1] > p[1]) && (vi[1] > vj[1] ? cross(vj, vi, p) > 0 : cross(vj, vi, p) < 0)) hit = !hit;
  }
  return hit;
};

// A sampled path enters the area if a sample lies inside it or on an edge, or a step between samples meets an edge.
const hitsArea = (path: Point[], polygon: Point[]) => {
  const points = path.map(snap), area = polygon.map(snap);
  const edges = area.map((a, i) => [a, area[(i + 1) % area.length]!] as const);
  return points.some((p) => inside(p, area) || edges.some(([a, b]) => onSegment(a, b, p)))
    || points.some((p, k) => k > 0 && edges.some(([a, b]) => meets(points[k - 1]!, p, a, b)));
};

// Side changes across a two-point line. A sample on the line has no side. Between two sided samples on opposite
// sides, the path is on the line exactly from its first to its last on-line sample (or, with none, where the step
// between the two meets it); the change counts when that stretch shares a point with the line segment. So travel
// along the line, a touch-and-return and passing around an end are not crossings, and an extra sample on a straight
// step never changes the count. Left/right follow AOA's countingDirection: walking the line from its first to its
// second vertex in AOA (y-up) coordinates, left is the positive side.
const crossings = (path: Point[], line: Point[]) => {
  const points = path.map(snap);
  const [a, b] = line.map(snap) as [Point, Point];
  const end = dot(a, b, b);
  let left_to_right = 0, right_to_left = 0;
  let last: { p: Point; left: boolean } | null = null;
  let lo = Infinity, hi = -Infinity; // projections of the current on-line stretch
  for (const p of points) {
    const side = cross(a, b, p);
    if (side === 0) { const t = dot(a, b, p); lo = Math.min(lo, t); hi = Math.max(hi, t); continue; }
    const left = side > 0;
    if (last && last.left !== left) {
      const hit = lo <= hi
        ? hi >= 0 && lo <= end
        : Math.sign(cross(last.p, p, a)) * Math.sign(cross(last.p, p, b)) <= 0;
      if (hit) { if (last.left) left_to_right++; else right_to_left++; }
    }
    last = { p, left };
    lo = Infinity; hi = -Infinity;
  }
  return { left_to_right, right_to_left };
};

export function replay(scenarios: ReplayScenarioSpec[], items: TrackItem[]): { scenarios: ReplayResult[]; warnings: string[] } {
  const warnings: string[] = [];
  const results = scenarios.map((s): ReplayResult => {
    const eligible = items.filter((item) => item.objects.some((o) => s.objects.includes(o)));
    if (s.type === "motion") {
      const tracks_hit = eligible.filter((item) => hitsArea(item.points, s.area)).length;
      if (!eligible.length) warnings.push(`${q(s.name)}: no matching examples (0 of ${items.length} tracks carry ${s.objects.map(q).join(", ")})`);
      else if (!tracks_hit) warnings.push(`${q(s.name)}: 0 of ${eligible.length} matching tracks hit — check placement`);
      return { name: s.name, type: s.type, eligible: eligible.length, tracks_hit };
    }
    if (s.line.length !== 2) {
      warnings.push(`${q(s.name)}: not replayed; only two-point lines are replayed`);
      return { name: s.name, type: s.type, eligible: eligible.length, tracks_crossed: null, crossings: null };
    }
    let tracks_crossed = 0;
    const total = { left_to_right: 0, right_to_left: 0 };
    for (const item of eligible) {
      const c = crossings(item.points, s.line);
      if (c.left_to_right + c.right_to_left) tracks_crossed++;
      total.left_to_right += c.left_to_right;
      total.right_to_left += c.right_to_left;
    }
    if (!eligible.length) warnings.push(`${q(s.name)}: no matching examples (0 of ${items.length} tracks carry ${s.objects.map(q).join(", ")})`);
    else if (!tracks_crossed) warnings.push(`${q(s.name)}: 0 of ${eligible.length} matching tracks crossed — check placement`);
    return { name: s.name, type: s.type, eligible: eligible.length, tracks_crossed, crossings: total };
  });
  return { scenarios: results, warnings };
}
