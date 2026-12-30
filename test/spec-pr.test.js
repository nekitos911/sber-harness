import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { resolveExternalSdd } from '../server/external-sdd.js';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { prepareTextWorkflow, specPrRequest } from '../server/workflow-intent.js';
import { documentPage, externalDelivery } from '../server/sdd-reader.js';
import { readBoundSource } from '../server/integrations/bound-source.js';
import { parseSpecPrUrl, resolveSpecPr } from '../server/integrations/spec-pr.js';
import { createMcpManager } from '../server/mcp-client.js';
import { gitIn, makeRepo, rmrf, tmpDir } from './helpers.js';

const host = 'https://code.example.invalid';
const url = host + '/TEAM/spec/pulls/42';
const overview = host + '/projects/TEAM/repos/spec/pull-requests/42/overview';

test('a literal specification link is an implementation source only with a direct request for edits', () => {
  for (const text of ['Реализуй по SDD ' + overview, overview + '\nВот новая спека, надо по ней поправить',
    'Поправь код по новой спецификации из PR ' + overview]) assert.equal(specPrRequest(text), overview);
  for (const text of [overview, 'Что поправить по SDD ' + overview + '?', 'Сравни SDD в PR ' + overview,
    'Добавь пример\n> Реализуй по SDD ' + overview, 'Реализуй по SDD\n~~~\n' + overview + '\n~~~',
    'Реализуй обработку. Пример: «SDD ' + overview + '»', 'Проверь SDD ' + overview + ', не исправляй']) {
    assert.equal(specPrRequest(text), null);
  }
  assert.throws(() => specPrRequest('Реализуй по SDD ' + overview + ' или ' + url.replace('42', '43')), { status: 409 });
});

test('only small documents go inline and paged text preserves UTF-16 boundaries', () => {
  const text = 'д'.repeat(11999) + '🍊' + 'x'.repeat(24000) + '🪶';
  const read = { externalSdd: { digest: 'abc', artifacts: [{ size: Buffer.byteLength(text) }] },
    artifacts: [{ path: 'spec.md', text }] };
  assert.equal(externalDelivery(read).artifactRead.sourceDigest, 'abc');
  assert.ok(!JSON.stringify(externalDelivery(read)).includes('🍊'));
  let actual = '', offset;
  do {
    const page = documentPage(text, offset);
    assert.equal(page.content, Buffer.from(page.content).toString());
    actual += page.content;
    offset = page.nextOffset;
  } while (offset);
  assert.equal(actual, text);
  for (const value of [-1, 12000, 0.1, text.length, '1']) assert.throws(() => documentPage(text, value), { status: 400 });
});
const pull = { index: 42, html_url: url, state: 'open', title: 'Update spec', body: 'Details',
  head: { name: 'proposed' }, base: { name: 'develop' } };

