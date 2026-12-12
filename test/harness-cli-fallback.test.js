import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { CODE_ROOT } from '../server/config.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const cli = path.join(CODE_ROOT, 'mcp', 'harness-mcp.js');
function run(env, args, input = '', exe = process.execPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, shell: false, env: { ...process.env,
      HARNESS_SERVER_JSON: '', HARNESS_CREDENTIAL_EXCHANGE: '0', HARNESS_RETRY_MS: '1000', ...env } });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      try { resolve({ code, body: JSON.parse((code ? stderr : stdout).trim()) }); }
      catch { reject(new Error('CLI did not return JSON, exit=' + code)); }
    });
    child.stdin.end(input);
  });
}

test('mock team uses the session CLI when harness MCP is offline', async t => {
  const dir = tmpDir('cli fallback ');
  const repo = makeRepo(path.join(dir, 'repo'));
  const probe = path.join(dir, 'probe.cjs');
  fs.writeFileSync(probe, `
    const { HARNESS_CLI, HARNESS_NODE, HARNESS_SESSION_ID } = process.env;
    if (HARNESS_SESSION_ID) {
      const { stdout } = require('node:child_process').spawnSync(HARNESS_NODE, [HARNESS_CLI, 'call', 'whoami'],
        { windowsHide: true, encoding: 'utf8' });
      require('node:fs').writeFileSync(require('node:path').join(__dirname, HARNESS_SESSION_ID),
        JSON.stringify({ HARNESS_CLI, HARNESS_NODE, id: JSON.parse(stdout).id,
          hint: process.argv.some(a => a.includes('HARNESS_NODE') && a.includes('--stdin')) }));
    }
  `);
  const h = await startTestServer({ workspaces: { repos: [repo] }, orchestration: { strategy: 'team' },
    agents: { mock: { command: [process.execPath, '--require', probe, path.join(CODE_ROOT, 'scripts/mock-agent.js')] } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const post = async (url, args, id) => {
    const r = await h.api('POST', url, args, id ? { 'x-harness-session': id } : {});
    assert.equal(r.status, 200, r.body.error);
    return r.body;
  };
  const parent = await post('/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const text = '#noharness\n#hang 30000';
  const worker = await post('/api/agent/worker_start', { spec: text, worktree: 'current' }, parent.id);
  await post('/api/sessions/' + parent.id + '/messages', { text });
  async function actor(id) {
    const s = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(row =>
      row.id === id && row.pid && row.mcpLease && row.mcpStatus?.some(m => m.name === 'harness' && m.status === 'failed')));
    const { hint, id: actual, ...paths } = JSON.parse(fs.readFileSync(path.join(dir, id), 'utf8'));
    assert.equal(actual, id);
    assert.deepEqual(paths, { HARNESS_NODE: process.execPath, HARNESS_CLI: cli });
    assert.ok(hint);
    return { ...paths, HARNESS_URL: h.srv.url, HARNESS_SESSION_ID: id,
      HARNESS_TOKEN: deriveMcpToken(h.srv.token, id, s.mcpLease.id) };
  }
  const lead = await actor(parent.id), child = await actor(worker.id);
  async function call(env, name, args) {
    const r = await run(env, [cli, 'call', name, '--stdin'], '\uFEFF' + JSON.stringify(args ?? {}));
    assert.equal(r.code, 0, r.body.error);
    return r.body;
  }
  assert.equal((await call(lead, 'whoami')).role, 'coordinator');
  assert.equal((await call(child, 'whoami')).parentId, parent.id);
  assert.ok((await call(lead, 'worker_list')).some(s => s.id === worker.id));
  assert.equal((await call(child, 'worktree_peers')).root, repo);
  const question = 'Проверить "ветку" C:\\repo?';
  let asked;
  if (process.platform === 'win32') {
    const script = `$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      @{ question = $env:CLI_TEST_QUESTION; blocking = $false } | ConvertTo-Json -Compress -Depth 20 | & $env:HARNESS_NODE $env:HARNESS_CLI call ask --stdin
      exit $LASTEXITCODE`;
    const response = await run({ ...child, CLI_TEST_QUESTION: question },
      ['-NoProfile', '-NonInteractive', '-Command', script], '', 'powershell.exe');
    assert.equal(response.code, 0);
    asked = response.body;
  } else asked = await call(child, 'ask', { question, blocking: false });
  const q = (await call(lead, 'question_list')).find(m => m.id === asked.questionId);
  assert.equal(q.text, question);
  await call(lead, 'answer_question', { session_id: worker.id, question_id: q.id, expected_turn: q.turn, answer: 'Да' });
  assert.ok((await call(lead, 'send_message', { to: worker.id, body: 'Вперёд' })).accepted);
  assert.ok((await call(child, 'send_message', { to: 'parent', body: 'Принято' })).accepted);
  const catalog = await run(child, [cli, 'tools']);
  assert.ok(catalog.body.some(tool => tool.name === 'send_message'));
  assert.ok(!catalog.body.some(tool => tool.name === 'mcp_enable'));
  for (const [env, tool, args] of [[child, 'worker_inspect', { session_id: parent.id }],
    [child, 'mcp_enable', { server: 'external' }], [{ ...child, HARNESS_SESSION_ID: parent.id }, 'whoami', {}]]) {
    const r = await run(env, [cli, 'call', tool, JSON.stringify(args)]);
    assert.equal(r.code, 1);
    assert.equal(r.body.code, 'ACCESS_DENIED');
  }
});

test('CLI rejects broken argv without echoing input and never replays an unknown write', async t => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    req.resume();
    req.on('end', () => res.destroy());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = { HARNESS_URL: 'http://127.0.0.1:' + server.address().port, HARNESS_TOKEN: 'fixture', HARNESS_SESSION_ID: 'actor' };
  const bad = await run(env, [cli, 'call', 'send_message', '{body:private-text}']);
  assert.equal(bad.code, 1);
  assert.doesNotMatch(bad.body.error, /private-text/);
  for (const patch of [{ HARNESS_CLI: cli, HARNESS_SESSION_ID: '' }, { HARNESS_TOKEN: '' }]) {
    const denied = await run({ ...env, ...patch }, [cli, 'call', 'whoami']);
    assert.equal(denied.body.code, 'ACCESS_DENIED');
  }
  assert.equal(requests, 0);
  const lost = await run(env, [cli, 'call', 'send_message', '{"to":"parent","body":"hello"}']);
  assert.equal(lost.body.code, 'UNKNOWN_OUTCOME');
  assert.equal(requests, 1);
});
