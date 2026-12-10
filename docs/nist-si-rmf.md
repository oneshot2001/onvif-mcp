# onvif-mcp against the NIST SI RMF 2.0 draft

NIST's draft update to the AI Risk Management Framework, published 2026-12-09 as the
*Super Intelligence Risk Management Framework 2.0* (NIST SP 2400-101, initial public
draft; NIST now says "SI" where it said "AI", per Executive Order 14434), gives one
example of how agentic systems can be secured (§3.3 Secure and Resilient, p. 19):

> "For example, to better manage risks, agentic SI systems may be designed with clear
> scope constraints, traceable logging, and comprehensive permission controls (e.g.,
> identity management, least-privilege design) to prevent unauthorized decision-making
> and enhance resistance to adversarial use."

The framework is voluntary and this text is a draft. The sentence names examples ("may"),
not requirements. This page shows where onvif-mcp does each one and where it stops,
including open defects tracked in [BACKLOG.md](../BACKLOG.md). Comments on the draft close
2027-02-08.

| NIST example | What onvif-mcp does | Where it stops |
|---|---|---|
| **Scope constraints** | Per-agent grant in `policy.json`: tool list, camera list, relative PTZ step bounds (`maxStep`, `maxZoomStep`), actuation and snapshot rate limits, config parameter groups plus a hard denylist. A tool not granted is denied, and an unknown agent is denied execution. Startup rejects malformed recognized fields, unknown agent-level keys, unknown cameras, and an actuating agent without an actuation rate. | One tool list and one camera list per agent: a grant cannot say "move A, only view B." A preset recall can go to any stored preset the grants allow. An actuation token counts admitted tool calls, so one approved commission can do several device operations. A missing `snapshotPerMin` means unlimited snapshots. Group checks govern write targets; some reads fetch a whole top-level group, and baselines and drift can store or show secret-bearing camera settings (BACKLOG L-RD1). Rate limits and the camera lock live in one server process. |
| **Traceable logging** | Policy denials and normal handler outcomes append a hash-chained, signed receipt (`bun index.ts --verify` checks the chain). Current receipts bind the startup policy digest and the invocation id; older ones can lack those fields. An acknowledged `ptz_move` records one camera-reported position sample before the move and one right after the acknowledgement. The `get_snapshot` and `ptz_preset` tools write a durable AAR attempt before the send; commissioning reference frames use a separate capture path. | The camera is commanded before its receipt is written: a signer or storage failure can leave an executed action with no receipt (BACKLOG FR-B1). A valid earlier prefix of the chain still passes `--verify` if it holds every head the retained handoffs reference (FR-B3). A call the MCP SDK rejects first leaves no receipt. The client's call id is optional, unverified and reusable. The position pair does not show arrival or distance travelled, and either sample can be `unreadable`. |
| **Outcome evidence** | Receipts carry an outcome-evidence level (`device_acknowledged`, `unknown`, or none for locally computed results). The current producer never emits `independently_sensed`. | `device_acknowledged` means the handler accepted a device reply, not that the physical outcome happened; on VAPIX an HTTP-success page that is not a real reply can pass (BACKLOG FR-B2). Receipts from before 2026-10-15 can carry `independently_sensed`: read it as `device_acknowledged` on a device read-back, and ignore it on a plan or handoff, which is computed locally. |
| **Permission controls: identity** | Each server process runs as one agent (`AGENT_ID`). In gateway mode every HTTP request must present the bearer token bound to that agent and pass its expiry check. Read-only tools use the camera's viewer account, PTZ tools the operator account, and `config_remediate` and `commission_apply` the base (admin) account throughout, previews included. Camera passwords come from a credential store or vault, are never written or logged, and reach curl through stdin. | On stdio the launcher picks `AGENT_ID`, so the policy guards against an agent's mistakes, not against a caller with a shell in the server's account. A camera without a viewer or operator account falls back to its base account. Outside gateway mode, unpinned AOA event observation sends the base credential in a Basic header over unverified TLS. Deployment permissions are outside this repo. |
| **Permission controls: least privilege** | Grants are per agent. The shipped `policy.json` gives `codex-main` and `agy-main` camera listing, clock reads, snapshots and their own receipts, and one agent write access. Replacing an existing baseline needs its own `config.rebaseline` grant. In the current gateway deployment the vault withholds the admin tier, so admin writes are denied even when `policy.json` grants them. | Grants are as narrow as whoever writes `policy.json` makes them. A saved baseline is shape-checked but not authenticated against its receipt before reuse (BACKLOG FR-D4). |
| **Human authority over writes** (not in the NIST sentence) | Before an approved `config_remediate` or `commission_apply` writes, it asks the person through an MCP form showing the change and requiring the camera id to be typed. Under a per-camera lock the server re-reads the camera and writes only if it still matches the preview. No form, a decline or a wrong id is `DENIED`. | The receipt records a client confirmation, not proof a person saw it: a client-side hook can answer the form. The re-read is a point-in-time check; ordinary PTZ calls and other camera clients don't take the lock. The form omits an AOA crossline's counting direction. `ptz_move` and `ptz_preset` are bounded and rate-limited, not confirmed. |
| **Revocation** (not in the NIST sentence) | Gateway tokens expire: the gateway rejects new requests at or after expiry, an initialized session closes and the actor exits when the expiry timer runs, and a restart refuses an expired token file. | An already-admitted command can still be sent after expiry. No revocation list or live token reload: to invalidate a token early, stop the actor and remove or rotate it. Rotating a token leaves the agent's grants intact; to withdraw a tool or camera, change `policy.json` (read once at startup) and restart. A cancel seen at form acceptance or right after the lock is taken denies the write; after that last check a cancel does not stop it (BACKLOG cancel-after-confirm). |
| **Failure behavior** (not in the NIST sentence) | A policy refusal returns `DENIED:` and ends that request. The instructions sent to every client say to tell the person and stop, with two exceptions: resend with a suggested camera id only if it names the intended camera, and after a rate limit above 0/min, wait and ask the person before retrying. On a handled verification failure, commissioning tries to restore acknowledged parameter changes and eligible AOA changes. | Rollback is best-effort: a lost reply, an exception or a failed restore can leave changes in place, and preset moves and saves stay (BACKLOG rollback rework). Some allowed-but-failed calls exit 0 (`move failed`, `preset not sent: …`), and a lost reply leaves the outcome unknown. Read back the camera before relying on recovery. |

## What the draft leaves open

The draft covers more than §3.3. §3.2 addresses physical harm, impacts that are difficult
or impossible to reverse, and rapid intervention; MANAGE 2.4 covers disengaging or
deactivating systems; MEASURE covers independent assessment and production monitoring.
What the §3.3 example leaves to the implementer, and where onvif-mcp had to make its own
rules, are candidate public comments:

- **Who approves a particular device command**, as distinct from who may use a tool.
- **What a read discloses or a move makes unrecoverable**: a snapshot can store a frame, and a
  move changes what the camera records.
- **When a live credential or an in-flight write can be stopped.**
- **How a log separates device acknowledgement from independent observation** of the outcome.

Source: NIST SP 2400-101 ipd, https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.2400-101.ipd.pdf
