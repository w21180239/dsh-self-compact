/**
 * dsh-self-compact — model-judged compaction for DeepSeek Harness.
 *
 * Quiet path: a few minutes after a turn, with a large context, the plugin asks
 * the model in private whether this is a good point to compact. On COMPACT the
 * host's engine runs and the model's notes wait for the next turn; nothing is
 * submitted. Long-turn path: one line asks for `compact_now(handoff)`, which
 * queues, compacts at turn end and resumes from the handoff.
 *
 * The stock engine keeps owning `ctx.compaction`; this plugin only decides
 * when to call its public `compactNow()` seam. Automatic threshold compaction
 * stays armed as the safety net and is never delayed.
 *
 * @module dsh-self-compact
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { resolveConfig } from './config.js';
import { evaluate, hostLimit, k, linesFor, measure, pickP, steerDue } from './gate.js';
import {
  buildContinuation, buildQuietNote, capIntent, dominantLang, langLine, labels, mergeLanguage,
  normalizeHandoff, renderHandoff, writeHandoff,
} from './handoff.js';
import { sessionLogFile } from './history.js';
import { ask, parseVerdict } from './judge.js';
import { addPSample, loadProfile, updateProfile } from './profile.js';
import { strings } from './strings.js';

export const name = 'self-compact';
// `compaction` is deliberately NOT injected: preset hosts mount it in an
// isolated entry group, so it is resolved from the calling agent instead.
export const inject = ['tools', 'tokenMeter', 'llm'];

/** A queued request goes stale once more than this many other tool calls follow it. */
export const STALE_AFTER_CALLS = 3;
/** After WAIT, ask again only once the context grew this much. */
export const REASK_TOKENS = 10_000;
/** Real user turns that carry the language line after a compaction. */
export const LANG_REINFORCE_TURNS = 3;
/** A first measurement above this is a resumed session, not a baseline. */
const BASELINE_MAX = 150_000;
/** The baseline reading must come from this early in the session. */
const BASELINE_STEPS = 3;
const RECENT_USER_MESSAGES = 5;
const LOG_ROTATE_BYTES = 2_000_000;
// Ending the turn can end the run here. Not so on ACP, whoever the client is: the bridge
// answers a prompt only after the agent settles, compaction and continuation included.
const NON_INTERACTIVE = ['headlessStartup', 'sdkAppStartup'];

/** Sessions with a request waiting for the agent to go idle. */
const queued = new Map();
/** Per-session measurement, language and quiet state. */
const sessions = new Map();

/**
 * Per-session state, created on first use.
 * @param {string} id - session id.
 * @returns {object} state.
 */
function stateOf(id) {
  let st = sessions.get(id);
  if (!st) {
    st = {
      baseline: undefined,
      sessionP: undefined,
      reqs: 0,
      turnOpen: false,
      steeredAt: undefined,
      waitedAt: undefined,
      quiet: undefined,
      handoffFile: undefined,
      lines: [],
      lang: undefined,
      langTurns: 0,
    };
    sessions.set(id, st);
  }
  return st;
}

