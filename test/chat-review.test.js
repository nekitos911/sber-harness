import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

test('обычный чат оценивает действительную правку до запуска независимого ревьюера', async t => {
  const cwd = makeRepo(tmpDir());
  const yaml = path.join(cwd, 'app.yml');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 30\n');
  gitIn(cwd, 'add', 'app.yml');
  gitIn(cwd, 'commit', '-qm', 'config');
  const h = await startTestServer({ agents: { mock: { modelsDiscovery: null,
    settings: { agents: { allowedGrades: ['default', 'review', 'strong'], modelGrades: {
      default: 'DeepSeek-V4.1-Flash-1017', review: 'DeepSeek-V4.1-Flash-1017', strong: 'GLM-5.3-Flash',
    } } } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const author = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: ws.id, model: 'DeepSeek-V4.1-Flash-1017' })).body;
  assert.ok(author.id, JSON.stringify(author));
  const headers = { 'x-harness-session': author.id };
  const args = { review_changes: true, spec: 'Проверь сохранение срока хранения. #done Проверено' };
  const inspect = async () => (await h.api('GET', '/api/state')).body.sessions;
  const env = { ...process.env, HARNESS_TOKEN: h.srv.token, HARNESS_URL: h.srv.url, HARNESS_SESSION_ID: author.id, HARNESS_RETRY_MS: '2000' };
  delete env.HARNESS_SERVER_JSON;
  delete env.HARNESS_CREDENTIAL_EXCHANGE;
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath,
    ['mcp/harness-mcp.js', 'call', 'worker_run', JSON.stringify(args)], { env, windowsHide: true, timeout: 30000 })).stdout);
  assert.equal((await run()).status, 'not_needed');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 45\n');
  assert.equal((await run()).status, 'not_needed');
  assert.equal((await inspect()).length, 1);
  const unsafe = await h.api('POST', '/api/agent/worker_run', { ...args, approvalMode: 'yolo' }, headers);
  assert.equal(unsafe.status, 400);
  fs.writeFileSync(path.join(cwd, 'server.js'), 'export const ttl = 45;\n');
  const result = await run();
  assert.equal(result.status, 'done', JSON.stringify(result));
  const reviewer = (await inspect()).find(s => s.id === result.sessionId);
  assert.equal(reviewer.parentId, author.id);
  assert.equal(reviewer.model, 'GLM-5.3-Flash');
  assert.equal(reviewer.readOnly, true);
  assert.equal(reviewer.cwd, cwd);
  assert.equal(fs.readFileSync(yaml, 'utf8'), 'cache:\n  ttl: 45\n');
});
