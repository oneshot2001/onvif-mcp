# Build packet: `commission` — commissioning-as-code with signed handoff (Phase 1)

Claude plans → Codex builds → Claude reviews + live-verifies on the 3 lab cams. This packet is the plan.
Decision record: vault `08-Agent-Output/2026-08-29-vapix-agent-roundtable/00-roundtable.md`.

## Goal
Add commissioning to onvif-mcp: a **desired-state spec** (`camspec.yaml`) is planned, applied,
verified, and rolled back on failure, and every run emits a **signed handoff artifact**
(`handoff/<camera>-<ts>.json`) proving the camera matches spec and the agent stayed in policy.
Phase 1 = VAPIX `param.cgi` parameters + PTZ presets only. AOA scenarios, MQTT/Scene-Metadata
observation, and the PDF render are Phase 2 (PDF is Claude's, not yours).

Style: match index.ts exactly — terse, no speculative abstraction, minimum lines. New module
`commission.ts` imported by index.ts; do not restructure existing code. Reuse the existing
`vapix()` fetch, `receipt()`, policy lookup, and `config_*` param parsing (extract a shared
helper only if it removes duplication).

## Design (settled — do not re-litigate)

### camspec.yaml
```yaml
spec: camspec/0.1
name: loading-dock-east
applies_to: { models: ["AXIS Q6358-LE", "AXIS Q6325-LE"] }   # optional; device info must match if present
params:                       # Full.Param.Name → value; groups must be in agent policy config.groups
  Time.NTP.Enabled: "yes"
  Time.NTP.Server: "192.168.1.1"
  ImageSource.I0.Sensor.WDR: "on"
presets:                      # PTZ only; name → {pan,tilt,zoom} absolute; skipped on non-PTZ; name = 1 to 31 printable ASCII characters without " < > ~ : (else the spec is refused at load)
  Gate: { pan: 12.5, tilt: -8.0, zoom: 1200 }
```
Parse with `Bun.YAML` (Bun ≥1.2.x ships it). Unknown top-level keys → error exit, not ignored. A setting repeated within one
mapping → error naming the setting and its line. `Bun.YAML` keeps the last value silently, so the `yaml` package reads the text a
second time for this check only (maintainer rulings 2026-12-21 and 2026-12-24); its values are not used, and text it cannot read is refused.
Not covered: a setting that a `<<` merge brings in and the mapping also sets itself; the mapping's own value is used.

### Policy
Reuse the existing `config` block; **no new policy keys**. `commission_apply` requires
`config.remediate: true`; `commission_plan`/`commission_verify` require only `config.groups`.
Every param in the spec must fall inside `config.groups` AND outside the server-side
denylist from the drift executor (`Network`, `System.BoxRebootAction`, `RemoteService`, names
containing `Password`/`User`/`Root`) — a spec touching those is **denied whole**, receipted,
before any write.

### Tools
**commission_plan** `{ camera, spec }` — spec = path relative to ROOT/specs/. Read live params
for spec groups, return diff `{ param, current, desired }[]` + preset list; no writes.
Receipt observation, `result_sha256` = hash of plan JSON.

**commission_apply** `{ camera, spec, approve: boolean }` — `approve:false` = plan only (same
output as commission_plan). `approve:true`: snapshot pre-state (the plan's `current` values are
the rollback set), write each param via `param.cgi?action=update`, then, for each preset not already stored at the spec position, in the order the confirm form lists them: `com/ptz.cgi?pan=..&tilt=..&zoom=..` absolute move, `com/ptz.cgi?query=position` up to 8 times with a 1 s wait between reads until a read is within 0.09° of pan and tilt (the 0.1° tolerance less one 0.01° step of the two-decimal read) and 2 zoom units of the spec, `com/ptz.cgi?query=status` after each on-target read until pan, tilt and zoom are not in `moving=`, then
`com/ptzconfig.cgi?setserverpresetname=<name>`. If the head does not settle, or a position or status reply is unreadable, the save is not sent. That preset, or one whose move or save request returns without an acknowledgement, is reported as failed, and the remaining presets are not attempted; a parameter write, move or save request that throws ends the call with an error and no handoff. A reply in the preset path is used only when the whole reply matches the expected form (line ends, the pattern of every line, and at most five integer digits and six decimals in each number the server takes from it) and no line starts with `Error`; any other reply, or a failed request, is unreadable. No VAPIX PTZ request carries `camera=`, so all of them address the device's default video channel. Before the confirm form, and again under the camera lock after it and before any write, an approved apply reads `com/ptz.cgi?query=limits` and `com/ptz.cgi?query=presetposcamdata` and is refused when either reply is unreadable (the same rule; limits: all six pan, tilt and zoom bounds present; stored presets: the `Preset Positions for camera N` header then only `presetposno<slot>=<name>:pan=..:tilt=..:zoom=..` records, slots from 1 and none twice, no `:` in a name), a target is outside the limits read at that point (a limit the same spec changes is not seen), or a preset name is already stored at a different position; a name already stored at the spec position is not moved or saved again. Then
**verify** (re-read; every parameter value must equal desired, and for each preset the one `query=presetposcamdata` record with that exact name must match the spec's pan, tilt and zoom within 0.1° and 2 zoom units; an unreadable reply fails every preset; the preset is not recalled). On ANY verify mismatch: restore parameters written in this run to their pre-state and restore the prior AOA configuration if this run deployed a scenario, then report
`{ passed:false, failed:[...], rolled_back, rollback_verified }`. `rollback.performed` (`rolled_back`) is true only when a rollback write was issued to the camera (a parameter restore or the AOA restore), whether or not the device accepted it. Presets are not rolled back. `rollback.verified` (`rollback_verified`) is `null` when the run applied no parameter and no scenario; otherwise it is true only when every restore was issued and acknowledged and the parameters read back at their pre-state.
Handoffs signed before this change use the older meaning: `performed: true` on every failed verify, even when nothing was written back.
Older handoffs can also hold `verified: true` when nothing was restored. The version remains `camspec-handoff/0.1` and does not identify which meaning a record was signed under. Readers must not turn `null` into `false`. The AOA restore counts as verified on the device's acknowledgement alone; its configuration is not read back after the restore. A parameter restore or closing parameter re-read that throws still ends the call as an error with no handoff. Receipt `action_attempt`,
`outcome_evidence: "device_acknowledged"` for writes, plus one final receipt whose
`result_sha256` = hash of the handoff JSON.

**commission_verify** `{ camera, spec }` — read-only conformance check; same output shape as
the verify step; emits a handoff artifact too (so a re-verify weeks later is a first-class
receipt).

### Handoff artifact `handoff/<camera>-<ISO ts>.json`
```json
{ "artifact": "camspec-handoff/0.1", "spec": {name, sha256}, "camera": {id, model, firmware, serial},
  "agent": "<AGENT_ID>", "policy_sha256": "...", "run": {started, finished},
  "plan": [...], "applied": [...], "verify": {passed, failed:[{param, desired, observed}]},
  "rollback": {performed, verified} | null,
  "receipts": {first_seq, last_seq, chain_head_hash},
  "sig": "<ed25519 over sha256 of everything above, same key as the chain>" }
```
Commit `handoff/` (like `baselines/`). `bun index.ts --verify` must also verify handoff signatures.

### Fixtures
`specs/lab-baseline.yaml` — Time.NTP + one Image param; `specs/lab-ptz.yaml` — one preset
`Home` on q6358. Values must be safe to apply repeatedly (idempotent) on the lab cams.

## Acceptance (Claude runs these live; you run them too if creds resolve)
1. `commission_plan lab-baseline` on each of q6358/q6325 (and p3285 until it left `cameras.json` on 2026-12-15) returns a diff with no writes and a receipt.
2. `commission_apply approve:true` → `passed:true`, handoff JSON written and signed; second run → empty plan, `passed:true`.
3. Mutate one param out-of-band (`config_remediate` in reverse is fine) → `commission_verify` → `passed:false` with the exact param.
4. Force a verify failure (test hook: env `COMMISSION_FAIL_PARAM=<name>` makes verify treat that param as mismatched) → rollback performed, re-verify OK, `rolled_back:true`, artifact still signed.
5. Spec touching `Network.*` → denied whole, deny receipt, no writes.
6. `bun index.ts --verify` OK incl. handoff signatures. README: one paragraph + tools table rows.

## Honesty Ledger (fill in your report)
built / verified-live / verified-unit-only / not-done / verification_gap (missing cam, cred, env).