/**
 * Register the tool, the queue, quiet compaction and the steer line.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {object} [rawConfig] - loader-supplied configuration.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig);
  const language = String(rawConfig?.language ?? 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  const S = strings(language);
  const dataDir = config.dataDir || path.join(os.homedir(), '.dsh', 'self-compact');
  const logFile = path.join(dataDir, 'log.jsonl');
  const profileFile = path.join(dataDir, 'profile.json');
  const handoffDir = path.join(dataDir, 'handoff');
  let profile = loadProfile(profileFile);
  const log = (entry) => appendLog(logFile, entry);

  // ---- engine resolution ----

  function probeScope(scope) {
    if (!scope) return null;
    try {
      const viaGet = typeof scope.get === 'function' ? scope.get('compaction') : undefined;
      if (viaGet && typeof viaGet.compactNow === 'function') return viaGet;
    } catch {
      // No such service in this scope.
    }
    try {
      const direct = scope.compaction;
      if (direct && typeof direct.compactNow === 'function') return direct;
    } catch {
      // Property access guarded by inject: expected on the root context.
    }
    return null;
  }

  function probePreset(agent) {
    if (!agent?.ctx) return null;
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined;
      const engine = registry?.serviceFor?.(agent, 'compaction');
      if (engine && typeof engine.compactNow === 'function') return engine;
    } catch {
      // No preset registry, or the agent is not bound to a preset group.
    }
    return null;
  }

  const resolveEngine = (agent) => probePreset(agent) ?? probeScope(agent?.ctx) ?? probeScope(ctx);
  const describeProbes = (agent) => {
    const mark = (found) => (found ? 'present' : 'missing');
    return `preset: ${mark(probePreset(agent))}, agent ctx: ${mark(probeScope(agent?.ctx))}, root: ${mark(probeScope(ctx))}`;
  };

  // ---- session facts ----

  const interactive = () => !NON_INTERACTIVE.some((service) => {
    try {
      return typeof ctx.get === 'function' && ctx.get(service) !== undefined;
    } catch {
      return false;
    }
  });
  const projectOf = (agent) => agent?.session?.header?.cwd ?? process.cwd();
  function linesNow(agent, st, window) {
    const limit = hostLimit(resolveEngine(agent)?.config, agent.session.requestHeader?.()?.config, window);
    return { ...linesFor(pickP(profile, projectOf(agent), st.sessionP, st.baseline), limit, config), limit };
  }

  /** Size and lines for the two autonomous paths; undefined where neither may act. */
  function autonomous(agent) {
    if (!config.enabled || !agent?.session || isSubagent(agent) || !interactive()) return undefined;
    if (queued.has(agent.session.id) || !resolveEngine(agent)) return undefined;
    const m = safeMeasure(ctx, agent);
    if (!m) return undefined;
    const st = stateOf(agent.session.id);
    const t = linesNow(agent, st, m.window);
    // Below its line again: the host or /compact compacted meanwhile.
    if (m.used < t.steer) st.steeredAt = undefined;
    if (m.used < t.quiet) st.waitedAt = undefined;
    return { m, t };
  }

  /** Where the full history can be searched: the host's tool when mounted, else its log file. */
  function historyLine(agent) {
    try {
      if (ctx.tools.get?.('session_event_search', agent)) return S.historySearch;
    } catch {
      // Not registered for this agent.
    }
    const file = sessionLogFile(agent.session.id);
    return file && S.historyFile(file);
  }

  ctx.logger?.info?.(`dsh-self-compact: armed (enabled=${config.enabled}, quietCompact=${config.quietCompact}, P=${k(pickP(profile, process.cwd()))}, engine=${probeScope(ctx) ? 'root' : 'per-agent'})`);

  // ---- queue lifecycle ----

  function finish(sessionId, request, entry) {
    if (queued.get(sessionId) === request) queued.delete(sessionId);
    // Drop the idle poll so a resolved request never holds the process open.
    if (request.timer) { clearTimeout(request.timer); request.timer = undefined; }
    log({ session: sessionId, node: request.handoff.node, ...entry });
    if (String(entry.result).startsWith('failed')) {
      ctx.logger?.warn?.(`dsh-self-compact: compaction ${entry.result} — ${entry.reason ?? ''}`);
    } else {
      ctx.logger?.info?.(`dsh-self-compact: ${entry.result} at node "${request.handoff.node}"${entry.beforePct != null ? ` (${entry.beforePct}% -> ${entry.afterPct}%)` : ''}`);
    }
  }

  /** Fold the measured post-compact size into the session and the profile. */
  function learnSample(agent, st, used) {
    if (!(used > 0)) return;
    st.sessionP = used;
    const saved = updateProfile(profileFile, (p) => addPSample(p, projectOf(agent), used));
    if (saved) profile = saved;
    // The project estimate itself; pickP would hide it behind the 3-sample trust floor.
    log({ session: agent.session.id, result: 'p-sample', pSample: used, p: profile?.byProject?.[projectOf(agent)]?.p ?? used });
  }

  function submitContinuation(agent, request, beforePct, afterPct) {
    const text = buildContinuation(request.handoff, {
      beforePct,
      afterPct,
      file: request.file,
      dropped: request.dropped ?? 0,
      language,
      history: historyLine(agent),
    });
    try {
      agent.followup(syntheticMessage(text));
      log({ session: agent.session.id, node: request.handoff.node, result: 'continued' });
    } catch {
      // The compaction itself succeeded; a failed continuation is not a failed compaction.
    }
  }

  /** The compaction did not happen: hand the next step straight back. */
  function resumeUncompacted(agent, request, outcome) {
    try {
      agent.followup(syntheticMessage(S.failedResume(outcome.reason ?? outcome.result, request.handoff.next_step)));
      log({ session: agent.session.id, node: request.handoff.node, result: 'resumed' });
    } catch {
      // The outcome is already logged; the context is intact for the next message.
    }
  }

  /** Bookkeeping shared by both paths after the host compacted. */
  function noteCompacted(agent, st, after) {
    // measure() replays the durable tail, so this is the exact next prompt.
    if (after) learnSample(agent, st, after.used);
    st.steeredAt = undefined;
    st.waitedAt = undefined;
    st.langTurns = st.lang ? LANG_REINFORCE_TURNS : 0;
  }

  /**
   * Call the host's engine, retrying while the caller still wants it.
   * @param {object} agent - live agent.
   * @param {() => boolean} wanted - false once the run was superseded.
   * @param {(entry: object) => void} onRetry - logs one retry.
   * @returns {Promise<{result: string, reason?: string, dropped?: number, durationMs?: number} | undefined>} outcome; `busy` when a new turn is running, undefined when superseded.
   */
  async function compact(agent, wanted, onRetry) {
    const started = Date.now();
    for (let attempt = 1; ; attempt += 1) {
      if (!wanted()) return undefined;
      try {
        const engine = resolveEngine(agent);
        if (!engine) return { result: 'abandoned:no-engine', reason: 'this session has no compaction engine (preset "minimal" carries none)' };
        const done = await engine.compactNow(agent, new AbortController().signal);
        const durationMs = Date.now() - started;
        if (done === null) return { result: 'skipped:no-range', reason: 'No compactable history yet.', durationMs };
        return { result: 'done', dropped: done.shadowedTokenCount, durationMs };
      } catch (error) {
        const message = String(error?.message ?? error);
        if (isInactiveContext(message)) return { result: 'abandoned:context-disposed', reason: message.slice(0, 200) };
        const code = error?.code ?? error?.name ?? 'error';
        // A new turn took the idle phase: waiting for its end costs no retry.
        if (code === 'busy' && agent.status !== 'idle') return { result: 'busy' };
        if (attempt > config.maxRetries) return { result: `failed:${code}`, reason: message.slice(0, 400), durationMs: Date.now() - started };
        onRetry({ result: `retry:${code}`, reason: message.slice(0, 200) });
        await delay(config.retryDelayMs);
      }
    }
  }

  async function runCompaction(agent, request) {
    const sessionId = agent.session.id;
    const st = stateOf(sessionId);
    if (compactedSince(agent, request)) {
      const now = safeMeasure(ctx, agent);
      const beforePct = round(request.pct);
      const afterPct = now ? round(now.pct) : 0;
      request.dropped = Math.max(0, request.tokens - (now?.used ?? request.tokens));
      finish(sessionId, request, { result: 'preempted', beforePct, afterPct, dropped: request.dropped });
      // No P sample: the host's automatic compaction keeps a longer tail than compactNow().
      noteCompacted(agent, st);
      if (config.continuation && !userSpokeSince(agent, request)) submitContinuation(agent, request, beforePct, afterPct);
      return;
    }
    const outcome = await compact(agent, () => queued.get(sessionId) === request, (entry) => log({ session: sessionId, node: request.handoff.node, ...entry }));
    if (!outcome) return;
    if (outcome.result === 'busy') {
      request.fulfilled = false;
      log({ session: sessionId, node: request.handoff.node, result: 'waiting:agent-busy' });
      armAfterIdle(agent, request, true);
      return;
    }
    if (outcome.result !== 'done') {
      finish(sessionId, request, outcome);
      // compact_now ended the turn, so without this the task stops halfway.
      const intact = /^(failed|skipped):/.test(outcome.result);
      if (config.continuation && intact && !userSpokeSince(agent, request)) resumeUncompacted(agent, request, outcome);
      return;
    }
    const after = safeMeasure(ctx, agent);
    const beforePct = round(request.pct);
    const afterPct = after ? round(after.pct) : 0;
    request.dropped = outcome.dropped;
    finish(sessionId, request, { ...outcome, beforePct, afterPct, langSource: request.langSource });
    noteCompacted(agent, st, after);
    if (config.continuation && !userSpokeSince(agent, request)) submitContinuation(agent, request, beforePct, afterPct);
  }

  function armAfterIdle(agent, request, announced = false) {
    if (request.fulfilled) return;
    // Waiting for the turn to settle is the normal case, not an error. The host flips the
    // agent to idle well after the tool result reaches the model, and a user message that
    // lands in between must not throw the queue away: it only delays the compaction to the
    // next idle. Budget on wall-clock time, and keep the status event as the fast path.
    const waitMs = Number(config.maxIdleWaitMs) > 0
      ? Number(config.maxIdleWaitMs)
      : Math.max(1, Number(config.maxIdlePolls)) * Math.max(1, Number(config.idlePollMs));
    const startedAt = Date.now();
    const tickMs = Math.max(10, Number(config.idlePollMs) || 0);
    let polls = 0;
    const attempt = () => {
      if (request.fulfilled || queued.get(agent.session.id) !== request) return;
      if (agent.status !== 'idle') {
        if (Date.now() - startedAt >= waitMs) {
          finish(agent.session.id, request, { result: 'abandoned:agent-busy', waitedMs: Date.now() - startedAt });
          return;
        }
        polls += 1;
        if (!announced && Number(config.maxIdlePolls) > 0 && polls > Number(config.maxIdlePolls)) {
          announced = true;
          log({ session: agent.session.id, node: request.handoff.node, result: 'waiting:agent-busy' });
        }
        request.timer = setTimeout(attempt, tickMs);
        request.timer.unref?.();
        return;
      }
      request.fulfilled = true;
      void runCompaction(agent, request);
    };
    // The idle status event is the exact turn end; a short-lived process may
    // already be tearing the context down a beat later.
    request.trigger = () => {
      if (request.fulfilled) return;
      request.fulfilled = true;
      void runCompaction(agent, request);
    };
    clearTimeout(request.timer);
    request.timer = setTimeout(attempt, config.debounceMs);
    request.timer.unref?.();
  }

  // ---- quiet compaction ----

  /** Stop a pending question; a verdict that is already on its way no longer counts. */
  function cancelQuiet(st) {
    const run = st.quiet;
    if (!run) return;
    st.quiet = undefined;
    clearTimeout(run.timer);
    run.abort.abort(new Error('superseded by new activity'));
  }

  function quietDue(agent, st) {
    const now = autonomous(agent);
    if (!now || now.m.used < now.t.quiet) return undefined;
    if (st.waitedAt !== undefined && now.m.used < st.waitedAt + REASK_TOKENS) return undefined;
    return now;
  }

  function armQuiet(agent, st) {
    cancelQuiet(st);
    if (!config.quietCompact || !quietDue(agent, st)) return;
    const run = { abort: new AbortController(), timer: undefined };
    st.quiet = run;
    run.timer = setTimeout(() => {
      judgeQuiet(agent, st, run)
        .catch((error) => log({ session: agent.session.id, result: 'judge:failed', reason: String(error?.message ?? error).slice(0, 200) }))
        .finally(() => { if (st.quiet === run) st.quiet = undefined; });
    }, config.quietAfterMin * 60_000);
    run.timer.unref?.();
  }

  async function judgeQuiet(agent, st, run) {
    const sessionId = agent.session.id;
    const live = () => st.quiet === run && agent.status === 'idle';
    const now = live() && quietDue(agent, st);
    if (!now) return;
    const pct = round(now.m.pct);
    let answer;
    try {
      answer = await ask(ctx.llm, agent.session, S.judge, run.abort.signal);
    } catch (error) {
      log({ session: sessionId, result: live() ? 'judge:failed' : 'judge:void', pct, reason: String(error?.message ?? error).slice(0, 200) });
      return;
    }
    const usage = answer.usage && { cacheRead: answer.usage.cacheReadTokens ?? 0, input: answer.usage.inputTokens, output: answer.usage.outputTokens };
    const verdict = parseVerdict(answer.text);
    const entry = { session: sessionId, pct, ...usage };
    if (!live()) {
      log({ ...entry, result: 'judge:void' });
      return;
    }
    if (!verdict?.compact) {
      st.waitedAt = now.m.used;
      log({ ...entry, result: verdict ? 'judge:wait' : 'judge:unclear', reason: verdict?.reason.slice(0, 200) });
      return;
    }
    log({ ...entry, result: 'judge:compact', reason: verdict.reason.slice(0, 200) });
    await compactQuietly(agent, st, live, verdict.notes, pct);
  }

  async function compactQuietly(agent, st, live, notes, beforePct) {
    const sessionId = agent.session.id;
    const recent = realUserTexts(agent).slice(-RECENT_USER_MESSAGES);
    const { source, ...rules } = mergeLanguage(st.lang, undefined, dominantLang(recent.join(' ')), language);
    if (rules.chat || rules.outputs.length > 0) st.lang = rules;
    const note = syntheticMessage(buildQuietNote({ notes, history: historyLine(agent), handoff: st.handoffFile, rules: st.lang, language }));
    // Before the compaction, not after: input that arrives meanwhile opens a turn
    // the moment it ends, and that turn needs the notes. inject() never wakes.
    let waiting = false;
    const drop = () => { if (waiting) agent.inbox?.remove?.(note.id); waiting = false; };
    const outcome = await compact(agent, () => {
      if (!live()) return false;
      agent.inject(note);
      waiting = true;
      return true;
    }, (entry) => {
      drop();
      log({ session: sessionId, ...entry });
    });
    if (outcome?.result !== 'done') {
      drop();
      log({ session: sessionId, ...(outcome && outcome.result !== 'busy' ? { ...outcome, result: `quiet-${outcome.result}` } : { result: 'quiet-superseded' }) });
      return;
    }
    const after = safeMeasure(ctx, agent);
    log({ session: sessionId, ...outcome, result: 'quiet-done', beforePct, afterPct: after ? round(after.pct) : 0 });
    noteCompacted(agent, st, after);
  }

  ctx.effect(() => () => { for (const st of sessions.values()) cancelQuiet(st); }, `${name}: quiet timers`);
  ctx.on('session/disposed', (session) => {
    const st = sessions.get(session?.id);
    if (st) cancelQuiet(st);
    sessions.delete(session?.id);
  });

  // ---- the tool ----

  const p = S.params;
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'compact_now',
    description: S.description,
    parameters: {
      node: { type: 'string', required: true, description: p.node },
      next_step: { type: 'string', required: true, description: p.next_step },
      user_requested: { type: 'boolean', description: p.user_requested },
      objective: { type: 'string', description: p.objective },
      standing_orders: { type: 'array', description: p.standing_orders },
      decisions: { type: 'array', description: p.decisions },
      artifacts: { type: 'array', description: p.artifacts },
      pending: { type: 'array', description: p.pending },
      done: { type: 'array', description: p.done },
      drop: { type: 'array', description: p.drop },
      lessons: { type: 'array', description: p.lessons },
      language: {
        type: 'object',
        description: p.language,
        additionalProperties: false,
        properties: {
          chat: { type: 'string' },
          outputs: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agent = exec?.agent;
      if (!agent?.session) return 'compact_now: no live agent session on this call; compaction ignored.';
      if (isSubagent(agent)) return S.denySub;
      const sessionId = agent.session.id;
      const st = stateOf(sessionId);

      const existing = queued.get(sessionId);
      if (existing) return S.duplicate(existing.handoff.node);
      if (!resolveEngine(agent)) return S.denyEngine(describeProbes(agent));

      const { handoff, missing } = normalizeHandoff(args ?? {});
      if (missing.length > 0) return S.denyMissing(missing.join(', '));

      let m;
      try {
        m = measure(ctx.tokenMeter, agent.session);
      } catch (error) {
        return `compact_now denied: ${error.message}.`;
      }
      const t = linesNow(agent, st, m.window);
      const userRequested = args?.user_requested === true;
      const decision = evaluate(m, t, config.enabled, language, userRequested);
      if (!decision.ok) {
        log({ session: sessionId, node: handoff.node, pct: round(m.pct), result: `denied:${decision.reason}` });
        return decision.detail;
      }

      const userTexts = realUserTexts(agent);
      const recent = userTexts.slice(-RECENT_USER_MESSAGES);
      const merged = mergeLanguage(st.lang, handoff.language, dominantLang(recent.join(' ')), language);
      const { source: langSource, ...rules } = merged;
      handoff.language = rules.chat || rules.outputs.length > 0 ? rules : undefined;
      st.lang = handoff.language;

      let file;
      try {
        const body = renderHandoff(handoff, {
          sessionId,
          now: new Date().toISOString(),
          language,
          intent: capIntent(userTexts[0]),
          recent,
        });
        file = writeHandoff(body, handoff.node, handoffDir);
      } catch (error) {
        return S.denyWrite(error.message);
      }
      st.handoffFile = file;

      const request = {
        handoff,
        file,
        queuedAt: Date.now(),
        pct: m.pct,
        tokens: m.used,
        callsSince: 0,
        langSource,
        fulfilled: false,
      };
      queued.set(sessionId, request);
      log({
        session: sessionId,
        node: handoff.node,
        pct: round(m.pct),
        result: 'queued',
        file,
        langSource,
        ...(userRequested ? { userRequested: true } : {}),
      });
      armAfterIdle(agent, request);
      return S.scheduled(round(m.pct), Math.round(m.used), file);
    },
  })), `${name}: compact_now`);

  // ---- turn end: run the queue, then wait for quiet ----

  ctx.on('agent/status', (payload) => {
    try {
      const agent = payload?.agent;
      if (!agent?.session) return;
      if (payload.status !== 'idle') {
        const st = sessions.get(agent.session.id);
        if (st) cancelQuiet(st);
        return;
      }
      queued.get(agent.session.id)?.trigger?.();
      if (isSubagent(agent)) return;
      const st = stateOf(agent.session.id);
      if (!st.turnOpen) return;
      st.turnOpen = false;
      armQuiet(agent, st);
    } catch {
      // Never let a status listener break the agent.
    }
  });

  // ---- tool results: staleness ----

  ctx.on('tools/result', (exec) => {
    try {
      const agent = exec?.agent;
      const sessionId = agent?.session?.id;
      if (!sessionId || isSubagent(agent) || exec.name === 'compact_now') return;
      const request = queued.get(sessionId);
      if (!request || request.fulfilled) return;
      request.callsSince += 1;
      if (request.callsSince > STALE_AFTER_CALLS) {
        finish(sessionId, request, { result: 'stale' });
        stateOf(sessionId).lines.push(S.stale);
      }
    } catch {
      // Observation never breaks a call.
    }
  });

  // ---- pre-step: turn bookkeeping and every model-facing line ----

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (decision?.kind === 'reject') return decision;
      const agent = payload?.agent;
      if (!agent?.session || payload.signal?.aborted || isSubagent(agent)) return decision;
      const sessionId = agent.session.id;
      const st = stateOf(sessionId);
      st.reqs += 1;
      cancelQuiet(st);
      st.turnOpen = true;
      const lines = [];
      if (payload.step === 1 && st.langTurns > 0 && (payload.messages ?? []).some((msg) => msg?.source?.kind === 'user')) {
        st.langTurns -= 1;
        const line = langLine(st.lang, language);
        // The note of a quiet compaction already carries it into this turn.
        if (line && !payload.messages.some((msg) => textOf(msg?.content).includes(line))) lines.push(`[self-compact] ${labels(language).rules(line)}`);
      }
      lines.push(...st.lines.splice(0));
      if (st.baseline === undefined) {
        // Step 1 often reads 0 (no usage sample yet): judge the first non-zero reading once.
        const used = safeMeasure(ctx, agent)?.used ?? 0;
        if (used > 0) st.baseline = st.reqs <= BASELINE_STEPS && used <= BASELINE_MAX ? used : null;
      }
      // Step 1 answers the user first; the line is for a turn that keeps going.
      const now = payload.step > 1 ? autonomous(agent) : undefined;
      if (now && steerDue(now.m.used, st.steeredAt, now.t.steer, now.t.limit)) {
        st.steeredAt = now.m.used;
        const pct = round(now.m.pct);
        log({ session: sessionId, result: 'steer', pct });
        lines.push(S.steer(pct));
      }
      if (lines.length === 0) return decision;
      return { ...decision, messages: [...(decision.messages ?? []), syntheticMessage(lines.join('\n\n'))] };
    } catch {
      // A line must never break a step.
      return decision;
    }
  }, { prepend: true });
}

