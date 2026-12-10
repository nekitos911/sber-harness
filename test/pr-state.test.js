import test from 'node:test';
import assert from 'node:assert/strict';
import { readPullRequest, mergePullRequest, declinePullRequest, prMutationState } from '../server/integrations/pr.js';
import { makeRepo, gitIn, tmpDir, rmrf } from './helpers.js';
import path from 'node:path';

const pull = (state, repo = 'PROJ/service', index = 561) => ({
  index, state, html_url: 'https://code.example/sc/' + repo + '/pulls/' + index,
  head: { name: 'feature/example' }, base: { name: 'develop' },
  updated_at: '2026-12-10T09:00:00Z',
});
const configFor = (dataDir) => ({ dataDir, integrations: { pr: {
  enabled: true, server: 'fixture', listTool: 'git_list_pull_requests', urlPath: 'html_url',
} } });
const target = { project: 'PROJ', repository: 'service', repo: 'PROJ/service', index: 561 };

test('an exact read rejects a namesake from another project and never uses an absent list item', async () => {
  const config = configFor(null);
  const calls = [];
  const mcp = { callReadTool: async (_server, tool, args) => {
    calls.push([tool, args]);
    return { structuredContent: tool === 'git_get_pull_request' ? pull('merged', 'OTHER/service') : { pulls: [pull('declined', 'OTHER/service')] } };
  } };
  await assert.rejects(readPullRequest({ config, mcp, ...target }), /561/);
  assert.deepEqual(calls.map(([tool, args]) => [tool, args.project, args.repository]),
    [['git_get_pull_request', 'PROJ', 'service'], ['git_list_pull_requests', 'PROJ', 'service']]);
});

test('a provider acknowledgement without a confirmed state keeps the receipt until an exact terminal read', async () => {
  const dir = tmpDir('pr state ');
  try {
    const cwd = makeRepo(path.join(dir, 'service'));
    gitIn(cwd, 'remote', 'add', 'origin', 'https://code.example/PROJ/service.git');
    const config = configFor(dir);
    let status = 'open', mutations = 0;
    const mcp = {
      callReadTool: async () => ({ structuredContent: { pull: pull(status) } }),
      callTool: async () => { mutations++; return { content: [{ type: 'text', text: 'request accepted' }] }; },
    };
    await assert.rejects(mergePullRequest({ config, mcp, cwd, index: 561 }), (e) => !!e.details?.receipt);
    assert.equal(prMutationState(config, target), 'unknown');
    await assert.rejects(mergePullRequest({ config, mcp, cwd, index: 561 }), (e) => e.status === 409);
    assert.equal(mutations, 1);
    status = 'merged';
    assert.equal((await readPullRequest({ config, mcp, ...target })).state, 'merged');
    assert.equal(prMutationState(config, target), null);
  } finally { rmrf(dir); }
});

test('a concurrent opposite action and a replay after merge never reach the provider', async () => {
  const dir = tmpDir('pr gate ');
  try {
    const cwd = makeRepo(path.join(dir, 'service'));
    gitIn(cwd, 'remote', 'add', 'origin', 'https://code.example/proj/service.git');
    const config = configFor(dir);
    let status = 'open', mutations = 0, release, started;
    const invoked = new Promise((resolve) => { started = resolve; });
    const pause = new Promise((resolve) => { release = resolve; });
    const mcp = {
      callReadTool: async () => ({ structuredContent: pull(status) }),
      callTool: async () => {
        mutations++;
        started();
        await pause;
        status = 'merged';
        return { structuredContent: { ok: true } };
      },
    };
    const pending = mergePullRequest({ config, mcp, cwd, index: 561 });
    await invoked;
    try {
      assert.equal(prMutationState(config, target), 'pending');
      await assert.rejects(declinePullRequest({ config, mcp, cwd, index: 561 }), { status: 409 });
    } finally { release(); }
    assert.equal((await pending).state, 'merged');
    await assert.rejects(mergePullRequest({ config, mcp, cwd, index: 561 }), { status: 409 });
    assert.equal(mutations, 1);
  } finally { rmrf(dir); }
});

test('a receipt from a differently cased clone blocks a repeat until positive reconciliation', async () => {
  const dir = tmpDir('pr legacy receipt ');
  try {
    const config = configFor(dir);
    const { runMutation } = await import('../server/integrations/mutations.js');
    await assert.rejects(runMutation(config, ['update-pr', 'fixture', 'PRoj', 'Service', 561],
      async () => { throw new Error('lost provider response'); }, { operation: 'merge-pr' }));
    assert.equal(prMutationState(config, target), 'unknown');
    const mcp = { callReadTool: async () => ({ structuredContent: pull('merged') }) };
    await readPullRequest({ config, mcp, ...target });
    assert.equal(prMutationState(config, target), null);
  } finally { rmrf(dir); }
});
