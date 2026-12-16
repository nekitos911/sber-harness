import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { turnPulls } from '../server/integrations/pr.js';
import { registerSessionRoutes } from '../server/session-routes.js';

const config = { integrations: { pr: { server: 'fixture' } } };
const session = { id: 'chat-a', kind: 'chat', turnCount: 3, status: 'idle' };
const input = { project: 'demo', repository: 'sample', head: 'topic/' + 'a'.repeat(220), base: 'main' };
const url = 'https://code.example/sc/demo/sample/pulls/4';
const pull = { index: 4, title: 'Review changes', state: 'open', html_url: url, head: { name: input.head }, base: { name: input.base } };
const output = value => JSON.stringify({ structuredContent: value });
const receipt = (tool = {}, message = {}) => ({
  sessionId: session.id, turn: session.turnCount, kind: 'tool', ...message,
  tool: { name: 'mcp__fixture__git_create_pull_request', status: 'ok', input, output: output(pull), ...tool },
});

test('current-turn receipts show distinct exact pulls, keep uncertain attempts and omit unrelated data', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-prs-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'ssh://git@code.example:7998/demo/sample.git']]) {
    execFileSync('git', args, { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } });
  }
  const second = { ...input, head: 'topic/second', base: 'release' };
  const otherPull = { ...pull, index: 5, title: 'Another password=never-show', state: 'merged',
    html_url: url.replace(/4$/, '5'), head: { name: second.head }, base: { name: second.base } };
  const rows = await turnPulls({ config, session: { ...session, cwd }, messages: [
    receipt({}, { sessionId: 'other-chat' }), receipt({}, { turn: 2 }),
    receipt({}, { kind: 'assistant' }), receipt(), receipt(),
    receipt({ input: second, output: output(otherPull) }),
    receipt({ input: second, status: 'error', output: 'password=raw-output' }),
    receipt({ input: second, mcpIdentityConflict: true, output: output(otherPull) }),
    receipt({ output: output({ ...pull, html_url: url.replace('code.example', 'different.example') }) }),
    receipt({ output: output({ ...pull, html_url: url.replace('sample', 'other') }) }),
    receipt({ output: output({ ...pull, html_url: url + '?token=private' }) }),
    receipt({ output: output({ ...pull, base: { name: 'wrong' } }) }),
    receipt({ output: JSON.stringify({ isError: true, structuredContent: pull }) }),
    receipt({ name: 'git_create_pull_request' }),
    receipt({ name: 'mcp__fixture__git_list_pull_requests', output: output({ pulls: [otherPull] }) }),
  ] });
  assert.deepEqual(rows.slice(0, 2).map(row => [row.attempt, row.index, row.head, row.base, row.state, row.url]), [
    [1, 4, input.head, 'main', 'open', url],
    [3, 5, second.head, 'release', 'merged', otherPull.html_url],
  ]);
  assert.equal(rows.length, 10);
  assert.ok(rows.slice(2).every(row => row.state === 'unknown' && row.index === null && row.url === null && row.title === null));
  assert.doesNotMatch(JSON.stringify(rows), /raw-output|never-show|private|different\.example/);
});

test('GET turn-prs scopes the snapshot to the current settled session and returns no unanchored link', async () => {
  let handler;
  const current = { ...session };
  registerSessionRoutes({
    config, intake: {},
    sessions: { get: () => current, messages: () => [receipt()] },
    route(method, path, callback) {
      if (path === '/api/sessions/:id/turn-prs') {
        assert.equal(method, 'GET');
        handler = callback;
      }
    },
  });
  const request = (id, turn = 3, pathId = id) =>
    handler({ params: { id }, query: { turn: String(turn) }, req: { url: `/api/sessions/${pathId}/turn-prs?turn=${turn}` } });
  assert.deepEqual(await request(session.id), { sessionId: session.id, turn: 3, items: [
    { attempt: 1, ...input, index: 4, title: pull.title, state: 'open', url: null },
  ] });
  await assert.rejects(request(session.id, 2), { status: 409 });
  await assert.rejects(request(session.id, 3, 'old-chat'), { status: 409 });
  await assert.rejects(request('other-chat'), { status: 409 });
  current.status = 'running';
  await assert.rejects(request(session.id), { status: 409 });
});
