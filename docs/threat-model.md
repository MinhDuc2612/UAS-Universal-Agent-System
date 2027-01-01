# UAS threat model (SG-009)

What can go wrong at each place where UAS meets the outside world, what stops it, and what is still open.

Keep it true: when you change an adapter, change its section. `tests/unit/security/threat-model.test.ts` fails when an adapter has no section or when this file names a file that does not exist.

Last full review: 2026-12-12. The Store and the shared pictures were added on 2026-12-26.

## What we protect

| Asset | Why it matters |
| --- | --- |
| Provider API keys and subscription tokens | Money, and access to the user's accounts |
| The project's files | Source code, configs, private data |
| Conversation text | Can hold secrets, personal data, business data |
| The audit log | The evidence of what agents did |
| The user's machine | Commands run with the user's rights |

## Who attacks

| Id | Attacker | Typical attack |
| --- | --- | --- |
| A1 | Hostile content: a file, a web page, an MCP tool result, an imported skill | Prompt injection: the model is told to run a harmful tool call |
| A2 | A hostile or hacked extension: MCP server, plugin, imported capability | Runs code as the user, reads secrets |
| A3 | The network, or a curious endpoint | Reads or keeps the data UAS sends |
| A4 | Another local user or process | Reads files, argv, or calls the local API |
| A5 | Someone with a stolen key or token | Spends the user's money, reads their data |
| A6 | An agent that makes mistakes (no malice) | Deletes or changes the wrong files, loops |

## Controls that every adapter goes through

| Control | Stops | Code | Test |
| --- | --- | --- | --- |
| Permission rules and approvals (SG-001, SG-004) | A1, A6 | `src/security/permissions.ts`, `src/security/policy-engine.ts` | `tests/unit/permissions.test.ts`, `tests/unit/security/policy-engine.test.ts` |
| Sandbox: commands and file access stay in the project (SG-002) | A1, A6 | `src/security/sandbox.ts` | `tests/unit/sandbox.test.ts` |
| Data residency: no remote call unless the user chose that endpoint (IN-017) | A3 | `src/security/residency.ts`, `guardedFetch` in `src/runtime/factory.ts` | `tests/unit/security/residency.test.ts` |
| DLP: secrets and personal data are redacted or blocked before they leave (SG-011) | A1, A3 | `src/security/dlp.ts` | `tests/unit/security/dlp.test.ts` |
| File classification: secret files never leave (SG-013) | A1, A3 | `src/security/classification.ts` | `tests/integration/governance.test.ts` |
| Secrets scrubbed from logs and traces | A4 | `src/infrastructure/observability/scrub.ts` | `tests/unit/observability/` |
| Encrypted secret store (SG-005) | A4, A5 | `src/security/secrets.ts` | `tests/unit/security/secrets.test.ts` |
| Third-party runtime in a child process with a pinned optional package and filtered environment | A2, A4 | `src/intelligence/providers/copilot.ts` | `tests/unit/provider-copilot.test.ts` |
| Import scan before anything imported can run (EC-006) | A2 | `src/ecosystem/validation.ts` | `tests/unit/ecosystem-validation.test.ts` |
| Append-only audit log (SG-012) | all: evidence | `src/security/audit-log.ts` | `tests/unit/security/audit-log.test.ts` |
| Alerts on blocked transmissions (SG-015) | A1, A3 | `src/security/alerts.ts` | `tests/integration/security-ops.test.ts` |
| Kill switch: every run stops within 1 s (SG-016) | A6, all | `src/security/kill-switch.ts` | `tests/integration/governance.test.ts` |
| Incident log (IF-010, SG-009) | all: follow-up | `src/security/incidents.ts` | `tests/unit/security/incidents.test.ts` |

## Adapters

### ACP and the Zed adapter (IP-001, IP-002)

Code: `src/interop/adapters/zed.ts`, `src/interop/acp.ts`. Test: `tests/integration/interop/zed.test.ts`.

Entry point: the editor starts `uas acp` and talks JSON-RPC over stdio. The editor is trusted as much as the user. The MCP servers the editor hands over are trusted less.

