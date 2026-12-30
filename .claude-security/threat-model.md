Claude wrote or updated this file from the sources that it names. Where it says that a thing is absent, closed or not set, it speaks of those sources alone.

# onvif-mcp threat model (for Claude Security scans)

Written 2026-11-30 by the owner's Claude Code session for a local scan. Describes the
deployment as it is today; not a statement that any risk is accepted.

Refreshed 2026-12-20 at HEAD `201e210`, starting from the copy written for `1d8a605`
(the owner's notes from the 2026-11-30 scan).
Line references without a folder are to this repository at `201e210`.

## What it is
An MCP server that sits between AI agents and IP cameras (AXIS, VAPIX and ONVIF SOAP).
Every tool call is meant to pass a fail-closed per-agent policy gate (`policy.json`: tool
allowlist, camera allowlist, PTZ step bounds, config groups) and write a hash-chained,
ed25519-signed receipt, denials included. That is the intended invariant; known exceptions are
listed under "Out-of-band access" below, and the list is not exhaustive. Writes (`config_remediate`, `commission_apply`) need `approve: true`
and, since 1d8a605, an MCP elicitation where the person types the camera id.

It registers twelve tools: `list_cameras`, `clock_check`, `get_snapshot`, `ptz_preset`,
`ptz_move`, `config_baseline`, `config_drift`, `config_remediate`, `get_receipts`
(index.ts:555-835) and `commission_plan`, `commission_apply`, `commission_verify`
(commission.ts:779, :792, :934). A call the MCP SDK rejects before a handler runs (an unknown
tool, or arguments that fail the schema) leaves no receipt (README.md:145). `ptz_move` sends the
move before its receipt is written (index.ts:679-682), filed as Receipt FR-B1 (BACKLOG.md:42).
The policy gate, the rate limiter, the camera lock and the receipt writer all run inside one
server process (index.ts:160, :292-317; camera-lock.ts:1-3).

## Deployments
1. **stdio** — one local agent (Claude Code, Codex) on the operator's machine. AGENT_ID is set by
   whoever starts the process.
   Camera passwords come from running `$HOME/.claude/bin/cred get <credKey>` once per credKey
   at startup (index.ts:195-199) and reach curl on stdin, not argv (curl-args.ts:59). The
   receipt signing key is `.keys/receipt.key` under ROOT: generated with mode 0600 when
   both it and `receipt.pub` are missing, refused at startup when only the private key is
   missing (index.ts:234-237), and refused when it has group or other bits (index.ts:229-248; key-perms.ts:1-5).
   AAR signing keys live under `$HOME/.aar-onvif-mcp/<agent>` (receipts-aar/producer.ts:134).
2. **Gateway** (`gateway-listen.ts`) — Streamable HTTP on a LAN host, one agent identity per
   process, bearer token compared by SHA-256 against a token file, 7-day expiry, set by `gatewayctl token issue`
   (default `--ttl 7d`) in the separate gateway repo; this server only reads the token file's `expires`. Camera
   credentials for gateway mode come from a vault service (`vault-client.ts`) that withholds
   the admin tier for write tools.
   In the code the expiry is the token file's `expires` timestamp (gateway-listen.ts:14-22, :35, :55). Without TLS the listener accepts
   only a loopback bind; off loopback it needs GATEWAY_TLS_CERT and GATEWAY_TLS_KEY
   (gateway-listen.ts:41-44). One MCP session per process, and a new initialize replaces the
   last (gateway-listen.ts:63-67, :100-118; README.md:173). The vault releases passwords to the
   actor process, which keeps them in memory (index.ts:200-209; README.md:118). Camera HTTP
   requests go to the witness's unix socket, with base `http://<id>` and no pin
   (index.ts:111-124; curl-args.ts:35-41); AOA event observation is not opened
   (index.ts:366). An admitted call can send further camera requests after its token expires
   (docs/nist-si-rmf.md:26). Shell clients in the repository, `cli.ts` and `gate-probe.ts`,
   refuse plain http off loopback, TLS checks turned off, and proxy variables
   (at `c533fe6`, cli.ts:28-41; at `75edadb`, gate-probe.ts:12-29). Neither follows a redirect: both pass
   `redirect: "error"` to `fetch`. Neither sends a request when its token is unset or empty.
   `cli.ts` replaces the exact token with `[token]` in the listed tool names
   and descriptions and in the tool text it prints, inside JSON text and copied receipts too.
   `gate-probe.ts` replaces the exact token with `[token]`, and the exact gateway URL, as typed and as
   `new URL()` writes it, with `[gateway]`, in the listed tool names and the tool text it prints and in the
   error of a failed connect, tool list or call; where the two overlap, the whole stretch prints as
   `[gateway]`. `cli.ts` replaces both in the same way in a connect error and in a list or call error other
   than a timeout, for which it prints fixed text (`gateway-scrub.ts` is the shared replacement). In the
   tool names, the first line of each description and the tool text it prints, it replaces non-overlapping
   exact token matches, from left to right, and no gateway URL: one there changes only where a replaced match
   overlaps it. A token sent back in part, split or encoded is not caught by either, nor, where the
   URL is replaced, a URL sent back in part or in another form. In the tool text of
   `gate-probe.ts` each run of white space becomes one space
   before the match, so a typed URL that this changes can be missed there. What the SDK's schema library
   (ajv) logs about a listed tool's `outputSchema`, an unknown `format` for example, goes to stderr through
   the same replacement in both clients. In a schema path the library encodes a property name (`http://` as
   `http%3A~1~1`), which can prevent an exact match: only exact occurrences left in the message are replaced,
   so a gateway URL used as a property name prints in that form. For each rejection Bun delivers to the
   `unhandledRejection` handler of `gate-probe.ts`, an `$async` schema that a result does not match for
   example, it prints one fixed line without the reason and sets the exit to 1. Not covered: a rejection still
   pending when a failed connect or tool list ends the run, and an awaited `close()` that rejects, which
   prints Bun's own dump, unfiltered. What the schema library logs goes whole through the replacement,
   character by character, with no size limit, so a large message costs memory and time.
   `cli.ts` does not check a call result against the tool's advertised `outputSchema`.

## Who can reach it
Local stdio agents, gateway token holders and anything on the camera LAN can reach it. Any local
process that can read the camera credentials can reach a camera directly, skip the server, and
leave no receipt (see "Out-of-band access" below). Other executable entry points in the
repository: `test-client.ts` launches the real stdio server under a caller-chosen identity and
still goes through the MCP handlers; `grant-report.ts` reads proposed policy and inventory files
on its own and contacts no camera; `fleet-report.ts` is a local offline CLI outside MCP policy
that reads a caller-selected inventory (`--cameras`), receipt chain (`--chain`) and public
verification key (`--key`), tries to read the kept snapshots that eligible receipts
name, and prints a clock, drift and snapshot report. It contacts no camera, looks up
no credential, signs nothing and writes no receipt. `--agent` only filters which principal's
receipts are reported; it grants nothing.
- **Agents (untrusted for intent).** An agent may be prompt-injected or simply wrong. The policy
  gate, not the agent, is the security boundary. Assume the agent can send any JSON the tool
  schemas accept, in any order, concurrently, and can retry.
- **Camera responses (untrusted data).** Camera HTTP/SOAP bodies, parameter names, AOA scenario
  names, event WebSocket messages and JPEG content come from devices on the LAN and can be
  spoofed by anything on that network. They must not become instructions, policy bypasses,
  header/argument injection (curl is invoked as a subprocess with a config on stdin), or
  forged receipt content.
- **LAN peers.** Anyone on the LAN can observe or impersonate the HTTP cameras. At `201e210`
  `cameras.json` lists two cameras, q6358 (VAPIX) and q6325 (ONVIF), both at `http://` LAN
  addresses with no pin (cameras.json:2-3); the HTTPS pinned camera of the earlier copy is not
  in it. Direct curl uses `--digest`; `--anyauth` only through the witness for a camera
  enrolled `auth: "any"` (curl-args.ts:28-32). In stdio, AOA event observation sends the
  base credential as Basic auth over TLS whose certificate is not checked, to any camera without
  a pin (event-websocket.ts:14-22; docs/aar-alignment.md:39).
- **Gateway clients.** Anyone who can reach the gateway port without a valid token must get
  nothing. A valid token holder gets exactly that one agent's policy.
- **Credential holders outside the server.** Any local process, person or device that holds a
  camera password can talk to the camera without the server: see the next section.

## Out-of-band access: a camera reached without the server
Any local process that can read the camera credentials can reach a camera directly, skip the
server, and leave no receipt. The cred store and gateway vault, trusted to hold secrets, are
also the way around the server.

What the repository shows:
- Receipts are written by the server's own handlers (`receipt()`, index.ts:292-313, passed to
  commissioning at index.ts:552). The gate, the rate limiter and the camera lock are checks
  inside that process (index.ts:160, :315-317; camera-lock.ts:1-3). A camera request that does
  not go through a server process meets none of them and appears in neither
  `receipts/chain.jsonl` nor `receipts/aar/`.
