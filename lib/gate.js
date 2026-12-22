/**
 * Size lines from the learned post-compact size P and the host's own limit.
 *
 * floor: compact_now is refused below it. quiet: a silent compaction may run
 * after a turn. steer: one line asks for compact_now during a turn.
 *
 * @module dsh-self-compact/gate
 */

const K = 1000;
/** A compaction frees at least this much, so no line trips again right after one. */
export const MIN_GAIN = 25 * K;
/** compact_now needs at least this much to free. */
export const FLOOR_GAIN = 35 * K;
/** Quiet and steer act before the host's automatic compaction does. */
const CAP_FRACTION = 0.8;
/** Fallback session head when nothing was measured yet. */
export const DEFAULT_BASELINE = 65 * K;
/** Defaults of @deepseek-ai/dsh-compaction-basic, for an engine that exposes no config. */
const HOST_RATIO = 0.8;
const HOST_HEADROOM = 65_536;

/**
 * Prompt size the next request would carry, and the window.
 *
 * `contextPressure().pressureTokens` is the last provider sample and cannot
 * see a compaction until the model replies again; `measure()` replays the
 * durable tail and reprices the current surface, so it is preferred.
 * @param {object} tokenMeter - host token meter.
 * @param {unknown} session - live session.
 * @returns {{used: number, window: number, pct: number}} measurement.
 * @throws {Error} when the meter returns no usable window.
 */
export function measure(tokenMeter, session) {
  const pressure = tokenMeter.contextPressure(session);
  const window = Number(pressure?.contextWindow ?? 0);
  if (!Number.isFinite(window) || window <= 0) {
    throw new Error('dsh-self-compact: the routed model did not report a context window');
  }
  const sampled = Number(pressure?.pressureTokens ?? 0);
  let used = sampled;
  if (typeof tokenMeter.measure === 'function') {
    try {
      const exact = Number(tokenMeter.measure(session)?.totalTokens);
      if (Number.isFinite(exact) && exact > 0) used = exact;
    } catch {
      // Keep the sample.
    }
  }
  return { used, window, pct: used / window };
}

/**
 * Size at which the host compacts by itself: `resolveCompactSpec` of
 * dsh-compaction-basic, with the exact provider/model policy when one exists.
 * @param {object | undefined} engine - the engine's resolved `config`.
 * @param {{provider?: string, model?: string, maxTokens?: number} | undefined} call - config of the last routed request.
 * @param {number} window - context window in tokens.
 * @returns {number} tokens.
 */
export function hostLimit(engine, call, window) {
  const policy = engine?.modelPolicies?.find?.((p) => p.provider === call?.provider && p.model === call?.model);
  const byRatio = (policy?.thresholdRatio ?? engine?.thresholdRatio ?? HOST_RATIO) * window;
  const byRoom = window - (call?.maxTokens ?? 0) - (policy?.headroomTokens ?? engine?.headroomTokens ?? HOST_HEADROOM);
  // No room left: the host refuses that route's pressure policy, so only the ratio says anything.
  return Math.floor(byRoom > 0 ? Math.min(byRatio, byRoom) : byRatio);
}

/**
 * Lines in tokens. Quiet and steer are capped at 0.8 x limit, nothing is below
 * P + 25k, and the floor never denies what steer asks for.
 * @param {number} p - post-compact size in tokens.
 * @param {number} limit - the host's automatic compaction size.
 * @param {{quietGainK: number, steerGainK: number}} config - resolved configuration.
 * @returns {{p: number, floor: number, quiet: number, steer: number}} lines.
 */
export function linesFor(p, limit, config) {
  const line = (gainK) => Math.round(Math.max(p + MIN_GAIN, Math.min(p + gainK * K, CAP_FRACTION * limit)));
  const steer = line(config.steerGainK);
  return { p, floor: Math.min(p + FLOOR_GAIN, steer), quiet: line(config.quietGainK), steer };
}

/**
 * Decide whether a compact_now call is allowed right now.
 * @param {{used: number, window: number, pct: number}} m - current measurement.
 * @param {ReturnType<typeof linesFor>} t - current lines.
 * @param {boolean} enabled - configuration switch.
 * @param {string} language - 'en' or 'zh'.
 * @param {boolean} [userRequested] - the user's message explicitly asked to compact; skips the floor.
 * @returns {{ok: true} | {ok: false, reason: string, detail: string}} decision.
 */