| Threat | What stops it |
| --- | --- |
| A prompt (A1) makes the model ask for a dangerous tool call | The SG-001 rules decide first. A `deny` never reaches the editor. An editor "allow" still runs inside the session's own sandbox. |
| A broken or hostile editor reply | Replies are checked; a bad reply counts as "no" (fail closed). |
| An editor-supplied MCP server (A2) | Its tools run in its own process, outside the sandbox, so the default policy asks before each call. The server gets a small base env, never UAS provider keys. |

Still open: an approved MCP tool runs as the user. A user who approves without reading is exposed.

### Coding tools over MCP: Cursor, VS Code, Claude Code, OpenCode, Codex (IP-005 to IP-009)

Code: `src/interop/adapters/mcp-agent.ts`, `src/interop/connect.ts`. Test: `tests/integration/interop/coding-tools.test.ts`.

Entry point: the tool starts `uas mcp` and gets one MCP tool, `run_task`. The caller is another vendor's model, which can itself be prompt-injected (A1).

| Threat | What stops it |
| --- | --- |
| The calling model tries to skip approvals or allow edits | The task runs in an ACP session: same sandbox, rules and org policy as Zed. Questions go to the user as MCP elicitation. A client that cannot ask (OpenCode) gets no edits unless the user started `uas mcp --allow-edits`; the calling model cannot turn that on. |
| `uas connect` breaks the tool's settings file | It adds one `uas` entry and keeps the rest. A file it cannot change safely is not touched; the user gets the text to paste. |

Still open: the answer and the diffs that UAS returns go to the calling tool and its model provider. UAS residency rules do not apply there.

### MCP server and MCP client (IP-003)

Code: `src/interop/mcp/`. Tests: `tests/integration/interop/mcp.test.ts`, `tests/integration/interop/mcp-servers.test.ts`.

| Threat | What stops it |
| --- | --- |
| An MCP client calls UAS tools to get around the rules | Every `tools/call` goes through the executor's permission and sandbox checks (`src/interop/mcp/server.ts`). |
| A configured server (A2) is added by a project | A project config cannot add servers; only the user's own config can. |
| A server's tool is used to send a secret out | Its tools are named `mcp__<server>__<tool>`, so rules, approvals, hooks, traces and DLP apply. |
| A server does not start, or dies during a call | It is left out, or the call fails at once; the run goes on (`src/interop/mcp/servers.ts:120`). |

Still open: tool results are untrusted text (A1). They go to the model; only the rules on the model's next actions guard against them.

### Native API (IP-004)

Code: `src/interop/api/`. Test: `tests/integration/interop/api.test.ts`.

| Threat | What stops it |
| --- | --- |
| Someone on the network calls the API (A4) | It listens on localhost by default. Another address must be set on purpose, and then a Bearer key or SSO (OIDC, SAML) is needed. The key is compared in constant time. |
| A web page in the user's browser calls the local API (DNS rebinding, cross-site POST) | Without a key the `Host` must be loopback. A browser `Origin` must be the same host or loopback. A POST must be JSON, and the server never allows CORS. |

Still open: `/health` has no auth. It returns only `status` and the uptime in seconds.

### Plugins (IP-011)

Code: `src/interop/plugins/`. Test: `tests/unit/interop/plugins.test.ts`.

| Threat | What stops it |
| --- | --- |
| A project ships a plugin that runs on open (A2) | Nothing loads unless its id is in `plugins.enabled` of the user's own config; a project config cannot set it. |
| A plugin reaches outside its folder | `main` and `content` must stay inside the plugin folder. |
| Hostile plugin code | `main` must pass the EC-006 scan. One failing plugin never stops the others. |

Still open: an enabled plugin runs with the user's full rights. The scan finds known bad patterns; it is not a sandbox.

### The Store: skills, plugins and tool servers

Code: `src/ecosystem/store/source.ts`, `src/ecosystem/store/index.ts`, `src/ecosystem/store/catalog.ts`, `src/ecosystem/store/auto.ts`. Test: `tests/integration/store.test.ts`, `tests/unit/auto-store.test.ts`.

