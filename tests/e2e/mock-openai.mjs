/**
 * Scripted OpenAI-compatible streaming route for the e2e runner. Every reply
 * follows from the scenario and the messages after the last assistant reply.
 */
import http from 'node:http';

const HANDOFF = {
  node: 'e2e phase 1 done',
  next_step: 'Reply with exactly TASK-OK',
  objective: 'exercise dsh-self-compact end to end',
  pending: ['verify the continuation'],
  language: { chat: 'English', outputs: ['code and commits in English'] },
};

function textOf(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';
}

function plan(messages, scenario, seen) {
  const fresh = messages.slice(messages.findLastIndex((m) => m?.role === 'assistant') + 1);
  const user = fresh.filter((m) => m?.role === 'user').map((m) => textOf(m.content)).join('\n');
  if (user.includes('CONTEXT CHECKPOINT COMPACTION')) {
    seen.summaries += 1;
    const broken = scenario === 'fail' || (scenario === 'interrupt' && seen.summaries === 1);
    return broken ? { status: 400 } : { text: 'E2E-SUMMARY: phase one is finished.' };
  }
  if (user.includes('exactly COMPACT or WAIT')) return { text: 'COMPACT: phase one is closed\nE2E-NOTE: 42' };
  if (user.includes('SECOND-ASK')) return { text: 'SECOND-OK', delayMs: 2500 };
  // Both the continuation and the failed-compaction line name the next step.
  if (user.includes('Reply with exactly TASK-OK')) return { text: 'TASK-OK' };
  if (messages.at(-1)?.role === 'tool' || scenario === 'quiet') return { text: 'Phase one complete.' };
  return { tool: 'compact_now', args: HANDOFF };
}

/**
 * @param {string} scenario - scenario name.
 * @returns {Promise<{port: number, close: () => void}>} listening server on a free loopback port.
 */
export function startMock(scenario) {
  const seen = { summaries: 0 };
  let id = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const reply = plan(body.messages ?? [], scenario, seen);
      if (reply.status) {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'scripted failure', type: 'invalid_request_error' } }));
        return;
      }
      id += 1;
      const delta = reply.tool
        ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }
        : { role: 'assistant', content: reply.text };
      const chunk = (d, finish, extra) => `data: ${JSON.stringify({
        id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model,
        choices: [{ index: 0, delta: d, finish_reason: finish }], ...extra,
      })}\n\n`;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(chunk(delta, null));
        res.write(chunk({}, reply.tool ? 'tool_calls' : 'stop', { usage: { prompt_tokens: 12_000, completion_tokens: 120, total_tokens: 12_120 } }));
        res.end('data: [DONE]\n\n');
      }, reply.delayMs ?? 0);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } }));
  });
}