function fixture(t) {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const cwd = makeRepo(path.join(root, 'local-docs'));
  gitIn(cwd, 'remote', 'add', 'origin', 'git@code.example.invalid:TEAM/spec.git');
  const log = path.join(root, 'calls.jsonl');
  const hide = path.join(root, 'hide');
  fs.writeFileSync(path.join(root, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls: [pull] }));
  const config = { root: CODE_ROOT, dataDir: root, agents: { fixture: {} },
    integrations: { pr: { scopedRead: true, server: 'fixture', webUrlTemplate: host + '/{project}/{repository}' } },
    mcpServers: { fixture: { command: process.execPath, env: { MOCK_MCP_LOG: log },
      args: [path.join(CODE_ROOT, 'scripts/mock-mcp.js'), '--fixtures', root, '--server', 'sourcecontrol',
        '--git-dir', path.join(cwd, '.git'), '--hide-head-file', hide] } } };
  const mcp = createMcpManager(config);
  t.after(() => mcp.close());
  const actor = { kind: 'chat', agent: 'fixture', role: 'coordinator', atRoot: true, cwd: root };
  const projects = [{ name: 'local-docs', path: cwd, isGit: true, id: 'docs' }];
  return { actor, config, projects, mcp, cwd, hide, address: overview,
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

test('bound PR overview resolves to the same exact PR and retains the existing review header without a head SHA', async t => {
  const f = fixture(t);
  const task = { pr: { index: 42, url: overview } };
  const result = await readBoundSource({ ...f, task, address: overview });
  assert.equal(result.address, overview);
  assert.equal(result.body, '# PR #42: Update spec\n\nDetails');
  assert.deepEqual(result.metadata, { source: 'pr', state: 'open' });
  await assert.rejects(readBoundSource({ ...f, task, kind: 'pr', address: url }), { status: 400 });
  await assert.rejects(readBoundSource(f), { status: 403 });
  delete f.config.integrations.pr.webUrlTemplate;
  assert.equal((await readBoundSource({ ...f, task, address: overview })).status, 'unavailable');
  assert.deepEqual(f.calls(), [{ tool: 'git_get_pull_request', args: { project: 'TEAM', repository: 'spec', pullRequestIndex: 42 } }]);
});

test('PR routes retain project, repository, host and installation prefix and exclude non-PR addresses', () => {
  const cfg = { webUrlTemplate: host + '/sc/{project}/{repository}' };
  for (const route of ['/TEAM/spec/pulls/42', '/TEAM/spec/pull-requests/42/overview/',
    '/projects/TEAM/repos/spec/pull-requests/42/overview']) {
    assert.deepEqual(parseSpecPrUrl(host + '/sc' + route, cfg), { project: 'TEAM', repository: 'spec', index: 42 });
    assert.equal(parseSpecPrUrl(host + route, cfg), null);
  }
  for (const address of [url + '?x', url + '#x', url + '/diff', url + '/..', url.replace('TEAM', '..'),
    url.replace('TEAM', 'A%2fB'), url.replace('42', '0'), url + '0'.repeat(20), url.replace('https://', 'https://x@'),
    url.replace('https://', 'file://'), url.replace('TEAM', 'TEAM\\extra')]) assert.equal(parseSpecPrUrl(address), null);
});

for (const [atRoot, plain] of [[true, false], [false, false], [true, true], [false, true]]) test(
  'an unmerged PR supplies requirements across repositories, root=' + atRoot + ', plain documents=' + plain, async t => {
  const f = fixture(t);
  const repo = makeRepo(path.join(f.actor.cwd, 'implementation'));
  f.projects.push({ path: repo, isGit: true, name: 'implementation', id: 'app' });
  const baseCommit = gitIn(f.cwd, 'rev-parse', 'HEAD');
  gitIn(f.cwd, 'switch', '-qc', 'proposed');
  if (plain) {
    fs.mkdirSync(path.join(f.cwd, 'docs'));
    fs.writeFileSync(path.join(f.cwd, 'docs/Часовой пояс.md'), '\uFEFF## Requirements\n1. Preserve timezone\n');
    fs.writeFileSync(path.join(f.cwd, 'notes.txt'), 'UTC only\n');
    fs.writeFileSync(path.join(f.cwd, 'code.js'), 'unrelated implementation');
  } else {
    const folder = path.join(f.cwd, 'openspec', 'changes', 'dates');
    fs.mkdirSync(path.join(folder, 'specs', 'dates'), { recursive: true });
    for (const file of ['design.md', 'proposal.md', 'tasks.md', 'specs/dates/spec.md']) {
      fs.writeFileSync(path.join(folder, file), file === 'tasks.md' ? '- [ ] Preserve timezone\n' : 'Revision from PR');
    }
  }
  gitIn(f.cwd, 'add', ...(plain ? ['docs', 'notes.txt', 'code.js'] : ['openspec']));
  gitIn(f.cwd, 'commit', '-qm', 'Proposed update');
  const commit = gitIn(f.cwd, 'rev-parse', 'HEAD');
  gitIn(f.cwd, 'switch', '-q', 'develop');
  f.config.defaultAgent = 'fixture';
  Object.assign(f.config.agents.fixture, { launcher: 'gigacode', userHooks: false, userSettingsPath: path.join(repo, 'absent') });
  const request = overview + '\nВот новая спека, надо по ней поправить';
  const cwd = atRoot ? f.actor.cwd : repo;
  const { workflow } = prepareTextWorkflow({ config: f.config, opts: {}, text: request, cwd, workspaces: f.projects });
  assert.equal(workflow.intent, 'implement-sdd');
  const owner = { ...f.actor, cwd, id: 'owner', workflow, atRoot, ...(!atRoot && { workspaceId: 'app', role: 'solo' }) };
  const messages = [{ id: 'source', kind: 'user', from: 'user', text: request, queueId: 'original' }];
  const flow = createNativeWorkflow({ store: { db: {}, commitDb() {} }, config: f.config, mcp: f.mcp,
    workspaces: () => f.projects, sessions: { messages: () => messages, find: () => owner, update: (_, patch) => Object.assign(owner, patch) },
    taskFor: () => null, checkFor: () => null });
  await flow.beginTurn(owner, [{ id: 'original', from: 'user', text: request }]);
  const args = { workspaceIds: ['app'], sources: [], criteria: ['Preserve time'] };
  const wrong = await flow.prepare(owner, { ...args, change: 'unrelated' });
  assert.ok(wrong.needsChange);
  assert.match(wrong.reason, /не изменён/);
  const prepared = await flow.prepare(owner, args);
  assert.equal(prepared.externalSdd?.commit, commit, prepared.reason);
  assert.equal(prepared.externalSdd.pr.baseCommit, baseCommit);
  assert.equal(prepared.externalSdd.sourceMessageId, 'source');
  assert.ok(prepared.requirements.some(r => r.text === 'Preserve timezone'));
  assert.equal(flow.state(owner).verifyRequired, !plain);
  if (plain) {
    assert.deepEqual(prepared.externalSddArtifacts.map(item => item.path), ['docs/Часовой пояс.md', 'notes.txt']);
    assert.ok(!JSON.stringify(prepared).includes('unrelated implementation'));
    assert.equal(prepared.externalSddArtifacts[0].text.charCodeAt(0), 0xFEFF);
  }
  assert.equal((await flow.readExternalSdd(owner)).externalSdd.digest, prepared.externalSdd.digest);
  gitIn(f.cwd, 'branch', '-f', 'proposed', baseCommit);
  await assert.rejects(flow.readExternalSdd(owner), /изменился/);
  messages[0].from = 'agent';
  const calls = f.calls().length;
  await assert.rejects(flow.readExternalSdd(owner), /исходное поручение/);
  assert.equal(f.calls().length, calls);
  assert.ok(f.calls().every(r => r.tool === 'git_get_pull_request'));
  assert.equal(gitIn(f.cwd, 'rev-parse', 'HEAD'), baseCommit);
  assert.equal(gitIn(f.cwd, 'status', '--porcelain'), '');
});

test('folder and project chats read the unmerged head from the other checkout, then reject a moved or hidden head', async t => {
  const f = fixture(t);
  const base = gitIn(f.cwd, 'rev-parse', 'HEAD');
  gitIn(f.cwd, 'switch', '-qc', 'proposed');
  const folder = path.join(f.cwd, 'openspec', 'changes', 'change');
  fs.mkdirSync(path.join(folder, 'specs', 'demo'), { recursive: true });
  for (const file of ['proposal.md', 'design.md', 'tasks.md', 'specs/demo/spec.md']) fs.writeFileSync(path.join(folder, file), 'proposed only');
  gitIn(f.cwd, 'add', 'openspec');
  gitIn(f.cwd, 'commit', '-qm', 'spec');
  const commit = gitIn(f.cwd, 'rev-parse', 'HEAD');
  gitIn(f.cwd, 'switch', '-q', 'develop');
  fs.writeFileSync(path.join(f.cwd, 'README.md'), 'unsaved');
  const implementation = makeRepo(path.join(f.actor.cwd, 'implementation'));
  f.projects.push({ path: implementation, isGit: true, name: 'implementation', id: 'app' });
  const pin = await resolveSpecPr(f);
  assert.deepEqual(pin, { address: overview, project: 'TEAM', repository: 'spec', index: 42,
    workspaceId: 'docs', repositoryName: 'local-docs', commit, title: 'Update spec', state: 'open' });
  const actor = { ...f.actor, atRoot: false, role: 'solo', cwd: implementation, workspaceId: 'app' };
  assert.deepEqual(await resolveSpecPr({ ...f, actor, expected: pin }), pin);
  const result = await resolveExternalSdd({ repository: pin.repositoryName, change: 'change', commitPrefix: pin.commit }, f.projects, 'msg');
  assert.equal(result.externalSdd.source, 'git-object');
  assert.equal(result.externalSdd.workspaceId, pin.workspaceId);
  assert.equal(result.artifacts[0].text, 'proposed only');
  gitIn(f.cwd, 'branch', '-f', 'proposed', base);
  await assert.rejects(resolveSpecPr({ ...f, expected: pin }), /SHA.*изменился/);
  fs.writeFileSync(f.hide, '');
  await assert.rejects(resolveSpecPr(f), /полный SHA/);
  assert.equal(gitIn(f.cwd, 'rev-parse', 'HEAD'), base);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'README.md'), 'utf8'), 'unsaved');
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(f.calls(), Array(4).fill({ tool: 'git_get_pull_request', args: { project: 'TEAM', repository: 'spec', pullRequestIndex: 42 } }));
});