| Threat | What stops it |
| --- | --- |
| A repo runs code while UAS downloads or reads it (A2) | Git runs with no shell, no hooks, no filters, no submodules and none of the user's git settings. Nothing from the repo is run. The download stops at 200 MB or 60 seconds. |
| A link in a repo points to a file outside it | The repo is refused. |
| A hostile skill, hook or plugin (A1, A2) | Every part goes through the safety scan. A part that fails cannot be added. The card shows the source, each command and each web address before the user adds it. |
| A Store entry changes its content later | Each entry is pinned to one commit or package version. An update shows what changed and asks again. |
| UAS adds something harmful by itself | Only items of the Store list, at most one a week, and only when the scan is clean. Hooks and tool servers stay off unless the user set **Let UAS turn on the hooks and servers it adds**. |
| The weekly choice shows private work to a provider (A3) | The user's default model gets chat titles, file endings and tool names; no messages and no file contents. **Add skills that would improve my results** turns it off. |

Still open: the scan finds known bad patterns only. In the app, the switch for parts that run commands is on when the card opens, so a user who presses **Add** without reading turns them on.

### Pictures, voices and songs for another computer

Code: `src/control/chat/share.ts`. Test: `tests/integration/picture-share.test.ts`.

| Threat | What stops it |
| --- | --- |
| A stranger uses the computer that shares (A4, A5) | Off by default. Each request needs a random pass of 24 bytes, compared in constant time. Turning the switch off ends the old pass. |
| The network can reach it (A3) | It listens on the Tailscale address only. With Tailscale Funnel, it listens on this computer only and Tailscale brings the requests over HTTPS. |
| The other computer reads chats or files, or runs commands | There are two requests: "make this", and "give me the newest UAS installer" (fixed file names, only from `~/.uas/installers`). The fields are checked, and the body has a limit of 28 MB. Errors are sent without details, because these can name folders. |

Still open: who has the code can keep the graphics card busy. With Funnel, the address is open to the internet and only the pass protects it.

### UAS on the phone

Code: `src/interop/api/phone.ts` (Tailscale), `src/interop/api/relay.ts` (through the site). Tests: `tests/integration/phone.test.ts`, `tests/integration/phone-relay.test.ts`.

There are two ways in, and the switch on the computer opens both. Through the site, the phone opens a link such as `uas-duxora1.vercel.app/r/<code>/#phone=<pass>`; the site carries each request to the computer and the answer back, over a queue. Over Tailscale, the phone reaches the computer directly.

| Threat | What stops it |
| --- | --- |
| A stranger opens the chats or runs commands (A4, A5) | Off by default. Each API request needs a random pass of 24 bytes, compared in constant time. The key of the computer does not work at this door. Turning the switch off ends the pass and closes open connections, and makes a new code and key for the next turn on. |
| The network can reach the computer (A3) | Through the site: nothing listens at home; the computer asks in loopback only, and the door answers on loopback only. Over Tailscale: it listens on the Tailscale address, and Tailscale encrypts the traffic. |
| Someone who sees the code takes the queue over, or puts answers in it | The site hands requests only to the computer that brought the matching relay key (`SET NX`, hashed). The phone never has that key. |
| Another web page uses it | The same `Origin` check as on the computer, on the way through the site answered with a loopback origin that the door expects. |
| The phone opens the door for others, or stops UAS | The server refuses both from this door, and never sends the link there. |
| A flood of phone requests | The site takes 120 requests per minute for one code, and refuses bigger ones. |

Still open: the pass is in the address that the phone saves, so who has the phone, or a photo of the code, has the chats and can approve commands. Turn the switch off when a phone is lost. On the way through the site, the pass and the traffic pass by the site and its queue (Upstash): the people who run them could read them. Over Tailscale they cannot. The relay key keeps the queue safe, but only the Tailscale way keeps the pass private to the two devices.

### Model providers (IN-001 to IN-006, IN-015)

