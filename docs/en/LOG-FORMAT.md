# `log.jsonl`

One JSON object per line, appended to `~/.dsh/self-compact/log.jsonl` (or `<dataDir>/log.jsonl`). Past about 2 MB the file moves to `log.1.jsonl` and a new one starts; an unreadable log is never overwritten.

Every record carries `ts` (ISO 8601) and `session` (session id). Records about a request also carry `node` (the handoff milestone label).

## Records

| `result` | Written when | Extra fields |
|---|---|---|
| `queued` | the gate accepted the call and the handoff was written | `pct`, `file` (absolute handoff path), `langSource`; `userRequested: true` when the call carried `user_requested: true` (the floor was skipped) |
| `done` | compaction returned a result | `beforePct`, `afterPct`, `dropped` (`result.shadowedTokenCount`), `durationMs`, `langSource` |
| `p-sample` | the post-compact size was measured after a compaction | `pSample` (tokens the next request carries), `p` (the project estimate after folding it in) |
| `continued` | the continuation prompt was submitted | — |
| `preempted` | the host's automatic compaction or `/compact` landed after the request was queued; nothing more was compacted | `beforePct`, `afterPct`, `dropped` (size difference in tokens) |
| `resumed` | `compact_now` ended in `failed:*` or `skipped:*` and the next step was handed straight back | — |
| `stale` | more than 3 tool calls followed a queued request before the turn ended | — |
| `steer` | the steer line was shown to the model | `pct` |
| `judge:compact`, `judge:wait` | the private question was answered | `pct`, `reason` (200 characters max), `cacheRead`, `input`, `output` (tokens, when the provider reports usage) |
| `judge:unclear` | the answer named no verdict first; nothing is compacted | as above, no `reason` |
| `judge:failed` | the call failed, was cut off, or ended in a tool call; nothing is compacted | `pct`, `reason` |
| `judge:void` | a new turn started before the answer | `pct`, optional `reason`, optional usage |
| `quiet-done` | a quiet compaction finished | `beforePct`, `afterPct`, `dropped`, `durationMs` |
| `quiet-superseded` | a new turn started before the compaction could run | — |
| `quiet-<outcome>` | a quiet compaction ended otherwise; `<outcome>` is `skipped:no-range`, `failed:<code>` or `abandoned:<reason>` | as for the outcome |
| `waiting:agent-busy` | a queued request is still waiting after `maxIdlePolls` polls (once per wait), or a new turn took the idle phase before it could compact | — |
| `retry:<code>` | one attempt failed and another is queued | `reason` (first 200 characters) |
| `skipped:no-range` | `compactNow()` returned `null` | `reason`, `durationMs` |
| `denied:<reason>` | the gate refused the call | `pct`; `<reason>` is `below-floor` or `disabled` |
| `failed:<code>` | retries exhausted | `reason` (first 400 characters), `durationMs` |
| `abandoned:<reason>` | the plugin stopped waiting | `reason`; `<reason>` is `context-disposed`, `agent-busy` or `no-engine` |

`pct`, `beforePct`, `afterPct` are percentages with one decimal (`52.3`), not fractions. `afterPct` and `pSample` are measured from the replayed session tail, so they are the prompt the next request carries.

`langSource` says where the chat language came from: `tool` (this call), `inherited` (the previous compaction), `detected` (the user's last 5 messages) or `none`.

Quiet records carry no `node`: nobody named one.

## Example

```json
{"ts":"2026-11-18T04:54:06.301Z","session":"s-da68","node":"MR up","pct":21.4,"result":"queued","file":"C:\\Users\\me\\.dsh\\self-compact\\handoff\\2026-11-18T04-54-06-300Z-mr-up.md","langSource":"tool"}
{"ts":"2026-11-18T04:54:31.807Z","session":"s-da68","node":"MR up","result":"done","beforePct":21.4,"afterPct":6.2,"dropped":171000,"durationMs":25334,"langSource":"tool"}
{"ts":"2026-11-18T04:54:31.809Z","session":"s-da68","result":"p-sample","pSample":62000,"p":62000}
{"ts":"2026-11-18T04:54:31.810Z","session":"s-da68","node":"MR up","result":"continued"}
{"ts":"2026-11-18T06:20:11.120Z","session":"s-da68","pct":21.8,"cacheRead":227400,"input":900,"output":160,"result":"judge:compact","reason":"the release is out and nothing is pending"}
{"ts":"2026-11-18T06:20:29.482Z","session":"s-da68","result":"quiet-done","dropped":166000,"durationMs":18320,"beforePct":21.8,"afterPct":6.4}
```

## Reading the numbers

- **Whether the lines fit.** `p` converges to your real post-compact size and the lines follow it. Many `denied:below-floor` lines mean the model calls too early.
- **Whether the question is cheap.** `cacheRead` should be close to the context size. If it is near zero, the provider's cache expired before the question: lower `quietAfterMin`.
- **Whether the model judges well.** Read the `reason` of `judge:wait`. "Waiting for the user" or "nothing left to do" is a wrong reason.
- **Whether steering works.** `steer` without a following `queued` means the model saw the line and kept working.
- **Manual compactions.** `queued` with `userRequested: true` skipped the floor and says nothing about the lines.

## Failure signatures

| Symptom | Likely cause |
|---|---|
| `failed:busy` repeatedly | another compaction owns the durable lock, or a `/compact` is running |
| `failed:summary` | the summarizer call failed through all retries; usually a route error |
| `abandoned:context-disposed` | headless one-shot: the process disposed the composition first |
| `abandoned:agent-busy` | the agent never turned idle within `maxIdleWaitMs` |
| `skipped:no-range` every time | there is nothing before the last message; the session is too short |
| `judge:failed` every time | the route rejects or cuts off the request; read `reason` |
| `stale` often | the model keeps working after `compact_now`; the tool reply asks it to end the turn |
