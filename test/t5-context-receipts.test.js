import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { createOrchestration } from '../server/orchestration.js';
import { inspectSddArtifacts, resolveProcedureSddArtifacts } from '../server/sdd-artifacts.js';
import { createSddCycle } from '../server/sdd-cycle.js';
import { makeRepo, rmrf, tmpDir } from './helpers.js';

const echo = ({ digest, readReceipt }) => ({ knownDigest: digest, readReceipt });
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const body = count => 'Проверь требование и запиши проверяемое свидетельство.\n'.repeat(count);

function fixture(t) {
  const tmp = tmpDir('harness-t5-');
  t.after(() => rmrf(tmp));
  t.mock.method(os, 'homedir', () => tmp);
  const cwd = makeRepo(path.join(tmp, 'repo'));
  const owner = { id: 'owner', cwd, atRoot: true, agent: 'mock', workflow: { harness: true, intent: 'implement-description' } };
  const reader = { id: 'reader', cwd, kind: 'chat', role: 'reviewer', parentId: owner.id,
    status: 'running', turnCount: 1, externalSessionId: 'provider', mcpLease: { id: 'lease' } };
  const actors = new Map([[owner.id, owner], [reader.id, reader]]);
  const notices = [];
  const sessions = {
    find: id => actors.get(id), get: id => actors.get(id),
    update: (id, patch) => Object.assign(actors.get(id), patch),
    mcpAttempt: id => actors.get(id)?.mcpLease,
    hooks: {}, isRunning: () => true, messages: () => [], note() {}, flag() {},
    setStatus: (id, status) => { actors.get(id).status = status; },
    create: async input => {
      Object.assign(reader, input);
      return reader;
    },
    deliver: (id, message) => notices.push({ id, ...message }),
  };
  const store = { dataDir: tmp, db: { workspaces: [], tasks: [], sessions: [owner, reader] }, commitDb() {} };
  const commands = path.join(cwd, '.gigacode', 'commands');
  const change = path.join(cwd, 'openspec', 'changes', 'chosen');
  for (const dir of [commands, change]) fs.mkdirSync(dir, { recursive: true });
  return { cwd, owner, reader, store, sessions, commands, change, notices, config: {
    dataDir: tmp, agents: { mock: { launcher: 'mock', userSettingsPath: path.join(tmp, 'absent') } }, orchestration: {},
  } };
}

function agentTool(t, fixture, name) {
  const api = createOrchestration({ ...fixture, tasks: { find: () => null }, bus: { send() {} } });
  t.after(() => api.closeWaits());
  return args => api.call(name, args, fixture.reader.id, true, () => true);
}

async function checkReplies(t, { full, compact, read, reader, restart, mutateSibling, field }) {
  assert.equal((await read())[field], full[field], 'omitting the digest preserves full reads');
  assert.equal((await read(echo(compact)))[field], full[field], 'a replayed receipt receives full text');
  const fresh = await read();
  assert.equal((await read({ knownDigest: fresh.digest }))[field], full[field], 'digest does not prove delivery');
  assert.equal((await read({ ...echo(await read()), knownDigest: 'a'.repeat(64) }))[field], full[field]);
  assert.equal((await read({ ...echo(await read()), readReceipt: 'b'.repeat(36) }))[field], full[field]);
  assert.equal((await read(echo(await read()), false))[field], full[field], 'unscoped call');
  const concurrent = echo(await read());
  const replies = await Promise.all([read(concurrent), read(concurrent)]);
  assert.equal(replies.filter(result => result.unchanged).length, 1, 'a receipt is accepted once even on concurrent replay');
  assert.equal(replies.find(result => !result.unchanged)[field], full[field]);

  for (const patch of [
    { turnCount: 2 }, { mcpLease: { id: 'new-lease' } }, { externalSessionId: 'new-provider' },
    { compression: { state: 'running' } }, { lastCompression: { at: 2 } }, { acpRecovery: { state: 'pending' } },
  ]) {
    const previous = Object.fromEntries(Object.keys(patch).map(key => [key, reader[key]]));
    const before = await read();
    Object.assign(reader, patch);
    assert.equal((await read(echo(before)))[field], full[field], JSON.stringify(patch));
    Object.assign(reader, previous);
  }
  const beforeRestart = await read();
  restart();
  assert.equal((await read(echo(beforeRestart)))[field], full[field], 'fresh process with persisted state');
  const beforeEdit = await read();
  const restore = mutateSibling();
  assert.equal((await read(echo(beforeEdit)))[field], full[field], 'changed file in scope invalidates the shortcut');
  restore();
  t.diagnostic(JSON.stringify({ synthetic: true, field, fullBytes: bytes(full), compactBytes: bytes(compact) }));
}