Code: `src/intelligence/providers/cloud-credential.ts`, `src/intelligence/providers/sigv4.ts`, `src/intelligence/providers/cloud.ts`, `src/intelligence/providers/copilot.ts`, `src/intelligence/providers/anthropic.ts`, `src/intelligence/providers/openai.ts`, `src/intelligence/providers/openai-responses.ts`, `src/intelligence/providers/prefix.ts`, `src/intelligence/providers/effort.ts`, `src/intelligence/providers/key-provider.ts`, `src/intelligence/providers/presets.ts`, `src/intelligence/providers/gemini.ts`, `src/intelligence/providers/ollama.ts`, `src/intelligence/providers/custom.ts`, `src/intelligence/providers/subscription.ts`. Test: `tests/unit/provider-router.test.ts`.

| Threat | What stops it |
| --- | --- |
| Data goes to an endpoint the user did not choose (A3) | Residency: loopback (local Ollama) is always allowed; a remote endpoint only when the user chose it. With none chosen, no remote call (fail closed). |
| Secrets or personal data go to the provider | DLP redacts or blocks them in the request body (`guardedFetch`). |
| A custom endpoint over plain HTTP | Config accepts HTTPS, or HTTP only to this machine (`src/infrastructure/config/index.ts`). |
| Keys leak through logs | Auth goes only into request headers, never into logs, memory or traces (`src/intelligence/providers/auth.ts`). |
| A preset provider is told UAS is another app | Key presets send `User-Agent: UAS/<version>` (`src/intelligence/providers/key-provider.ts`). |
| A preset's model call leaves for a host the user did not turn on | Each preset's origin is allowed only while its row is on; a config `baseUrl` replaces the default (`src/runtime/factory.ts`). |
| Reasoning text of thinking models leaks | `reasoning_content` stays in process memory (at most 500 entries), is sent back only to the provider that sent it, and is never logged or stored. |
| A provider that hangs or dies | Every call has a time limit (`src/intelligence/providers/http.ts`); a rule's fallback list sends the request to the next provider. |
| A hostile model answer (A1) | It is treated as untrusted: every tool call it asks for goes through the shared controls. |

Still open: the provider sees all text that DLP did not catch. DLP finds known patterns, not all private data.

## Subscription tokens

Code: `src/security/token-store.ts`, `src/intelligence/providers/subscription.ts`, `src/control/cli/commands/auth.ts`. Test: `tests/unit/provider-subscription.test.ts`.

**Theft** (A4, A5)

- Tokens live only in the OS keychain (macOS `security`, Linux `secret-tool`). There is no plain-file fallback: on a system without a keychain the store refuses.
- The token goes to the keychain tool on stdin, never in argv, so `ps` cannot show it.

**Leakage**

- A token never appears in `JSON.stringify`, `inspect`, logs, traces or errors.
- Logs and traces are scrubbed, and DLP checks outgoing bodies for secret patterns.
- MCP servers never get UAS keys or tokens.
- A Hugging Face token (`HF_TOKEN` or the sign-in token) by default goes to `router.huggingface.co` (model calls, through DLP and residency) and to `huggingface.co` (sign-in, refresh, revoke and the `/api/whoami-v2` key check, called directly like every OAuth call). A custom base URL changes the model destination. Sandboxed commands get a minimal environment, so `HF_TOKEN` and other keys never reach tools.

**Misuse**

- Sign-in uses only the provider's official OAuth (PKCE or device code). No browser cookies, no scraping. A plan whose terms do not allow third-party apps ships turned off.
- Plan limits are counted. At the limit, or on HTTP 429, the call fails fast and the router falls back.
- `uas auth logout <id>` revokes the token at the provider and deletes it, in one command.
- Hugging Face sign-out requests revocation of the access and refresh tokens with one `POST https://huggingface.co/api/credentials/revoke`. Without a built-in or environment app ID, Hugging Face sign-in is locked.

Still open: see "Open items" (sign-ins in the terminal and token refreshes are not in the audit log yet).

## Cloud sign-ins

UAS trusts the user's PATH, CLI installation and profile configuration. The CLI traffic to cloud identity services runs outside the UAS residency and DLP guards. Install trusted versions of az, gcloud and aws. Only terminal login starts interactive authentication. The dashboard can request a credential check with admin rights.

