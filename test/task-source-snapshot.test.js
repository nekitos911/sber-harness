import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readIssueSnapshot } from '../server/integrations/tasks.js';
import { makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/onework.sbertrack_getIssue.json', import.meta.url), 'utf8'));
const config = { integrations: { tasks: { enabled: true, server: 'onework', format: 'onework-markdown',
  urlTemplate: 'https://tracker.example/swtr/units/all/unit/{key}', tools: { get: 'sbertrack_getIssue', links: 'sbertrack_listLinks' } } } };

test('снимок OneWork читает реальную форму и отличает обязательные СА и SDD от ссылок', async () => {
  const calls = [];
  const issue = structuredClone(fixture);
  issue.content[0].text = issue.content[0].text.replace('### Attributes', 'Дополнение: [SDD](https://wiki.example/sdd).\n\n### Attributes') +
    '\n\n**Материалы СА** (`specification`, text)\n  Утверждено;https://wiki.example/sa';
  const mcp = { callReadTool: async (_, name, args) => {
    calls.push({ name, args });
    return name === 'sbertrack_getIssue' ? issue : { content: [{ type: 'text', text: 'PROJ-14904 **relates** -> PROJ-20000' }] };
  } };
  const snapshot = await readIssueSnapshot({ config, mcp, ref: 'https://tracker.example/swtr/units/all/unit/PROJ-14904' });
  assert.equal(snapshot.key, 'PROJ-14904');
  assert.equal(snapshot.fields.Status, 'development');
  assert.equal(snapshot.attributes.Component, 'process-service');
  assert.match(snapshot.description, /кешировать справочник/);
  assert.deepEqual(snapshot.links.map(({ to }) => to), ['PROJ-20000']);
  assert.deepEqual(snapshot.documentSources.map(({ kind, path, status }) => [kind, path, status]), [
    ['sa', 'https://wiki.example/sa', 'discovered'],
    ['sdd', 'https://wiki.example/sdd', 'discovered'],
  ]);
  assert.equal(snapshot.referenceLinks.find(({ url }) => url === 'https://wiki.example/spec-14904')?.status, 'not-applicable');
  assert.deepEqual(calls.map(({ name }) => name), ['sbertrack_getIssue', 'sbertrack_listLinks']);
  issue.content[0].text = issue.content[0].text.replace('development', 'qa').replace('/sdd)', '/renewed-sdd)');
  const fresh = await readIssueSnapshot({ config, mcp, ref: snapshot.key });
  assert.equal(fresh.fields.Status, 'qa');
  assert.ok(fresh.documentSources.some(({ path }) => path.endsWith('/renewed-sdd')));
});

test('чужая карточка в ответе MCP не подтверждает источник задачи', async () => {
  const mcp = { callReadTool: async () => fixture };
  await assert.rejects(readIssueSnapshot({ config, mcp, ref: 'PROJ-90001' }), { status: 502 });
});

test('черновик SDD получает read-only снимок OneWork на трёх HTTP-входах', async (t) => {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  const repo = makeRepo(path.join(projects, 'service'));
  const fixtures = new URL('./fixtures', import.meta.url);
  const log = path.join(temp, 'calls.ndjson');
  const h = await startTestServer({
    ...config, workspaces: { root: projects, repos: [repo] },
    mcpServers: { onework: { transport: 'stdio', command: process.execPath,
      args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', decodeURIComponent(fixtures.pathname).replace(/^\/(?=[A-Za-z]:)/, ''), '--server', 'onework'],
      env: { MOCK_MCP_LOG: log } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const url = 'https://tracker.example/swtr/units/all/unit/PROJ-14904';
  const prompt = 'Сгенерируй SDD по задаче ' + url;
  const api = (route, body) => h.api('POST', '/api' + route, body);
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const found = () => calls().filter((call) => call.tool === 'sbertrack_getIssue').length;
  const preview = await api('/handoff', { input: prompt, dryRun: true });
  assert.equal(preview.status, 200);
  assert.equal(found(), 0);

  const first = await api('/handoff', { input: prompt });
  const second = await api('/sessions', { kind: 'chat', cwd: projects, prompt });
  const empty = await api('/sessions', { kind: 'chat', cwd: projects });
  const ws = (await h.api('GET', '/api/state')).body.workspaces.find((item) => item.isGit);
  const route = '/sessions/' + empty.body.id + '/messages';
  const body = { text: prompt, clientMessageId: 'draft-source-intake', force: true, cut: true, workspaceIds: [ws.id] };
  const last = await api(route, body);
  assert.ok([first, second, empty, last].every((response) => response.status === 200), JSON.stringify([first, second, empty, last].map((r) => r.status)));
  const state = (await h.api('GET', '/api/state')).body;
  for (const id of [first.body.session.id, second.body.id, empty.body.id]) {
    const session = state.sessions.find((item) => item.id === id);
    assert.equal(session.workflow.intent, 'draft-sdd');
    assert.equal(session.workflow.taskSnapshot.key, 'PROJ-14904');
    assert.equal(session.workflow.taskSnapshot.fields.Status, 'development');
    assert.equal(session.workflow.taskSnapshot.status, 'read');
    assert.equal(session.routingId ?? null, null);
  }
  assert.equal(found(), 3);
  assert.ok(calls().every((call) => ['sbertrack_getIssue', 'sbertrack_listLinks', 'sbertrack_findIssues'].includes(call.tool)));
  const unauthorized = await api('/sessions', { kind: 'chat', cwd: projects, prompt: prompt.replace('tracker.example', 'foreign.example') });
  assert.equal(unauthorized.status, 200);
  assert.equal(unauthorized.body.workflow?.taskSnapshot, undefined);
  assert.equal(found(), 3);
});
