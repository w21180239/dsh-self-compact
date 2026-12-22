# AGENTS.md

Notes for coding agents working in this repository. Human contributors: `CONTRIBUTING.md` has the same rules with more context.

## What this package is

A DeepSeek Harness plugin bundle. `lib/index.js` is the entire lifecycle (tool registration, idle queue, quiet timer, compaction call, continuation, steer line). `lib/gate.js`, `lib/handoff.js` and `lib/config.js` are pure functions with tests; `lib/judge.js` builds and reads the private question; `lib/history.js` finds the session log; `lib/profile.js` owns the locked `profile.json`; `lib/strings.js` holds every model-facing line (en, zh).

It does **not** own `ctx.compaction`. Never add code that disables the `compaction-basic` row; see `docs/en/DESIGN.md` §2 for the condition that would change this.

## Commands

| Command | Purpose |
|---|---|
| `npm test` | 47 offline tests; the only gate that must pass before any change is claimed done |
| `node --import ./tests/register.mjs --test tests/logic.test.mjs` | same thing, explicit loader |
| `npm run test:e2e` | five live scenarios in the installed `dsh`, scripted model, about a minute; `-- <name>` runs one |
| `dsh --profile <p> --dump-config` | confirm the bundle row composes |

There is no build step and no linter. Do not add one: the package must stay installable as plain ESM.

## Host seams in use

Import only from these, and declare each one as an optional peer dependency in `package.json` — the loader routes host packages by that declaration. A missing entry fails at runtime with `Cannot find package '@deepseek-ai/...'`.

| Seam | Used for |
|---|---|
| `@deepseek-ai/dsh-tools` → `defineTool` | registering `compact_now` |
| `@deepseek-ai/dsh-llm` → `createUserMessage` | synthesizing the continuation, the quiet note and the lines |
| `@deepseek-ai/dsh-llm` → `BlockAssembler`, `ctx.llm.stream(request)` | the private question; nothing it does reaches the session |
| `session.requestHeader()`, `deriveMessages()`, `toolHistory()` | the main request's prefix, replayed for the private question |
| `agent.inject(message)`, `agent.inbox.remove(id)` | the note after a quiet compaction: durable, never wakes the agent |
| engine `config` (`thresholdRatio`, `headroomTokens`, `modelPolicies`) | the host's own compaction limit |
| `ctx.tools.get('session_event_search', agent)` | whether the history search tool is mounted |
| `ctx.tools.register` | tool registration (inside `ctx.effect`) |
| `ctx.tokenMeter.contextPressure(session)` | the window, and the fallback prompt size |
| `ctx.tokenMeter.measure(session).totalTokens` | the prompt size the next request carries; the sample above cannot see a compaction |
| `ctx.agentPresets.serviceFor(agent, 'compaction')`, then `agent.ctx`, then root `ctx.get('compaction')` | the host's own compaction. Never inject `compaction`: preset hosts mount the engine in an isolated entry group, so the root never has it and the row would wait forever |
| `ctx.on('agent/status')` | idle boundary: runs the queue, arms the quiet timer; `running` voids a quiet run |
| `ctx.on('tools/result', (exec, result))` | staleness of a queued request (emit mode; cannot alter dispatch) |
| `ctx.on('agent/pre-step', …, { prepend: true })` | turn start (`payload.step === 1`, human when a message has `source.kind === 'user'`) and every line: steer, stale, language |
| `agent.followup(message)` | the continuation after `compact_now` only (wakes an idle agent into a new turn) |
| `agent.session.snapshotEvents()` | real user messages (after queueing, the original request, the last 5) |
| `agent.session.header` | `origin === 'subagent'` / `delegationDepth` for subagents, `cwd` as the profile project key |
| `ctx.get()` for `headlessStartup`, `sdkAppStartup` | non-interactive session: no question, no steer line. `acpAppStartup` is left out on purpose: Orca chats run on it, and the bridge answers a prompt only after the continuation |

## Invariants

1. `compactNow()` is never wrapped in `agent.runMaintenance()`; the engine reserves the idle phase itself.
2. One queued request per session; a second call reports the existing node.
3. Every request ends with exactly one terminal `log.jsonl` record (`docs/en/LOG-FORMAT.md`).
4. A line never breaks a step: any failure returns the untouched decision.
5. A compaction checkpoint is a `user/message` with `source.kind !== 'user'` — it is not the human taking over.
6. Torn-down contexts log `abandoned:context-disposed` and are not retried.
7. The private question and its answer are never appended to a session. The request must equal the main request plus one trailing user input.
8. Only a finished COMPACT answer from a run that is still current compacts. Everything else does nothing.
9. A quiet compaction submits no prompt.
10. `result` codes and log field names are a contract; adding is fine, renaming is breaking.

## Verification before claiming done

- `npm test` green, and the new behaviour has a test that fails without the change.
- If behaviour changed: `README.md`, `README.zh-cn.md`, both `DESIGN.md` files, `docs/en/CHANGELOG.md`, and `docs/en/LOG-FORMAT.md` if a record changed.
- Live verification (`npm run test:e2e`; `docs/en/DESIGN.md` §9) for anything touching lifecycle, loader resolution or idle timing. Offline tests cannot see those classes of bug.
