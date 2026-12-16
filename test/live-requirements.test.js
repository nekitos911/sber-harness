import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { nativeWorkflowSessions } from './fixtures/native-workflow-sessions.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n/*.jsonl\n/*.open\n/*.publish\n');
  const shim = path.join(root, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const fixture = path.join(root, 'fixture.mjs');
  fs.writeFileSync(fixture, `
    process.argv[process.argv.indexOf('-p') + 1] = '#steer-flow';
    await import(${JSON.stringify(new URL('./fixtures/steer-provider.mjs', import.meta.url).href)});
  `);
  const profiles = path.join(root, 'profiles');
  fs.mkdirSync(profiles);
  const configOverrides = {
    workspaces: { root, repos: ['repo'] },
    recovery: { autoResume: false },
    integrations: { tasks: { enabled: false }, pr: { enabled: false } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: fixture, transport: 'headless', agentsDir: profiles, commandsDir: profiles,
      isolatedHome: true, modelsDiscovery: null } },
    mcpServersFrom: null,
    history: { adopt: false },
  };
  const h = await startTestServer(configOverrides);
  let reopened;
  let api = h.api;
  const dbPath = path.join(h.dataDir, 'db.json');
  const db = () => JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const reopen = async modify => {
    await (reopened ?? h.srv).close();
    const data = db();
    modify(data);
    fs.writeFileSync(dbPath, JSON.stringify(data), 'utf8');
    reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides });
    api = async (method, endpoint, body, headers = {}) => {
      const response = await fetch(reopened.url + endpoint, { method, headers: {
        'x-harness-token': reopened.token, 'content-type': 'application/json', ...headers,
      }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
  };
  t.after(async () => { await reopened?.close(); await h.close(); rmrf(root); });
  const opened = await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'fixture', cwd: repo, prompt: 'Реализуй задачу: установи Title B в README.md',
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const id = opened.body.id;
  const route = '/api/sessions/' + id;
  const messages = () => api('GET', route + '/messages').then(result => result.body);
  const toolRunning = slot => waitFor(async () => (await messages()).some(m => m.tool?.id === slot && m.tool.status === 'running'));
  const detail = () => api('GET', route + '/workflow').then(result => result.body);
  const tool = (name, args) => api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const gate = name => fs.writeFileSync(path.join(repo, name), '');
  const receipt = slot => api('GET', route + '/delivery/live-' + slot).then(result => result.body.receipt);
  const send = async (slot, text) => {
    await toolRunning(slot);
    const sent = await api('POST', route + '/messages', { text, clientMessageId: 'live-' + slot, deliveryMode: 'steer' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    gate(slot + '.open');
    await waitFor(async () => (await receipt(slot))?.state === 'dispatching');
    const journal = path.join(repo, 'mcp.jsonl');
    await waitFor(() => fs.existsSync(journal) && fs.readFileSync(journal, 'utf8').includes(text));
  };
  const confirm = async slot => {
    gate(slot + '.publish');
    const delivered = await waitFor(async () => {
      const current = await receipt(slot);
      return current?.state === 'completed' && current;
    });
    assert.equal(delivered.via, 'mcp');
    return waitFor(async () => (await messages()).find(m => m.clientMessageId === 'live-' + slot && m.deliveryState === 'completed'));
  };
  const prepare = criterion => tool('workflow_prepare', { sources: [], criteria: [criterion], paths: ['README.md'], obvious: true });
  const checkTitle = async title => {
    const { body: state } = await api('GET', '/api/state');
    const { id: workspace } = state.workspaces.find(w => w.name === 'repo');
    const command = `node -e "if (!require('node:fs').readFileSync('README.md', 'utf8').includes('${title}')) process.exit(1)"`;
    assert.equal((await api('PUT', '/api/settings', { checks: { byWorkspace: { [workspace]: command } } })).status, 200);
  };
  const begin = async () => {
    const result = await tool('workflow_begin_verify', {});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const verify = attempt => tool('workflow_verify', { id: attempt.id, outcome: 'passed',
    items: attempt.requirements.map(({ id }) => ({ id, projectCheck: true })) });
  const classify = liveInput => tool('workflow_verify', { liveInput });
  const done = () => tool('worker_done', { status: 'done', summary: 'README проверен' });
  await toolRunning('first');
  return { id, repo, detail, send, confirm, prepare, checkTitle, gate, begin, verify, classify, done, reopen, db, receipt, messages };
}

const correction = 'Обязательно: оставь заголовок Title C вместо Title B';

test('доставленная поправка закрывает приёмку прежнего критерия', async t => {
  const f = await setup(t);
  await f.checkTitle('Title B');
  const prepared = await f.prepare('Title B');
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  fs.writeFileSync(path.join(f.repo, 'README.md'), 'Title B\n');
  const attempt = await f.begin();
  await f.send('first', correction);
  assert.equal((await f.detail()).revision, prepared.body.revision);
  const message = await f.confirm('first');
  const stale = await f.verify(attempt);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal((await f.done()).status, 409);
  const listed = await f.classify([]);
  assert.deepEqual(listed.body.pending, [{ messageId: message.id }]);
  const accepted = await f.classify([{ messageId: message.id, kind: 'requirement', criteria: ['Title C'] }]);
  assert.equal(accepted.body.revision, prepared.body.revision + 1);
  assert.equal((await f.verify(attempt)).status, 409);
  const preparedAgain = await f.prepare('Title C');
  assert.equal(preparedAgain.status, 200, JSON.stringify(preparedAgain.body));
  assert.deepEqual(preparedAgain.body.requirements.map(item => item.text), ['Title C']);
  assert.equal(preparedAgain.body.requirements[0].sourceRefs[0].messageId, message.id);
  fs.writeFileSync(path.join(f.repo, 'README.md'), 'Title C\n');
  await f.checkTitle('Title C');
  assert.equal((await f.verify(await f.begin())).body.outcome, 'passed');
  assert.equal((await f.done()).body.state, 'done');
});

test('до подготовки доставку регистрируют отдельно от решения агента', async t => {
  const f = await setup(t);
  await f.send('first', correction);
  assert.equal((await f.classify([])).status, 409);
  const message = await f.confirm('first');
  assert.equal((await f.prepare('Title B')).status, 409);
  assert.equal((await f.classify([{ messageId: 'foreign-message', kind: 'context' }])).status, 409);
  const accepted = await f.classify([{ messageId: message.id, kind: 'requirement', criteria: ['Title C'] }]);
  assert.equal(accepted.body.revision, 2);
  const prepared = await f.prepare('README имеет заголовок');
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.ok(prepared.body.requirements.some(item => item.text === 'Title C'));
});

for (const kind of ['context', 'requirement']) test(`после проверки перед сдачей: ${kind}`, async t => {
  const f = await setup(t);
  await f.checkTitle('Title B');
  const prepared = await f.prepare('Title B');
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  fs.writeFileSync(path.join(f.repo, 'README.md'), 'Title B\n');
  const verified = await f.verify(await f.begin());
  assert.equal(verified.body.outcome, 'passed');
  await f.send('first', kind === 'context' ? 'Где можно посмотреть заголовок?' : correction);
  const message = await f.confirm('first');
  assert.equal((await f.done()).status, 409);
  assert.equal((await f.detail()).requirements[0].verified, true);
  const accepted = await f.classify([{ messageId: message.id, kind,
    ...(kind === 'requirement' ? { criteria: ['Title C'] } : {}) }]);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  if (kind === 'context') {
    assert.equal(accepted.body.revision, prepared.body.revision);
    assert.equal((await f.done()).body.state, 'done');
  } else {
    assert.equal(accepted.body.revision, prepared.body.revision + 1);
    assert.deepEqual((await f.detail()).requirements, []);
    assert.equal((await f.done()).status, 409);
  }
});

test('во время ревью новое требование отзывает старую попытку без запуска ревьюера', async t => {
  const repo = makeRepo(tmpDir());
  t.after(() => rmrf(repo));
  const session = { id: 'author', cwd: repo, workspaceId: 'repo', workflow: { harness: true }, turnCount: 1 };
  const store = { db: {}, commitDb() {} };
  const messages = [];
  const config = {};
  const workflow = createNativeWorkflow({ store, config, sessions: nativeWorkflowSessions(session, messages, config),
    workspaces: () => [{ id: 'repo', isGit: true, path: repo }], taskFor: () => null, childrenFor: () => [] });
  await workflow.beginTurn(session, [{ id: 'original', from: 'user', text: 'Установи Title B' }]);
  await workflow.prepare(session, { criteria: ['Title B'], sources: [], paths: ['README.md'], obvious: true });
  assert.deepEqual(await workflow.beginReview(session, { requested: true }), { pending: false });
  messages.push({ kind: 'user', from: 'user', id: 'correction', queueId: 'live', deliveryVia: 'mcp',
    deliveryState: 'completed', text: correction });
  workflow.noteSteer(session, [{ id: 'live', from: 'user' }]);
  workflow.classifyLiveInput(session, [{ messageId: 'correction', kind: 'requirement', criteria: ['Title C'] }]);
  await assert.rejects(() => workflow.acceptReview(session, ['task:1'], () => ({ id: 'old-reviewer' })), { status: 409 });
  assert.equal(workflow.state(session).review, null);
  assert.equal(workflow.state(session).reviewRequested, true);
});

test('перезапуск между квитанцией и учётом сообщения восстанавливает пару один раз', async t => {
  const f = await setup(t);
  assert.equal((await f.prepare('Title B')).status, 200);
  await f.begin();
  await f.send('first', correction);
  const flight = f.db().steerInFlight[f.id];
  assert.ok(flight);
  const message = await f.confirm('first');
  f.gate('second.open');
  f.gate('second.publish');
  await waitFor(() => fs.readFileSync(path.join(f.repo, 'operations.jsonl'), 'utf8').includes('"C"'));
  await waitFor(() => !f.db().headlessInFlight?.[f.id]);
  const completedFlight = { ...flight, outcome: 'completed' };
  await f.reopen(data => {
    delete data.nativeWorkflowLiveInput[f.id];
    data.steerInFlight[f.id] = completedFlight;
  });
  assert.equal((await f.receipt('first')).state, 'completed');
  const listed = await f.classify([]);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.pending, [{ messageId: message.id }]);
  const decision = [{ messageId: message.id, kind: 'requirement', criteria: ['Title C'] }];
  const accepted = await f.classify(decision);
  assert.equal(accepted.body.revision, 2);
  await f.reopen(data => { data.steerInFlight[f.id] = completedFlight; });
  assert.deepEqual((await f.classify([])).body, { revision: 2, pending: [] });
  assert.deepEqual((await f.classify(decision)).body, { revision: 2, pending: [], duplicate: true });
  assert.equal((await f.messages()).filter(item => item.id === message.id).length, 1);
  assert.equal(fs.readFileSync(path.join(f.repo, 'prompts.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('квитанция в промежутке между началом сдачи и подтверждением закрывает приёмку', async t => {
  const repo = makeRepo(tmpDir());
  t.after(() => rmrf(repo));
  const session = { id: 'author', taskId: 'task', cwd: repo, workspaceId: 'repo', workflow: { harness: true }, turnCount: 1 };
  const task = { id: 'task', workspaceId: 'repo', title: 'Установи Title B' };
  const store = { db: {}, commitDb() {} };
  const messages = [];
  const config = {};
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let finishing = false;
  const workflow = createNativeWorkflow({ store, config, sessions: nativeWorkflowSessions(session, messages, config),
    workspaces: () => [{ id: 'repo', isGit: true, path: repo }], taskFor: () => task, childrenFor: () => [],
    checkFor: () => `node -e "if (!require('node:fs').readFileSync('README.md', 'utf8').includes('Title B')) process.exit(1)"`,
    refreshTask: async () => {
      if (finishing) {
        entered.resolve();
        await resume.promise;
      }
      return task;
    },
  });
  await workflow.beginTurn(session, [{ id: 'original', from: 'user', text: task.title }]);
  await workflow.prepare(session, { criteria: ['Title B'], sources: [], paths: ['README.md'], obvious: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'Title B\n');
  const review = await workflow.beginReview(session);
  if (review) {
    for (let i = 0; i < workflow.state(session).reviewCount; i++) {
      if (i) await workflow.beginReview(session);
      await workflow.acceptReview(session, ['task:1'], () => ({
        id: 'reviewer-' + i, family: 'family-' + i, providerSession: 'provider-' + i, observed: true,
      }));
    }
  }
  const attempt = await workflow.beginVerify(session);
  assert.equal((await workflow.verify(session, { id: attempt.id, outcome: 'passed',
    items: [{ id: 'task:1', projectCheck: true }] })).outcome, 'passed');
  finishing = true;
  const finishingResult = assert.rejects(() => workflow.readyToFinish(session),
    { status: 409, message: /Разберите доставленные сообщения/ });
  await entered.promise;
  messages.push({ kind: 'user', from: 'user', id: 'correction', queueId: 'live', deliveryVia: 'mcp',
    deliveryState: 'completed', text: correction });
  workflow.noteSteer(session, [{ id: 'live', from: 'user' }]);
  resume.resolve();
  await finishingResult;
});