test('unapproved origin, actor, server, tool or ambiguous checkout never causes a request', async t => {
  const f = fixture(t);
  const pr = f.config.integrations.pr;
  for (const patch of [{ scopedRead: false }, { webUrlTemplate: '' }, { server: 'other' }, { getTool: 'custom_tool' },
    { tool: 'git_get_pull_request' }]) {
    const config = { ...f.config, integrations: { pr: { ...pr, ...patch } } };
    await assert.rejects(resolveSpecPr({ ...f, config }), { status: 403 });
  }
  await assert.rejects(resolveSpecPr({ ...f, actor: { ...f.actor, mcpDisabled: ['fixture'] } }), { status: 403 });
  await assert.rejects(resolveSpecPr({ ...f, address: url.replace('code.', 'untrusted.') }), { status: 403 });
  await assert.rejects(resolveSpecPr({ ...f, address: url.replace('spec', 'other') }), { status: 409 });
  await assert.rejects(resolveSpecPr({ ...f, projects: [...f.projects, { ...f.projects[0], id: 'other' }] }), { status: 409 });
  await assert.rejects(resolveSpecPr({ ...f, authorize() { throw new Error('revoked'); } }), /revoked/);
  gitIn(f.cwd, 'remote', 'set-url', 'origin', 'https://other.example.invalid/TEAM/spec.git');
  await assert.rejects(resolveSpecPr(f), { status: 409 });
  assert.deepEqual(f.calls(), []);
});