/**
 * Plugin-sourced user message; `source.kind` keeps it apart from the human.
 * @param {string} text - body.
 * @returns {object} user message.
 */
function syntheticMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
  });
}

/**
 * A delegated child: subagents stay short and never compact.
 * @param {object} agent - live agent.
 * @returns {boolean} true for a subagent.
 */
export function isSubagent(agent) {
  const header = agent?.session?.header;
  return header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0;
}

function isInactiveContext(message) {
  return /inactive context|disposed|context is inactive/i.test(message);
}

function safeMeasure(ctx, agent) {
  try {
    return measure(ctx.tokenMeter, agent.session);
  } catch {
    return null;
  }
}

function events(agent) {
  try {
    const list = agent.session?.snapshotEvents?.();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const textOf = (content) => (Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');

/**
 * Text the person typed, oldest first. The log is append-only, so the opening
 * request is still there after any number of compactions.
 * @param {object} agent - live agent.
 * @returns {string[]} messages.
 */
function realUserTexts(agent) {
  return events(agent)
    .filter((e) => e?.type === 'user/message' && e.data?.source?.kind === 'user')
    .map((e) => textOf(e.data.content).trim())
    .filter(Boolean);
}

/**
 * Whether a real user message landed after the request was queued. A
 * compaction checkpoint is also a `user/message`, so only `kind === 'user'` counts.
 * @param {object} agent - live agent.
 * @param {object} request - queued request.
 * @returns {boolean} true when the user already moved on.
 */
function userSpokeSince(agent, request) {
  for (const event of events(agent)) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue;
    if (event.time != null && event.time >= request.queuedAt) return true;
  }
  return false;
}

/**
 * Whether another compaction (automatic or `/compact`) landed after the request was queued.
 * A smaller context alone proves nothing: the host also prunes tool results.
 * @param {object} agent - live agent.
 * @param {object} request - queued request.
 * @returns {boolean} true when compacting again would only summarize the summary.
 */
function compactedSince(agent, request) {
  return events(agent).some((e) => e?.type === 'compaction/summary' && e.time != null && e.time >= request.queuedAt);
}

/**
 * Append one JSON line, rotating past ~2 MB; logging is best-effort.
 * @param {string} file - log path.
 * @param {object} entry - record.
 */
function appendLog(file, entry) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > LOG_ROTATE_BYTES) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl'));
    } catch {
      // No log yet.
    }
    fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
  } catch {
    // Logging is best-effort by design.
  }
}

function round(fraction) {
  return Math.round(fraction * 1000) / 10;
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export default { name, inject, apply };
