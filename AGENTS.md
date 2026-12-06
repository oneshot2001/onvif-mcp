# What onvif-mcp is for (decision criteria, 2026-12-02)

Read this when a task leaves a design choice open. It never overrides policy.json, server-instructions.ts, BACKLOG accept lines or any approval gate.

**For:** first, the integrator who commissions cameras and hands the system over; then the security director who approves agent access, and the investigator or analyst who later has to trust the receipts.

**Job:** every tool call that reaches a handler is gated by policy, fails closed, and leaves a signed receipt, policy denials included. Known gap: an action can land and then its receipt fail to write or sign (BACKLOG Receipt FR-B1); that is a bug to close, not a precedent.

**Never:** a VMS, a recorder or an analytics engine; a way around a denial; a claim the evidence doesn't carry.

**Ranked tradeoffs:**
1. Fail closed beats convenient. An approved write whose confirm form gets no valid answer is DENIED, even under headless `claude -p` (checked 2026-11-30); no bypass flag.
2. A narrower true claim beats a bigger one. The AAR verifier's "conformant" means wire integrity and binding, not that the body is true; ACL destinations sit outside the owner-only guarantee for new frame files.

**Who decides:** a build mechanic that keeps behaviour is the builder's call. Anything that changes what gets signed, refused or written to a handoff goes to the maintainer. Each ruling becomes a line here, in its own commit.

**Rulings:**
- 2026-12-03, commission replay: `commission_plan`/`commission_apply` may replay a spec's AOA scenarios over an integrator-supplied track file (`tracks/`) before approval. Counts go in the plan receipt and the approval binding, labelled a smoke test, not accuracy. Zero hits warn and never block. The server still never records tracks or runs analytics at runtime, and the handoff schema is unchanged.
- 2026-12-03, replay follow-ups: (1) a PTZ position unreadable at both the preview and the lock does not deny an approved apply (the plan and form warn; movement between the two cannot be seen); a position that changes in value or readability between them still denies. (2) A track file is at most 16 MiB, set from measured exports (see `MAX_TRACK_BYTES`). (3) Once the person has confirmed, a plan that cannot be rebuilt under the camera lock is a `deny` with nothing written, not a failed `allow`.
- 2026-12-05, commissioned presets: (1) a preset passes only when the camera's stored record for that exact name (`query=presetposcamdata`) matches the spec's pan, tilt and zoom; `commission_apply` and `commission_verify` both check it and neither recalls the preset. (2) On target means within 0.1° of pan and tilt and 2 zoom units. Provisional: measured on one AXIS Q6358-LE (AXIS OS 12.9.57); revisit with a second model. (3) A spec preset whose name is already stored: at the spec position it is left alone (no move, no save); at another position the approved apply is refused before the person is asked and before anything is written. The same refusal applies to a target outside the camera's `query=limits`. Before a save the server waits for the head (up to 8 position reads, 1 s apart, on target with pan, tilt and zoom idle) and does not save if it does not get there.
- 2026-12-05, preset names: a spec preset name must be 1 to 31 printable ASCII characters and must not contain `" < > ~ :`; a spec that breaks this is refused when it is loaded (plan, apply and verify). Reason: AXIS documents the 31-character limit and those five characters for `setserverpresetname`, and the camera answers preset names in ISO-8859-1 by default while this server decodes replies as UTF-8, so a non-ASCII name cannot be compared reliably. A site with such a name renames the preset in the spec; the server does not rename or remove what is already stored on the camera.
- 2026-12-06, camera replies in the preset path: a reply (`query=position`, `query=status`, `query=limits`, `query=presetposcamdata`) is used only when the whole reply matches the expected form: line framing, line pattern and bounded numbers. Anything else is unreadable, and unreadable refuses the apply, withholds the save, or fails the preset. A well-formed reply is trusted: the server does not defend against a camera that reports a false position or a false stored record in a well-formed reply. Reviews hold the code to this line.
