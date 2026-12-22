# Design

Why this plugin is shaped the way it is. Read the README first for behaviour; this file records the seams, the trade-offs, and the rules that must survive refactoring.

## 1. The problem it solves

DeepSeek Harness already compacts automatically when a routed request approaches the window (`@deepseek-ai/dsh-compaction-basic`, default `thresholdRatio` 0.8). That trigger knows *how much* context exists, not *where the task is*. In long sessions the moments that matter are task boundaries: a block closes, an MR goes up, a topic changes. Compacting there keeps the summary coherent and drops a large, already-finished region. Compacting at 80% often lands mid-block, and the summarizer has to guess.

The Claude-side original (`claude-code-self-compact`) moved that judgement into the model. This is the same move on Harness, with one structural difference described in §2.

## 2. Host seams

### 2.1 `compactNow()` takes no instructions

```ts
abstract compactNow(agent, signal, sourceCommandId?): Promise<CompactionResult | null>
```

Checked again on 0.3.0-rc.4: no instructions parameter, and `BasicCompactionEngine.summarize()` appends its own fixed instruction. So the model's words cannot steer the summary; they are handed over verbatim after it.

| Path | Cost | What it buys |
|---|---|---|
| **A. Verbatim carrier** (shipped) | none; the stock engine keeps `ctx.compaction` | handoff fields or keep-notes reach the model word for word |
| **B. Take over the engine** | disable the `compaction-basic` row, subclass `CompactionEngine`, mirror its whole configuration | the summary body itself obeys the handoff |

B claims the row that `dsh-live-compact` and `dsh-smart-compact` also claim, and copies a configuration surface upstream still changes. It only improves prose around facts that A already keeps, so it stays out.

`compactNow()` selects its range with `retainTokens` 0: only the last surface node, normally the last assistant answer, stays verbatim. Pressure compaction keeps a longer priced tail; the manual seam does not.

### 2.2 Finding the engine

The engine is not always at the root: preset-based hosts (`dsh-tui`) disable the root `compaction-basic` row and mount each preset's rows into an **isolated entry group**. A service in an isolated group is visible neither from the root nor from the agent context — the live probe answered `agent ctx: present, root: missing` — so the documented way in is the registry: `ctx.agentPresets.serviceFor(agent, 'compaction')`. The plugin therefore never injects `compaction` (a missing root service leaves the row waiting forever and the tool silently absent) and resolves the engine as preset group → agent context → root, reporting all three probes when a session has none.

### 2.3 The private question

The host has no fork or side-question call. `ctx.llm.stream(GenerateOptions)` is the closest supported one, and it is what `dsh-compaction-basic` calls for its own summary. `lib/judge.js` builds the request as the agent loop does: `session.requestHeader()` gives provider, model, effort, output cap and tools; `session.deriveMessages()` and `session.toolHistory()` give the conversation; one user input follows. The provider sees the main request's prefix byte for byte (checked against a recorded main request on a real host), so it is served from cache.

- The stream appends nothing to the session. The question and the answer exist only in this process and, as a verdict and a one-line reason, in `log.jsonl`.
- It runs outside `runMaintenance()`: inside it, the user's next message would wait for the answer.
- Tools stay in the request because removing them changes the prefix. A tool call in the answer is never run and counts as a failure.
- Only a `stop` finish counts. Errors, aborts and cut-off answers never compact.

### 2.4 The carrier after a quiet compaction

`agent.inject()` puts a message in the durable next-step inbox without waking the agent. It is claimed with the next turn and survives a restart. The note is injected **before** `compactNow()` and removed when that fails: input that arrives during the compaction opens a turn the moment it ends, and a note injected afterwards could miss that turn.

The note is claimed by whatever turn comes next. That is normally the user's prompt; a finished background job can also start it, and that turn needs the notes just as much.

### 2.5 History search

The session log is append-only, so nothing is lost by a compaction. `session_event_search` can search it, but its package is not mounted by default. The line names the tool only where `ctx.tools.get()` finds it for the agent, else the log file under `<DSH_HOME>/sessions`, with a Node command that decompresses it (`zstd` is often not installed), else nothing.

## 3. Lifecycle

```
agent/pre-step ──► cancel quiet timer and question · open turn · language line · stale line · steer line
tools/result ────► stale count for a queued request
compact_now ─────► gate → handoff file → queue entry
agent/status idle ─► queued request: compactNow() → log → learn P → continuation
                  └► else, turn just ended and size at the quiet line: arm the timer
timer ───────────► recheck → private question → COMPACT: inject note → compactNow() → learn P
```

Rules that must hold:

1. **One request per session.** A second `compact_now` returns the existing node. While one is queued there is no question and no steer line.
2. **Idle is the trigger.** `agent/status` flips to `idle` when the turn is over. The debounce timer and the poll are fallbacks and wait up to `maxIdleWaitMs`.
3. **`compactNow()` is never wrapped in `agent.runMaintenance()`.** The engine reserves the idle phase itself; wrapping it throws `busy`.
4. **Every request exits with exactly one terminal line.** So does every COMPACT verdict: `quiet-<outcome>`.
5. **Torn-down contexts are `abandoned`, not `failed`,** and are not retried.
6. **New activity voids a verdict.** Each quiet run is one object; a pre-step or a `running` status drops it and aborts the request. The run is checked again after the answer and before each compaction attempt.
7. **A retry does not ask again.** Both paths share one retry loop (`maxRetries`, `retryDelayMs`). `busy` from a turn that started meanwhile is not a failure: a queued request goes back to waiting for idle, a quiet run ends.
8. **After WAIT or an unclear answer** the question waits for 10k more tokens. After an error it may be asked at the next quiet moment. Falling below a line clears its state, which also covers the host's own compaction and `/compact`.
9. **A quiet compaction submits nothing.** Only `compact_now` continues by itself, and not when a real user message arrived after it was queued.
10. **Never twice.** A `compaction/summary` event after queueing means another compaction won: the request ends as `preempted` and still continues. A smaller context alone does not count, because the host also prunes tool results.
11. **Stale rule.** More than 3 other tool calls after `compact_now` drop the request; the next step says so.
12. **Subagents and non-interactive sessions.** `origin === 'subagent'` or `delegationDepth > 0` is denied. Headless and SDK hosts get neither the question nor the steer line. ACP hosts get both, whether a person or a program drives them: `dsh-acp` settles a prompt only when the agent, its maintenance work and any turn woken behind it are done (`AcpSession.settleAfterQuiescence`), so the compaction and the continuation belong to the same prompt. A compaction that needs a retry is the exception: the prompt is answered during the retry delay, and the continuation runs after it.

## 4. The lines

```
limit = min(thresholdRatio * window, window - maxTokens - headroomTokens)     the host's own, model policies included
line(g) = max(P + 25k, min(P + g, 0.8 * limit))
quiet = line(quietGainK)    steer = line(steerGainK)    floor = min(P + 35k, steer)
```

When the output reserve leaves no room (a 200k window with `maxTokens` 256k), the host refuses that route's pressure policy; `limit` then falls back to the ratio.

**Cost model.** Prices relative to one uncached input token: `r` cache read, `w` cache write, `o` output. `H` = prompt head that a compaction leaves unchanged, `S` = summary output, `J` = judge output, `C = P + g`.

```
cost  = r*C + o*S + (w - r)*(P - H)      plus r*C + o*J for the private question
gain  = r*g per later request
N     = cost / gain
```

With P = 80k, H = 30k, S = 5k, J = 0.5k:

| Model | r | w | o | quiet 70 | quiet 140 | steer 130 | steer 250 | floor 35 |
|---|---|---|---|---|---|---|---|---|
| Claude Opus 5.6 (reference) | 0.05 | 1.25 | 5 | 29.3 | 15.6 | 14.7 | 8.1 | 51.9 |
| `deepseek-flash` | 0.02 | 1 | 4 | 55.0 | 28.5 | 28.2 | 15.1 | 101.9 |
| `deepseek-v4-pro` | 0.033 | 1 | 3 | 32.1 | 17.0 | 16.2 | 8.9 | 57.6 |

The reference design uses 70 and 130 on Opus. The same payback on `deepseek-flash` needs 136k and 258k, on `deepseek-v4-pro` 78k and 145k; other values of P, H and S between 60k and 100k, 25k and 40k, 3k and 8k move these by a few k. The defaults are priced for `deepseek-flash` because dsh selects it by default. The floor stays at 35k: it only stops pointless calls, and one that never pays back costs about $0.02 there.

Assumptions not measured here: how long the provider keeps a cached prefix, and how many reasoning tokens the model spends on the question.

**Measuring.** `used` is the prompt size the *next* request would carry, which is not the same thing the meter hands out for free. `tokenMeter.contextPressure()` returns the last provider sample; nothing but a request reports usage, so it cannot observe a compaction and keeps answering the pre-compact size until the model replies again. `tokenMeter.measure(session).totalTokens` replays the durable tail and reprices the current surface, so it sees the shadowed region disappear. The gate prefers it and keeps the sample as the fallback (a meter without `measure`, a throwing call, or a zero result). Without this, the first live TUI compaction logged `30.3% -> 30.4%` after dropping 235,938 tokens, and a second `compact_now` in that window would have been accepted against a context that was already 3% full.