- **Camera traffic through the server that still leaves no completed receipt:** `ptz_move`
  moves before its receipt (FR-B1, above); in gateway mode a vault signing refusal throws inside
  the chain lock after the action may already have run, and no receipt line is written
  (vault-client.ts:13-15); if the invocation record cannot be written the tool body never runs
  and leaves no receipt (index.ts:128-131); an ONVIF preset-list read that throws before the recall
  is sent exits with no chain receipt (index.ts:634; AGENTS.md:25; BACKLOG.md:38). Gateway
  invocation records, witness traffic, AAR attempts and completed chain receipts are distinct
  evidence: the invocation record is written before the handler runs (invocation.ts:63-66), and
  an ordinary camera-tool `allow` receipt needs matching witness traffic (vault-client.ts:9-12),
  but a record or witness line does not by itself show that a receipt was completed.
- **stdio:** the server reads every password with the account's own credential helper
  (index.ts:195-199). README.md:118 says a caller with a shell in that account "can use the
  account's files (`policy.json`, `cameras.json`, `specs/`, the receipt key) and its credential
  helper without going through the MCP policy", and docs/nist-si-rmf.md:23 says the policy
  guards against an agent's mistakes, "not against a caller with a shell in the server's
  account". The same account holds `.keys/receipt.key` (index.ts:229-243) and the AAR keys
  (receipts-aar/producer.ts:134), so that caller can also sign receipts. Owner-only file modes
  keep out other OS users, not other processes in the same account: any agent session started
  under the server's account can read the signing keys and run the credential helper. The
  account, not the file modes, is where the server's protection stops.