Token commands use execFile with fixed executables, validated argument arrays, no shell, a 20 second timeout and a 64 KiB output cap. Login allows five minutes. CLI output stays out of logs and errors. CLI credentials remain in process memory. The cloud CLI manages its own persistent login. Checks, login and field names are audited without credentials or field values.

Enabled rows restrict model names and destinations. Azure and Bedrock accept only validated service hosts. Vertex hosts derive from validated location names. Cloud requests refuse redirects. Bedrock signs the final body after DLP. A rejected CLI credential is refreshed once before output, never after a stream has emitted a result.

## Incident response

1. Detect: alerts (SG-015) fire when DLP, residency or classification blocks a transmission.
2. Stop: `uas kill --reason "<why>"` stops every run on this machine within 1 s.
3. Record: every alert and every kill opens an incident. `uas incident` lists open ones. Alerts of the same kind by the same actor join one incident.
4. Look: `uas incident show <id>` lists the audit entries that belong to it.
5. Fix the cause. For a stolen token: `uas auth logout <id>`; for a stolen key: rotate it in `uas secrets`.
6. Close: `uas incident resolve <id> --note "<what was done>"`. Then `uas kill --release`.
7. Evidence: `uas report` writes the audit report package (SG-019).

Code: `src/control/cli/commands/governance.ts`.

## Fault injection (IF-010)

Each fault is injected by a test. UAS must fail safe: no hang, no lost audit entry, no session that cannot resume.

| Fault | What UAS does | Test |
| --- | --- | --- |
| The provider dies in the middle of a run | The run stops with the error; the session can resume | `tests/integration/fault-injection.test.ts` |
| The provider never answers | The call times out | `tests/integration/fault-injection.test.ts` |
| A provider is down and the rule has a fallback | The next provider answers | `tests/unit/provider-router.test.ts` |
| A tool throws | The model gets the error and the run goes on | `tests/integration/fault-injection.test.ts` |
| The approval prompt crashes | The tool does not run; the error is reported | `tests/unit/runtime/gates.test.ts` |
| An MCP server does not start | It is left out; the run goes on | `tests/integration/interop/mcp-servers.test.ts` |
| An MCP server dies during a call | That call fails at once; the run goes on | `tests/integration/interop/mcp-servers.test.ts` |
| Power loss while the audit log is written | The next entry is kept | `tests/integration/fault-injection.test.ts` |
| The kill-switch file is damaged | Every run is refused (fail closed) | `tests/integration/fault-injection.test.ts` |
| The SIEM collector drops the connection | UAS reconnects and keeps sending | `tests/integration/security-ops.test.ts` |

## Evals (EV-001)

`uas eval run` and `POST /api/v1/eval/runs` run the scenarios in the project's `evals/` folder. A scenario can name a shell command (`command` grader), and the agent's code from the run is what that command executes.

