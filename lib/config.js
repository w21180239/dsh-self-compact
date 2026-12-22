/**
 * Configuration defaults and normalization for dsh-self-compact.
 *
 * Both lines are gains over P, the learned post-compact size. The defaults are
 * priced for deepseek-flash, the host's default model: docs/en/DESIGN.md section 4.
 *
 * @module dsh-self-compact/config
 */

/**
 * @typedef {object} SelfCompactConfig
 * @property {boolean} enabled - false denies compact_now and turns quiet compaction and steering off.
 * @property {boolean} quietCompact - ask the model in private at quiet moments, and compact when it agrees.
 * @property {number} quietGainK - quiet line: P plus this many thousand tokens.
 * @property {number} steerGainK - steer line: P plus this many thousand tokens.
 * @property {number} quietAfterMin - minutes of quiet after a turn before the question.
 * @property {boolean} continuation - submit a continuation prompt after compact_now.
 * @property {number} debounceMs - buffer between turn end and a queued compaction.
 * @property {number} retryDelayMs - retry interval.
 * @property {number} maxRetries - retries before giving up.
 * @property {number} idlePollMs - idle poll interval on the fallback path.
 * @property {number} maxIdlePolls - polls before the wait is logged; the budget itself when maxIdleWaitMs is 0.
 * @property {number} maxIdleWaitMs - wall-clock budget for the agent to turn idle before giving up.
 * @property {string} dataDir - state directory; empty means ~/.dsh/self-compact.
 * @property {string} [language] - 'en' or 'zh'.
 */

export const DEFAULTS = Object.freeze({
  enabled: true,
  quietCompact: true,
  quietGainK: 140,
  steerGainK: 250,
  quietAfterMin: 3,
  continuation: true,
  debounceMs: 1500,
  retryDelayMs: 2000,
  maxRetries: 5,
  idlePollMs: 250,
  maxIdlePolls: 30,
  maxIdleWaitMs: 180_000,
  dataDir: '',
});

const NON_NEGATIVE = ['quietGainK', 'steerGainK', 'quietAfterMin'];
const NON_NEGATIVE_INT = ['debounceMs', 'retryDelayMs', 'maxRetries', 'idlePollMs', 'maxIdlePolls', 'maxIdleWaitMs'];
const FLAGS = ['enabled', 'quietCompact', 'continuation'];

/**
 * Merge user configuration over the defaults and validate it. Unknown keys are ignored.
 * @param {Partial<SelfCompactConfig>} [input] - loader-supplied configuration.
 * @returns {SelfCompactConfig} frozen, fully populated configuration.
 * @throws {TypeError} on a value that would make the lines or timers behave unpredictably.
 */
export function resolveConfig(input = {}) {
  const config = { ...DEFAULTS };
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!(key in DEFAULTS)) continue;
    if (value === undefined || value === null) continue;
    config[key] = value;
  }
  const fail = (key, what) => {
    throw new TypeError(`dsh-self-compact: ${key} must be ${what} (got ${JSON.stringify(config[key])})`);
  };
  for (const key of NON_NEGATIVE) if (!Number.isFinite(config[key]) || config[key] < 0) fail(key, 'a non-negative number');
  for (const key of NON_NEGATIVE_INT) if (!Number.isInteger(config[key]) || config[key] < 0) fail(key, 'a non-negative integer');
  for (const key of FLAGS) if (typeof config[key] !== 'boolean') fail(key, 'a boolean');
  return Object.freeze(config);
}
