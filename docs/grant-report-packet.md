# Packet: offline grant report (2026-12-13)

Status: built 2026-12-17 on Matthew's go, with the seven open calls ruled as written (see Built 2026-12-17 below). Filed 2026-12-13 as a daytime build, not night-loop input (BACKLOG.md, Blocked / needs Matthew: Feature grant report). Read against `6de6334`; `main` at filing differs from it only in `AGENTS.md` and `BACKLOG.md`. Reviewed three times as a spec by GPT-6.3 Astra: r1 DO NOT SHIP (3 blockers, 11 should-fix; Claude reproduced the blockers), r2 DO NOT SHIP (no blocker, no wrong label in rules 1–20; 9 should-fix on wording and tests), r3 SHIP with two nits, both applied here. Every finding is taken except one, listed under Open calls.

## Why
The person who approves agent access has to read `policy.json` and twelve handlers to learn what an agent may do. Nothing prints it. Access control has had this tool for years: a troubleshooter that says why a cardholder can or cannot open a door.

An agent-facing check was specced and withdrawn on 2026-12-12. In gateway mode the vault signs an `allow` receipt for a camera tool only when camera traffic was witnessed, a check would tell an agent it is eligible without spending its budget, and the handlers share no single order of checks. This report is the part that stands without any of that.

## What it is
- A command a person runs at a shell. It reads two files and prints what each agent is granted.
- It is not an MCP tool. It loads no credential and no signing key, sends no camera request, touches no rate limiter, writes no receipt and no file.
- A row describes **authority to perform the named operation with some arguments the tool schema accepts**. It does not predict a receipt decision, a dispatch or a successful result, and the report says so.
- It is a local report. Anyone who can read the two files can run it; it authorizes nothing and supersedes no denial.

## Change (new `grant-report.ts` and `grant-report.test.ts`; in `server-e2e.test.ts`, appended tests plus optional fixture arguments on `startServer`; README; no other `.ts` file changes)

### 1. Command
```
bun --no-install grant-report.ts [--policy <file>] [--cameras <file>]                              every agent
bun --no-install grant-report.ts [--policy <file>] [--cameras <file>] <agent> <tool> [<camera>]    one question
```
- Defaults: the two files beside the script, as `index.ts` reads them. The flags let a person check a proposed policy before it is deployed. `--no-install` keeps Bun from fetching a missing dependency.
- Exit 0: rendering completed, whatever the labels. No machine-readable contract is promised.
- Exit 1, one line on stderr, no stack trace, no partial report: a file is missing, unreadable, a directory, empty or not JSON; `cameras.json` is not a plain object; a camera entry is null, an array or not an object; or a startup check fails (section 2). A report input problem and a server startup refusal are worded differently.
- Exit 2, usage: unknown, repeated or valueless flag; a `<tool>` that is not an own key of `TOOL_HINTS`; a camera tool without `<camera>`; a camera given to `list_cameras` or `get_receipts`; an extra argument.
- Files are decoded and parsed as the server does (`utf8` decoding, `JSON.parse`, so a repeated key keeps its last value). The digest covers the raw bytes.
- `grantReport(policyBytes, camerasText)` is pure and returns either a problem or the validated data plus a lookup `row(agent, variant, camera?)` that accepts any agent and camera strings and only the registered tool variants defined in section 3. Both renderings use that lookup. `main` runs under `import.meta.main`. Never import `index.ts`: importing it starts the server.

