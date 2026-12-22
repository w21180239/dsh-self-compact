/**
 * Minimal stand-in for `@deepseek-ai/dsh-llm` in offline tests.
 * @module dsh-self-compact/tests/stubs/dsh-llm
 */

let counter = 0;

/**
 * Build one user message the way the host constructor does.
 * @param {{content: object[], source: object}} input - content and source.
 * @returns {object} user message.
 */
export function createUserMessage(input) {
  counter += 1;
  return { id: `stub-user-${counter}`, role: 'user', time: Date.now(), ...input };
}

/** The part of the host's stream assembler this plugin reads. */
export class BlockAssembler {
  #blocks = new Map();

  usage = undefined;

  finish = { kind: 'stop' };

  push(chunk) {
    if (chunk.type === 'block-end') this.#blocks.set(chunk.index, chunk.block);
    if (chunk.type === 'usage') this.usage = chunk.usage;
    if (chunk.type === 'finish') this.finish = chunk.reason;
  }

  blocks() {
    return [...this.#blocks.values()];
  }
}
