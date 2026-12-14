import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { editorTargets } from '../server/launchers.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('editor targets agree across aliases and include every patch destination', () => {
  for (const key of ['path', 'absolute_path', 'file_path', 'filePath']) {
    assert.deepEqual(editorTargets('replace', { [key]: 'a', old_string: 'old', new_string: '' }), ['a']);
  }
  assert.deepEqual(editorTargets('edit', { path: 'a', file_path: 'b' }), []);
  const body = '*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** Add File: c\n+line\n*** End Patch';
  for (const key of ['patch', 'input', 'patchText']) assert.deepEqual(editorTargets('apply_patch', { [key]: body }), ['a', 'b', 'c']);
  assert.deepEqual(editorTargets('apply_patch', { patch: body, path: 'a' }), []);
});

test('root ACP binds write_file to one path, payload, turn and live grant', { timeout: 30000 }, async t => {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  fs.mkdirSync(root);
  const file = path.join(root, 'notes.md'), other = path.join(root, 'other.md');
  const job = path.join(temp, 'job.json'), shim = path.join(temp, 'provider.cmd');
  const userSettingsPath = path.join(temp, 'settings.json');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const h = await startTestServer({ defaultAgent: 'fixture', workspaces: { root, repos: [] }, agents: {
    fixture: { launcher: 'gigacode', command: shim, node: process.execPath, userSettingsPath,
      cliEntry: fileURLToPath(new URL('./fixtures/acp-root-editors.mjs', import.meta.url)), modelsDiscovery: null,
      transport: 'acp', acpClientFs: true, approvalMode: 'auto', approvalModes: ['default', 'plan', 'auto'],
      isolatedHome: true, userHooks: false, env: { MOCK_EDITOR_JOB: job } },
  } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const api = async (method, route, body) => {
    const r = await h.api(method, '/api/' + route, body);
    assert.equal(r.status, 200, r.body.error);
    return r.body;
  };
  const chat = await api('POST', 'sessions', { kind: 'chat', agent: 'fixture', cwd: root });
  const route = 'sessions/' + chat.id;
  const mode = approvalMode => api('PATCH', route, { approvalMode });
  // Reuse the reconstructed GigaCode frame pair. Provenance is on the announcement, arguments on the permission.
  const frames = fs.readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line).params);
  const call = frames.find(p => p.update?.toolCallId === 'call_edit8').update;
  const { toolCall: permission, options } = frames.find(p => p.toolCall?.toolCallId === call.toolCallId);
  let turn = 0;
  async function send(rawInput, writes, { pause = false, announced = call } = {}) {
    fs.writeFileSync(job, JSON.stringify({ call: announced, permission: { options, toolCall: { ...permission, rawInput } }, writes, pause }));
    await api('POST', route + '/messages', { text: 'Обнови файл notes.md, шаг ' + ++turn, manualSend: true });
    if (pause) {
      await waitFor(() => fs.existsSync(job + '.ready'));
      await mode('default');
      await mode('auto');
      fs.writeFileSync(job + '.go', '');
    }
    const s = await waitFor(async () => {
      const row = (await api('GET', 'state')).sessions.find(s => s.id === chat.id);
      return row.turnCount === turn && row.status === 'idle' && !row.turnClosing && row;
    });
    assert.ok(s.readOnly && s.atRoot && s.routingId);
    const messages = await api('GET', route + '/messages');
    const reply = messages.find(m => m.turn === turn && m.kind === 'assistant');
    return JSON.parse(reply.text);
  }

  const write = { ...permission.rawInput, path: file };
  const wrong = { ...write, content: 'unexpected' };
  const denied = -32602;
  const first = await send(write, [{ ...write, path: other }, wrong, write, write]);
  assert.equal(first.writable, true);
  assert.equal(first.choice, 'proceed_once');
  assert.deepEqual(first.results, [denied, denied, 'written', denied]);
  assert.equal(fs.readFileSync(file, 'utf8'), write.content);
  assert.ok(!fs.existsSync(other));
  for (const [input, announced] of [
    [{ path: file }],
    [{ ...wrong, file_path: other }],
    [wrong, { ...call, _meta: { ...call._meta, toolName: 'edit' } }],
  ]) {
    const row = await send(input, [wrong], { announced });
    assert.equal(row.choice, 'cancelled');
    assert.deepEqual(row.results, [denied]);
  }
  const revoked = await send(wrong, [wrong], { pause: true });
  assert.equal(revoked.choice, 'proceed_once');
  assert.deepEqual(revoked.results, [denied]);
  assert.equal(fs.readFileSync(file, 'utf8'), write.content);
  const restored = await send({ file_path: file, content: '' }, [{ path: file, content: '' }]);
  assert.equal(restored.pid, revoked.pid);
  assert.deepEqual(restored.results, ['written']);
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  await mode('plan');
  const plan = await send(wrong, [wrong]);
  assert.equal(plan.writable, false);
  assert.deepEqual(plan.results, [denied]);
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  await mode('auto');
  assert.deepEqual((await send(write, [write])).results, ['written']);
  fs.writeFileSync(userSettingsPath, JSON.stringify({ tools: { exclude: ['write_file'] } }));
  assert.equal((await send(wrong, [wrong])).choice, 'cancelled');
  assert.equal(fs.readFileSync(file, 'utf8'), write.content);
});
