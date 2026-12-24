<div align="center">

# onvif-mcp

<img src="docs/banner.png" alt="onvif-mcp — a governed doorway between AI agents and video infrastructure" width="100%">

### The governed doorway between AI agents and video infrastructure.

Every tool call the server handles passes a **fail-closed policy gate** and emits a **hash-chained,
signed receipt — including denials**.<br>
The audit trail records what agents *tried*, not just what they did.

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6B665C.svg?labelColor=24221E" alt="License: MIT"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-6B665C.svg?logo=bun&labelColor=24221E" alt="Runtime: Bun"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/protocol-MCP-6B665C.svg?labelColor=24221E" alt="Protocol: MCP"></a>
  <a href="#transports"><img src="https://img.shields.io/badge/transports-VAPIX%20%7C%20ONVIF%20SOAP-6B665C.svg?labelColor=24221E" alt="Transports: VAPIX | ONVIF SOAP"></a>
  <a href="https://github.com/oneshot2001/aar"><img src="https://img.shields.io/badge/receipts-AAR%20v0.2%20vocabulary-FFD60A.svg?labelColor=24221E" alt="Receipts: AAR v0.2 vocabulary"></a>
  <a href="#status"><img src="https://img.shields.io/badge/status-experimental-6B665C.svg?labelColor=24221E" alt="Status: experimental"></a>
</p>

<a href="https://github.com/oneshot2001/aar">AAR specification</a> ·
<a href="docs/aar-alignment.md">Conformance plan</a> ·
<a href="docs/nist-si-rmf.md">NIST SI RMF map</a> ·
<a href="#quick-start">Quick start</a> ·
<a href="https://github.com/oneshot2001/onvif-mcp/issues">Report an issue</a>

</div>

---

Agents are getting wired into everything. Nobody has shipped agent access to
cameras and video systems that a security director could approve. This is that
attempt.

## Features

- **Config drift executor** — baseline, diff, and safe remediation tools are VAPIX-only for now
- **MCP tools** over stdio: `list_cameras`, `clock_check`, `get_snapshot`, `ptz_move`, `ptz_preset`, `get_receipts`, the config-drift trio (`config_baseline`, `config_drift`, `config_remediate`) and the commissioning trio (`commission_plan`, `commission_apply`, `commission_verify`)
- **Inline snapshots** — JPEG snapshots return MCP image content alongside the saved file path and SHA-256 hash
- **Fail-closed per-agent policy** — tool allowlist, camera allowlist, PTZ step
  bounds per agent identity; unknown agents get nothing
- **Signed receipts on every handled call** — hash-chained JSONL, ed25519-signed,
  produced frames content-hashed into the receipt; verification detects changes
  to signed receipt content at the affected sequence number. Verifiers also
  require each receipt line to equal `JSON.stringify(parsed)` and each handoff
  file to equal `JSON.stringify(parsed, null, 2) + "\n"` (parsed key order).
- **Dual transport** — AXIS VAPIX and ONVIF SOAP behind one tool contract,
  selected per camera
- **No secrets on disk** — camera credentials resolve from a local credential
  store at startup and are never written or logged