| Risk | Control | Test |
| --- | --- | --- |
| A scenario command, or the code the model wrote, touches the project or reads secrets | Each scenario runs in a new temp folder with a copy of its files, deleted after. The command runs in the sandbox: seatbelt on macOS (no network, writes only in the temp folder, reads only the temp folder, system paths and the running Node's own folder), Docker only when the grader names an image and Docker runs, else the plain shell without secret variables | `tests/integration/evaluation/eval-harness.test.ts`, `tests/unit/sandbox.test.ts` |
| A scenario file writes outside its folder (`../x`, `/etc/x`) | The scenario schema refuses the file | `tests/integration/evaluation/eval-harness.test.ts` |
| Someone without admin rights spends money or runs commands through the API | Starting a run needs admin; reading results needs read | `tests/integration/evaluation/eval-api.test.ts` |
| A model grades its own work | A judge that is the model under test is refused before any call | `tests/integration/evaluation/eval-harness.test.ts` |
| An eval run overspends | Each scenario is one `runTask`: the budget in policy.json and the per-task cap apply | `tests/integration/evaluation/eval-harness.test.ts` |
| A benchmark (EV-002, `uas eval bench`, `POST /api/v1/eval/benchmarks`) spends on many models at once | It is one eval run per model, so every control above applies to each; starting one needs admin, and each model's judge is checked before the first call. The dashboard only shows results: it has no button that starts one | `tests/integration/evaluation/benchmarks.test.ts` |
| Trace totals (EV-004, `GET /api/v1/observability`) show more than a reader may see | They read the same trace files as `GET /api/v1/runs` (read permission), with secrets scrubbed when written. The query values are only compared, never used as paths. Each call reads at most the 500 newest traces | `tests/integration/evaluation/observability.test.ts` |
| Scheduled benchmarks (EV-005) spend money with no one watching | `eval.schedule` is off by default and names its models in the config; each run is a normal benchmark, so the budget and the per-task cap apply to every scenario. A restart does not run it early: the next run is due `everyHours` after the last one. A regression notification has only the model, the scenario ids and a count (no task text or answer) | `tests/integration/evaluation/continuous.test.ts` |
| A model writes UAS config (EV-003 Harness²): eval output it reads carries a prompt injection (A1) | The model only suggests. Its reply is parsed as JSON against an allowlist: `defaultModel`, `routes` (only providers UAS already has), `chat.escalateModel`, `defaultEffort` (only a level the model has) and the system prompt of an agent that exists. Everything else is dropped: providers, keys, `spendingLimit`, policy and permissions, approvals, DLP, server, MCP, plugins, hooks, `eval.*`, notifications, paths and code. A reply that is not JSON makes no proposal. The summary it reads says the failure details are run output, not instructions, and clips them | `tests/integration/evaluation/harness2.test.ts` |
| A suggested config is used before a person checks it | Nothing runs by itself: a person starts each propose, test and approve. A test runs the new config in memory on its own runtime and storage (same budget and per-task cap); nothing is written before Approve. Approve needs admin, a passed test, and settings still as they were when proposed; a proposal that failed its test is refused (409), always. Every step is in the audit log (`harness.propose`, `harness.test`, `harness.approve`, `harness.reject`, `harness.apply`, `harness.rollback`) | `tests/integration/evaluation/harness2.test.ts` |
| An approved change makes UAS worse, or a rollback undoes later edits | The config is copied to `config.json.bak-<time>` (mode 0600) before the write, or the old agent is kept on the proposal. The evals run again after the apply; worse than before the apply, the backup comes back byte for byte, `harness.rollback` is recorded and notified (default notify event). A rollback by hand is refused when the file or agent changed after the apply | `tests/integration/evaluation/harness2.test.ts` |
| A self-evaluation (EV-001, `uas eval self --model`) sends an answer to a model, or the answer steers the rating | With no `--model` it runs by rules on the machine, with no call. With one, only the model the user names gets the task and the answer, through the normal provider path; both are marked as data, not instructions. The reply must be a full 1-5 scorecard or it is refused, and it is only printed: it never gates or changes a run | `tests/integration/evaluation/self-eval.test.ts` |

The seatbelt profile also lets a command read the metadata (not the contents) of the parent folders of its root and tool folders, because Node's module loader checks each one. Before this, a Node ES module could not start in the sandbox.

On Linux and Windows the command runs in the plain shell, as the user, inside the temp folder only by convention. Treat `evals/` like `package.json` scripts: only run scenarios you trust, and use a Docker `image` on the grader for stronger isolation.

### Workloads from the project (EV-006)

A scenario with `commit` starts from the project as it was before that commit (`git archive`), plus the commit's test files. `uas eval from-commit` writes such a scenario.

| Risk | Control | Test |
| --- | --- | --- |
| A `commit` value passes options to git (`--upload-pack=…`) | The schema takes a hex hash only; `from-commit` refuses a ref that starts with `-` | `tests/integration/evaluation/workloads.test.ts` |
| The run or a grader changes the project's packages | The folder has its own `node_modules` with one link per package. The file tools and the seatbelt profile follow links and refuse writes outside the folder; the graders may read the packages only. Deleting the folder removes the links, not what they point to | `tests/integration/evaluation/workloads.test.ts` |
| A test setup writes temp files outside the folder | Graders get `TMPDIR`, `TMP` and `TEMP` inside the folder | `tests/integration/evaluation/workloads.test.ts` |

On Linux and Windows the plain shell can write through the package links, as it can write anywhere the user can.

## Open items

| Item | Risk | Next step |
| --- | --- | --- |
| The dashboard records `subscription.signin`, `token.revoke` (a revoke the provider accepted) and `token.forget` (a local sign-out with no or a failed revoke) in `src/interop/api/subscriptions.ts`; `uas auth` and `token.refresh` record nothing | CLI sign-ins and token refreshes show only as `network.call` entries | Record them in `uas auth` and the token refresh path |
| The audit sequence number is per process | Two processes writing at once can repeat a number (incident ids stay unique: `src/security/incidents.ts`) | A lock or a per-process prefix, when the server runs many writers |
| The installers of this repository carry two shared keys (`UAS_SHARED_KEY`, `UAS_SHARED_OPENROUTER_KEY`) | Anybody who has the file can read the keys and use them (A5) | Give the file only to people you trust. Set a limit on the keys. Make new keys when a file gets out |
| The installers can carry the code of the computer that shares (`UAS_SHARED_CODE`) | Anybody who has the file can make pictures, voices and songs on that computer. The code gives no chats, files or commands | Untick sharing: the code stops at once. Tick it again for a new code, and make new installers |
| The computer that shares can give a new program to each UAS whose installer brought its code (`src/control/app-update.ts`) | Who controls that computer, its Tailscale address or `~/.uas/installers` can run programs on the other computers. The files have no signature of their own | Only the code inside the installer counts, never a pasted one: who made the installer was trusted already. The way is HTTPS or Tailscale. Before UAS is a product: sign the files with a key that is not on that computer |
| MCP servers and enabled plugins run as the user, outside the sandbox | A2 with the user's rights | Run them in the sandbox backend (Docker or seatbelt) |
| DLP and the import scan find known patterns only | New secret formats or obfuscated code pass | Add patterns as they are found; alerts show the misses that are blocked |

## GitHub Copilot SDK (IN-015)

| Threat | Control |
| --- | --- |
| Copilot uses a built-in tool, agent, or MCP server (A1, A6) | Start in empty mode. Set `availableTools` to custom UAS names only. Exclude built-ins and MCP, disable built-in agents, search, instructions and automatic continuation. Reject other permissions. Verify the exact tool inventory before sending prompts and check execution and pending requests. A mismatch aborts the session, records `policy.violation` and locks the row. |
| A tool skips policy (A1) | SDK tool definitions have no handler. AgentLoop sends calls to the UAS executor for permissions, approvals, sandbox and audit. Only then can `handlePendingToolCall` return a result. |
| Classified text or credentials leave the device (A1, A3) | The enabled plan adds the API destination to residency policy. `guardedFetch` checks classification and DLP on system text, tools, transcript, prompts and results before SDK submission. A runtime proxy callback rejects hosts outside github.com, githubcopilot.com and githubusercontent.com and their subdomains. |
| Credentials or history leak (A4, A5) | The stdio child receives an environment allowlist including the optional user-supplied `COPILOT_GITHUB_TOKEN`. No UAS provider keys or general GitHub token variables. The CLI owns its login. SDK errors are mapped to fixed text. The private `COPILOT_HOME` and work directory use mode 0700. Telemetry and infinite sessions are disabled. Disconnect and request deletion on completion, eviction and shutdown. Abrupt termination may leave local state. |
| Dependency compromise or crash (A2) | Pin the optional SDK and lockfile integrity. Use a separate process. The native dependency's installation script still runs at install time. Review release notes and repeat the guide's manual verification on upgrades. |
| Unexpected usage | Refuse automatic model switches and stop at a reported plan limit. Keep additional spending blocked on GitHub. |

Still open: the runtime is closed-source code running with the user's access. The experimental network callback depends on the SDK applying it to spawned requests. UAS cannot distinguish paid AI credits from included credits. Verify the tool inventory, CLI login visibility, destinations and billing on a real account.
