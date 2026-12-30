// Every optional API group advertised in /api/state features has its route (the UI calls them only when flagged).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { FEATURES } from '../server/index.js';
import { startTestServer, makeRepo, tmpDir, rmrf, waitFor } from './helpers.js';

const root = tmpDir();
after(() => rmrf(root));

test('each feature flag has a working route with the expected response or explicit refusal', async () => {
  const repo = makeRepo(path.join(root, 'репо'));
  const h = await startTestServer({ agents: { mock: { skillsDir: path.join(root, 'skills'), commandsDir: path.join(root, 'commands') } } });
  try {
    const st = (await h.api('GET', '/api/state')).body;
    assert.deepEqual(st.features, FEATURES);
    const q = encodeURIComponent(repo);
    const workspace = (await h.api('POST', '/api/workspaces', { path: repo })).body;
    const task = (await h.api('POST', '/api/tasks', { title: 'probe' })).body;
    const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: 'hi' })).body;
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === chat.id).status === 'idle');
    const probes = {
      'composer-catalog': ['GET', `/api/agents/mock/workflow-tools?composer=1&sessionId=${chat.id}`, b => Array.isArray(b.commands) && Array.isArray(b.skills)],
      'agent-access-rules': ['GET', '/api/agents/mock/access-rules', b => b.state === 'unsupported'],
      'queue-send-one': ['POST', `/api/sessions/${chat.id}/queue/send`, b => /больше не ожидает/.test(b.error), { targetId: 'missing', expectedTurn: 1 }],
      'assistant-reply': ['POST', `/api/sessions/${chat.id}/messages`, b => /Исходное сообщение/.test(b.error), { text: 'reply', replyTo: 'missing' }],
      'reply-excerpt': ['POST', `/api/sessions/${chat.id}/messages`, b => /фрагмент/.test(b.error), { text: 'reply', replyQuote: 'missing' }],
      'handoff-task-ids': ['POST', '/api/handoff', b => typeof b.error === 'string', { input: 'batch', taskIds: [] }],
      'routed-delivery': ['DELETE', `/api/sessions/${chat.id}/delivery/feature-cancel-probe`, (b) => b.receipt?.state === 'cancelled'],
      'workspace-create': ['POST', '/api/workspaces/create', 400, { name: '' }],
      'workspace-first-chat': ['POST', '/api/workspaces/start', 400, { name: 'Без ключа' }],
      branches: ['GET', `/api/git/branches?cwd=${q}`, b => Array.isArray(b.branches)],
      'fs-search': ['GET', `/api/fs/search?cwd=${q}&q=read`, Array.isArray],
      'pr-status': ['GET', `/api/git/pr-status?cwd=${q}`, 501],
      'agent-info': ['GET', '/api/agents/mock/info', b => b.id === 'mock'],
      'workflow-tools': ['GET', '/api/agents/mock/workflow-tools', (b) => typeof b.scopeLabel === 'string' && Object.hasOwn(b.resources, 'explore')],
      'models-refresh': ['POST', '/api/agents/mock/models/refresh', 400],
      'tracker-links': ['POST', `/api/tasks/${task.id}/import-children`, 501],
      'board-columns': ['GET', '/api/settings', (b) => Array.isArray(b.board?.columns)],
      'review-loop': ['GET', '/api/settings', (b) => !!b.orchestration?.review],
      subagents: ['GET', '/api/agent/tools', (b) => b.some((t) => t.name === 'agent')],
      'virtual-sessions': ['GET', `/api/sessions/${chat.id}/messages`, Array.isArray],
      'worker-run': ['GET', `/api/agent/worker_wait?sessionId=${chat.id}&timeoutMs=0`, b => b.sessionId === chat.id && typeof b.done === 'boolean'],
      'skills-install': ['POST', '/api/agents/mock/skills/install', b => typeof b.name === 'string' && typeof b.status === 'string', {}],
      demo: ['GET', '/api/state', (b) => typeof b.demo === 'boolean'],
      'worktree-meta': ['PATCH', '/api/worktrees/meta', b => b.label === 'x', { path: repo, label: 'x' }],
      open: ['POST', '/api/open', 400, { cwd: repo, target: 'nope' }],
      health: ['GET', '/api/health', (b) => b.ok === true && b.pid === process.pid],
      folders: ['GET', `/api/fs/dirs?path=${q}`, (b) => Array.isArray(b.entries) && Array.isArray(b.roots)],
      'include-dirs': ['PATCH', `/api/sessions/${chat.id}`, (b) => Array.isArray(b.includeDirs), { includeDirs: [] }],
      'mcp-connections': ['GET', '/api/mcp/config', (b) => Array.isArray(b.servers)],
      'agent-reconnect': ['POST', `/api/sessions/${chat.id}/restart`, (b) => b.id === chat.id, { keepContext: true }],
      'cli-live': ['POST', `/api/sessions/${chat.id}/messages`, b => typeof b.queued === 'boolean', { text: 'ещё', force: true }],
      pin: ['PATCH', `/api/sessions/${chat.id}`, (b) => b.pinnedAt > 0, { pinned: true }],
      questions: ['GET', `/api/sessions/${chat.id}/messages`, Array.isArray],
      permissions: ['POST', `/api/sessions/${chat.id}/permission`, 400, {}],
      activity: ['GET', '/api/settings', (b) => Number.isInteger(b.session?.stallSec)],
      rework: ['POST', `/api/tasks/${task.id}/rework`, 409, { notes: 'x' }],
      'review-retry': ['POST', `/api/tasks/${task.id}/review`, 409], // 409 here: reviewMode is builtin
      'fs-raw': ['GET', `/api/fs/raw?cwd=${q}&path=..%2Fout.png`, 400],
      'tracker-import': ['POST', '/api/tasks/import', 501, { ref: 'PROJ-1' }],
      'pr-decline': ['POST', '/api/git/pr/decline', 501, { cwd: repo, index: 1 }],
      'task-suggest': ['GET', '/api/state', (b) => b.tasks.every((t) => 'suggestedWorkspaceId' in t)],
      recovery: ['GET', '/api/recovery', (b) => Array.isArray(b.sessions)],
      acp: ['GET', '/api/settings', (b) => typeof b.agents === 'object'],
      'worktree-lazy': ['GET', `/api/worktrees/info?path=${q}`, b => typeof b.path === 'string' && typeof b.main === 'boolean'],
      'cli-history': ['GET', `/api/history?cwd=${q}`, (b) => Array.isArray(b)],
      sdd: ['GET', `/api/sdd?cwd=${q}`, (b) => Array.isArray(b.plans)],
      'prs-mine': ['GET', '/api/prs?scope=mine', 501],
      'pr-exact-status': ['GET', '/api/prs/status?workspaceId=' + workspace.id + '&repo=PROJ%2Frepo&index=1', 400], // 400: no origin configured
      'memory-reclaim': ['POST', '/api/runtime/reclaim-memory', b => Number.isInteger(b.releasedConnections) && Number.isInteger(b.releasedTranscripts), {}],
      'launch-autonomy': ['POST', '/api/sessions', b => b.autonomy === 'no_questions',
        { kind: 'chat', agent: 'mock', cwd: repo, autonomy: 'no_questions' }],
      'prs-filters': ['GET', '/api/prs?scope=review&state=all', 501], // 501 here: no PR server
      'git-generate': ['POST', '/api/git/generate', 400, { cwd: repo, kind: 'commit' }], // 400 here: nothing to commit
      'git-via-agent': ['POST', '/api/git/commit', 400, { cwd: repo, message: '', via: 'agent' }], // 400: no message
      'git-stage': ['POST', '/api/git/unstage', b => b.ok === true, { cwd: repo, all: true }],
      'git-compare': ['POST', '/api/git/compare', b => b.branch === 'develop', { cwd: repo, branch: 'develop' }],
      handoff: ['POST', '/api/handoff', b => !!b.session?.id, { input: 'сделай X' }],
      'release-resolve': ['GET', '/api/releases/resolve?text=' + encodeURIComponent('релиз 54'), (b) => Array.isArray(b.refs)],
      'cli-adopt': ['POST', '/api/history/adopt', (b) => Number.isInteger(b.adopted)],
      'handoff-dry-run': ['POST', '/api/handoff', b => typeof b.prompt === 'string' && !b.session, { input: 'сделай X', dryRun: true }], // dry run: nothing is created
      'pr-detail': ['GET', '/api/prs/detail?workspaceId=x', 400], // 400: no index
      'pr-actions': ['POST', '/api/prs/merge', 400, { workspaceId: 5 }], // 400: never merges anything in this probe
      'open-file': ['POST', '/api/open', 400, { target: 'reveal', path: path.join(repo, '..', 'нет.txt') }], // 400: outside, nothing opens
      'copy-file': ['POST', '/api/open', 400, { target: 'copy-file', path: path.join(repo, '..', 'нет.txt') }], // outside, clipboard unchanged
      'bind-task': ['POST', `/api/sessions/${chat.id}/task`, 400, { ref: 'нет ключа' }], // 400: no key
      revive: ['POST', `/api/sessions/${chat.id}/revive`, b => typeof b.queued === 'boolean' || typeof b.error === 'string', {}], // the chat runs or not: 200/409, never 404
      checks: ['POST', '/api/checks/run', 400, { workspaceId: 5 }], // 400: never runs anything in this probe
      'pick-folder': ['POST', '/api/fs/pick-folder', 400, { title: 5 }], // 400: never opens a real window in tests
      'integrations-check': ['GET', '/api/integrations/check', (b) => typeof b.tasks.found === 'boolean' && Array.isArray(b.servers)],
    };
    for (const flag of FEATURES) {
      const probe = probes[flag];
      assert.ok(probe, `no probe for the advertised flag "${flag}"`);
      const [method, url, ok, body] = probe;
      const res = await h.api(method, url, body ?? (method === 'POST' ? {} : undefined));
      if (typeof ok === 'number') {
        assert.equal(res.status, ok, flag);
        assert.equal(typeof res.body.error, 'string', flag);
      } else {
        assert.ok([200, 400, 409].includes(res.status), `${flag}: ${method} ${url} -> ${res.status}`);
        assert.ok(ok(res.body), `${flag}: unexpected body`);
      }
    }
  } finally {
    await h.close();
  }
});