test('T5 SDD reuses a single scoped receipt without skipping reads or drift checks', async t => {
  const f = fixture(t);
  const { cwd, change, owner, reader, store } = f;
  const design = path.join(change, 'design.md');
  const proposal = path.join(change, 'proposal.md');
  fs.writeFileSync(design, body(90));
  fs.writeFileSync(proposal, '# Requirements\n');
  const plan = resolveProcedureSddArtifacts({ cwd, changeId: 'chosen', outputs: ['design.md', 'proposal.md'] });
  const proof = { id: 'proof', files: inspectSddArtifacts(plan).files, tree: await candidateEvidence(cwd) };
  Object.assign(owner, { workflow: { intent: 'draft-sdd', documentAction: 'review' } });
  reader.sddParticipant = { owner: owner.id, stage: 'review', attempt: 'try' };
  store.db.sddCycles = { [owner.id]: { phase: 'review', childId: reader.id, attempt: 'try', plan, proof, observed: [], scope: { cwd } } };
  let flow = createSddCycle(f);
  const read = async (args, scoped = true) => flow.read(reader, { attempt: 'try', path: 'design.md', ...args }, scoped);
  const full = await read();
  const compact = await read(echo(full));
  t.diagnostic(JSON.stringify({ synthetic: true, sddResponses: [bytes(full), bytes(compact)] }));
  assert.equal(compact.unchanged, true);
  assert.equal(compact.content, undefined);
  assert.ok(bytes(full) > bytes(compact) * 20);
  assert.equal((await read(echo(full))).content, full.content, 'replay of the compacting request');
  assert.deepEqual(store.db.sddCycles[owner.id].observed, ['design.md']);
  await assert.rejects(flow.report(reader, { attempt: 'try', verdict: 'APPROVED', findings: [], summary: 'All read' }), { status: 409 });
  await assert.rejects(read({ ...echo(await read()), attempt: 'old-attempt' }), { status: 409 });
  await assert.rejects(async () => flow.read({ ...reader, id: 'replacement' }, { ...echo(await read()), attempt: 'try', path: 'design.md' }, true), { status: 409 });
  assert.equal((await read({ ...echo(await read()), path: 'proposal.md' })).content, '# Requirements\n');
  await checkReplies(t, { full, compact, read, reader, restart: () => { flow = createSddCycle(f); },
    mutateSibling: () => { fs.writeFileSync(proposal, '# Changed\n'); return () => fs.writeFileSync(proposal, '# Requirements\n'); },
    field: 'content' });
  const call = agentTool(t, f, 'sdd_read');
  const input = { attempt: 'try', path: 'design.md' };
  assert.equal((await call({ ...input, ...echo(await call(input)) })).unchanged, true);
  const beforeEdit = await read();
  fs.writeFileSync(design, 'changed design\n');
  await assert.rejects(read(echo(beforeEdit)), { status: 409 });
});

test('T5 installed verify reuses text only, and still needs independent evidence', async t => {
  const f = fixture(t);
  const { cwd, owner, reader, store } = f;
  const file = path.join(f.commands, 'opsx-verify.md');
  fs.writeFileSync(file, body(185));
  store.db.nativeWorkflows = { [owner.id]: {
    phase: 'implementing', revision: 1, sources: [], change: 'chosen', verifyRequired: true, verifyProcedure: 'opsx-verify',
    requirements: [{ id: 'test', text: 'Preserve the expected value' }], requirementKeys: { test: 'criterion' },
  } };
  const create = () => createNativeWorkflow({ ...f, taskFor: () => null, workspaces: () => [{ path: cwd, isGit: true }] });
  let flow = create();
  flow.acceptedTrees = async () => [{ cwd, ...await candidateEvidence(cwd) }];
  const { id } = await flow.beginVerify(owner);
  flow.bindVerifier(owner, id, reader.id);
  const request = { id, phase: 'completion', name: 'opsx-verify' };
  const read = async (args, scoped = true) => flow.verifierMethod(owner, { ...request, ...args }, reader, scoped);
  const full = await read();
  const compact = await read(echo(full));
  t.diagnostic(JSON.stringify({ synthetic: true, verifyResponses: [bytes(full), bytes(compact)] }));
  assert.equal(compact.unchanged, true);
  assert.equal(compact.text, undefined);
  assert.ok(bytes(full) > bytes(compact) * 20);
  assert.equal((await read(echo(full))).text, full.text, 'replay of the compacting request');
  await assert.rejects(flow.verify(owner, { id, outcome: 'passed', items: [{ id: 'test' }], findings: [] }, reader), { status: 409 });
  await assert.rejects(read({ ...echo(await read()), id: 'old-attempt' }), { status: 409 });
  await assert.rejects(read({ ...echo(await read()), name: 'opsx-validate' }), { status: 409 });
  const sibling = path.join(cwd, 'README.md');
  await checkReplies(t, { full, compact, read, reader, restart: () => { flow = create(); },
    mutateSibling: () => {
      const original = fs.readFileSync(sibling);
      fs.writeFileSync(sibling, 'Another implementation\n');
      return () => fs.writeFileSync(sibling, original);
    }, field: 'text' });
  reader.workflowVerifier = { id, owner: owner.id };
  const call = agentTool(t, f, 'workflow_skill');
  const input = { phase: request.phase, name: request.name };
  assert.equal((await call({ ...input, ...echo(await call(input)) })).unchanged, true);
  const beforeEdit = await read();
  fs.writeFileSync(file, 'changed procedure\n');
  await assert.rejects(read(echo(beforeEdit)), { status: 409 });
});

test('T5 research preserves the first automatic assignment and the manual resume context', async t => {
  for (const automatic of [true, false]) {
    const f = fixture(t);
    f.owner.workflow = { intent: 'draft-sdd', documentAction: 'create', independentResearch: automatic };
    const flow = createSddCycle(f);
    const request = 'Подготовь SDD.\n' + body(32);
    const intercepted = await flow.begin(f.owner, [{ from: 'user', text: request }]);
    assert.equal(Boolean(intercepted), automatic);
    if (!automatic) await flow.research(f.owner, { question: 'Где хранится исходное требование?' });
    const { attempt } = f.reader.sddParticipant;
    await flow.report(f.reader, { attempt, summary: 'Синтетическое исследование' });
    const continuation = f.notices.find(notice => notice.id === f.owner.id);
    assert.ok(continuation.text.includes(request));
    assert.ok(continuation.text.includes('Синтетическое исследование'));
    t.diagnostic(JSON.stringify({ synthetic: true, automatic, assignmentBytes: Buffer.byteLength(request),
      continuationBytes: Buffer.byteLength(continuation.text) }));
  }
});