export function evaluate(m, t, enabled, language = 'en', userRequested = false) {
  const percent = (m.pct * 100).toFixed(1);
  if (!enabled) {
    return deny(language, 'disabled', language === 'zh' ? '配置已关闭压缩请求' : 'compaction requests are disabled by configuration', percent);
  }
  if (m.used < t.floor && !userRequested) {
    const floorPercent = ((t.floor / m.window) * 100).toFixed(1);
    const detail = language === 'zh'
      ? `上下文 ${percent}%（${k(m.used)}），低于下限 ${floorPercent}%（${k(t.floor)}，压缩后约剩 ${k(t.p)}）：现在压省不了多少，继续工作（若是用户最新消息明确要求压缩，带 user_requested: true 重新调用）`
      : `context is ${percent}% (${k(m.used)}), below the floor ${floorPercent}% (${k(t.floor)}; compaction leaves ~${k(t.p)}): compacting now frees too little, keep working (if the user's latest message asked for compaction, call again with user_requested: true)`;
    return deny(language, 'below-floor', detail, percent);
  }
  return { ok: true };
}

function deny(language, code, detail, percent) {
  const text = language === 'zh'
    ? `compact_now 未执行：${detail}。当前上下文 ${percent}%。`
    : `compact_now denied: ${detail}. Context is at ${percent}%.`;
  return { ok: false, reason: code, detail: text };
}

/** Growth between two steer lines, as a fraction of the host's limit. */
export const STEER_STEP = 0.05;

/**
 * Whether a running turn is due a steer line.
 * @param {number} used - current tokens.
 * @param {number | undefined} last - tokens at the previous steer line.
 * @param {number} steer - steer line.
 * @param {number} limit - the host's automatic compaction size.
 * @returns {boolean} true when due.
 */
export function steerDue(used, last, steer, limit) {
  return used >= steer && (last === undefined || used >= last + STEER_STEP * limit);
}

const OUTLIER_FRACTION = 0.5;
const OUTLIER_RESET = 3;
const MIN_TRUSTED = 3;

/**
 * Fold one post-compact sample into an estimate: EWMA 0.3, outliers 0.1, three same-side outliers reset.
 * @param {{p: number, n: number, out?: {dir: number, samples: number[]}} | undefined} est - previous estimate.
 * @param {number} sample - measured post-compact tokens.
 * @returns {{p: number, n: number, out?: {dir: number, samples: number[]}}} new estimate.
 */
export function learnP(est, sample) {
  if (!est) return { p: sample, n: 1 };
  const dev = sample - est.p;
  if (Math.abs(dev) <= OUTLIER_FRACTION * est.p) return { p: Math.round(est.p + 0.3 * dev), n: est.n + 1 };
  const dir = dev > 0 ? 1 : -1;
  const samples = est.out?.dir === dir ? [...est.out.samples, sample] : [sample];
  if (samples.length >= OUTLIER_RESET) {
    return { p: Math.round(samples.reduce((a, b) => a + b, 0) / samples.length), n: samples.length };
  }
  return { p: Math.round(est.p + 0.1 * dev), n: est.n + 1, out: { dir, samples } };
}

/**
 * Post-compact size to plan with: this session's sample, the project's, the global, else baseline + MIN_GAIN.
 * @param {{byProject: Record<string, {p: number, n: number}>, global?: {p: number, n: number}}} profile - learned profile.
 * @param {string} project - project key (cwd).
 * @param {number | undefined} sessionSample - this session's latest sample.
 * @param {number | undefined} baseline - this session's first measured size.
 * @returns {number} tokens.
 */
export function pickP(profile, project, sessionSample, baseline) {
  if (sessionSample !== undefined) return sessionSample;
  const proj = profile?.byProject?.[project];
  if (proj && proj.n >= MIN_TRUSTED) return proj.p;
  if (profile?.global && profile.global.n >= MIN_TRUSTED) return profile.global.p;
  return (baseline ?? DEFAULT_BASELINE) + MIN_GAIN;
}

/**
 * Tokens as "123k".
 * @param {number} n - tokens.
 * @returns {string} rounded label.
 */
export function k(n) {
  return `${Math.round(n / K)}k`;
}
