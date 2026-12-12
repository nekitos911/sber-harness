import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

test('timed demos expose distinct live commands and settle without another launch', async t => {
  const cwd = tmpDir();
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const create = async prompt => (await h.api('POST', '/api/sessions', { kind: 'chat', cwd, agent: 'mock', prompt })).body.id;
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const id = await create('#longcmd 2');
  const bg = await create('#bgcmd 3');
  const demo = async sid => (await messages(sid)).filter(m => m.tool?.input?.command?.startsWith('demo-test'));
  await waitFor(async () => (await demo(id))[0]?.tool.status === 'running');
  await waitFor(async () => (await demo(bg))[0]?.tool.bgShell?.state === 'running');
  await waitFor(async () => (await demo(id))[0]?.tool.status === 'ok');
  await waitFor(async () => (await demo(bg))[0]?.tool.bgShell?.state === 'completed', { timeout: 20000 });
  const [command] = await demo(bg);
  assert.equal(command.tool.bgShell.exitCode, 0);
  assert.match(command.tool.bgShell.tail, /3 \/ 3/);
  assert.equal((await demo(bg)).length, 1);
});
