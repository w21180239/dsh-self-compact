> [!IMPORTANT]
> **This repository is no longer maintained.** It is now part of [CompactWise](https://github.com/w21180239/compact-wise), one plugin for Claude Code, DeepSeek Harness and Pi. See the [migration guide](https://github.com/w21180239/compact-wise/blob/main/docs/en/MIGRATION.md).

# dsh-self-compact

**A DeepSeek Harness plugin that compacts a long session at a good moment. When the session is quiet it asks the model in private and compacts without a prompt; in a long turn the model calls `compact_now`, and work resumes by itself.**

[English](README.md) · [简体中文](README.zh-cn.md) · [Design](docs/en/DESIGN.md) · [Changelog](docs/en/CHANGELOG.md) · [Log format](docs/en/LOG-FORMAT.md)

MIT OR Apache-2.0

## Why

Threshold compaction fires at an arbitrary moment, often mid-task, and until then every request pays for the whole context. A manual `/compact` works better, but only when you are there to pick the moment.

This plugin asks the model, the only participant that knows where the task stands. It does **not** replace the compaction engine: `@deepseek-ai/dsh-compaction-basic` keeps owning `ctx.compaction`, its automatic compaction stays armed and is never delayed, and this plugin only decides *when* to call the engine's public `compactNow()` seam.

It is the port of [`claude-code-self-compact`](https://github.com/w21180239/claude-code-self-compact). One difference is structural: dsh's `compactNow()` takes no instructions for the summarizer, so whatever must not depend on the summary's wording is handed to the model verbatim afterwards.

## How it works

```
turn ends, context at or above the quiet line
        │  3 minutes without a new turn
        ▼
private question: "is this a good point to compact?"      (never in the transcript)
        ├─ WAIT ─────────────► nothing; asked again after 10k more tokens
        ├─ no verdict, error ► nothing
        ├─ new turn meanwhile► the verdict is void
        └─ COMPACT ──────────► compactNow(); no prompt is submitted
                               the model's own notes wait for the next turn

a turn keeps running, context at or above the steer line
        │  one line: call compact_now at the next safe step
        ▼
compact_now(handoff) ► handoff file ► turn ends ► compactNow() ► work resumes at next_step
```

**The private question.** It is the main conversation's own request with one message appended: same provider, model, effort, tools and messages, sent through `ctx.llm.stream()`, the call the host's summarizer uses. The provider therefore serves the prefix from its cache. Nothing is written to the session, so you and later turns never see the question or the answer. The test is: would the next step be done worse with only a good summary plus the files on disk? Waiting for you, background jobs and little work left are no reasons to wait. A debugging loop, a half-done edit, or numbers and text that exist only in the conversation are.

**After a quiet compaction** nothing runs. The next turn, normally your next message, carries one context line: where the full history can be searched and the language rules, followed by the notes the model wrote before the compaction (2,500 characters at most). The history pointer is `session_event_search` where that tool is mounted, else the session log file.

**In a long turn** the steer line repeats after each 5% of growth (of the host's own compaction limit). The model judges the moment. `compact_now` is refused below P + 35k, unless you asked for the compaction.

Subagents are denied and get no lines. Headless and SDK sessions have `compact_now` but neither the question nor the steer line: ending the turn there can end the run. ACP sessions (`dsh-acp-app`: Orca, editors, automation clients) get both. The ACP bridge answers a prompt only after the compaction and the resumed work are finished, so a client that closes on the reply loses nothing. The exception is a compaction whose first attempt fails: the reply comes then, and the retry and the resumed work follow it.

If `compact_now` fails for good, the context is unchanged and the model is told to go on with its next step.

## Requirements

- DeepSeek Harness `>=0.2.2-rc.1` (0.3.0 is tested on `0.2.2-rc.1`, `0.3.0-rc.2` and `0.3.0-rc.4`; 0.3.1 on `0.3.0-rc.4`).
- A routed model that reports a `contextWindow`; the gate has nothing to measure otherwise.
- Node 22+ for the offline tests.

## Install

```sh
dsh plugin --profile <name> add dsh-self-compact
```

During development, install from a checkout:

```sh
dsh plugin --profile <name> add link:/absolute/path/to/dsh-self-compact
```

**Restart dsh afterwards.** The loader keeps one module per resolved URL, so an installed bundle is not recomposed inside a running host.

Verify that the `self-compact` row composed:

```sh
dsh --profile <name> --dump-config
```

Then ask the model "which compaction tools do you have?" — `compact_now` should be in the list.

## What the handoff keeps

`compact_now` takes a structured handoff:

| Field | Required | Meaning |
|---|---|---|
| `node` | yes | Milestone label, e.g. "MR up", "tests green" |
| `next_step` | yes | The first action after compaction, written as an instruction to itself |
| `objective` | no | What the session is trying to achieve |
| `standing_orders` | no | Your rules, constraints and permissions, in your words |
| `decisions` | no | Decisions taken, with reasons |
| `artifacts` | no | Files, branches, URLs and IDs produced |
| `pending` | no | Every open item and how it reports back |
| `done` | no | Finished work worth naming |
| `drop` | no | Material that may be dropped |
| `lessons` | no | What failed and why |
| `language` | no | `{chat, outputs[]}`: the chat language and one rule per output channel |

A call missing a required field is denied and the field is named.

**User-requested compaction.** `user_requested: true` is not part of the handoff. The model sets it only when your latest message explicitly asked to compact; the call then skips the floor (the `enabled` switch still denies), so a manual request compacts at any context size. ACP hosts have no prompt to confirm a below-floor request, so the call goes straight through. `queued` records carry `userRequested: true`.

Rendered as Markdown, the handoff is the durable record the model can re-read. The plugin adds to it: the session's original request (the first real user message, 1,500 characters, read from the append-only log so it survives any number of compactions) and your last 5 messages. The continuation prompt repeats `next`, `standing_orders`, `pending`, `decisions` and `artifacts` verbatim (items capped at 400 characters; 24 / 12 / 16 items respectively, with a "… N more in the handoff file" line) so they do not depend on how the summarizer paraphrased anything. `done` / `drop` / `lessons` stay in the file only — repeating stale conclusions as current state costs more than it recovers. The continuation also says where the full history can be searched.

**Language rules.** The chat language and the output conventions (code, commits, outgoing text) are the first thing a compaction tends to lose. The value comes from the `language` field, else the previous compaction's, else the language detected from your last 5 messages. It leads the handoff file, opens the continuation, and repeats on the first 3 real user prompts after a compaction.

## Thresholds

Every line is a gain over P, the context size right after a compaction. P is learned per project.

| Line | Rule | On a 1M window, P = 80k |
|---|---|---|
| floor | P + 35k | 115k: `compact_now` is refused below it |
| quiet | P + `quietGainK` (140k) | 220k |
| steer | P + `steerGainK` (250k) | 330k |

Quiet and steer are capped at 0.8 × the size at which the host compacts by itself, and never sit below P + 25k. The host's limit is `min(thresholdRatio × window, window − maxTokens − headroomTokens)`: 727k for the DeepSeek defaults. On small windows the cap decides, whatever the gains are:

| Window, output reserve | Host limit | P = 40k: quiet and steer |
|---|---|---|
| 200k, 32k | 102k | 82k |
| 128k, 8k | 54k | 65k (P + 25k); the host fires first |

**Where 140 and 250 come from.** A compaction pays a cached read of the context, the summary, and re-caching what follows the unchanged prompt head. It saves a cached read of the gain on every later request. With P = 80k, a 30k head, a 5k summary and a 0.5k answer, it is repaid after this many requests:

| Prices per 1M (input / cache read / output) | quiet 70 | quiet 140 | steer 130 | steer 250 |
|---|---|---|---|---|
| `deepseek-flash` $0.30 / $0.006 / $1.20 | 55 | **28** | 28 | **15** |
| `deepseek-v4-pro` $1.32 / $0.044 / $3.96 | **32** | 17 | **16** | 9 |
| Claude Opus 5.6, the source of 70/130 | 29 | 16 | 15 | 8 |

Cached reads on `deepseek-flash`, the host's default model, cost 0.02 of input instead of 0.05, so it needs twice the gain for the same payback. **On `deepseek-v4-pro` set `quietGainK: 70` and `steerGainK: 130`.** The prices are those bundled with dsh 0.3.0-rc.2; check them against your route. Only the ratios matter: `deepseek-v4.1-flash` on OpenCode Go ($0.15 / $0.003 / $0.60, models.dev, 2026-12-22) has the same ones as `deepseek-flash`, so the defaults fit it.

One private question at 220k costs about $0.002 on `deepseek-flash` and $0.012 on `deepseek-v4-pro`, plus any reasoning the model does first. If the provider's cache has expired, it costs a full read instead: $0.07 and $0.29.

**P is learned.** It is measured right after each compaction and folded into a moving average per project and globally in `~/.dsh/self-compact/profile.json`; outliers are damped. The plugin uses this session's latest sample, else the project estimate, else the global one (3 samples each), else the session's first measured size + 25k, else 90k.

## Configuration

Override under `- id: self-compact` in the profile's `cordis.patch.yml`. Unknown keys are ignored.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false`: every `compact_now` call is denied, no question, no steer line |
| `quietCompact` | `true` | ask in private at quiet moments, compact when the model agrees |
| `quietGainK` | `140` | quiet line, k tokens above P |
| `steerGainK` | `250` | steer line, k tokens above P |
| `quietAfterMin` | `3` | minutes without a new turn before the question |
| `continuation` | `true` | submit a continuation prompt after `compact_now` |
| `dataDir` | `''` | state directory; empty means `~/.dsh/self-compact` |
| `language` | `en` | `zh` for Chinese model-facing text |

Timing keys that rarely need a change: `debounceMs` (1500, buffer between turn end and a queued compaction), `retryDelayMs` (2000), `maxRetries` (5), `idlePollMs` (250), `maxIdleWaitMs` (180000, how long a queued compaction waits for the agent to turn idle), `maxIdlePolls` (30, polls before the wait is logged).

**Removed in 0.3.0**, now ignored: `floorCalls`, `nodeCalls`, `workCalls`, `floorPct`, `urgentK`, `summaryK`, `cacheReadRatio`, `outputRatio`, `nudgeStepPct`, `autoNodes`, `turnEndCheck`, `hotWindow`, `refInlineK`, `skillBudgetK`, `rereadWindowMs`.

## Observability

`log.jsonl` records one line per step. The ones to read first:

- `judge:compact`, `judge:wait`: the model's verdict and its reason, with the tokens read from cache. A low `cacheRead` means the question did not reuse the conversation's cache.
- `judge:unclear`, `judge:failed`, `judge:void`: no compaction followed, and why.
- `quiet-done`, `done`: size before and after.
- `steer` without a following `queued`: the model saw the line and kept working.

Every record: [docs/en/LOG-FORMAT.md](docs/en/LOG-FORMAT.md).

## How it compares

| | self-compact | [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | [dsh-smart-compact](https://github.com/hoyyang/dsh-smart-compact) | [dsh-block-ptc](https://github.com/mengwEX/dsh-block-ptc) |
|---|---|---|---|---|
| Who picks the moment | model, asked in private when the session is quiet, or by its own call in a long turn | every turn end, mechanically | threshold bands, or the model via `new_context` | model, per block |
| What runs | the host's own summarizer | local rewrite, 0 model calls | zero-model window rollover | the model writes the replacement |
| Handoff survives | structured file + verbatim continuation, or the model's notes verbatim | card in place | notes + mechanical anchor | summary carries the ids |
| Replaces the engine | no | yes | yes | no, but needs the Block PTC preset |
| Works in the default preset | yes | yes | yes | no |

These solve different parts of the problem and can be combined: `live-compact` shrinks the tool output that accumulates *inside* a block, this plugin decides where a block ends and what must survive it.

Two more are close enough to name, and neither is dismissed lightly:

| Plugin | What it does | Where this plugin still differs |
|---|---|---|
| [dsh-clear-mind](https://github.com/john-walks-slow/dsh-clear-mind) ★10 | `mind_map` + `clear_mind(start, end, notes)`: the model inspects its own surface, picks a span, and replaces it with a checkpoint it wrote, through the host's own compaction transaction vocabulary; threshold reminders included | The model picks the span **and writes the summary**, in-turn, so there is no summarizer call and no continuation. Its host peer range is pinned to the `0.1.2-rc` line, older than the `0.2.2` this plugin targets |
| [dsh-agent-compact](https://github.com/MimicHunterZ/dsh-agent-compact) ★5 | `context_compact(startAnchor, endAnchor, summary)` with anchor matching, a spill archive, and a `summarize()` patch that returns the agent's text for one call | Same "the model writes the summary" route, implemented by patching the engine rather than using it as-is |

The difference is a design choice, not a quality ranking. Theirs spends output tokens on one big condensation the model writes itself, saves the extra summarizer request, and needs no idle gap. This one keeps a single compaction code path, acts only above a measured context size, and does not rely on the model condensing a 200k-token span correctly inside a tool call.

## Data and privacy

Everything lives under `~/.dsh/self-compact/` (or `dataDir`), never inside a repository:

- `handoff/<time>-<node>.md` — the handoff, the session id, the original request and your last 5 messages.
- `log.jsonl` — one record per step (full list in [docs/en/LOG-FORMAT.md](docs/en/LOG-FORMAT.md)); rotates to `log.1.jsonl` past 2 MB.
- `profile.json` — the learned post-compact size P per project (keyed by working directory) and globally.

The plugin talks to no service of its own. The private question resends the conversation to the model the session already uses, through the same route and account, as the compaction summary does. Handoff files contain your own words from the conversation — delete the folder whenever you like.

## Limitations

- The summary body is written by the host summarizer and takes no instructions: the engine's `summarize()` appends its own fixed instruction, after the conversation. The continuation, or the note after a quiet compaction, carries what must stay verbatim. Steering the summary means disabling the `compaction-basic` row, subclassing `CompactionEngine`, and mirroring its whole configuration — see [Design](docs/en/DESIGN.md) for why that trade is deferred.
- Main session only: a subagent's context ends with the subagent, so compacting it buys nothing. Subagents are denied; headless and SDK sessions get neither the question nor the steer line.
- The engine is resolved per session. Preset-based hosts disable the root `compaction-basic` row and mount each preset's engine inside an **isolated entry group**, so the plugin reads it through `ctx.agentPresets.serviceFor(agent, 'compaction')`, then the agent context, then the root. A session on the `minimal` preset has no engine at all; `compact_now` then refuses with a reason that names which of the three probes was empty.
- Headless one-shot runs tear the context down right after the turn; a compaction can land as `abandoned:context-disposed`. Long-lived TUI and web sessions are unaffected.
- A compaction takes roughly 5–15 seconds depending on window size and route, and the agent is idle throughout.
- No keystroke awareness: the plugin runs only when the agent is idle, but a compaction can still land right as you start typing. A message sent during it waits until it ends, and drops the continuation.
- The quiet timer lives in the process: a session closed within the quiet period is not asked until its next turn ends.

## Uninstall

```sh
dsh plugin --profile <name> remove dsh-self-compact
```

then restart. Nothing else is touched; delete `~/.dsh/self-compact/` to drop the data.

## Development

```sh
npm test     # node --import ./tests/register.mjs --test tests/logic.test.mjs
npm run test:e2e     # five scenarios in the installed dsh, scripted model, about a minute
```

The 47 offline tests drive the real plugin entry against a fake host (`tests/loader.mjs` points the two host imports at stubs).

0.3.0 was also run against the real host (`0.2.2-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.4`) with an isolated `DSH_HOME` and a local mock model server: COMPACT compacts and submits no prompt, WAIT does not compact, the question reuses the main request's exact prefix, and neither it nor the answer is in the session log. 0.3.1 was run the same way through the ACP app on `0.3.0-rc.4`, where the steer line also leads to `compact_now` and the prompt is answered after the resumed work.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Design notes: [docs/en/DESIGN.md](docs/en/DESIGN.md).

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.