- **Agent shells:** the server's instructions and the agent skill tell the agent not to use a
  shell, curl or the credential store after a denial (server-instructions.ts:9;
  skills/onvif-mcp/SKILL.md:16-22). README.md:186-188 calls both "guidance for the client";
  no code in this repository enforces them.
- **Gateway:** the actor process holds the passwords the vault releases (index.ts:200-209), and
  README.md:118 says keeping them from a caller "depends on deployment permissions that
  restrict access to the server account, its files and the service sockets, which this
  repository does not set up". The vault signs an `allow` receipt for a camera tool only if
  the witness log holds traffic for its invocation id (contract as described in
  vault-client.ts:6-15). Deny receipts, `list_cameras` and `get_receipts` receipts and `aar_emit`
  notes are signed as claims with no traffic check (vault-client.ts:7-8), although
  `list_cameras` tries to read device info from every visible camera (index.ts:561); with a
  withheld credential tier it returns before curl runs (index.ts:332, :439, :455-461), so its
  allow receipt does not show camera contact. For `get_snapshot` the receipt's `result_sha256`
  must also equal a witnessed response body hash (vault-client.ts:9-11). Invocation correlation alone does
  not prove dispatch (docs/aar-alignment.md:14-16), and the recorded `client_call` id is
  client-supplied and unverified (invocation.ts:17-20, :31-34). Whether the actor's host or uid can reach a camera address without
  the witness: not found in index.ts, curl-args.ts, vault-client.ts or README.md. The witness
  and vault code: not found in the files read; docs/aar-alignment.md:29 points to
  `../aar/demo/witness`, outside this repository.
- **Which account:** `accountFor` picks a configured viewer or operator account per tool and
  falls back to the camera's base account (account-for.ts:4-27); the gateway vault withholds the
  admin tier. In the shipped `cameras.json` neither camera has `accounts` tiers and both use
  `user: "root"` (cameras.json:2-3), so with that inventory every stdio tool uses the base
  account, and a password leaked from a stdio server is the camera's `root` password.