test('exact lookup rejects mismatched responses, short SHA, missing objects, non-commits and policy changes', async t => {
  const f = fixture(t);
  const sha = gitIn(f.cwd, 'rev-parse', 'HEAD');
  const tree = gitIn(f.cwd, 'rev-parse', 'HEAD^{tree}');
  const read = (patch, during) => resolveSpecPr({ ...f, mcp: { callReadTool: async () => {
    during?.();
    return { structuredContent: { ...pull, head: { sha }, ...patch } };
  } } });
  for (const patch of [{ index: 43 }, { html_url: url.replace('code.', 'untrusted.') }, { project: 'OTHER' }, { httpStatus: 403 },
    { head: { name: 'develop' } }, { head: { commit: { hash: sha.slice(0, 8) } } },
    { head: { sha, commit_id: tree } }, { head: { sha, repository: 'other' } },
    { head: { sha: 'a'.repeat(40) } }, { head: { sha: tree } }]) {
    await assert.rejects(read(patch), { status: 409 });
  }
  gitIn(f.cwd, 'remote', 'set-url', 'origin', host + '/scm/TEAM/spec.git');
  assert.equal((await read({ head: { commit: { hash: sha } } })).commit, sha);
  await assert.rejects(read({}, () => gitIn(f.cwd, 'remote', 'set-url', 'origin', host + '/OTHER/spec.git')), /origin/);
  gitIn(f.cwd, 'remote', 'set-url', 'origin', host + '/scm/TEAM/spec.git');
  await assert.rejects(read({}, () => { f.actor.mcpDisabled = ['fixture']; }), { status: 403 });
});