**Learning P.** Right after each compaction `measure()` already replays the new tail, so the sample needs no wait for the next step. It folds into an exponentially weighted estimate (weight 0.3) per project and globally; a sample more than 50% off the estimate is an outlier and moves it by 0.1 only, and three same-side outliers in a row reset the estimate to their mean. P for planning comes from the first source that has one: this session's latest sample, the project estimate, the global estimate (each trusted from 3 samples), then the session's first non-zero measured size + 25k (step 1 usually reads 0 before any usage sample; a first reading after step 3 or above 150k is a resumed session, not a baseline; with no measurement the baseline is 65k, so P = 90k).

**Profile lock.** Several dsh processes share `profile.json`, so every read-modify-write runs under a lock directory (`profile.json.lock`, created with `mkdir`, up to 40 tries 25 ms apart, a lock older than 5 s is stale) and lands by writing a temporary file and renaming it. A process that does not win the lock skips that update.

## 5. The steer line

It is appended in `agent/pre-step` from step 2 of a turn, so a new prompt is answered first. It repeats after growth of 5% of `limit`. It uses the plugin's own `MessageSource` kind (`self-compact`, `form: 'snapshot'`). Any failure in the listener returns the untouched decision.

## 6. Language rules

A compaction drops the chat language and the output conventions first, so they travel on their own. Per sub-field the `language` given to `compact_now` wins, then the previous compaction's; `chat` falls back to the language detected from the user's last 5 messages (code, URLs and paths removed; at least as many CJK characters as Latin words reads as Chinese). They lead the handoff file, open the continuation, are part of the quiet note, and repeat on the first 3 human turns; the turn that already carries the note does not repeat them.

## 7. Storage layout

```
~/.dsh/self-compact/               (or dataDir)
  handoff/2026-11-17T04-51-13-237Z-live-e2e.md
  log.jsonl
  log.1.jsonl                      after a rotation
  profile.json
```

Handoff filenames are the ISO time with dashes plus a slug of `node` (`[a-z0-9-]`, 40 chars), so they are safe on Windows. `log.jsonl` rotates past 2 MB. `profile.json` holds the P estimates per project and globally; an unreadable one reads as empty.

## 8. Reporting and error codes

| `compact_now` reply | Meaning |
|---|---|
| `scheduled at N% (M tokens)` + handoff path | accepted; the turn should end with one line |
| `denied: context is N% … below the floor` | nothing was written (the reply names `user_requested: true`) |
| `denied: missing required field(s) …` | call again with a complete handoff |
| `denied: the handoff file could not be written …` | filesystem failure; nothing was scheduled |
| `denied: only the main session compacts …` | called from a subagent |
| `a compaction is already scheduled (node …)` | duplicate call; the queued request stays |

`log.jsonl` `result` values: `queued`, `done`, `preempted`, `p-sample`, `continued`, `resumed`, `stale`, `steer`, `judge:compact|wait|unclear|failed|void`, `quiet-done`, `quiet-superseded`, `quiet-<outcome>`, `retry:<code>`, `skipped:no-range`, `denied:<reason>`, `failed:<code>`, `waiting:agent-busy`, `abandoned:context-disposed|agent-busy|no-engine`. Fields: `docs/en/LOG-FORMAT.md`.

## 9. Testing strategy

`tests/loader.mjs` points `@deepseek-ai/dsh-tools` and `@deepseek-ai/dsh-llm` at stubs, so the real plugin entry runs on plain Node. Loader resolution, idle timing, the inbox and prefix equality only show on a real host. `npm run test:e2e` runs the installed `dsh` with an isolated `DSH_HOME`, a profile of `dsh-base` + this bundle + a small driver plugin that creates an agent (the headless profile counts as non-interactive), and a scripted local model. Cases: root engine, preset engine, quiet compaction, failed compaction, user turn during a retry.

## 10. Removed in 0.3.0

| Removed | Why |
|---|---|
| node flags, block-start hint, turn-end self-check, size nudges | visible, and each self-check stayed in the context of every later turn; the private question replaces them |
| break-even call counts and price keys | two gains with a stated calculation (§4) say the same with fewer knobs |
| skill working set, `keep_skills` / `drop_skills` | the host reloads a skill in one call; the reference design dropped it too |
| reread watch, `lang-drift` | they fed the decision to take over `summarize()`, which is settled (§2.1) |

Kept because this host needs them: engine lookup per session, the handoff file and continuation (no summarizer instructions), the idle queue with retries, the stale rule, `user_requested`, P learning with its lock.

## 11. Open questions

- A long-running subagent could benefit from compaction. It needs a policy for who owns the continuation.
- If `compactNow()` ever takes instructions, the keep-notes should go there and the injected note shrink to one line.
