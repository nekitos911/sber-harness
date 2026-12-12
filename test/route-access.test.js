import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startTestServer, waitFor } from './helpers.js';

test('a live MCP credential is restricted to agent routes across all REST modules', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { body: chat } = await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'mock', cwd: h.dataDir, prompt: '#silent 30000',
  });
  const live = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions
    .find(s => s.id === chat.id && s.pid && s.settingsPath));
  const { env } = JSON.parse(fs.readFileSync(live.settingsPath, 'utf8')).mcpServers.harness;
  const headers = { 'x-harness-session': chat.id, 'x-harness-token': env.HARNESS_TOKEN };
  assert.equal((await h.api('GET', '/api/agent/tools', undefined, headers)).status, 200);
  for (const [method, path] of [
    ['POST', 'workspaces'], ['POST', 'tasks'], ['POST', 'handoff'], ['GET', 'releases'],
    ['GET', 'sessions/' + chat.id + '/messages'], ['GET', 'git/status'], ['GET', 'prs'],
    ['GET', 'history'], ['GET', 'fs/dirs'],
  ]) {
    const result = await h.api(method, '/api/' + path, method === 'POST' ? {} : undefined, headers);
    assert.equal(result.status, 401, method + ' ' + path);
  }
  assert.equal((await h.api('GET', '/api/sessions/' + chat.id + '/messages')).status, 200);
});
