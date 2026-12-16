import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { rmrf, tmpDir } from './helpers.js';

test('startup skills round trip through global GigaCode settings with exact catalog names', async t => {
  const root = tmpDir('startup-skill-settings-');
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (const [name, restriction] of [['first', ''], ['second', ''], ['manual', '\ndisable-model-invocation: true']]) {
    const dir = path.join(home, '.gigacode', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture${restriction}\n---\nFixture body\n`);
  }
  const nested = path.join(home, '.gigacode', 'extensions', 'example', 'skills', 'group', 'method');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'SKILL.md'), '---\nname: group:method\ndescription: Fixture\n---\nFixture body\n');
  t.mock.method(os, 'homedir', () => home);
  // Dispatch HTTP handlers in memory. The fixture never opens a listening socket.
  const createServer = http.createServer;
  let dispatch;
  t.mock.method(http, 'createServer', handler => {
    const server = createServer(handler);
    server.listen = (_port, _host, ready) => ready();
    server.address = () => ({ port: 47555 });
    server.close = done => done();
    dispatch = handler;
    return server;
  });
  const configFile = path.join(root, 'config.json');
  const base = JSON.stringify({
    defaultAgent: 'gigacode',
    agents: {
      gigacode: { launcher: 'gigacode', command: path.join(root, 'absent.exe'), localSkillPacks: ['example'], startupSkills: ['retired'] },
      disabled: { launcher: 'gigacode', enabled: false, command: path.join(root, 'absent.exe') },
      mock: { launcher: 'mock', enabled: false },
    },
    workspaces: { root: workspace, repos: [] },
    history: { adopt: false },
    integrations: { tasks: { enabled: false }, pr: { enabled: false } },
  });
  fs.writeFileSync(configFile, base);
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { rmrf(root); }
  });
  app = await startServer({ root, configFile, dataDir: path.join(root, 'data') });
  const request = async (url, body) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url: '/api' + url, method: body ? 'PUT' : 'GET',
      headers: { host: '127.0.0.1:47555', 'x-harness-token': app.token },
    });
    let status;
    let data;
    await dispatch(req, { writeHead: code => { status = code; }, end: text => { data = JSON.parse(text); } });
    return { status, data };
  };
  const settings = () => request('/settings');
  const save = (patch, id = 'gigacode') => request('/settings', { agents: { [id]: patch } });
  const catalog = (id = 'gigacode', query = '&startupSkills=1') => request('/agents/' + id + '/workflow-tools?extensions=1' + query);

  const initial = await settings();
  assert.deepEqual(initial.data.agents.gigacode.startupSkills, ['retired']);
  assert.equal(initial.data.agents.mock.startupSkills, undefined);
  assert.deepEqual((await catalog()).data.extensions.startupSkillChoices, ['first', 'group:method', 'second']);
  for (const id of ['mock', 'disabled']) assert.equal((await catalog(id)).data.extensions.startupSkillChoices, undefined);
  assert.equal((await catalog('gigacode', '')).data.extensions.startupSkillChoices, undefined);
  const scoped = await catalog('gigacode', '&startupSkills=1&cwd=' + encodeURIComponent(workspace));
  assert.equal(scoped.status, 200);
  assert.equal(scoped.data.extensions.startupSkillChoices, undefined);

  const localFile = path.join(root, 'config.local.json');
  assert.equal((await save({ model: 'fixture' })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(localFile)).agents.gigacode.startupSkills, undefined);
  for (const invalid of ['first', ['manual'], ['../first'], ['FIRST'], ['first', 'first'], Array(13).fill('first')]) {
    assert.equal((await save({ startupSkills: invalid })).status, 400, JSON.stringify(invalid));
  }
  assert.equal((await save({ startupSkills: [] }, 'mock')).status, 400);
  const chosen = ['second', 'retired', 'group:method', 'first'];
  assert.deepEqual((await save({ startupSkills: chosen })).data.agents.gigacode.startupSkills, chosen);
  assert.equal((await save({ userHooks: false })).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(localFile)).agents.gigacode.startupSkills, chosen);
  assert.deepEqual((await save({ startupSkills: [] })).data.agents.gigacode.startupSkills, []);
  assert.equal((await save({ startupSkills: ['retired'] })).status, 400);
  assert.equal((await request('/settings', { orchestration: { smartFeatures: { skills: false } } })).status, 200);
  assert.equal((await catalog()).data.extensions.startupSkillChoices, undefined);
  assert.equal(fs.readFileSync(configFile, 'utf8'), base);
});
