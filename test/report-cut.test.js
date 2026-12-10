// A background report waits for ordinary work to finish, then starts the next turn.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

const root = tmpDir();
let h;
after(async () => {
  await h?.close();
  rmrf(root);
});

test('a background report remains queued until the parent finishes its own work', async () => {
  h = await startTestServer();
  const cwd = path.join(root, 'p');
  fs.mkdirSync(cwd);
  const messages = async (id) => (await h.api('GET', `/api/sessions/${id}/messages`)).body;
  const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: '#hang 5000' })).body;
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === parent.id).status === 'running', { what: 'parent at work' });
  // its background harness sub-agent, finishing at once
  const r = await h.api('POST', '/api/agent/agent', { subagent_type: 'general-purpose', description: 'probe', prompt: '#done готово', run_in_background: true }, { 'x-harness-session': parent.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const report = await waitFor(async () => (await messages(parent.id)).find((m) => m.kind === 'user' && m.from && m.from !== 'user' && /готово/.test(m.text)), { timeout: 30000, what: 'the report reached the parent' });
  const transcript = await messages(parent.id);
  const completed = transcript.find((m) => m.kind === 'assistant' && m.turn === 1 && m.text.includes('Done.'));
  assert.ok(completed, 'the original turn completed normally');
  assert.ok(report.turn > completed.turn);
  assert.ok(!transcript.some((m) => m.text.includes('знаю, что был прерван') || m.text === 'Остановлено пользователем'));
});