Commissioning-as-code turns a `specs/*.yaml` desired-state file into a read-only plan, an explicitly approved and postcondition-verified apply, or a later conformance check. Applies snapshot every changed parameter for rollback, verify PTZ presets against the position the camera has stored, and merge named AXIS Object Analytics scenarios without removing unmanaged scenarios. Approved AOA writes require `config.aoa: true`; after readback, apply observes filtered AOA topics with a Bun WebSocket using Basic authentication over TLS (accepting the camera's self-signed certificate, like `curl -k`) and records counts and warnings in the signed handoff. Apply/verify runs emit signed JSON handoffs in `handoff/`, while parameter access stays inside the existing config grant and hard denylist. Both tools accept optional free-text `notes` (up to 2000 characters) to record installer or agent observations in the signed handoff; omitted notes are stored as `null`. Both tools also accept optional `location` (up to 200 characters), stored verbatim in the signed handoff and included in the public JSON as installer-entered, unverified text. Scene observations capture a reference JPEG and, for PTZ cameras, a subsequent device-reported position. Scene failures do not affect camspec conformance. Captured JPEGs stay out of the public repository (`handoff/*.jpg`); the signature authenticates the recorded frame hash, not the `.jpg` sitting next to it. The renderer checks the sidecar bytes against that signed hash.

**Replay before approval (optional).** `commission_plan` and `commission_apply` take an optional `tracks` name: a track file `tracks/<name>.json` (`onvif-mcp-tracks/0.1`: camera id, recorded PTZ view or `null`, time window, and per track its AOA object names and bottom-center points in AOA coordinates). The server replays the spec's scenarios over it and reports, per scenario, matching tracks that entered a motion area or crossed a two-point line (both directions, as AOA defines `leftToRight`; a line with more points is listed as not replayed), using exact arithmetic on a 1e-6 grid. It also reports the spec's sha256 and, on a PTZ camera, the recorded and current view. The result goes into the plan receipt hash and the approval binding, and the form shows it, so a changed track file between preview and confirmation is denied, and so is a PTZ position that changes in value or in readability between the two. When the position cannot be read at either point the binding cannot show movement: the plan and form warn, and an approval with both reads unreadable goes ahead. A track file is at most 16 MiB. A scenario with no matching tracks, or no hits, gets a warning and never blocks. It is a smoke test over someone else's tracker output, not an accuracy measure: it ignores AOA filters and thresholds and inherits the source tracker's breaks. The server never records tracks. `mkdir -p tracks && bun frigate-tracks.ts <frigate.db> <frigate-camera> <camera-id> tracks/<name>.json [--view pan,tilt,zoom]` exports Frigate event paths, read-only (use a stopped Frigate or a backup), and never overwrites an existing file; it assumes Frigate's detect frame shows the same full image, rotation and crop as the camera.

## Quick start

```bash
bun install
```

Describe your cameras in `cameras.json`:

```json
{
  "lobby": { "base": "http://192.168.1.33", "user": "root", "credKey": "cam-lobby",
             "ptz": true, "protocol": "vapix" },
  "gate":  { "base": "http://192.168.1.32", "user": "root", "credKey": "cam-gate",
             "ptz": true, "protocol": "onvif", "profile": "profile_1_jpeg" }
}
```

Grant agents authority in `policy.json` (anything not granted is denied):

```json
{
  "agents": {
    "claude-main": {
      "tools": ["list_cameras", "get_snapshot", "ptz_move", "get_receipts"],
      "cameras": ["lobby", "gate"],
      "ptz": { "maxStep": 30 },
      "rate": { "actuationPerMin": 6 }
    }
  }
}
```

Camera ids must start with a letter and use only letters, digits, `.`, `_` or `-`, and no two may differ only in letter case; startup stops with a one-line diagnostic otherwise. (`list_cameras` prints `id=<id> | <device info>`, and gateway mode uses the id as a URL host.)

The `policy.json` file is checked once at startup, and a wrong-typed value in any agent's grant stops the server with one line naming the agent and the field. Required keys are checked too, so a `ptz` grant without `maxStep`, a `config` grant without `groups`, or `null` in place of a grant stops the server even when that grant is never used, and a gateway restarted with such a file stays down until the file is corrected. An agent granted `ptz_move`, `ptz_preset`, `config_remediate` or `commission_apply` must also name `rate.actuationPerMin`, or the server does not start (a missing actuation rate would otherwise mean no limit). A missing `snapshotPerMin` still means no snapshot limit.

Print what the two files grant each agent, for a person at a shell. The flags take a proposed policy before it is deployed:

```
bun --no-install grant-report.ts [--policy <file>] [--cameras <file>]                              every agent
bun --no-install grant-report.ts [--policy <file>] [--cameras <file>] <agent> <tool> [<camera>]    one question
```

- `granted`: the two files permit the operation with no prerequisite. Argument limits and budgets still apply.
- `conditional`: the two files permit it subject to a named prerequisite: a baseline on file (or none on file), or a confirmation form accepted through the client.
- `not_granted`: the two files rule the operation out for every argument the tool's schema accepts.

Every report ends with these two lines:

> Not evaluated: server startup and which identity is active; the deployed files; budget left in this minute (budgets are in-memory 60-second windows, one per server process, shared across cameras, reset on restart); credentials and gateway authorization; the actual arguments, baselines, specs and tracks; the confirmation; cancellation and concurrent changes; camera state and replies; transport, signing and storage. A grant does not guarantee dispatch, execution, verification or a receipt.
>
> The sha256 above equals policy_sha256 in a JSONL chain receipt signed by this server version after it started from the same bytes. That covers the policy file only.

Register with an MCP client (Claude Code shown):

```bash
claude mcp add cameras -- env AGENT_ID=claude-main bun /path/to/onvif-mcp/index.ts
```

Run one server process per root. The AAR producer state under `receipts/` is read-modify-write with no lock, so two processes on one root (two agents started on one checkout, for example) lose AAR bundles while `--verify-aar` still reports conformant, and two first starts at once can leave a mismatched receipt key pair, which the next start detects but nothing prevents.

On stdio the launcher chooses `AGENT_ID` and the server runs as the launcher's account, so the policy guards against an agent's mistakes, not against a caller that has a shell in that account: such a caller can use the account's files (`policy.json`, `cameras.json`, `specs/`, the receipt key) and its credential helper without going through the MCP policy. In gateway mode (`GATEWAY_LISTEN`) a bearer token binds the MCP client to the configured agent, and the server takes camera passwords from a vault and asks it for receipt signatures; the server process still receives the passwords the vault releases. Keeping those away from a caller depends on deployment permissions that restrict access to the server account, its files and the service sockets, which this repository does not set up.

Audit the receipt chain any time:

```bash
bun index.ts --verify
# chain OK — every hash linked + signature valid
```

## Tools

All tools persist receipts; some also save artifacts, replace baselines, or change camera state. MCP annotations are advisory; server policy still governs calls.

| Tool | Does | Policy checks |
|---|---|---|
| `list_cameras` | Live device info for cameras this agent may see | agent known, tool granted |
| `get_snapshot` | Capture a JPEG, return path + SHA-256 | + camera granted |
| `clock_check` | Read the camera clock offset against this host (host sync not checked) and device-reported NTP status. Axis documents `getDateTimeInfo` as Viewer and `getNTPInfo` as Administrator, so under a viewer account NTP shows unavailable (no elevated retry). | + camera granted |
| `ptz_move` | Relative pan/tilt/zoom in degrees. The reply and the receipt carry one camera-reported position sample from before the move and one from after its acknowledgement, taken at once, so the second can be of a head still moving; a sample that cannot be read is `unreadable` and never stops or repeats the move | + camera granted, camera is PTZ, step within `maxStep` |
| `ptz_preset` | Recall a named PTZ preset (VAPIX by name; ONVIF by the token the camera lists for that exact name); emits an AAR wire bundle | + camera granted, camera is PTZ, ptz grant. No step bound: a preset is a position a person stored, so `maxStep` does not apply |
| `commission_plan` | Diff parameters and named AOA scenarios; list applicable presets; optional `tracks` replay; no writes | + camera granted, config groups granted, all params allowed, AOA grant for scenario specs; a spec that checks nothing on the camera is refused (`DENIED:`) before any camera request |
| `commission_apply` | Dry-run unless `approve:true`; optional `tracks` replay shown on the form and bound to the approval; apply, read back, observe AOA events, roll back parameters on failure, emit signed handoff; optional `notes` (string, max 2000 characters) | + plan checks, config remediation grant for approved writes, `config.aoa` for scenarios, `ptz` grant when an approved spec has presets on a PTZ camera; a spec that checks nothing on the camera at preview is refused (`DENIED:`) before any camera request |
| `commission_verify` | Check parameter, stored preset position, and AOA scenario conformance; emit a signed handoff; optional `notes` (string, max 2000 characters) | + camera granted, config groups granted, all params allowed, AOA grant for scenarios; a spec that checks nothing on the camera is refused (`DENIED:`) before any camera request |
| `get_receipts` | Tail the signed receipt chain | agent known, tool granted |

**Approved writes ask the person.** An approved `config_remediate` or `commission_apply` does not trust the model's `approve: true` alone. The server signs a `preview:` receipt, then asks through MCP form elicitation, showing the exact change (for commissioning: every parameter, preset destination, AOA scenario, and the notes and location the handoff will record) and requiring the camera id to be typed. Only an accept naming that camera continues (`client-confirmed preview seq N` receipt); the server then re-reads the camera under a per-camera lock and writes only if it still matches the preview. A decline, a cancel, a wrong id, a closed session, or a client without form elicitation (scripts, `test-client.ts`, `cli.ts`) is `DENIED`; headless `claude -p` advertises the form but cancels it, so it is denied too (checked live 2026-11-30, Claude Code 2.1.332). The client relays the answer, so the receipt records a client confirmation, not proof that a person saw it: a client-side hook can answer the form. The lock covers one server process; two server processes on the same camera do not share it. A cancellation while the form is open is a denial; once the person has confirmed, the call runs to completion (see BACKLOG, cancel-after-confirm). For `commission_apply` with `approve: true`, the server checks the actuation budget once before confirmation, regardless of the number of presets. On a PTZ camera, it refuses any preset destination outside the camera's reported limits and lists each absolute destination on the confirmation form. `maxStep` bounds relative `ptz_move` calls, not these. The handoff frame draws on the separate snapshot budget.

Every call that reaches a tool handler — allowed or denied — appends a receipt. A call the MCP SDK rejects first (an unknown tool, or arguments that fail the tool's input schema) makes no policy decision and no camera request, and leaves no receipt. A denial looks like this:

```json
{ "seq": 19,
  "client_call": { "id": "toolu_01TzHJ22FCfCW2LGybXUimxs", "source": "claudecode/toolUseId, client-supplied, not verified" },
  "profile": "aar-0.2-draft-alignment",
  "principal": { "role": "agent", "type": "service", "id": "claude-main" },
  "enforcement_point": "onvif-mcp/0.1.0", "node_kind": "authorization",
  "action": { "tool": "ptz_move", "params": { "camera": "gate", "pan": 90 } },
  "decision": "deny", "detail": "step exceeds policy maxStep 30°",
  "prev": "8fb7…", "hash": "8322…", "sig": "jRld…" }
```

`client_call` is the client's own id for the call, read from `_meta["claudecode/toolUseId"]` on the request (Claude Code sends it). It is client-supplied, not verified and not unique: a client can reuse an id or copy another client's, so one id can appear on receipts of different calls. Use it as a key for matching a receipt to the harness's record of the same call, not as proof of who called; policy never reads it. It is `null` when the request carried no acceptable id.

## Shell use

`cli.ts` makes one tool call per run against a gateway actor (see Transports) and takes its exit status from the reply. It never starts a server of its own: the actor's one long-running process keeps the rate limiter and AAR state, and the bearer token fixes the agent.

```bash
export ONVIF_GATEWAY_URL=https://gateway.example:8443/mcp ONVIF_GATEWAY_TOKEN=<this agent's token> NODE_EXTRA_CA_CERTS=/path/to/gateway-ca.crt
bun cli.ts                                     # list the tools
bun cli.ts list_cameras && bun cli.ts clock_check --camera q6358
bun cli.ts config_drift '{"camera":"q6358"}'    # or a JSON object on stdin with -
```

What it prints is for reading, not evidence: where a reply repeats the exact token, `[token]` is printed in its place, inside JSON text and copied receipts too. Take receipts from the chain file.

Exit 0: the reply has no `isError`. Exit 1: it has `isError: true`, which every `DENIED:` reply does, as do tool failures such as an unreadable baseline. An unknown tool name or arguments that fail the tool's schema come back from the server as an `isError` reply, so they exit 1 too. Exit 2: bad usage or JSON, a missing setting, a refused token, no connection, or no reply in time (the call may still have run: check `get_receipts`). The CLI refuses to send the token over http off loopback, with `NODE_TLS_REJECT_UNAUTHORIZED` set to a nonempty value other than `1`, or with any of these set: a proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, either case), `BUN_CONFIG_VERBOSE_FETCH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_USE_SYSTEM_CA`, `BUN_OPTIONS`; it turns off Bun's per-request header logging, and does not follow redirects. `--name value` and `--name=value` both work; a value that parses as JSON is sent as JSON, anything else as text (`--name=--literal` for a value starting with two dashes; `--preset='"1"'` for a preset named with digits, which would otherwise go as the number 1 and fail the schema). Only text content is printed.

Exit 0 does not mean the camera did it: replies signed as allowed but not carried out (`move failed`, `capture failed`, `preset not sent: …`) carry no `isError` (AGENTS.md, 2026-12-08), so read the text before chaining a step that depends on a move. The CLI has no form elicitation, so an approved `config_remediate` or `commission_apply` is `DENIED`. A gateway actor holds one MCP session: each CLI run opens a new one, which replaces the session of any other client using the same agent's token (its next request gets a 404 and it must reconnect). A call it already had running still runs on the server and may finish, a confirmed write included, though its reply may not reach it; an open confirmation form fails closed. Check `get_receipts` before retrying anything.

## Agent skill

[`skills/onvif-mcp/SKILL.md`](skills/onvif-mcp/SKILL.md) tells the client
agent how to work with these gates: move or write a camera only when a person
asked for it, treat a denial as final, snapshot before and after a move,
dry-run the writes that support it, and report read-backs rather than
acknowledgments. For Claude Code, copy the `skills/onvif-mcp` folder into
`~/.claude/skills/`. In our live test the agent never opened the skill
unprompted (0 of 4 runs), so the server also
sends the core rules to every client when it connects (MCP `instructions`, in
`server-instructions.ts`). Commissioning detail (rollback limits, drift
order, handoff text) is in the skill only. Both are guidance for the client; asking the person
for that yes is the client's job, and the server does not record it. The
server still enforces policy, bounds and rate limits.

## Receipts and the AAR spec

Receipt semantics follow the [Agent Action Receipts (AAR)](https://github.com/oneshot2001/aar)
v0.2 vocabulary: principals, enforcement points, node kinds (`observation`,
`action_attempt`, `authorization`), and calibrated outcome-evidence levels
(`device_acknowledged`, `unknown`). `independently_sensed` needs an observer outside the commanded device, so this server never emits it.

New snapshot/preset bundles are AAR v0.2.3 wire (pinned aar `96fb57b`), with the attempt journaled before the camera send; the JSONL chain stays draft and bundles from before 2026-10-12 stay on the August pre-release wire. See [alignment and offline validation](docs/aar-alignment.md).

## Transports

Set `protocol` per camera: `"vapix"` (AXIS HTTP CGI) or `"onvif"` (SOAP
services). Verified live against AXIS hardware: on AXIS OS 12.9.57 the admin
user works for ONVIF over HTTP digest; older 12.x firmware requires a separate
ONVIF account provisioned in the web UI. ONVIF `RelativeMove` uses the generic
translation space — pan converts as degrees/360 (measured exact on hardware);
tilt/zoom mapping is linear-approximate.

ONVIF preset recall reads the camera's preset list (`GetPresets`) for the exact
name, sends `GotoPreset` with that preset's token, and reads `GetStatus` back.
The read-back position is in ONVIF generic units (−1 to 1), not degrees. A
name that is not listed, is listed more than once, or a list that cannot be
read sends no recall: the reply is `preset not sent: …`, signed as permitted and
not sent, not as a denial. Replies are read only in the form AXIS sends them
(`GetPresets` and `GetStatus` read from an AXIS Q6325-LE on AXIS OS 12.11.147;
the `GotoPreset` acknowledgement form is taken from the ONVIF PTZ WSDL and was
confirmed by one live recall on that camera on 2026-12-07). Each reply must
open with exactly the text that camera
sends (the XML declaration and the envelope with its namespace declarations).
On a model or firmware whose preset-list reply opens differently the result is
`preset not sent: preset list unreadable` and no recall goes out, until
`OPENING` in `onvif-ptz.ts` is replaced from a fresh capture. If only a later
reply opens differently, the recall has already gone out: its own reply reads
as not recognised, a status reply as `not settled: status unreadable`. On that
camera the preset set as the home position was
not in the `GetPresets` list, so it could not be recalled by name over ONVIF.

## Status

Experimental (v0.1.0). Verified live against three AXIS cameras (two PTZ, one
fixed dome) through real MCP client round-trips: physical PTZ motion with
before/after frame proof, all denial paths exercised and receipted, and
tamper-detection confirmed by mutating a receipt and watching `--verify` flag
the exact sequence. Not production software — see the roadmap.

## Roadmap

- ~~AAR v0.2 wire-conformant receipt producer~~ **SHIPPED 2026-08-15** — `receipts-aar/`
  emits deterministic-CBOR + COSE_Sign1 ES256 bundles for the pinned-ontology
  actions (`camera.stream.view`, `camera.ptz.preset`), offline-verified conformant
  by the spec's independent pyref verifier: `bun index.ts --verify-aar`.
  A conformant verdict proves wire integrity + binding, not receipt-body truth — scope, remaining narrative residue, and same-operator disclosures: `docs/aar-alignment.md`. Policy denials wire-emit too
  (decision deny, real refusal reason); receipt bodies carry real narrative (timestamps,
  agent identity, policy.json digest)
- Per-agent signing keys and signed policy objects (agent commissioning)
- Clip/recording export
- Non-AXIS ONVIF hardware validation
- Align to MCP spec 2026-07-28 once official SDK support lands — the stateless
  request/response core removes session plumbing and opens a serverless/edge
  deploy path for the gateway

## Trademark note

ONVIF® is a trademark of ONVIF, Inc. This project is not affiliated with,
endorsed by, or certified by ONVIF, Inc. The name is purely descriptive — this
server speaks the ONVIF protocol as published in the open specifications.
**No ONVIF conformance is claimed or implied.** No ONVIF logos are used and no
WSDL files are redistributed; the SOAP envelopes are hand-authored.

## License

[MIT](LICENSE) © 2026 Matthew Visher.

The [AAR specification](https://github.com/oneshot2001/aar) this project
aligns with is separately licensed: spec text CC BY 4.0, reference code
Apache-2.0.

Render a handoff for the customer: `bun render-handoff.ts handoff/<file>.json --pdf` (HTML + PDF next to the JSON; JSON stays the signed source of truth).

Preset saves go to `ptzconfig.cgi`. On two lab cameras (AXIS Q6358-LE and Q6325-LE, AXIS OS 12.9.57), `ptz.cgi?setserverpresetname=<new>` answered 204 and saved nothing, and the same argument on `ptzconfig.cgi` saved. Both answer 204. A preset stores where the head is when the save arrives (measured on the Q6358-LE, 2026-12-05), so after each move `commission_apply` waits for the head: it reads `query=position` up to 8 times, with a 1 s wait between reads, and sends the save only after a read that is on target with `query=status` reporting pan, tilt and zoom idle (focus may still be moving). On target means within 0.1° of pan and tilt and 2 zoom units of the spec; that tolerance is provisional, measured on one Q6358-LE. The wait is stricter on pan and tilt by 0.01° (so 0.09°), one step of the two-decimal position read, to allow for the rounding of that read. If none of the 8 reads is on target and idle, or a read fails, the save is not sent, the preset is reported as failed, and the remaining presets, in the order the confirmation form lists them, are not attempted. A parameter write, move or save request that throws ends the call with an error and no handoff. Verification, in `commission_apply` and `commission_verify`, then reads the stored record back from `query=presetposcamdata` and passes a preset only when the record under that exact name matches the spec within 0.1° and 2 zoom units; otherwise it reports `preset:<name>` as failed. Before the person is asked to confirm, and again under the camera lock after they confirm and before anything is written, an approved apply is refused when a spec preset's name is already stored on the camera at a different position or more than once, or when a target is outside the camera's `query=limits`. The limits check uses the limits read before the writes, so it does not see a limit that the same spec changes. A name already stored at the spec position is left as it is, with no move and no save. A preset name must be 1 to 31 printable ASCII characters without `" < > ~ :` (the documented limits of `setserverpresetname`, and ASCII so that a name read back from the camera cannot be mistaken for another); a spec with any other preset name is refused when it is loaded. The server reads four replies on this path (`query=position`, `query=status`, `query=limits`, `query=presetposcamdata`); the formats of the last three were captured from one camera, the Q6358-LE. A reply is used only when the whole reply matches the expected form (line ends, the pattern of every line, and at most five integer digits and six decimals in each number the server takes from it) and no line starts with `Error`. Any other reply counts as unreadable: the apply is refused (limits and stored presets, before anything is written), the save is not sent (position and status, during the wait), or every preset fails verification (stored presets). Every VAPIX PTZ request the server sends omits `camera=`, so it addresses the device's default video channel; a commission is not bound to a channel. Verification reads the stored record and does not recall the preset, so the physical recall is not tested. Another client can move the camera between the last read and the save; that is reported as a failed preset only when the stored record ends up outside the tolerance, and a competing move that returns on target is not detected. The wait costs time: for one preset, the request limits and waits in the settle loop add up to 167 s (8 position reads and 8 status reads at up to 10 s each, plus 7 one-second waits), and there is no wall-clock deadline. The camera lock is taken after the person confirms and held through the handoff; the first plan and the wait for confirmation are outside it.

VAPIX OpenAPI + llms.txt (the quirks this server learned the hard way): https://github.com/oneshot2001/vapix-openapi
