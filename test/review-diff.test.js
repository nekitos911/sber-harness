import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { reviewDiff } from '../server/review-diff.js';

test('a task review cannot approve unsafe additions to staged and untracked instructions', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({ orchestration: { reviewMode: 'harness',
    review: { promptTemplate: '#reviewer round={round} approve-at=1', maxRounds: 1 } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
  const task = (await h.api('POST', '/api/tasks', { title: 'Update instructions', description: 'Document portable setup', workspaceId: ws.id })).body;
  const worker = (await h.api('POST', `/api/tasks/${task.id}/start`, { agent: 'mock' })).body;
  fs.writeFileSync(path.join(worker.cwd, 'GIGACODE.md'), 'mvn -Dmaven.wagon.http.ssl.insecure=true verify\n');
  gitIn(worker.cwd, 'add', '--', 'GIGACODE.md');
  fs.writeFileSync(path.join(worker.cwd, 'GIGACODE.md'), 'mvn verify\n');
  fs.writeFileSync(path.join(worker.cwd, 'AGENTS.md'), 'Use C:\\Users\\Example\\build.cmd\nbranch: tmp-example\n');
  await h.api('POST', `/api/sessions/${worker.id}/messages`, { text: '#done' });
  const review = await waitFor(async () => {
    const rv = (await h.api('GET', '/api/state')).body.tasks.find(x => x.id === task.id)?.review;
    return rv && rv.state !== 'reviewing' && rv;
  }, { timeout: 20000, what: 'review decision' });
  assert.equal(review.state, 'changes_requested', review.stoppedReason);
  assert.match(review.findings, /GIGACODE\.md/);
  assert.match(review.findings, /AGENTS\.md/);
  const messages = (await h.api('GET', `/api/sessions/${review.reviewerSessionId}/messages`)).body;
  const prompt = messages.find(m => m.kind === 'user').text;
  assert.match(prompt, /Document portable setup/);
  assert.match(prompt, /tmp-example/);
  assert.doesNotMatch(prompt, /Users.*Example/);
});

test('only added instruction lines are checked, including after the preview cutoff', async t => {
  const cwd = makeRepo(tmpDir());
  t.after(() => rmrf(cwd));
  const file = path.join(cwd, 'AGENTS.md');
  fs.writeFileSync(file, 'mvn -Dmaven.wagon.http.ssl.insecure=true\nC:/Users/Legacy/work\n');
  gitIn(cwd, 'add', '--', 'AGENTS.md');
  const base = gitIn(cwd, 'write-tree');
  const head = gitIn(cwd, 'rev-parse', 'HEAD');
  fs.appendFileSync(file, [
    'Не используйте -Dmaven.wagon.http.ssl.allowall=true.',
    'Never use C:/Users/Example/project in a shared script.',
    'http://localhost:8000/test https://example.test/guide',
    'mvn -Dmaven.wagon.http.ssl.insecure=false verify',
    'API_TOKEN=fixture-secret',
    'Use %USERPROFILE% and $HOME', '',
  ].join('\n'));
  fs.writeFileSync(path.join(cwd, 'sample.md'), 'mvn -Dmaven.wagon.http.ssl.allowall=true\n');
  const scan = () => reviewDiff({ cwd, head }, { base });
  const clean = await scan();
  assert.deepEqual(clean.issues, []);
  assert.doesNotMatch(JSON.stringify(clean), /fixture-secret|Legacy|Example/);
  fs.appendFileSync(file, 'ok\n'.repeat(800) + 'mvn -Dmaven.wagon.http.ssl.allowall=true verify\n');
  const bad = await scan();
  assert.equal(bad.issues.length, 1);
  assert.match(bad.issues[0], /AGENTS\.md:809 .*TLS/);
  assert.ok(Buffer.byteLength(bad.preview[0].diff) <= 1400);
});

async function reviewInProgress(t, instruction) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({ orchestration: { reviewMode: 'harness', review: { promptTemplate: '#hang 30000' } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
  const task = (await h.api('POST', '/api/tasks', { title: 'Review instructions', workspaceId: ws.id })).body;
  const worker = (await h.api('POST', `/api/tasks/${task.id}/start`, { agent: 'mock' })).body;
  if (instruction) fs.writeFileSync(path.join(worker.cwd, 'GIGACODE.md'), instruction);
  await h.api('POST', `/api/sessions/${worker.id}/messages`, { text: '#done' });
  const round = await waitFor(async () => {
    const state = (await h.api('GET', '/api/state')).body;
    const rv = state.tasks.find(x => x.id === task.id)?.review;
    return state.sessions.some(s => s.id === rv?.reviewerSessionId && s.pid) && rv;
  });
  const approve = summary => h.api('POST', '/api/agent/worker_done', { status: 'done', reviewAttempt: round.attempt,
    verdict: 'APPROVED', findings: [], summary }, { 'x-harness-session': round.reviewerSessionId });
  return { h, worker, task, approve };
}

test('a named review can approve localhost and explicit warnings against insecure flags', async t => {
  const { approve } = await reviewInProgress(t, 'Test http://localhost:8000\nЗапрещено использовать:\n```sh\nmvn -Dmaven.wagon.http.ssl.insecure=true\n```\n');
  const result = await approve('GIGACODE.md documents the local check and prohibits insecure Maven flags.');
  assert.equal(result.body.verdict, 'APPROVED', JSON.stringify(result.body));
});

test('a task change while its reviewer is running invalidates an otherwise current verdict', async t => {
  const { h, task, approve } = await reviewInProgress(t);
  assert.equal((await h.api('PATCH', '/api/tasks/' + task.id, { description: 'Additional criterion' })).status, 200);
  const result = await approve('Checked the previous requirements');
  assert.equal(result.body.verdict, 'INCONCLUSIVE', JSON.stringify(result.body));
  assert.match(result.body.reason, /критерии/);
});

test('a bare approval marker cannot finish the current review', async t => {
  const { approve } = await reviewInProgress(t);
  const result = await approve('VERDICT: APPROVED');
  assert.equal(result.body.verdict, 'INCONCLUSIVE', JSON.stringify(result.body));
  assert.match(result.body.reason, /не обосновано/);
});

test('a late edit requires another review, not a verdict on the replacement', async t => {
  const { worker, approve } = await reviewInProgress(t);
  fs.writeFileSync(path.join(worker.cwd, 'AGENTS.md'), 'Updated after the review started\n');
  const result = await approve('Checked AGENTS.md for portable defaults');
  assert.equal(result.body.verdict, 'INCONCLUSIVE', JSON.stringify(result.body));
  assert.match(result.body.reason, /изменились файлы/);
});