- **Other camera clients:** the camera lock covers one server process; other camera clients and
  separate server processes do not take it (camera-lock.ts:1-3; README.md:143;
  docs/nist-si-rmf.md:25). Another client can move a camera between commissioning's last read
  and its preset save (README.md:269).
- **Credential leaks that create new holders:** the stdio AOA event path above hands the base
  password to whoever answers the connection (docs/aar-alignment.md:39). Baselines and drift
  can store or show secret-bearing camera settings (docs/nist-si-rmf.md:20; BACKLOG L-RD1).

## What matters most
The owner says, in this order: (1) camera state: no move or config change outside the agent's
policy grant, and no approved write the person did not confirm for that camera; (2) camera
credentials: never reach the agent, a receipt, a handoff, a log or disk; (3) the receipt chain
and signing keys: no receipt claims an acknowledgment or verification the camera did not give,
a tampered, cut or rolled-back chain is detected, and denials are receipted too. The owner says
a stolen signing key or credential means receipts can be forged or bypassed, so 2 and 3 fail
together.
1. An agent never moves or reconfigures a camera outside its policy grant, and never performs an
   approved write the person did not confirm for that camera.
2. Camera credentials never reach the agent, a receipt, a handoff, a log or disk.
3. Receipts and handoffs are honest: no `device_acknowledged`, `passed: true` or `verified`
   that the device did not earn; a tampered, truncated or rolled-back chain is detected.
4. Denials are receipted; a denial path never leaks credentials, and never reveals which cameras
   exist beyond what the policy grants, except that denial AAR bundles deliberately tell a
   configured camera from an unknown one (index.ts:531-534; docs/aar-alignment.md; retained by
   AGENTS.md:24).

## Trust boundaries the scan can rely on
- The owner controls `cameras.json`, `policy.json`, the credential store (`~/.claude/bin/cred`)
  and the gateway's token and vault files. They are trusted configuration, but malformed
  values should fail closed rather than widen access. The owner says the same of specs and
  baselines. The owner says the cred store and vault are trusted to hold secrets, and that
  anything that can read them can reach a camera with no receipt.
- The owner says the elicitation answer is trusted only because the MCP client relays the
  person's typed reply; a client the agent controls, or one that answers by itself, would break
  that, and a client that cannot ask the person counts as a denial. The code denies when the
  client advertises no form elicitation, on any action but accept, and on a camera id other
  than the one asked (confirm.ts:12-27). README.md:143 says a client-side hook can answer the
  form, and that headless `claude -p` cancels it.
- `receipts/` (with `receipts/aar/`) and `handoff/` hold committed signed logs from live lab
  runs: evidence, not code. The running server also reads and updates state there (AAR recovery
  journal and producer state, receipts-aar/journal.ts, receipts-aar/producer.ts), so those files
  are mutable inputs, not only logs. Tests are meant to run without live cameras; some fixtures
  are captured lab-camera replies and some tests use a loopback server.
- File inputs a scan should treat as untrusted or camera-derived: integrator-supplied tracks that
  feed commissioning's approval and receipt binding (replay.ts, commission.ts); Frigate database
  exports turned into those tracks (frigate-tracks.ts); baselines, which hold camera-reported
  values later used as remediation targets (index.ts:699-702, :777-783, :813;
  docs/nist-si-rmf.md:24); offline bundle
  verification, which trusts the metadata, trust policy and prior state it is given; and
  handoff rendering with its frame sidecars (render-handoff.ts).
  The offline fleet report (fleet-report.ts) trusts the inventory, chain and public key it is
  given: its "verified" means the chain verifies under the supplied key, which proves nothing
  about whose key it is, and a substituted key with a re-signed chain verifies. Completeness is
  checked only through the supplied `--expect-head` checkpoint, whose authenticity the caller must
  establish independently; receipts after it can be removed undetected. Without a checkpoint the
  report says "completeness not checked" and accepts any internally valid prefix, including an
  empty chain. The supplied inventory decides which cameras appear, and rows join on camera id
  alone, so a replacement camera under the same id inherits earlier results even when the camera
  entry digest differs.
  Kept snapshots are camera-derived bytes at a path a receipt names. For each `get_snapshot` receipt it
  counts (this agent, in the window, an expected camera; earlier receipts included) that is an allow
  with detail `saved <path>` and evidence `device_acknowledged` or `independently_sensed`, the report
  opens the signed path if it is well-formed text and its dirname equals `dirname(resolve(chain))`.
  That comparison is of text, not real paths, so a linked folder in the shared text is followed. The
  open refuses a symlink at the file name itself; a hard link there reads like any other file. Only a
  regular file of at most 7 MiB is accepted, and one byte past its size is requested to notice growth.
  The bytes are only hashed and checked for the JPEG start and end markers. A pass means the bytes read
  at report time match the signed SHA-256 and carry both markers. It does not show that the file stayed
  the same before or after, or what the picture shows. Removing or changing a kept file turns a pass
  into "could not read", so the row depends on files the chain does not protect.
  `receipts-aar/` is TypeScript source, the AAR producer that index.ts imports
  (index.ts:13-15), not a log (2026-11-30 scan report).
