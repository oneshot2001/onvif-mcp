import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTracks, replay, type TrackItem } from "./replay";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const file = (items: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ tracks: "onvif-mcp-tracks/0.1", camera: "cam", view: null, source: "test", from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z", items, ...extra });
function root(body?: string) {
  const r = mkdtempSync(join(tmpdir(), "onvif-replay-"));
  roots.push(r);
  mkdirSync(join(r, "tracks"));
  if (body !== undefined) writeFileSync(join(r, "tracks/t.json"), body);
  return r;
}
const car = (points: Array<[number, number]>): TrackItem => ({ objects: ["vehicle", "car"], points });
const person = (points: Array<[number, number]>): TrackItem => ({ objects: ["human"], points });

test("replay motion: a sample inside counts, a step through the area between samples counts, other classes do not", () => {
  const area: Array<[number, number]> = [[-0.2, -0.2], [0.2, -0.2], [0.2, 0.2], [-0.2, 0.2]];
  const r = replay([{ name: "box", type: "motion", objects: ["vehicle"], area }], [
    car([[0, 0]]), car([[-0.9, 0], [0.9, 0]]), car([[-0.9, 0.9], [-0.8, 0.9]]), person([[0, 0]]),
  ]);
  expect(r.scenarios).toEqual([{ name: "box", type: "motion", eligible: 3, tracks_hit: 2 }]);
  expect(r.warnings).toEqual([]);
});

test("replay line: one crossing per side change in both directions; along-line, touch-and-return from either side and passing beyond the end are not crossings", () => {
  const line: Array<[number, number]> = [[0, -0.9], [0, 0.9]]; // walking up, left is x < 0
  const r = replay([{ name: "l", type: "crosslinecounting", objects: ["vehicle"], line }], [
    car([[-0.5, 0.5], [0.5, 0.5]]),              // left to right
    car([[0.5, -0.5], [-0.5, -0.5]]),            // right to left
    car([[-0.5, 0], [0, 0], [0.5, 0]]),          // a sample on the line, then across: once
    car([[0, -0.5], [0, 0.5]]),                  // along the line
    car([[-0.5, 0.2], [0, 0.2], [-0.5, 0.3]]),   // touches from the left and returns
    car([[0.5, 0], [0, 0], [0.5, 0]]),           // touches from the right and returns
    car([[-0.5, 0.95], [0.5, 0.95]]),            // passes beyond the line's end
    car([[-0.5, 0.1], [0.5, 0.1], [-0.5, 0.1]]), // genuine recrossing: two
  ]);
  expect(r.scenarios).toEqual([{ name: "l", type: "crosslinecounting", eligible: 8, tracks_crossed: 4, crossings: { left_to_right: 3, right_to_left: 2 } }]);
  expect(r.warnings).toEqual([]);
});

test("replay line: a line with more than two points is not replayed and says so", () => {
  const r = replay([{ name: "bent", type: "crosslinecounting", objects: ["vehicle"], line: [[-1, -1], [0, 0], [1, -1]] }], [car([[-0.5, 0], [0.5, 0]])]);
  expect(r.scenarios).toEqual([{ name: "bent", type: "crosslinecounting", eligible: 1, tracks_crossed: null, crossings: null }]);
  expect(r.warnings).toEqual(['"bent": not replayed; only two-point lines are replayed']);
});

test("replay warnings: no matching examples vs check placement, never an error", () => {
  const r = replay([
    { name: "people", type: "motion", objects: ["human"], area: [[-0.1, -0.1], [0.1, -0.1], [0.1, 0.1]] },
    { name: "sky", type: "crosslinecounting", objects: ["vehicle"], line: [[-0.9, 0.9], [0.9, 0.9]] },
  ], [car([[0, 0], [0.5, 0]])]);
  expect(r.warnings).toEqual(['"people": no matching examples (0 of 1 tracks carry "human")', '"sky": 0 of 1 matching tracks crossed — check placement']);
  // Names reach warnings quoted, so a newline in a spec name cannot start a new form line.
  expect(replay([{ name: "a\nb", type: "motion", objects: ["human"], area: [[0, 0], [0.1, 0], [0, 0.1]] }], []).warnings).toEqual(['"a\\nb": no matching examples (0 of 0 tracks carry "human")']);
});

test("readTracks: hashes the bytes it parses and refuses a wrong camera, bad shape, escapes and symlinks", () => {
  const body = file([{ objects: ["vehicle"], points: [[0, 0]] }]);
  const r = root(body);
  const ok = readTracks(r, "t", "cam");
  expect(ok.file).toBe("tracks/t.json");
  expect(ok.sha256).toBe(new Bun.CryptoHasher("sha256").update(body).digest("hex"));
  expect(ok.tracks.items).toEqual([{ objects: ["vehicle"], points: [[0, 0]] }]);
  expect(() => readTracks(r, "t", "other")).toThrow('tracks file is for camera "cam", not "other"');
  expect(() => readTracks(r, "../specs/x", "cam")).toThrow("must be a file name inside tracks/");
  expect(() => readTracks(r, "missing", "cam")).toThrow("not found");
  writeFileSync(join(r, "outside.json"), body);
  symlinkSync(join(r, "outside.json"), join(r, "tracks/link.json"));
  expect(() => readTracks(r, "link", "cam")).toThrow("not a regular file");
  for (const [bad, message] of [
    [file([{ objects: ["vehicle"], points: [[0, 1.5]] }]), "outside [-1, 1]"],
    [file([{ objects: [], points: [[0, 0]] }]), "objects must be a non-empty string list"],
    [file([{ objects: ["vehicle"], points: [] }]), "points must be a non-empty list"],
    [file([], { extra: 1 }), 'unknown key(s): "extra"'],
    [file([], { from: "2026-12-03T00:00:00Z" }), "from is after to"],
    [file([], { to: "2026-12-02 00:00" }), "ISO 8601"],
    [file([], { from: "2026-02-30T00:00:00Z", to: "2026-03-05T00:00:00Z" }), "ISO 8601"],
    [file([], { from: "2026-12-01T24:00:00Z" }), "ISO 8601"],
    [file([], { camera: "x\ny" }), 'camera "x\\ny", not "cam"'],
    [file([], { view: { pan: 1, tilt: 2 } }), "missing key(s): zoom"],
    [file([], { tracks: "other/1" }), "onvif-mcp-tracks/0.1"],
    ["not json", "not valid JSON"],
  ] as const) {
    writeFileSync(join(r, "tracks/t.json"), bad);
    expect(() => readTracks(r, "t", "cam")).toThrow(message);
  }
});

test("readTracks: a tracks/ directory that is a link elsewhere is refused", () => {
  const r = mkdtempSync(join(tmpdir(), "onvif-replay-"));
  roots.push(r);
  mkdirSync(join(r, "elsewhere"));
  writeFileSync(join(r, "elsewhere/t.json"), file([{ objects: ["vehicle"], points: [[0, 0]] }]));
  symlinkSync(join(r, "elsewhere"), join(r, "tracks"));
  expect(() => readTracks(r, "t", "cam")).toThrow("tracks/ must be a directory inside the server root, not a link");
});

test("replay line: contact points decide, so going around an end is not a crossing, crossing at a sample is, and a float-noise touch is not", () => {
  const short: Array<[number, number]> = [[0, -0.25], [0, 0.25]];
  const count = (line: Array<[number, number]>, points: Array<[number, number]>) => replay([{ name: "l", type: "crosslinecounting", objects: ["vehicle"], line }], [car(points)]).scenarios[0];
  expect(count(short, [[-0.5, 0], [0, 0.8], [0.5, 0]])).toMatchObject({ tracks_crossed: 0, crossings: { left_to_right: 0, right_to_left: 0 } });
  expect(count(short, [[-0.5, 0.8], [0, 0], [0.5, 0.8]])).toMatchObject({ tracks_crossed: 1, crossings: { left_to_right: 1, right_to_left: 0 } });
  expect(count([[0, 0], [0.9, 0.3]], [[0.3, 0], [0.3, 0.1], [0.3, 0]])).toMatchObject({ tracks_crossed: 0 });
});

test("readTracks: a FIFO is refused without waiting, a raw newline in the name is quoted, sub-millisecond fractions are refused, years before 0100 are valid", () => {
  const r = root();
  expect(Bun.spawnSync(["mkfifo", join(r, "tracks/fifo.json")]).exitCode).toBe(0);
  expect(() => readTracks(r, "fifo", "cam")).toThrow('tracks "fifo" is not a regular file');
  expect(() => readTracks(r, "day\nsecond line", "cam")).toThrow('tracks "day\\nsecond line" must be a file name inside tracks/');
  writeFileSync(join(r, "tracks/t.json"), file([], { from: "2026-12-01T00:00:00.0009Z", to: "2026-12-01T00:00:00.0001Z" }));
  expect(() => readTracks(r, "t", "cam")).toThrow("ISO 8601");
  writeFileSync(join(r, "tracks/t.json"), file([], { from: "0099-12-01T00:00:00Z", to: "0099-12-02T00:00:00Z" }));
  expect(readTracks(r, "t", "cam").tracks.from).toBe("0099-12-01T00:00:00Z");
});

test("replay: exact on a 1e-6 grid, so edge and vertex contacts hit in either winding and direction, and one grid step past a line's end does not count", () => {
  const motion = (area: Array<[number, number]>, points: Array<[number, number]>) => (replay([{ name: "a", type: "motion", objects: ["vehicle"], area }], [car(points)]).scenarios[0] as { tracks_hit: number }).tracks_hit;
  const tri: Array<[number, number]> = [[0, 0], [0.1, 0.3], [0, 1]];
  expect([motion(tri, [[0.04, 0.12]]), motion([...tri].reverse(), [[0.04, 0.12]])]).toEqual([1, 1]);
  const corner: Array<[number, number]> = [[0.2, 0.4], [0.1, 0.6], [0.2, 0.6]];
  expect([motion(corner, [[0.1, 0.1], [0.3, 0.7]]), motion(corner, [[0.3, 0.7], [0.1, 0.1]])]).toEqual([1, 1]);
  const count = (line: Array<[number, number]>, points: Array<[number, number]>) => replay([{ name: "l", type: "crosslinecounting", objects: ["vehicle"], line }], [car(points)]).scenarios[0];
  const flat: Array<[number, number]> = [[-0.75, 0], [0.75, 0]];
  expect(count(flat, [[0.750001, 0.5], [0.750001, -0.5]])).toMatchObject({ tracks_crossed: 0 });
  expect(count(flat, [[0.75, 0.5], [0.75, -0.5]])).toMatchObject({ tracks_crossed: 1 });
  // Four-decimal Frigate samples (0.0001, 0.975) → (0.9, 0.075), crossing at the line's first endpoint.
  expect(count([[-0.0999, -0.05], [0.8001, 0.8501]], [[2 * 0.0001 - 1, 1 - 2 * 0.975], [2 * 0.9 - 1, 1 - 2 * 0.075]])).toMatchObject({ tracks_crossed: 1 });
  // Sample density: running along the line through the whole counting segment counts the same with or without a middle sample.
  const short: Array<[number, number]> = [[0, -0.25], [0, 0.25]];
  expect(count(short, [[-0.5, -0.75], [0, -0.75], [0, 0.75], [0.5, 0.75]])).toMatchObject({ crossings: { left_to_right: 1, right_to_left: 0 } });
  expect(count(short, [[-0.5, -0.75], [0, -0.75], [0, 0], [0, 0.75], [0.5, 0.75]])).toMatchObject({ crossings: { left_to_right: 1, right_to_left: 0 } });
});

test("replay line: a very long on-line stretch is handled in constant space and counts once", () => {
  const points: Array<[number, number]> = [[-0.5, 0], ...Array.from({ length: 1_000_000 }, (): [number, number] => [0, 0]), [0.5, 0]];
  expect(replay([{ name: "l", type: "crosslinecounting", objects: ["vehicle"], line: [[0, -0.25], [0, 0.25]] }], [car(points)]).scenarios[0]).toMatchObject({ tracks_crossed: 1 });
});
