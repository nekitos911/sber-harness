import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

for (const mode of ['integrated', 'separate', 'workspace alias']) {
  const integrated = mode === 'integrated';
  test(integrated ? 'three isolated writers claim the same file with a common verification node' :
    'two declared release branches run concurrently from their own commits without integration: ' + mode, async t => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'repo'));
    gitIn(repo, 'switch', '-qc', 'release');
    gitIn(repo, 'commit', '--allow-empty', '-qm', 'release anchor');
    gitIn(repo, 'switch', '-q', 'develop');
    const h = await startTestServer();
    t.after(async () => { await h.close(); rmrf(root); });
    const post = async (url, args, sid) => {
      const { status, body } = await h.api('POST', '/api/' + url, args, sid && { 'x-harness-session': sid });
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    };
    const ws = await post('workspaces', { path: repo });
    let otherWs = ws;
    if (mode === 'workspace alias') {
      const checkout = path.join(root, 'release-workspace');
      gitIn(repo, 'worktree', 'add', '-q', checkout, 'release');
      otherWs = await post('workspaces', { path: checkout });
      assert.notEqual(ws.id, otherWs.id);
    }
    await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [ws.id]: 'node -v' } } });
    const lead = await post('sessions', { kind: 'chat', agent: 'mock', cwd: repo });
    const outsider = mode === 'separate' && await post('sessions', { kind: 'chat', agent: 'mock', cwd: repo });
    const parent = await post('tasks', { workspaceId: ws.id, title: 'Release fixes' });
    await post('tasks/' + parent.id + '/assign', { sessionId: lead.id });
    const nodes = [];
    for (const [i, target] of (integrated ? ['develop', 'develop', 'develop'] : ['develop', 'release']).entries()) {
      const workspaceId = i === 1 ? otherWs.id : ws.id;
      const task = await post('tasks', { parentId: parent.id, workspaceId, title: 'Change ' + i, targets: [target] });
      nodes.push({ id: 'writer' + i, taskId: task.id, workspaceId, goal: 'change\n#silent', access: 'write',
        acceptance: ['tested'], writePaths: ['README.md'] });
    }
    const writers = [...nodes];
    if (integrated) nodes.push({ id: 'combine', kind: 'integration', access: 'write', workspaceId: ws.id, goal: 'combine',
      acceptance: ['tested'], dependencies: writers.map(n => n.id) });
    else {
      const task = await post('tasks', { parentId: parent.id, workspaceId: ws.id, title: 'Follow-up', targets: ['develop'] });
      nodes.push({ ...nodes[0], id: 'followup', taskId: task.id });
    }
    const plan = await post('agent/submit_plan', { nodes }, lead.id);
    const live = await waitFor(async () => {
      const states = (await h.api('GET', '/api/state')).body.sessions;
      const workers = writers.map(node => states.find(s => s.plan?.planId === plan.id && s.plan.nodeId === node.id));
      return workers.every(w => w?.status === 'running' && w.pid) && workers;
    }, { timeout: 30000, what: 'all declared writers simultaneously running' });
    const claims = await Promise.all(live.map(s => post('agent/worktree_claim', { paths: ['README.md'] }, s.id)));
    assert.ok(claims.every(r => r.ok));
    const warnings = claims.flatMap(r => r.warnings || []);
    assert.equal(warnings.length, live.length * (live.length - 1) / 2);
    assert.ok(warnings.every(w => w.kind === 'path_overlap' && w.relation === (integrated ? 'common_integration' : 'independent_targets')));
    if (outsider) {
      const peer = live.find(s => s.id === warnings[0].owner);
      const sender = live.find(s => s !== peer);
      const retry = s => post('agent/worktree_claim', { paths: ['./README.md'] }, s.id);
      const denied = await h.api('POST', '/api/agent/worktree_claim', { paths: ['README.md', 'outside.txt'] }, { 'x-harness-session': sender.id });
      assert.equal(denied.status, 403);
      for (const actor of [sender, peer]) assert.ok((await retry(actor)).ok);
      const snapshot = (await h.api('GET', '/api/state')).body;
      const notices = async id => {
        const history = (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
        const queue = snapshot.sessions.find(s => s.id === id).queue;
        return new Map([...queue, ...history].filter(m => m.agentMessage?.subtype === 'path_overlap').map(m => [m.clientMessageId, m]));
      };
      for (const actor of [peer, lead, outsider, sender]) {
        const got = await notices(actor.id);
        assert.equal(got.size, actor === peer || actor === lead ? 1 : 0, 'addressed receipt count for ' + actor.id);
        for (const [id, m] of got) {
          assert.ok(id);
          assert.equal(m.agentMessage.priority, 'normal');
          assert.equal(m.agentMessage.senderSessionId, sender.id);
          const fact = JSON.parse(m.text);
          assert.deepEqual([fact.kind, fact.file, fact.relation, fact.revision], ['path_overlap', 'README.md', 'independent_targets', plan.revision]);
          assert.deepEqual(fact.nodes.map(n => n.nodeId), ['writer0', 'writer1']);
        }
      }
    }
    const saved = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).writeClaims;
    assert.equal(new Set(live.map(s => saved[s.id].tree)).size, live.length);
    for (const s of live) {
      const claim = saved[s.id];
      assert.equal(claim.attemptId, s.plan.attemptId);
      assert.equal(claim.base, gitIn(repo, 'rev-parse', claim.targets[0]));
      assert.equal(claim.base, gitIn(s.cwd, 'rev-parse', 'HEAD'));
    }
    if (!integrated) {
      const view = async () => (await post('agent/plan_status', {}, lead.id)).nodes.find(n => n.id === 'followup');
      assert.equal((await view()).state, 'pending');
      await post('sessions/' + live[0].id + '/stop');
      const renewed = await waitFor(async () => (await view()).sessionId, { what: 'the waiting task keeps its own identity and starts' });
      assert.notEqual(renewed, live[0].id);
      assert.equal((await view()).taskId, nodes[2].taskId);
    }
  });
}
