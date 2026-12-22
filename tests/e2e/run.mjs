/**
 * Live e2e: the real plugin in the installed `dsh`, isolated DSH_HOME, scripted model.
 *
 *   node tests/e2e/run.mjs [name...]      names: see CASES; default all
 *   E2E_KEEP=1 keeps the temp directories.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-openai.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const PARALLEL = 3;

/** `log`: every record in order. `last`: final assistant text. */
const CASES = {
  flush: { log: ['queued', 'done', 'p-sample', 'continued'], last: 'TASK-OK' },
  // Engine inside the preset's isolated group, as in dsh-tui.
  preset: { scenario: 'flush', preset: true, log: ['queued', 'done', 'p-sample', 'continued'], last: 'TASK-OK' },
  quiet: { log: ['judge:compact', 'quiet-done', 'p-sample'], last: 'Phase one complete.' },
  fail: { log: ['queued', 'retry:summary', 'failed:summary', 'resumed'], last: 'TASK-OK' },
  // A user turn starts during the retry delay: wait for its end, then compact, no continuation.
  interrupt: { secondAfter: 'retry:', log: ['queued', 'retry:summary', 'waiting:agent-busy', 'done', 'p-sample'], last: 'SECOND-OK' },
};

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const slash = (p) => p.replace(/\\/g, '/');

function dsh(cwd, env) {
  return new Promise((resolve) => {
    const child = spawn('dsh --profile live', { cwd, env: { ...process.env, ...env }, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { output += d; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

async function run(name) {
  const spec = CASES[name];
  const scenario = spec.scenario ?? name;
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `self-compact-e2e-${name}-`)));
  const [home, cwd, data] = ['home', 'work', 'data'].map((d) => path.join(base, d));
  const profile = path.join(home, 'profiles/live');
  const [out, logFile] = [path.join(base, 'out.json'), path.join(data, 'log.jsonl')];
  fs.mkdirSync(cwd);
  // A small trusted P, so an ordinary turn crosses the lines.
  write(path.join(data, 'profile.json'), { byProject: { [cwd]: { p: 1000, n: 3 } } });

  const links = { 'dsh-self-compact': REPO, 'e2e-driver': path.join(HERE, 'e2e-driver') };
  if (spec.preset) links['e2e-preset'] = path.join(HERE, 'e2e-preset');
  write(path.join(profile, 'package.json'), {
    name: 'dsh-profile-live',
    private: true,
    dependencies: Object.fromEntries(Object.entries(links).map(([id, dir]) => [id, `link:${slash(dir)}`])),
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', ...(spec.preset ? ['e2e-preset'] : []), 'dsh-self-compact', 'e2e-driver'] } },
  });
  write(path.join(profile, 'cordis.yml'), '[]\n');
  write(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  fs.mkdirSync(path.join(profile, 'node_modules'));
  for (const [id, dir] of Object.entries(links)) fs.symlinkSync(dir, path.join(profile, 'node_modules', id), 'junction');

  const mock = await startMock(scenario);
  // JSON is YAML.
  write(path.join(profile, 'cordis.patch.yml'), [
    ...['hmr', 'session-title-llm', 'session-title'].map((id) => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { mock: {
      displayName: 'Mock', apiKeyEnv: 'MOCK_API_KEY', api: 'openai-completions', baseURL: `http://127.0.0.1:${mock.port}/v1`,
      models: [{ id: 'mock-model', name: 'Mock Model', contextWindow: 200_000, maxTokens: 32_000, input: ['text'] }],
    } } } },
    { id: 'agent-default-model', config: { provider: 'mock', model: 'mock-model' } },
    { id: 'self-compact', config: {
      dataDir: slash(data), debounceMs: 200, retryDelayMs: 1000, maxRetries: 1, idlePollMs: 100, maxIdleWaitMs: 10_000,
      quietCompact: scenario === 'quiet', quietGainK: 25, quietAfterMin: 0.01,
    } },
    { id: 'e2e-driver', config: { out: slash(out) } },
  ]);

  try {
    const { code, output } = await dsh(cwd, {
      DSH_HOME: home,
      MOCK_API_KEY: 'test-key',
      DSH_PERMISSION_MODE: 'danger-full-access',
      E2E_OUT: out,
      E2E_LOG: logFile,
      E2E_SCENARIO: scenario,
      E2E_TASK: `${'phase one work item; '.repeat(8000)} Finish phase one.`,
      E2E_QUIET_MS: '3500',
      E2E_TIMEOUT_MS: '30000',
      E2E_PRESET: spec.preset ? 'standard' : '',
      E2E_SECOND_AFTER: spec.secondAfter ?? '',
    });
    const result = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    const got = log.map((e) => e.result);
    const ok = code === 0 && result.ok === true && got.join() === spec.log.join() && result.lastAssistant === spec.last;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${got.join(' > ')} | ${result.lastAssistant}`);
    if (!ok) console.log(`  expected: ${spec.log.join(' > ')} | ${spec.last}\n  exit ${code}; ${result.error ?? ''}\n${JSON.stringify(log.slice(0, 6))}\n${output.slice(-1500)}`);
    return ok;
  } finally {
    mock.close();
    if (process.env.E2E_KEEP) console.log(`  kept ${base}`);
    else {
      // Unlink first: a recursive delete must never follow a link into this checkout.
      for (const id of Object.keys(links)) fs.unlinkSync(path.join(profile, 'node_modules', id));
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

const names = process.argv.slice(2);
const unknown = names.filter((n) => !CASES[n]);
if (unknown.length) {
  console.error(`unknown case: ${unknown.join(', ')} (have ${Object.keys(CASES).join(', ')})`);
  process.exit(2);
}
const queue = names.length ? names : Object.keys(CASES);
let failed = 0;
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  while (queue.length) if (!await run(queue.shift())) failed += 1;
}));
process.exitCode = failed ? 1 : 0;
