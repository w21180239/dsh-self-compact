/**
 * Offline logic tests for dsh-self-compact.
 *
 * The host packages are stubbed by tests/loader.mjs, so this runs on any Node
 * 22+ without installing DeepSeek Harness:
 *
 *   node --import ./tests/register.mjs --test tests/logic.test.mjs
 *
 * @module dsh-self-compact/tests
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, isSubagent } from '../lib/index.js';
import { evaluate, hostLimit, learnP, linesFor, measure, pickP, steerDue } from '../lib/gate.js';
import { buildContinuation, dominantLang, langLine, mergeLanguage, normalizeHandoff, renderHandoff } from '../lib/handoff.js';
import { resolveConfig } from '../lib/config.js';
import { sessionLogFile } from '../lib/history.js';
import { NOTES_CAP, parseVerdict } from '../lib/judge.js';
import { loadProfile } from '../lib/profile.js';

const CFG = resolveConfig({});
const FAST = { debounceMs: 0, retryDelayMs: 0, idlePollMs: 0, maxRetries: 1, quietAfterMin: 0 };
// No test may find a real session log.
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'self-compact-home-'));

/** Fresh state dir per test, so no test touches ~/.dsh. */
function tmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `self-compact-${label}-`));
}

function readLog(dir) {
  const file = path.join(dir, 'log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

/**
 * Fake host with only the seams this plugin touches. `host.used` is live, so
 * a compaction callback can shrink it.
 */
function fakeHost(options = {}) {
  const tools = [];
  const listeners = [];
  const host = { used: options.used ?? 0, window: options.window ?? 1_000_000, tools, listeners, asked: [], disposers: [] };
  const services = options.services ?? {};
  host.ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') host.disposers.push(dispose);
      return dispose;
    },
    tools: {
      register(tool) { tools.push(tool); return () => {}; },
      get: (toolName) => (options.search && toolName === 'session_event_search' ? {} : undefined),
    },
    llm: {
      async* stream(request) {
        host.asked.push(request);
        const text = typeof options.answer === 'function' ? await options.answer(request) : options.answer ?? 'WAIT: test default';
        if (text) {
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        }
        yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 9_000, outputTokens: 20 } };
        yield { type: 'finish', reason: options.finish ?? { kind: 'stop' } };
      },
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: host.used, contextWindow: host.window }),
      measure: () => ({ totalTokens: host.used }),
    },
    get(name) {
      if (name in services) return services[name];
      return undefined;
    },
    ...(options.rootEngine === false ? {} : { compaction: { compactNow: options.compact ?? (async () => null) } }),
    on(event, handler, opts) {
      listeners.push({ event, handler, opts });
      return () => {};
    },
  };
  host.listener = (event) => listeners.find((entry) => entry.event === event).handler;
  host.tool = () => tools.find((tool) => tool.name === 'compact_now');
  return host;
}

function fakeAgent(options) {
  const agent = {
    id: options.id,
    status: options.status ?? 'running',
    followups: [],
    injected: [],
    inbox: { remove(id) { const n = agent.injected.length; agent.injected = agent.injected.filter((m) => m.id !== id); return agent.injected.length < n; } },
    ctx: options.ctx,
    session: {
      id: options.id,
      header: options.header ?? { cwd: options.cwd ?? 'D:/proj' },
      snapshotEvents: () => options.events ?? [],
      requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 32_000, reasoningEffort: 'high' }, tools: [{ name: 'read' }] }),
      deriveMessages: () => [{ role: 'system', content: [] }, { role: 'user', content: [{ type: 'text', text: 'work' }] }],
      toolHistory: () => ['history'],
    },
    followup(message) {
      agent.followups.push(message);
    },
    inject(message) {
      agent.injected.push(message);
    },
  };
  return agent;
}

const settle = (ms = 30) => new Promise((resolve) => { setTimeout(resolve, ms); });
const userEvent = (text, time = 0) => ({ type: 'user/message', time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } });
const assistantEvent = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } });
const execOf = (agent) => ({ agent, signal: new AbortController().signal });

async function preStep(host, agent, step, messages = []) {
  return host.listener('agent/pre-step')({ agent, step, turn: 1, messages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
}

const lastText = (decision) => decision.messages.at(-1)?.content[0].text ?? '';

// ---- gate ----

test('lines are gains over P; the floor never denies what steer asks for', () => {
  assert.deepEqual(linesFor(80_000, 727_040, CFG), { p: 80_000, floor: 115_000, quiet: 220_000, steer: 330_000 });
  const pro = linesFor(80_000, 727_040, resolveConfig({ quietGainK: 70, steerGainK: 130 }));
  assert.deepEqual([pro.quiet, pro.steer], [150_000, 210_000]);
});

test('the host limit follows its ratio, output reserve, headroom and model policy', () => {
  const engine = { thresholdRatio: 0.8, headroomTokens: 65_536, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.5 }] };
  assert.equal(hostLimit(engine, { provider: 'x', model: 'y', maxTokens: 256_000 }, 1_048_576), 727_040);
  assert.equal(hostLimit(engine, { provider: 'p', model: 'm', maxTokens: 256_000 }, 1_048_576), 524_288);
  assert.equal(hostLimit(undefined, undefined, 1_000_000), 800_000, 'host defaults without an engine config');
  assert.equal(hostLimit(engine, { maxTokens: 256_000 }, 200_000), 160_000, 'no room left: the ratio alone');
});

