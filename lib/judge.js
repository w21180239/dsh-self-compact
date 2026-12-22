/**
 * The private question: is this a good point to compact?
 *
 * The host has no fork call, so this is the request its own summarizer makes
 * (dsh-compaction-basic, summarizer.ts): the last routed request's config,
 * tools and derived messages with one user input appended, sent through
 * `ctx.llm.stream()`. The prefix is the main conversation's, so the provider
 * serves it from cache, and nothing is appended to the session.
 *
 * @module dsh-self-compact/judge
 */
import { BlockAssembler } from '@deepseek-ai/dsh-llm';

/** Chars of keep-notes carried across the compaction. */
export const NOTES_CAP = 2500;

/**
 * Read the model's answer.
 * @param {string} text - answer text.
 * @returns {{compact: boolean, reason: string, notes: string} | undefined} undefined when it names neither verdict first.
 */
export function parseVerdict(text) {
  const [first = '', ...rest] = String(text ?? '').trim().split(/\r?\n/);
  const m = /^[\s*`#]*(COMPACT|WAIT)\b[\s*`]*[:：]?[\s*`]*(.*)$/.exec(first);
  if (!m) return undefined;
  return { compact: m[1] === 'COMPACT', reason: m[2].trim(), notes: rest.join('\n').trim().slice(0, NOTES_CAP) };
}

/**
 * Build the request: the conversation as last routed, the question last.
 * @param {object} session - live session.
 * @param {string} question - judge prompt.
 * @param {AbortSignal} signal - cancellation.
 * @returns {object} `GenerateOptions` for `ctx.llm.stream()`.
 */
export function judgeRequest(session, question, signal) {
  const header = session.requestHeader();
  if (!header?.config) throw new Error('no routed request yet');
  return {
    // Same model, effort and output cap: another effort can miss the cache.
    ...header.config,
    messages: [...session.deriveMessages(), { role: 'user', content: [{ type: 'text', text: question }] }],
    toolHistory: session.toolHistory(),
    ...(header.tools === undefined ? {} : { tools: [...header.tools] }),
    sessionId: session.id,
    purpose: 'self-compact-judge',
    signal,
  };
}

/**
 * Ask once.
 * @param {object} llm - host LLM service.
 * @param {object} session - live session.
 * @param {string} question - judge prompt.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<{text: string, usage?: object}>} answer text and provider usage.
 * @throws when the call fails or stops for any reason but a finished answer.
 */
export async function ask(llm, session, question, signal) {
  const assembler = new BlockAssembler();
  for await (const chunk of llm.stream(judgeRequest(session, question, signal))) assembler.push(chunk);
  const { finish, usage } = assembler;
  // A tool call here is never executed: the question asks for text.
  if (finish.kind !== 'stop') throw new Error(finish.failure?.message ?? `answer ended with ${finish.kind}`);
  const text = assembler.blocks().filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return { text, usage };
}