- `policy.json` holds seven agent entries: `claude-main` (all twelve tools on q6358 and q6325,
  `config.remediate` and `config.aoa` true), `untrusted-demo`, `codex-main`, `agy-main`,
  `fk-harness`, `fk-plain`, `fk-script` (policy.json:3-152). AGENTS.md:31 rules that the three
  `fk-*` entries come out unless another pilot is planned.

## Known and already-filed issues (still report them if you confirm them; just say so)
`BACKLOG.md` holds earlier review findings (Ready + Refill queue), including: camera commanded
before its receipt is written; non-answers recorded as `device_acknowledged`; a rolled-back or
cut receipt chain still verifying; Basic auth over certificate-unverified WSS on unpinned
cameras (C2i). Two items
of the earlier list are closed in the code: CR/LF/NUL in camera credentials (C2g, marked done
at BACKLOG.md:556; startup refuses them, creds-check.ts:4-15, index.ts:210-214, and curl-args.ts:24-25
throws), and an `AGENT_ID` equal to a prototype key (refused at startup, policy-check.ts:15-19,
index.ts:98-103).

The 2026-11-30 scan of `1d8a605` reported five findings, each matched to a BACKLOG item
(the owner's 2026-11-30 scan scorecard).
At `201e210`:
- F1, admin password as Basic auth on the AOA event WebSocket: Security C2i (b) is still open
  (BACKLOG.md:70); event-websocket.ts:18-22 still sends it over a `wss://` connection with
  `rejectUnauthorized: false`.
- F2, AAR bundle on every denial (the two wire-emitting tools, `get_snapshot` and
  `ptz_preset`; a denied `ptz_move` returns after its chain receipt): AGENTS.md:24 rules that past the tool's per-minute grant a
  policy denial keeps its chain receipt and emits no AAR bundle; index.ts:580-584 and
  :619-623 still call `emitAar` with the refusal on every denial.
- F3, `--verify` trusts `.keys/receipt.pub`: gateway startup still writes that file from the
  vault's key (index.ts:270-277), and `--verify` reads it (index.ts:45-46).
- F4, command before receipt: Receipt FR-B1 is open (BACKLOG.md:42); see index.ts:679-682.
- F5, raw camera values in receipts: the `config_remediate` dry-run receipt carries the raw
  `change` text (index.ts:785-787), and `get_receipts` returns up to 100 lines
  (index.ts:828-835).
Newer open items include the revocation window (docs/nist-si-rmf.md:26) and the 2026-12-10
gate-backtest items Receipt GB-2, Security GB-4, Receipt GB-5, Receipt GB-7, Robustness GB-8
and Receipt GB-9 (BACKLOG.md:9-14).

Not read: some files whose names mark secrets. Also not read: BACKLOG.md beyond lines 1-14, 42,
70 and 556 and searches of it; the test files; `CLAUDE-SECURITY-RESULTS.jsonl`,
`CLAUDE-SECURITY-RESULTS.sarif` and `CLAUDE-SECURITY-REVISION-1d8a605abbd3-dirty.json` in the
2026-11-30 scan folder; the witness and vault code and the gateway host's unit files and permissions,
which no named folder holds.
