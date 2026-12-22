/**
 * Interactive-like live test driver for dsh 0.3: creates a main agent without
 * the headless/sdk/acp startup services, sends one user turn (a second one when
 * the plugin log shows E2E_SECOND_AFTER), waits for quiet, and records the
 * durable session log.
 */
import fs from 'node:fs';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

export const name = 'e2e-driver';
export const inject = ['agents', 'agentDefaultModel', 'sessions'];

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  return '';
}

function logText() {
  try {
    return fs.readFileSync(process.env.E2E_LOG, 'utf8');
  } catch {
    return '';
  }
}

function writeOut(file, value) {
  if (!file) return;
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function waitQuiet(agent, quietMs, timeoutMs) {
  const start = Date.now();
  let lastSeq = -1;
  let lastChange = Date.now();
  while (Date.now() - start < timeoutMs) {
    const seq = agent.session.seq ?? 0;
    if (seq !== lastSeq) {
      lastSeq = seq;
      lastChange = Date.now();
    }
    if (agent.status === 'idle' && Date.now() - lastChange >= quietMs) return;
    await delay(100);
  }
  throw new Error(`e2e-driver: timeout waiting for agent quiet (seq=${lastSeq}, status=${agent.status})`);
}

async function run(ctx, config) {
  await ctx.get('loader')?.await();
  const agents = ctx.get('agents');
  const defaultModel = ctx.get('agentDefaultModel');
  const sessions = ctx.get('sessions');
  const out = process.env.E2E_OUT || config?.out || '';
  const outcome = { ok: false, scenario: process.env.E2E_SCENARIO || config?.scenario || 'flush', sessionId: null, error: null };
  try {
    const selection = defaultModel.currentSelection();
    const presets = ctx.get('agentPresets');
    const meta = { cwd: process.cwd() };
    let setup;
    if (presets) {
      const resolved = await presets.resolve(process.env.E2E_PRESET || undefined);
      meta.agentPreset = resolved.id;
      setup = async (agentCtx) => {
        await presets.mount(agentCtx, resolved.id);
      };
      outcome.preset = resolved.id;
    }
    const { agent } = await agents.create({
      sessionId: `e2e-${Date.now()}`,
      meta,
      agentOptions: { ...selection },
      setup,
    });
    outcome.sessionId = agent.session.id;
    await agent.whenIdle();
    const task = process.env.E2E_TASK || 'Finish phase one and compact at the milestone.';
    agent.followup(createUserMessage({ content: [{ type: 'text', text: task }], source: { kind: 'user' } }));
    const after = process.env.E2E_SECOND_AFTER;
    if (after) {
      const until = Date.now() + 20_000;
      while (!logText().includes(after)) {
        if (Date.now() > until) throw new Error(`e2e-driver: "${after}" never logged`);
        await delay(50);
      }
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'SECOND-ASK' }], source: { kind: 'user' } }));
    }
    await waitQuiet(agent, Number(process.env.E2E_QUIET_MS || 2000), Number(process.env.E2E_TIMEOUT_MS || 40000));
    await sessions.flush(agent.session);
    const events = agent.session.snapshotEvents();
    outcome.eventTypes = events.map((e) => e.type);
    outcome.messages = events
      .filter((e) => e.type === 'user/message' || e.type === 'assistant/message')
      .map((e) => ({
        type: e.type,
        source: e.data?.source?.kind ?? e.data?.message?.source?.kind,
        text: (e.type === 'user/message' ? textOf(e.data?.content) : textOf(e.data?.message?.content)).slice(0, 500),
      }));
    outcome.compactions = events
      .filter((e) => typeof e.type === 'string' && e.type.startsWith('compaction/'))
      .map((e) => ({ type: e.type, seq: e.seq }));
    const lastAssistant = [...events].reverse().find((e) => e.type === 'assistant/message');
    outcome.lastAssistant = textOf(lastAssistant?.data?.message?.content);
    outcome.ok = true;
    writeOut(out, outcome);
    process.exit(0);
  } catch (error) {
    outcome.error = String(error?.stack ?? error);
    writeOut(out, outcome);
    process.exit(1);
  }
}

export function apply(ctx, config) {
  void run(ctx, config).catch((error) => {
    const out = process.env.E2E_OUT || config?.out || '';
    writeOut(out, { ok: false, error: String(error?.stack ?? error) });
    process.exit(1);
  });
}