test('small windows cap both lines at 0.8 of the host limit, never below P + 25k', () => {
  const at = (window, maxTokens) => linesFor(40_000, hostLimit(undefined, { maxTokens }, window), CFG);
  assert.deepEqual(at(200_000, 32_000), { p: 40_000, floor: 75_000, quiet: 81_971, steer: 81_971 });
  assert.deepEqual(at(128_000, 8_000), { p: 40_000, floor: 65_000, quiet: 65_000, steer: 65_000 });
});

test('the gate denies below the floor; user_requested skips the floor, not the switch', () => {
  const t = linesFor(90_000, 727_040, CFG);
  const low = { used: 120_000, window: 1_000_000, pct: 0.12 };
  const denied = evaluate(low, t, true, 'en');
  assert.equal(denied.reason, 'below-floor');
  assert.match(denied.detail, /12\.0%.*floor 12\.5%.*user_requested: true/);
  assert.match(evaluate(low, t, true, 'zh').detail, /user_requested: true/);
  assert.deepEqual(evaluate({ used: 125_000, window: 1_000_000, pct: 0.125 }, t, true, 'en'), { ok: true });
  assert.deepEqual(evaluate(low, t, true, 'en', true), { ok: true });
  assert.equal(evaluate(low, t, false, 'en', true).reason, 'disabled');
});

test('steer repeats per 5% of the limit', () => {
  assert.equal(steerDue(329_000, undefined, 330_000, 700_000), false);
  assert.equal(steerDue(330_000, undefined, 330_000, 700_000), true);
  assert.equal(steerDue(364_000, 330_000, 330_000, 700_000), false);
  assert.equal(steerDue(365_000, 330_000, 330_000, 700_000), true);
});

test('unknown and removed keys are ignored, bad values rejected', () => {
  const config = resolveConfig({ floorCalls: 1, turnEndCheck: true, quietAfterMin: 0.5 });
  assert.equal('floorCalls' in config || 'turnEndCheck' in config, false);
  assert.equal(config.quietAfterMin, 0.5);
  assert.throws(() => resolveConfig({ quietGainK: -1 }), /non-negative/);
  assert.throws(() => resolveConfig({ quietCompact: 'yes' }), /boolean/);
});

test('verdicts parse from the first line only; notes are capped', () => {
  assert.deepEqual(parseVerdict('**COMPACT**: done\nat step 3\nnext: ship'), { compact: true, reason: 'done', notes: 'at step 3\nnext: ship' });
  assert.equal(parseVerdict('WAIT: live hypothesis').compact, false);
  assert.equal(parseVerdict('I would COMPACT here'), undefined);
  assert.equal(parseVerdict('COMPACTED: x'), undefined);
  assert.equal(parseVerdict(''), undefined);
  assert.equal(parseVerdict(`COMPACT: x\n${'n'.repeat(9_000)}`).notes.length, NOTES_CAP);
});

test('the newest generation of a session log is found under the dsh home', () => {
  const home = tmp('home');
  const dir = path.join(home, 'sessions', '--proj--', 'sid');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['session.jsonl', 'session.v2.jsonl.zstd', 'session.v10.jsonl.zstd', 'session.lock']) fs.writeFileSync(path.join(dir, f), '');
  assert.equal(sessionLogFile('sid', home), path.join(dir, 'session.v10.jsonl.zstd'));
  assert.equal(sessionLogFile('other', home), undefined);
});

test('the exact measurement outranks the stale sample, and the sample is the fallback', () => {
  const meter = { contextPressure: () => ({ pressureTokens: 303_035, contextWindow: 1_000_000 }), measure: () => ({ totalTokens: 34_120 }) };
  assert.equal(measure(meter, {}).used, 34_120);
  const failing = { ...meter, measure: () => { throw new Error('inactive context'); } };
  assert.equal(measure(failing, {}).used, 303_035);
  assert.equal(measure({ ...meter, measure: () => ({ totalTokens: 0 }) }, {}).used, 303_035);
});

test('P learning: EWMA, damped outliers, reset after three, and the fallback order', () => {
  let est = learnP(undefined, 60_000);
  est = learnP(est, 70_000);
  assert.equal(est.p, 63_000);
  est = learnP(est, 200_000);
  assert.equal(est.out.samples.length, 1);
  est = learnP(est, 210_000);
  est = learnP(est, 190_000);
  assert.equal(est.p, 200_000, 'three same-side outliers reset to their mean');
  const profile = { byProject: { a: { p: 50_000, n: 3 } }, global: { p: 70_000, n: 5 } };
  assert.equal(pickP(profile, 'a', 40_000), 40_000);
  assert.equal(pickP(profile, 'a'), 50_000);
  assert.equal(pickP(profile, 'b'), 70_000);
  assert.equal(pickP({ byProject: {} }, 'b', undefined, 30_000), 55_000);
  assert.equal(pickP({ byProject: {} }, 'b'), 90_000);
});

// ---- handoff ----