### 2. Validation
Cameras first, then policy, as the server does (`index.ts:104–169`):
0. After parsing the inventory and before any server predicate, reject an inventory that is not a plain object and any camera entry that is null, an array or not an object, as report input problems. Some such entries pass stdio startup today and others fail it (`camera-pins.ts:3–10`, BACKLOG GB-7); the report makes no startup claim for an inventory it excludes.
1. `unsafeCameraId`, `cameraPinProblem` on the inventory.
2. `policyShapeProblem` on `JSON.parse(policyText)?.agents` before any lookup, then `unknownAgentKey`, `unratedActuation`, `unknownPolicyCamera`.
3. A main, viewer or operator `user` for which `hasLineBreakOrNul` is true, over the same accounts `unsafeCredentials` walks: the server refuses it at startup (`creds-check.ts:6–10`). Say which camera and role, never the username or `credKey`. If evaluating the predicate throws (a `user` that is not a string can), that is a report input problem naming only the camera and role, with no supplied value and no exception text.

Use each predicate's message unchanged, print it as one JSON-quoted line through `escapeInvisible`, add `the server would not start with these files`, exit 1. Passing these checks does not establish that the server will start (credentials, keys and the AAR journal are not read).

### 3. Rows
One row per agent, tool variant and camera. Tool order is `Object.keys(TOOL_HINTS)` (`tool-registry.test.ts:33–43` ties that key set to the registered tools; the order is the report's choice). `config_remediate` and `commission_apply` each appear twice, as `dry run` and as `approve`. `list_cameras` and `get_receipts` take no camera.

Labels:
- `not_granted`: the two files rule the operation out for every argument the schema accepts.
- `conditional`: the two files permit it subject to a named prerequisite: a baseline on file (or none on file), or a confirmation form accepted through the client.
- `granted`: the two files permit it with neither prerequisite. Argument limits, budgets and everything under `Not evaluated` still apply.

An agent whose name fails `unsafeAgentId` gets no rows: print `unusable identity: server startup refuses this AGENT_ID`, in both modes.

Rules, first match wins. Membership tests use own properties. The report prints its own rule names and does not promise the server's reason text: the two refusal paths word the same rule differently (`commission.ts:321`, `policy-check.ts:126`).

| # | Applies to | Test | Result |
|---|---|---|---|
| 1 | all | agent is not in the policy | `not_granted`: agent not in policy |
| 2 | all | tool not in the agent's `tools` | `not_granted`: tool not in the agent's tools |
| 3 | camera tools | camera not in the agent's `cameras` | `not_granted`: camera not in the agent's cameras |
| 4 | camera tools | `cameraId.safeParse(camera)` fails (`schemas.ts:3`) | `not_granted`: camera id cannot be submitted to this tool (the schema rejects it before the handler; no receipt) |
| 5 | `ptz_move`, `ptz_preset` | camera entry's `ptz` is falsy | `not_granted`: camera is not PTZ |
| 6 | `ptz_move` | `ptzBound(agent.ptz, 0, 0, 0)` is not null | `not_granted`: that text. A refused zero move means every move is refused |
| 7 | `ptz_preset` | `ptzGranted(agent.ptz)` is false | `not_granted`: no ptz grant |
| 8 | `ptz_preset` | camera `protocol` is neither `vapix` nor `onvif` | `not_granted`: no preset recall for this protocol |
| 9 | the three `config_*` and three `commission_*` tools | agent has no `config` | `not_granted`: no config grant |
| 10 | both `approve` variants | `config.remediate` is not true | `not_granted`: no remediation grant |
| 11 | budgeted variants | `rate` has an own key other than `actuationPerMin` and `snapshotPerMin` | `not_granted`: unknown rate key (`index.ts:180–182` refuses both budgets) |
| 12 | budgeted variants | the variant's budget is defined and is 0 or less | `not_granted`: budget permits no calls |
| 13 | `config_baseline`, `config_drift`, both `config_remediate` | `config.groups` is empty | `not_granted`: no config groups granted. For `config_drift` add: no comparison is possible. With a missing or unreadable baseline the handler attempts an `allow` receipt without contacting the camera, and gateway signing can refuse that receipt |
| 14 | both `config_remediate` | no granted group `g` has `hardDenied(g, …)` false and `paramName.safeParse(g === "" ? "." : g)` succeeding | `not_granted`: no granted group can supply a parameter |
| 15 | `config_baseline` | `config.rebaseline` is not true | `conditional`: needs no baseline on file for this camera |
| 16 | `config_drift` | otherwise | `conditional`: needs a readable baseline that shares a group with the grant |
| 17 | `config_remediate (dry run)` | otherwise | `conditional`: needs a readable baseline holding the parameter |
| 18 | `config_remediate (approve)` | otherwise | `conditional`: rule 17, and rule 19 before a change |
| 19 | `commission_apply (approve)` | otherwise | `conditional`: before a camera write the server requires an MCP form acceptance naming this camera, then a recheck under the camera lock. The client supplies the answer; the server cannot establish that a person saw the form |
| 20 | everything else | otherwise | `granted` |
| 21 | the four `commission_*` variants; checked before rules 19 and 20 (added at the build, see Built 2026-12-17) | no granted group `g` has `hardDenied(g, …)` false and `g.isWellFormed()` true, `config.aoa` is not true, and the camera entry's `ptz` is falsy or, for `commission_apply (approve)`, `ptzGranted(agent.ptz)` is false | `not_granted`: no spec can pass: no granted group can supply a parameter, scenarios need `config.aoa` and presets need a PTZ camera (on a PTZ camera, a ptz grant); a spec that checks nothing is refused |

Budgeted variants: `get_snapshot` draws on `snapshotPerMin`; `ptz_move`, `ptz_preset` and both `approve` variants draw on `actuationPerMin`. Neither dry run draws on a budget.

Printed with a `granted` or `conditional` row, each read from the policy:
- `ptz_move`: pan and tilt at most `maxStep` per call and zoom at most `maxZoomStep` per call (0 when unset), as absolute values; when both are 0, `only a zero-valued move passes`. No confirmation form is required.
- `ptz_preset`: no preset-name allowlist and no step bound (ruling 2026-12-07); on ONVIF the name must resolve to exactly one stored preset. No confirmation form is required.
- Budgets: the configured number per 60 seconds; a fraction rounds up (`0.5` permits one call). An unset snapshot budget prints `no snapshot limit`, but only when rule 11 does not apply. An approved write draws on the actuation budget before any later refusal and before the form.
- `config_baseline` with `rebaseline: true`: creates or replaces the baseline. No confirmation form is required.
- `config_baseline` requests the granted groups and `config_drift` the groups the baseline and the grant share. These reads do not apply the write hard-deny list, and the report makes no claim about what a camera reply contains.
- Both `config_remediate` variants and all `commission_*` variants refuse a parameter outside the granted groups or one `hardDenied` matches. Print the groups, each marked `reads only` when `hardDenied(group, …)` is true; another group can still hold individually hard-denied parameters.
- `commission_*`: all three take a spec reference, and `commission_plan` and `commission_apply` an optional track reference; the report reads neither file. Print scenario eligibility as `config.aoa === true` (a spec with scenarios needs it) and, for `commission_apply (approve)` on a PTZ camera, preset eligibility as `ptzGranted(agent.ptz)` (a spec with presets needs it).
- `commission_verify` and `commission_apply (approve)`: each writes a signed handoff and attempts a reference frame, a clock check and, on a PTZ camera, a position read, with no separate grant for `get_snapshot` or `clock_check`. The frame draws on the snapshot budget, evaluated independently of the actuation budget for every granted or conditional row of these two variants: an unknown rate key or a snapshot budget of 0 or less prints `reference frame unavailable under this policy`; otherwise print the shared snapshot limit or `no snapshot limit`. A refused snapshot skips the frame and does not refuse the call. One approved apply draws one actuation however many parameters, preset moves and scenarios it changes, and its preset moves go to absolute positions not bounded by `maxStep`.

Per agent, above its rows: always its camera list (also when empty), and a note for each name in `tools` that is not a key of `TOOL_HINTS` (`names a tool the server does not register`; it grants nothing). Only on a granted `list_cameras` row print `requests live device information for the cameras listed above`, and only on a granted `get_receipts` row `selects this agent's own past receipts, including receipts naming other cameras`.

Per camera, at the top: id, `PTZ` or `fixed` by the handlers' own truthiness test, the protocol only when it is exactly `vapix` or `onvif` (else `unspecified` or `unrecognized`, never the value), and main, plus viewer and operator when their respective entries are truthy, matching the account walk in `creds-check.ts:7–8`. That is a statement about the entry, not that the credentials exist or work. Never print a whole entry, `base`, `pin`, `user` or `credKey`.

### 4. Output
- Line 1, both modes: `onvif-mcp grant report: static, from policy.json and cameras.json only. The running server was not evaluated.` (the supplied paths when the flags are used).
- Line 2, both modes: `policy.json sha256: <hex>` over the exact bytes read, as `index.ts:290`.
- Full report: per agent, the `granted` and `conditional` rows, cameras that share a row's text on one line, then `every other registered tool and listed camera: not granted`.
- One question: each answer row starts with its label and variant, then the rule number and name, then the limits. The two write tools print both variants.
- Last lines, always: `Not evaluated: server startup and which identity is active; the deployed files; budget left in this minute (budgets are in-memory 60-second windows, one per server process, shared across cameras, reset on restart); credentials and gateway authorization; the actual arguments, baselines, specs and tracks; the confirmation; cancellation and concurrent changes; camera state and replies; transport, signing and storage. A grant does not guarantee dispatch, execution, verification or a receipt.` Then: `The sha256 above equals policy_sha256 in a JSONL chain receipt signed by this server version after it started from the same bytes. That covers the policy file only.`
- Every string that comes from either file or the command line, diagnostics included, is printed JSON-quoted through `escapeInvisible`, except camera ids `unsafeCameraId` has passed.

Excerpt of the intended shape, repository files at `6de6334` (prototype output; the build replaces it with the real renderer's):
```
policy.json sha256: e9a93a8fe1f641cee3886a0cdae32076630fec8fe2d9c6785cad6b7e1e74356d
camera q6358: PTZ, vapix, accounts: main
agent "claude-main"   cameras: q6358, q6325, p3285
  config groups: "ImageSource", "Time" (reads only), "Image"
  granted      ptz_preset                  q6358,q6325        no confirmation form; no preset-name allowlist or step bound; 6 actuations per 60 s
  granted      ptz_move                    q6358,q6325        no confirmation form; pan/tilt <= 30 and zoom <= 25 per call; 6 actuations per 60 s
  conditional  config_baseline             q6358,q6325,p3285  needs no baseline on file
  conditional  config_remediate (approve)  q6358,q6325,p3285  needs a baseline holding the parameter, then an accepted confirmation form
```

### 5. Tests
All offline. One `expect(rows).toEqual(...)` per test, so a wrong rule shows as one named row.
1. **Rule table** (`grant-report.test.ts`): a fixture policy and inventory with one row per rule 1–20, the unusable identity, and lookups for an unknown agent and an unknown camera. Rows `[agent, variant, camera, label, rule number]`. A second assertion: a granted `commission_verify` row under an unknown rate key prints the unavailable-frame text.
2. **Group rule** (same file): the report's prefix predicate against literal expected booleans for exact, descendant, sibling (`Image` and `ImageSource`) and empty-group membership; `hardDenied` on `Time`, `Time.X`, `Timekeeper`, `System.BoxRebootAction.X` and `Properties.User`; and rule 14 through report rows for an empty group, a 128-character group, a 129-character group, an all-hard-denied grant and a mixed grant.
3. **Startup and input failures** (same file): one fixture per check in section 2, asserting the exact predicate message for steps 1 and 2 and the report's own diagnostic for steps 0 and 3, including the correct startup-refusal or report-input classification and redaction; separate fixtures for a `null`, a `0` and a `[]` camera entry and for a `user` whose check throws, through the pure function and the CLI; each exit-1 and exit-2 case in section 1, each one line and no throw.
4. **Repository files** (same file): no problem reported; the digest equals an independent hash of the bytes; literal expected rows for `claude-main` as the positive control and for `untrusted-demo`, which has had no camera since 2026-12-15, as the negative one; and over every agent, variant and camera plus an unknown agent and camera, a non-null `allowed()` (no camera passed for `list_cameras` and `get_receipts`) or, for the three `config_*` tools only and with the right approve flag, a non-null `configDenied()` always gives `not_granted`.
5. **Server agreement** (appended to `server-e2e.test.ts`): named cases, each with its expected label, rule, handler decision, camera-request delta and confirmation count written in the test. `startServer` gains optional fixture agents and extra camera ids, merged before the files are written and the client connects, with its defaults unchanged. Use `startServer(agent, 0, overrides, elicit)` and `callRaw`, valid arguments, a minimal spec and the baseline state the case needs, fresh budgets, and chain and `hits()` deltas per call. No list of acceptable runtime denial reasons: each negative case asserts its own refusal detail, and a call with several receipts asserts their decisions in order. Minimum set: on `configurer` with `Image.X` and `Storage.X` both seeded in the baseline, a permitted dry run; the approved variant reaching the form with a declining client (`[allow, deny]`); a dry run on `Storage.X`, where the report says `conditional` rule 17 and the server writes one `deny` with detail `param 'Storage.X' is outside allowed config groups`, no request and no form; and an approved empty-parameter spec. Then one fixture agent with a zero budget and one with an unknown rate key on a fresh process, one positive case per remaining handler and one negative case per rule the server can refuse (1–3, 5–14). A file-decided refusal must be a `deny` with no camera request. Rule 4: register and grant a 65-character ASCII camera id, grant the tool, and assert report rule 4, the SDK rejection, no new receipt (absent-chain handling as `server-e2e.test.ts:203–208`), no request and no form. This pins the exercised decisions; it does not promise that every future refusal fails it.
6. **Nothing leaves** (same file): after harness setup, replace the fake credential helper with one that records each invocation outside the root, and snapshot the root without following symlinks. Run the CLI as a separate process with the harness environment. Assert exit 0, empty stderr, the expected digest and one known positive row, then unchanged names and contents under the root, no new credential-helper invocation and no new curl hit.

### 6. README
Under the `policy.json` section: the two command forms, the three labels in one line each, and the two closing sentences.

## Constraints
- Minimum code. No new dependency. No change to `index.ts`, `commission.ts`, `policy-check.ts`, `policy.json`, receipts or any refusal.
- No `--json`, no watch mode, no diff of two policies, no MCP registration.
- Accept: `bun test` exits 0 with the new test file and the appended tests; `bunx tsc --noEmit` exits 0; `bun --no-install grant-report.ts` on the repository's files exits 0 and its second line carries the digest above until `policy.json` changes.
- Codex finding pass before the commit, as on every diff.

## Open calls (builder's choice stated; each is the maintainer's to overrule)
Ruled 2026-12-17 (Matthew): all seven stand as written.
1. **A standalone file, not `bun index.ts --grants`.** The startup tests slice `index.ts`, and a separate file cannot start the server by accident.
2. **The report's own rule names, not the server's reason text.**
3. **Exit 0 whenever rendering completes.** A negative answer is still an answer.
4. **The group prefix rule is written a second time** in the report so it can call `hardDenied`; `inGroup` lives in `index.ts:403`. Test 2 pins the copy.
5. **`--policy` and `--cameras`** stay: previewing a proposed change is the main use.
6. **No size or work limit on the report.** The review asked for documented limits on input size and row count. Not taken: the server reads the same two files whole (`index.ts:105`, `:147`), they are the operator's own, and any number chosen here would be invented. Overrule with a number if the report will be run on files from someone else.
7. **An inventory with a null, array or non-object camera entry is not described at all** (exit 1, a report input problem), where the first review proposed labelling only the commission rows. Startup and the handlers disagree about such entries today, and a report that guessed would carry a claim the code does not. The second review agreed.

## Deferred
The agent-facing check, until three rulings exist: what the vault signs for a check, what a check may disclose, and a budget of its own for checks.

## Built 2026-12-17
- As specified, at `b343c98` plus this change. Where the packet's line references have drifted since `6de6334`, the code at `b343c98` was followed.
- One case in test 5 differs. Since Correctness RR-3 (ruled 2026-12-15, built 2026-12-17) an approved spec that checks nothing is refused before the form, so "an approved empty-parameter spec" is one `deny` with no camera request and no form, the actuation already drawn. The test expects that and adds a one-parameter spec whose approved apply reaches the form with a declining client (`[allow, deny]`).
- Rule 21 is new, from the first finding pass on the build. Since RR-3 a spec that checks nothing is refused, so an agent whose granted groups are all hard-denied (or empty), with no `config.aoa`, on a camera where the call can use no preset, cannot pass any spec. Rules 1 to 20 labelled those commission rows `granted` or `conditional`; by the label definitions above they are `not_granted`. A spec parameter name has no length limit, so the test on the groups drops rule 14's `paramName` check; a spec is YAML, which cannot hold a name with an unpaired surrogate, so a group that is not well-formed Unicode supplies no spec parameter (it can still supply one to `config_remediate`, whose argument arrives as JSON). Plan, dry run and verify count a preset as a check on any PTZ camera; the approved apply also needs `ptzGranted`. The rule is the builder's, not one of the seven calls.
- Builder's choices the packet left open: the ONVIF preset-name clause prints only on a row for a camera whose protocol is `onvif`; the config groups print once per agent, above its rows; in the full report a row's first item sits beside it and the rest go on indented lines below; `row` returns null for an agent whose name fails `unsafeAgentId`, and both renderings still print that agent's camera list and unregistered-tool notes above the unusable-identity line; a flag followed by another flag counts as valueless; the command checks the cameras file before it opens the policy file, as the server does.
- Three tests go beyond the six listed: the limits printed for ten rows, the whole printed report for a small pair of files and four single questions, and a tools list a million names long.
- The excerpt in section 4 and the digest in it are the filing-time prototype's, and `policy.json` has changed since. The digest the accept line under Constraints now means is `df4bcc615222d644b5a25686ed0c9023e565612c411c85e9e0f56c4b30a56831`.
- Now run against the handlers: rules 1 to 3, 5 to 14 and 21 (test 5), rule 4 against the SDK's schema rejection, and the commissioning facts as far as test 5 reaches them (one approved apply reaching the form, a verify writing its receipt and then its handoff). Still by reading alone: gateway mode, so the rule 13 note on gateway signing rests on `vault-client.ts:6–15`.

## Not verified (at filing, 2026-12-13)
- Nothing was built. A scratch prototype of the r1 rules ran against the repository's files. Rules 4, 11–14 and 16–18 are new since r1; Claude reproduced their triggers against the real predicates (zero, negative and fractional budgets; a falsy camera entry passing startup; `ptzBound` and `ptzGranted` on zero and negative steps; `hardDenied` on seven group names) but ran no handler.
- The commissioning facts in section 3 (handoff, reference frame, clock check, position read, one actuation per apply) rest on the review's reading of `commission.ts:649–699` and `:783–935` plus `server-e2e.test.ts:577`; Claude read `:649–662` and `:786` only.
- Test 5's run time, and whether the harness needs new fixture agents, were not measured.
- The vault's signing contract is documented in `vault-client.ts:6–15`; the vault itself is outside this repository.
