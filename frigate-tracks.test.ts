import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frigateTracks } from "./frigate-tracks";
import { readTracks } from "./replay";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("frigate-tracks: maps labels and flips y into AOA coordinates, skips what it cannot place, never writes the database, and the output reads back", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-frigate-"));
  roots.push(root);
  const db = join(root, "frigate.db");
  const conn = new Database(db);
  conn.run("CREATE TABLE event (label TEXT, camera TEXT, start_time REAL, end_time REAL, data TEXT)");
  const add = (label: string, camera: string, start: number, end: number | null, path: unknown) => conn.run("INSERT INTO event VALUES (?, ?, ?, ?, ?)", [label, camera, start, end, JSON.stringify({ path_data: path })]);
  add("car", "street", 100, 105, [[[0.25, 0.9], 100], [[0.75, 0.1], 101]]);
  add("person", "street", 200, null, [[[0.5, 0.5], 200], [[0.5, 0.5], 270.1239]]);
  add("dog", "street", 300, 301, [[[0.5, 0.5], 300]]);
  add("car", "street", 400, 401, []);
  add("car", "yard", 500, 501, [[[0.5, 0.5], 500]]);
  add("car", "street", 600, 601, [[[null, false], 600]]);
  add("constructor", "street", 700, 701, [[[0.5, 0.5], 700]]);
  conn.run("INSERT INTO event VALUES ('dog', 'street', 800, 801, 'null')");
  add("car", "street", 900, 901, [[[0.5, 0.5], 1_700_000_000_000]]);
  add("car", "street", 950, 960, [[[0.75, 0.5], 960], [[0.25, 0.5], 950]]);
  conn.close();
  const before = readFileSync(db);
  const { file, skipped } = frigateTracks(db, "street", "cam", { pan: 1, tilt: 2, zoom: 3 });
  expect(file.items).toEqual([
    { objects: ["vehicle", "car"], points: [[-0.5, 1 - 1.8], [0.5, 0.8]] },
    { objects: ["human"], points: [[0, 0], [0, 0]] },
  ]);
  // The window runs to the last path sample (270.1239, widened to the whole second), past the open event's start (200).
  expect([file.from, file.to]).toEqual([new Date(100_000).toISOString(), new Date(271_000).toISOString()]);
  expect(skipped).toEqual({ 'label "dog"': 2, "no path": 1, "malformed path point": 2, 'label "constructor"': 1, "path times out of order": 1 });
  expect(readFileSync(db).equals(before)).toBeTrue();
  mkdirSync(join(root, "tracks"));
  writeFileSync(join(root, "tracks/street.json"), JSON.stringify(file));
  expect(readTracks(root, "street", "cam").tracks.items.length).toBe(2);
});

test("frigate-tracks CLI: refuses to overwrite an existing file, the source database included, and rejects a partial --view", async () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-frigate-"));
  roots.push(root);
  const db = join(root, "frigate.db");
  const conn = new Database(db);
  conn.run("CREATE TABLE event (label TEXT, camera TEXT, start_time REAL, end_time REAL, data TEXT)");
  conn.run("INSERT INTO event VALUES ('car', 'street', 1, 2, ?)", [JSON.stringify({ path_data: [[[0.5, 0.5], 1]] })]);
  conn.close();
  const before = readFileSync(db);
  const run = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "frigate-tracks.ts"), ...args], { stderr: "pipe" });
  const same = run(db, "street", "cam", db);
  expect([same.exitCode, same.stderr.toString().trim()]).toEqual([1, `${db} already exists; not overwritten`]);
  expect(readFileSync(db).equals(before)).toBeTrue();
  expect(run(db, "street", "cam", join(root, "v.json"), "--view", "10,,100").exitCode).toBe(2);
  expect(run(db, "street", "cam", join(root, "v.json"), "--view", `${"9".repeat(309)},0,1`).exitCode).toBe(2);
  expect(run(db, "street", "cam", join(root, "v.json"), "--view", "0,0,1", "--view", "90,0,1").exitCode).toBe(2);
  const ok = run(db, "street", "cam", join(root, "out.json"), "--view", "10,-5,100");
  expect(ok.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(root, "out.json"), "utf8")).view).toEqual({ pan: 10, tilt: -5, zoom: 100 });
});

test("frigate-tracks: the window never excludes a sample, and a time that would round past year 9999 is skipped, not exported", () => {
  const root = mkdtempSync(join(tmpdir(), "onvif-frigate-"));
  roots.push(root);
  const db = join(root, "frigate.db");
  const conn = new Database(db);
  conn.run("CREATE TABLE event (label TEXT, camera TEXT, start_time REAL, end_time REAL, data TEXT)");
  const low = 1700000000.000999927520751953125, high = 1700000000.0020000934600830078125;
  conn.run("INSERT INTO event VALUES ('car', 'street', ?, ?, ?)", [low, high, JSON.stringify({ path_data: [[[0.5, 0.5], low], [[0.5, 0.5], high]] })]);
  conn.run("INSERT INTO event VALUES ('car', 'street', 1, 2, ?)", [JSON.stringify({ path_data: [[[0.5, 0.5], 253402300799.9995]] })]);
  conn.close();
  const { file, skipped } = frigateTracks(db, "street", "cam", null);
  expect([file.from, file.to]).toEqual(["2023-11-14T22:13:20.000Z", "2023-11-14T22:13:21.000Z"]);
  expect(skipped).toEqual({ "malformed path point": 1 });
  mkdirSync(join(root, "tracks"));
  writeFileSync(join(root, "tracks/t.json"), JSON.stringify(file));
  expect(readTracks(root, "t", "cam").tracks.items.length).toBe(1);
});