test('handoff rendering and continuation carry the sections verbatim', () => {
  const { handoff, missing } = normalizeHandoff({
    node: 'MR up',
    next_step: 'review the diff',
    standing_orders: 'never force-push\nanswer in Chinese',
    pending: 'subagent report',
    objective: 'port self-compact',
  });
  assert.deepEqual(missing, []);
  const body = renderHandoff(handoff, { sessionId: 's1', now: 'now', intent: 'build it', recent: ['latest ask'] });
  assert.match(body, /^# Handoff: MR up/m);
  assert.match(body, /## Standing orders \(user's words\)\n\n- never force-push\n- answer in Chinese/);
  assert.match(body, /## Original request\n\n```\nbuild it\n```/);
  assert.match(body, /## Recent user messages/);
  const continuation = buildContinuation(handoff, { beforePct: 42, afterPct: 18, file: 'C:/tmp/h.md', dropped: 420_000 });
  assert.match(continuation, /42% -> 18%/);
  assert.match(continuation, /next: review the diff/);
  assert.match(continuation, /standing orders \(verbatim\):\n- never force-push\n- answer in Chinese/);
  assert.match(continuation, /pending \(verbatim\):\n- subagent report/);
  assert.ok(!continuation.includes('session_event_search'), 'the search tool is named only where it is mounted');
});

test('the opening request is skipped while it is still a recent message', () => {
  const { handoff } = normalizeHandoff({ node: 'n', next_step: 's' });
  const body = renderHandoff(handoff, { sessionId: 's', now: 'now', intent: 'same', recent: ['same'] });
  assert.ok(!body.includes('## Original request'));
});

test('the continuation caps decisions, artifacts and pending', () => {
  const { handoff } = normalizeHandoff({
    node: 'MR up',
    next_step: 'review',
    decisions: ['keep the stock engine', `long: ${'x'.repeat(600)}`],
    artifacts: Array.from({ length: 20 }, (_, i) => `tools/file-${i}.js`),
    pending: Array.from({ length: 30 }, (_, i) => `p${i}`),
  });
  const continuation = buildContinuation(handoff, { beforePct: 40, afterPct: 12, file: 'h.md', dropped: 1 });
  assert.match(continuation, /decisions \(verbatim\):\n- keep the stock engine/);
  assert.match(continuation, /… 4 more in the handoff file/);
  assert.match(continuation, /… 6 more in the handoff file/);
  assert.ok(!continuation.includes('x'.repeat(500)));
});

test('language detection ignores code, paths and URLs', () => {
  // Shape of the live answer that was logged as lang-drift: Chinese prose, an identifier-heavy table.
  const answer = [
    '7 个模块笔记写完，`notes/` 下每个 `lib/*.js` 一份，正文中文、文件名英文：',
    '| 文件 | 对应模块 | 导出数 |',
    '|---|---|---|',
    '| `notes/index.md` | `lib/index.js` | 9（`name`、`inject`、`apply`、`STALE_AFTER_CALLS`） |',
    '| `notes/handoff.md` | `lib/handoff.js` | 14（`normalizeHandoff`、`renderHandoff`、`buildContinuation`） |',
    '| `notes/gate.md` | `lib/gate.js` | 9（`measure`、`breakEven`、`thresholds`、`evaluate`） |',
  ].join('\n');
  assert.equal(dominantLang(answer), 'zh');
  assert.equal(dominantLang('The tests pass and the PR is open at https://github.com/x/y/pull/1.'), 'en');
  assert.equal(dominantLang('Done. The user wrote 请用中文 in the notes file.'), 'en');
  assert.equal(dominantLang('`lib/index.js`'), undefined);
  assert.equal(dominantLang('> Please review the draft before Friday and send it back.\n\n帮我回一下'), 'zh', 'a quoted message is not the user\'s language');
});

test('language rules: given wins, then inherited, then detected; the line leads the continuation', () => {
  const prev = { chat: 'Chinese, English terms OK', outputs: ['code in English'] };
  assert.equal(mergeLanguage(prev, { chat: 'English', outputs: [] }, 'zh', 'en').source, 'tool');
  const inherited = mergeLanguage(prev, undefined, 'en', 'en');
  assert.equal(inherited.source, 'inherited');
  assert.deepEqual(inherited.outputs, ['code in English']);
  assert.deepEqual(mergeLanguage(undefined, undefined, 'zh', 'zh'), { chat: '中文', outputs: [], source: 'detected' });
  const { handoff } = normalizeHandoff({ node: 'n', next_step: 's', language: { chat: 'Chinese', outputs: ['commits in English'] } });
  const text = buildContinuation(handoff, { beforePct: 1, afterPct: 1, file: 'f', dropped: 0 });
  assert.equal(text.split('\n')[0], langLine(handoff.language, 'en'));
  assert.equal(text.split('\n')[0], 'Chat: Chinese | commits in English');
  const fromString = normalizeHandoff({ node: 'n', next_step: 's', language: '{"chat":"English","outputs":[]}' }).handoff;
  assert.equal(fromString.language.chat, 'English');
  assert.equal(normalizeHandoff({ node: 'n', next_step: 's', language: 42 }).handoff.language, undefined, 'malformed never blocks');
});

// ---- triggers ----

test('subagents are recognised from the session header', () => {
  assert.equal(isSubagent({ session: { header: { origin: 'subagent' } } }), true);
  assert.equal(isSubagent({ session: { header: { delegationDepth: 1 } } }), true);
  assert.equal(isSubagent({ session: { header: {} } }), false);
});

// ---- integration ----

test('missing required fields are reported instead of scheduling', async () => {
  const host = fakeHost({ used: 500_000 });
  apply(host.ctx, { ...FAST, dataDir: tmp('missing') });
  const reply = await host.tool().execute({ node: 'only a node' }, execOf(fakeAgent({ id: 'missing-fields' })));
  assert.match(reply, /missing required field\(s\) next_step/);
});

test('a call below the floor is denied and schedules nothing', async () => {
  const dir = tmp('denied');
  const host = fakeHost({ used: 90_000 });
  apply(host.ctx, { ...FAST, dataDir: dir });
  const agent = fakeAgent({ id: 'denied' });
  const reply = await host.tool().execute({ node: 'early', next_step: 'keep going' }, execOf(agent));
  assert.match(reply, /compact_now denied: context is 9\.0%/);
  await settle();
  assert.equal(agent.followups.length, 0);
  assert.equal(readLog(dir).at(-1).result, 'denied:below-floor');
});

test('a call below the floor goes through when the user asked for it', async () => {
  const dir = tmp('user-asked');
  let calls = 0;
  const host = fakeHost({
    used: 90_000,
    compact: async () => {
      calls += 1;
      host.used = 40_000;
      return { shadowedTokenCount: 50_000 };
    },
  });
  apply(host.ctx, { ...FAST, dataDir: dir });
  assert.match(host.tool().description, /user_requested/);
  const agent = fakeAgent({ id: 'user-asked', events: [userEvent('帮我压一下上下文')] });
  const reply = await host.tool().execute({
    node: 'user asked',
    next_step: 'answer the user',
    user_requested: true,
  }, execOf(agent));
  assert.match(reply, /compact_now: scheduled at 9%/);
  const queuedLine = readLog(dir).at(-1);
  assert.equal(queuedLine.result, 'queued');
  assert.equal(queuedLine.userRequested, true);
  agent.status = 'idle';
  host.listener('agent/status')({ status: 'idle', agent });
  await settle();
  assert.equal(calls, 1);
  assert.equal(agent.followups.length, 1);
});

test('the baseline is the first non-zero early reading, not step 1 alone', async () => {
  // A live host reads 0 on step 1 (no usage sample yet).
  const host = fakeHost({ used: 0 });
  apply(host.ctx, { ...FAST, dataDir: tmp('baseline') });
  const early = fakeAgent({ id: 'baseline-early' });
  await preStep(host, early, 1);
  host.used = 40_000;
  await preStep(host, early, 2);
  assert.match(await host.tool().execute({ node: 'n', next_step: 's' }, execOf(early)), /leaves ~65k/);

  host.used = 0;
  const late = fakeAgent({ id: 'baseline-late' });
  for (let step = 1; step <= 4; step += 1) await preStep(host, late, step);
  host.used = 40_000;
  await preStep(host, late, 5);
  assert.match(await host.tool().execute({ node: 'n', next_step: 's' }, execOf(late)), /leaves ~90k/, 'a late first reading is no baseline');
});

test('an accepted call compacts at idle, learns P and resumes from the handoff', async () => {
  const dir = tmp('accepted');
  let calls = 0;
  const host = fakeHost({
    used: 520_000,
    compact: async () => {
      calls += 1;
      host.used = 61_000;
      return { shadowedTokenCount: 459_000 };
    },
  });
  apply(host.ctx, { ...FAST, dataDir: dir });
  const events = [userEvent('port the plugin'), ...Array.from({ length: 5 }, (_, i) => userEvent(`follow-up ${i}`))];
  const agent = fakeAgent({ id: 'accepted', events });
  const reply = await host.tool().execute({
    node: 'tests green',
    next_step: 'open the MR',
    standing_orders: ['no force-push'],
    pending: ['MR link'],
    language: { chat: 'Chinese', outputs: ['commits in English'] },
  }, execOf(agent));
  assert.match(reply, /compact_now: scheduled at 52%/);

  agent.status = 'idle';
  host.listener('agent/status')({ status: 'idle', agent });
  await settle();
  assert.equal(calls, 1);
  assert.equal(agent.followups.length, 1);
  const text = agent.followups[0].content[0].text;
  assert.equal(text.split('\n')[0], 'Chat: Chinese | commits in English');
  assert.match(text, /next: open the MR/);
  assert.match(text, /standing orders \(verbatim\):\n- no force-push/);

  const handoffs = fs.readdirSync(path.join(dir, 'handoff'));
  assert.equal(handoffs.length, 1);
  const body = fs.readFileSync(path.join(dir, 'handoff', handoffs[0]), 'utf8');
  assert.match(body, /## Language rules\n\n- Chat: Chinese\n- commits in English/);
  assert.match(body, /## Original request\n\n```\nport the plugin\n```/);
  assert.deepEqual(readLog(dir).map((e) => e.result), ['queued', 'done', 'p-sample', 'continued']);
  assert.equal(readLog(dir)[2].pSample, 61_000);
  assert.equal(readLog(dir)[2].p, 61_000, 'p is the project estimate, not the trusted planning value');
  assert.equal(loadProfile(path.join(dir, 'profile.json')).byProject['D:/proj'].p, 61_000);
});

test('a newer user message drops the continuation but still compacts', async () => {
  const dir = tmp('user');
  const host = fakeHost({ used: 600_000, compact: async () => ({ shadowedTokenCount: 100 }) });
  apply(host.ctx, { ...FAST, dataDir: dir });
  const agent = fakeAgent({ id: 'user-moved-on', events: [userEvent('new ask', Date.now() + 60_000)] });
  await host.tool().execute({ node: 'node', next_step: 'step' }, execOf(agent));
  agent.status = 'idle';
  await settle();
  assert.equal(agent.followups.length, 0);
  assert.ok(readLog(dir).some((e) => e.result === 'done'));
});

test('a compaction checkpoint is not mistaken for the user taking over', async () => {
  const host = fakeHost({ used: 600_000, compact: async () => ({ shadowedTokenCount: 100 }) });
  apply(host.ctx, { ...FAST, dataDir: tmp('checkpoint') });
  const agent = fakeAgent({
    id: 'checkpoint-not-user',
    events: [{ type: 'user/message', time: Date.now() + 60_000, data: { source: { kind: 'compact-checkpoint' }, content: [] } }],
  });
  await host.tool().execute({ node: 'node', next_step: 'step' }, execOf(agent));
  agent.status = 'idle';
  await settle();
  assert.equal(agent.followups.length, 1);
});

test('a null compaction result is skipped, a throwing one retried then failed', async () => {
  const skipDir = tmp('skip');
  const skip = fakeHost({ used: 600_000, compact: async () => null });
  apply(skip.ctx, { ...FAST, dataDir: skipDir });
  const a = fakeAgent({ id: 'null-result' });
  await skip.tool().execute({ node: 'node', next_step: 'step' }, execOf(a));
  a.status = 'idle';
  await settle();
  assert.deepEqual(readLog(skipDir).slice(-2).map((e) => e.result), ['skipped:no-range', 'resumed']);
  assert.equal(a.followups.length, 1);

  const failDir = tmp('fail');
  let attempts = 0;
  const fail = fakeHost({
    used: 600_000,
    compact: async () => {
      attempts += 1;
      throw Object.assign(new Error('agent is busy'), { code: 'busy' });
    },
  });
  apply(fail.ctx, { ...FAST, dataDir: failDir });
  const b = fakeAgent({ id: 'failing' });
  await fail.tool().execute({ node: 'node', next_step: 'step' }, execOf(b));
  b.status = 'idle';
  await settle(80);
  assert.equal(attempts, 2);
  assert.deepEqual(readLog(failDir).slice(-2).map((e) => e.result), ['failed:busy', 'resumed']);
  assert.equal(b.followups.length, 1, 'the task goes on without the compaction');
  assert.match(b.followups[0].content[0].text, /did not run \(agent is busy\)[\s\S]*Next step: step$/);
});

test('a failed compaction resumes nothing once the user spoke, the context is gone, or continuation is off', async () => {
  const run = async (id, { message = 'boom', events, config } = {}) => {
    const dir = tmp(id);
    const host = fakeHost({ used: 600_000, compact: async () => { throw new Error(message); } });
    apply(host.ctx, { ...FAST, ...config, dataDir: dir });
    const agent = fakeAgent({ id, ...(events ? { events } : {}) });
    await host.tool().execute({ node: 'node', next_step: 'step' }, execOf(agent));
    agent.status = 'idle';
    await settle(80);
    assert.equal(agent.followups.length, 0, id);
    return readLog(dir).at(-1).result;
  };
  assert.equal(await run('fail-user', { events: [userEvent('new ask', Date.now() + 60_000)] }), 'failed:Error');
  assert.equal(await run('fail-disposed', { message: 'inactive context' }), 'abandoned:context-disposed');
  assert.equal(await run('fail-no-continuation', { config: { continuation: false } }), 'failed:Error');
});

test('the engine is found in the preset group, the agent context, or behind the inject guard', async () => {
  const run = async (ctxPatch, agentCtx, id) => {
    const host = fakeHost({ used: 520_000, rootEngine: false });
    Object.assign(host.ctx, ctxPatch);
    apply(host.ctx, { ...FAST, dataDir: tmp(id) });
    const agent = fakeAgent({ id, ctx: agentCtx });
    return host.tool().execute({ node: 'node', next_step: 'step' }, execOf(agent));
  };
  const engine = { async compactNow() { return { shadowedTokenCount: 1 }; } };
  assert.match(await run({ get: (n) => (n === 'agentPresets' ? { serviceFor: () => engine } : undefined) }, { get() { throw new Error('none'); } }, 'preset-group'), /scheduled/);
  assert.match(await run({}, { compaction: engine }, 'agent-ctx'), /scheduled/);
  const guarded = {
    get: (n) => (n === 'compaction' ? engine : undefined),
    get compaction() { throw new Error('cannot get property "compaction" without inject'); },
  };
  assert.match(await run({}, guarded, 'guarded'), /scheduled/);
  assert.match(await run({}, undefined, 'no-engine'), /no compaction engine/);
});

test('subagents are denied and get neither path', async () => {
  const host = fakeHost({ used: 600_000 });
  apply(host.ctx, { ...FAST, dataDir: tmp('sub') });
  const child = fakeAgent({ id: 'child', header: { origin: 'subagent' } });
  assert.match(await host.tool().execute({ node: 'n', next_step: 's' }, execOf(child)), /only the main session/);
  const decision = await preStep(host, child, 1, [userEvent('x').data]);
  assert.equal(decision.messages.length, 0);
});

test('a queued request goes stale after more than three tool calls', async () => {
  const dir = tmp('stale');
  const host = fakeHost({ used: 600_000 });
  apply(host.ctx, { ...FAST, debounceMs: 300, dataDir: dir });
  const agent = fakeAgent({ id: 'stale' });
  await host.tool().execute({ node: 'n', next_step: 's' }, execOf(agent));
  for (let i = 0; i < 4; i += 1) host.listener('tools/result')({ agent, name: 'read', arguments: { file_path: `f${i}` } }, { isError: false });
  assert.equal(readLog(dir).at(-1).result, 'stale');
  assert.match(lastText(await preStep(host, agent, 2)), /expired/);
});

test('language rules ride the first real user prompts after a compaction', async () => {
  const host = fakeHost({ used: 600_000, compact: async () => { host.used = 50_000; return { shadowedTokenCount: 1 }; } });
  apply(host.ctx, { ...FAST, dataDir: tmp('lang') });
  const agent = fakeAgent({ id: 'lang' });
  await host.tool().execute({ node: 'n', next_step: 's', language: { chat: 'Chinese', outputs: ['code in English'] } }, execOf(agent));
  agent.status = 'idle';
  await settle();
  const texts = [];
  for (let i = 0; i < 4; i += 1) texts.push(lastText(await preStep(host, agent, 1, [userEvent(`q${i}`).data])));
  assert.equal(texts.filter((t) => t.includes('Language rules still apply: Chat: Chinese | code in English')).length, 3);
});

test('a busy agent keeps the queue and compacts at the next idle', async () => {
  const dir = tmp('busy-wait');
  const host = fakeHost({ used: 520_000, compact: async () => ({ shadowedTokenCount: 10 }) });
  apply(host.ctx, { ...FAST, dataDir: dir, idlePollMs: 25, maxIdlePolls: 1, maxIdleWaitMs: 5_000 });
  const agent = fakeAgent({ id: 'busy', ctx: host.ctx, status: 'running' });
  const reply = await host.tool().execute({ node: 'n', next_step: 's' }, execOf(agent));
  assert.match(reply, /scheduled/);

  await settle(150);
  const during = readLog(dir).map((e) => e.result);
  assert.equal(during.includes('abandoned:agent-busy'), false, 'a busy agent must not lose the queue');
  assert.ok(during.includes('waiting:agent-busy'), 'the wait is logged once');

  agent.status = 'idle';
  host.listener('agent/status')({ status: 'idle', agent });
  await settle(60);
  assert.equal(readLog(dir).at(-1).result, 'continued');
  assert.ok(readLog(dir).some((e) => e.result === 'done'));
});

test('the queue is abandoned only after the wall-clock budget expires', async () => {
  const dir = tmp('busy-deadline');
  const host = fakeHost({ used: 520_000 });
  apply(host.ctx, { ...FAST, dataDir: dir, idlePollMs: 25, maxIdlePolls: 0, maxIdleWaitMs: 80 });
  const agent = fakeAgent({ id: 'stuck', ctx: host.ctx, status: 'running' });
  await host.tool().execute({ node: 'n', next_step: 's' }, execOf(agent));

  await settle(60);
  assert.equal(readLog(dir).some((e) => e.result === 'abandoned:agent-busy'), false, 'still inside the budget');

  await settle(160);
  const last = readLog(dir).at(-1);
  assert.equal(last.result, 'abandoned:agent-busy');
  assert.ok(last.waitedMs >= 80, 'records how long it waited');
});

test('a new turn that takes the idle phase costs no retry: the queue waits for its end', async () => {
  const dir = tmp('busy-turn');
  let attempts = 0;
  const agent = fakeAgent({ id: 'busy-turn' });
  const host = fakeHost({
    used: 520_000,
    compact: async () => {
      attempts += 1;
      if (attempts > 1) return { shadowedTokenCount: 10 };
      agent.status = 'running';
      throw Object.assign(new Error('busy'), { code: 'busy' });
    },
  });
  apply(host.ctx, { ...FAST, dataDir: dir, maxRetries: 0, idlePollMs: 10, maxIdlePolls: 1, maxIdleWaitMs: 5_000 });
  await host.tool().execute({ node: 'n', next_step: 's' }, execOf(agent));
  agent.status = 'idle';
  await settle(120);
  assert.deepEqual(readLog(dir).map((e) => e.result), ['queued', 'waiting:agent-busy'], 'still queued, logged once');
  agent.status = 'idle';
  host.listener('agent/status')({ status: 'idle', agent });
  await settle();
  assert.equal(attempts, 2);
  assert.deepEqual(readLog(dir).slice(2).map((e) => e.result), ['done', 'p-sample', 'continued']);
});

test('a compaction that landed while the request waited is not repeated, and the task resumes', async () => {
  const run = async (id, type) => {
    const dir = tmp(id);
    let attempts = 0;
    const events = [];
    const host = fakeHost({ used: 520_000, compact: async () => { attempts += 1; return { shadowedTokenCount: 10 }; } });
    apply(host.ctx, { ...FAST, dataDir: dir });
    const agent = fakeAgent({ id, events });
    await host.tool().execute({ node: 'n', next_step: 'the next step' }, execOf(agent));
    events.push({ type, time: Date.now() + 1, data: {} });
    host.used = 90_000;
    agent.status = 'idle';
    await settle();
    return { attempts, log: readLog(dir), agent };
  };
  const lost = await run('preempted', 'compaction/summary');
  assert.equal(lost.attempts, 0);
  assert.deepEqual(lost.log.map((e) => e.result), ['queued', 'preempted', 'continued']);
  assert.equal(lost.log[1].dropped, 430_000);
  assert.match(lost.agent.followups[0].content[0].text, /the next step/);
  const pruned = await run('pruned', 'compaction/prune');
  assert.equal(pruned.attempts, 1, 'pruned tool results are not a compaction');
});

// ---- quiet compaction ----

/** Run one turn that ends at the current size, then let the quiet timer fire. */
async function quietTurn(host, agent, ms = 40) {
  agent.status = 'running';
  await preStep(host, agent, 1, [userEvent('go').data]);
  agent.status = 'idle';
  host.listener('agent/status')({ status: 'idle', agent });
  await settle(ms);
}

function quietHost(id, options = {}, config = {}) {
  const dir = tmp(id);
  const calls = { compact: 0 };
  const host = fakeHost({
    used: 400_000,
    compact: async () => {
      calls.compact += 1;
      host.used = 60_000;
      return { shadowedTokenCount: 340_000 };
    },
    ...options,
  });
  apply(host.ctx, { ...FAST, dataDir: dir, ...config });
  return { host, dir, calls, results: () => readLog(dir).map((e) => e.result) };
}

test('COMPACT compacts silently: no prompt, the notes wait for the next turn', async () => {
  const { host, calls, results, dir } = quietHost('quiet-yes', { answer: 'COMPACT: task finished\nPort is 48213' });
  const agent = fakeAgent({ id: 'quiet-yes', events: [userEvent('port the plugin please')] });
  await quietTurn(host, agent);
  assert.equal(calls.compact, 1);
  assert.equal(agent.followups.length, 0, 'nothing is submitted');
  assert.equal(agent.injected.length, 1);
  const text = agent.injected[0].content[0].text;
  assert.match(text, /compacted while the session was quiet/);
  assert.match(text, /```\nPort is 48213\n```/);
  assert.match(text, /Language rules still apply: Chat: English/);
  assert.notEqual(agent.injected[0].source.kind, 'user');
  assert.deepEqual(results(), ['judge:compact', 'quiet-done', 'p-sample']);
  assert.equal(readLog(dir)[0].cacheRead, 9_000);
  // Claimed with the next prompt: the rules are not repeated in that turn, and come back in the one after.
  const claimed = [...agent.injected, userEvent('next').data];
  assert.equal((await preStep(host, agent, 1, claimed)).messages.length, 0);
  assert.match(lastText(await preStep(host, agent, 1, [userEvent('and then').data])), /Language rules still apply/);
});

test('WAIT does not compact and is asked again only after 10k more', async () => {
  const { host, calls, results } = quietHost('quiet-no', { answer: 'WAIT: comparing values just measured' });
  const agent = fakeAgent({ id: 'quiet-no' });
  await quietTurn(host, agent);
  assert.equal(calls.compact, 0);
  assert.equal(agent.injected.length, 0);
  assert.deepEqual(results(), ['judge:wait']);
  host.used = 409_000;
  await quietTurn(host, agent);
  assert.equal(host.asked.length, 1, 'under 10k of growth');
  host.used = 410_000;
  await quietTurn(host, agent);
  assert.equal(host.asked.length, 2);
  assert.equal(calls.compact, 0);
});

test('no verdict, a failed call, a cut-off answer or a tool call does not compact', async () => {
  const cases = [
    ['unclear', { answer: 'Let me think about it' }, 'judge:unclear'],
    ['empty', { answer: '' }, 'judge:unclear'],
    ['throws', { answer: async () => { throw new Error('boom'); } }, 'judge:failed'],
    ['error', { answer: 'COMPACT: x', finish: { kind: 'error', failure: { message: 'overloaded' } } }, 'judge:failed'],
    ['cut', { answer: 'COMPACT: x', finish: { kind: 'max-tokens' } }, 'judge:failed'],
    ['tool', { answer: 'COMPACT: x', finish: { kind: 'tool-calls' } }, 'judge:failed'],
  ];
  for (const [id, options, expected] of cases) {
    const { host, calls, results } = quietHost(`quiet-${id}`, options);
    await quietTurn(host, fakeAgent({ id: `quiet-${id}` }));
    assert.equal(calls.compact, 0, id);
    assert.deepEqual(results(), [expected], id);
  }
});

test('the question replays the main request with one message appended', async () => {
  const { host } = quietHost('quiet-prefix');
  const agent = fakeAgent({ id: 'quiet-prefix' });
  await quietTurn(host, agent);
  const [request] = host.asked;
  const { config, tools } = agent.session.requestHeader();
  assert.deepEqual({ provider: request.provider, model: request.model, maxTokens: request.maxTokens, reasoningEffort: request.reasoningEffort }, config);
  assert.deepEqual(request.tools, tools);
  assert.deepEqual(request.messages.slice(0, -1), agent.session.deriveMessages());
  assert.match(request.messages.at(-1).content[0].text, /Decide whether this is a good point/);
  assert.deepEqual(request.toolHistory, ['history']);
  assert.equal(request.sessionId, 'quiet-prefix');
});

test('a new turn voids the verdict and aborts the question', async () => {
  let answer;
  const { host, calls, results } = quietHost('quiet-void', { answer: () => new Promise((resolve) => { answer = resolve; }) });
  const agent = fakeAgent({ id: 'quiet-void' });
  await quietTurn(host, agent);
  agent.status = 'running';
  host.listener('agent/status')({ status: 'running', agent });
  assert.equal(host.asked[0].signal.aborted, true);
  agent.status = 'idle';
  answer('COMPACT: done');
  await settle();
  assert.equal(calls.compact, 0);
  assert.equal(agent.injected.length, 0);
  assert.deepEqual(results(), ['judge:void']);
});

test('a new turn inside the quiet period stops the question', async () => {
  const { host } = quietHost('quiet-timer', {}, { quietAfterMin: 0.002 });
  const agent = fakeAgent({ id: 'quiet-timer' });
  await quietTurn(host, agent, 10);
  await preStep(host, agent, 1, [userEvent('more').data]);
  await settle(200);
  assert.equal(host.asked.length, 0);
});

test('a retry does not ask again, and a failure leaves no note behind', async () => {
  let attempts = 0;
  const flaky = quietHost('quiet-retry', {
    answer: 'COMPACT: done',
    compact: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('summary failed'), { code: 'summary' });
      return { shadowedTokenCount: 1 };
    },
  });
  const a = fakeAgent({ id: 'quiet-retry' });
  await quietTurn(flaky.host, a, 80);
  assert.equal(attempts, 2);
  assert.equal(flaky.host.asked.length, 1);
  assert.equal(a.injected.length, 1);
  assert.deepEqual(flaky.results().slice(0, 3), ['judge:compact', 'retry:summary', 'quiet-done']);

  const broken = quietHost('quiet-broken', { answer: 'COMPACT: done', compact: async () => { throw Object.assign(new Error('no'), { code: 'summary' }); } });
  const b = fakeAgent({ id: 'quiet-broken' });
  await quietTurn(broken.host, b, 80);
  assert.equal(b.injected.length, 0);
  assert.equal(broken.results().at(-1), 'quiet-failed:summary');
});

test('a turn that starts between retries ends the quiet run without its note', async () => {
  const { host, results } = quietHost('quiet-super', { answer: 'COMPACT: done', compact: async () => { throw Object.assign(new Error('no'), { code: 'summary' }); } }, { retryDelayMs: 80 });
  const agent = fakeAgent({ id: 'quiet-super' });
  await quietTurn(host, agent);
  agent.status = 'running';
  host.listener('agent/status')({ status: 'running', agent });
  await settle(120);
  assert.equal(agent.injected.length, 0);
  assert.equal(results().at(-1), 'quiet-superseded');
});

test('no question below the quiet line, when off, in a subagent or a non-interactive session', async () => {
  const cases = [
    ['small', { used: 150_000 }, {}, {}],
    ['off', {}, { quietCompact: false }, {}],
    ['disabled', {}, { enabled: false }, {}],
    ['child', {}, {}, { header: { origin: 'subagent' } }],
    ['headless', { services: { headlessStartup: {} } }, {}, {}],
    ['engineless', { rootEngine: false }, {}, {}],
  ];
  for (const [id, options, config, agentOptions] of cases) {
    const { host } = quietHost(`none-${id}`, options, config);
    await quietTurn(host, fakeAgent({ id: `none-${id}`, ...agentOptions }));
    assert.equal(host.asked.length, 0, id);
  }
});

test('the note names the search tool where it is mounted, else the session log file', async () => {
  const withTool = quietHost('hist-tool', { answer: 'COMPACT: x', search: true });
  const a = fakeAgent({ id: 'hist-tool' });
  await quietTurn(withTool.host, a);
  assert.match(a.injected[0].content[0].text, /session_event_search/);

  const dir = path.join(process.env.DSH_HOME, 'sessions', 'p', 'hist-file');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), '');
  const withFile = quietHost('hist-file', { answer: 'COMPACT: x' });
  const b = fakeAgent({ id: 'hist-file' });
  await quietTurn(withFile.host, b);
  assert.ok(b.injected[0].content[0].text.includes(path.join(dir, 'session.v4.jsonl.zstd')));
});

test('disposal stops a pending question', async () => {
  const { host } = quietHost('quiet-dispose', {}, { quietAfterMin: 0.002 });
  await quietTurn(host, fakeAgent({ id: 'quiet-dispose' }), 10);
  for (const dispose of host.disposers) dispose();
  await settle(200);
  assert.equal(host.asked.length, 0);
});

// ---- steer ----

test('steer: from step 2, once per 5% of the limit, silent while a request is queued', async () => {
  // Host defaults, 32k output: limit 800k, step 40k. P falls back to 90k, steer 340k.
  const { host, results } = quietHost('steer', { used: 400_000 });
  const agent = fakeAgent({ id: 'steer' });
  assert.equal((await preStep(host, agent, 1, [userEvent('go').data])).messages.length, 0, 'the prompt comes first');
  const text = lastText(await preStep(host, agent, 2));
  assert.match(text, /Context 40%\. Call compact_now at the next safe step.*You judge the moment/);
  host.used = 430_000;
  assert.equal((await preStep(host, agent, 3)).messages.length, 0);
  host.used = 441_000;
  assert.match(lastText(await preStep(host, agent, 4)), /Context 44\.1%/);
  assert.deepEqual(results(), ['steer', 'steer']);
  await host.tool().execute({ node: 'n', next_step: 's' }, execOf(agent));
  host.used = 600_000;
  assert.equal((await preStep(host, agent, 5)).messages.length, 0);
});

test('no steer below the line or in a non-interactive session', async () => {
  const small = quietHost('steer-small', { used: 300_000 });
  assert.equal((await preStep(small.host, fakeAgent({ id: 'steer-small' }), 2)).messages.length, 0);
  const headless = quietHost('steer-headless', { services: { headlessStartup: {} } });
  assert.equal((await preStep(headless.host, fakeAgent({ id: 'steer-headless' }), 2)).messages.length, 0);
});

test('an ACP session gets the question and the steer line', async () => {
  const { host, calls } = quietHost('acp', { answer: 'COMPACT: done', services: { acpAppStartup: { accepted: true } } });
  const agent = fakeAgent({ id: 'acp' });
  assert.match(lastText(await preStep(host, agent, 2)), /Call compact_now/);
  await quietTurn(host, agent);
  assert.equal(host.asked.length, 1);
  assert.equal(calls.compact, 1);
});
