import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { locate } from '../server/runner.js';
import { initializeOpenSpecFixtureProject, installOpenSpecFixture } from './fixtures/synthetic-openspec.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t, { openSpec = true, procedure, validate = true, linkedIssue = false, orchestration } = {}) {
  const tmp = tmpDir();
  const repo = makeRepo(path.join(tmp, 'project'));
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const priorPath = process.env[pathKey];
  const cli = openSpec ? installOpenSpecFixture(path.join(tmp, 'cli'), { validate }) : null;
  if (cli) initializeOpenSpecFixtureProject(repo);
  process.env[pathKey] = cli?.env[pathKey] ?? [path.dirname(locate('git')), path.dirname(process.execPath)].join(path.delimiter);
  t.after(() => { process.env[pathKey] = priorPath; });
  const skillsDir = procedure && path.join(tmp, 'skills');
  const procedureFile = skillsDir && path.join(skillsDir, 'openspec-propose', 'SKILL.md');
  if (procedureFile) {
    fs.mkdirSync(path.dirname(procedureFile), { recursive: true });
    fs.writeFileSync(procedureFile, procedure);
  }
  const configOverrides = { workspaces: { root: tmp, repos: ['project'] }, defaultAgent: 'mock', history: { adopt: false },
    ...(orchestration ? { orchestration } : {}),
    integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null, ...(skillsDir ? { skillsDir } : {}) } } };
  const issueURL = 'https://tracker.example/swtr/units/all/unit/PROJ-14904';
  const sa = 'https://wiki.example/team/cache-specification';
  if (linkedIssue) {
    const raw = fs.readFileSync(new URL('./fixtures/onework.sbertrack_getIssue.json', import.meta.url), 'utf8');
    const issue = JSON.parse(raw);
    issue.content[0].text += '\n\n**Материалы СА** (`specification`, text)\n  ' + sa;
    for (const [file, body] of Object.entries({
      'onework.sbertrack_getIssue.PROJ-14904.json': issue,
      'onework.sbertrack_listLinks.json': { content: [{ type: 'text', text: '' }] },
      'docs.read_document.json': { address: sa, status: 'read', contentType: 'text/markdown', body: '## Критерии приёмки\n1. TTL кэша 30 секунд.' },
    })) fs.writeFileSync(path.join(tmp, file), JSON.stringify(body));
    configOverrides.integrations = {
      tasks: { enabled: true, server: 'onework', format: 'onework-markdown',
        urlTemplate: issueURL.replace('PROJ-14904', '{key}'), tools: { get: 'sbertrack_getIssue', links: 'sbertrack_listLinks' } },
      documentReaders: [{ enabled: true, server: 'docs', urlPrefix: 'https://wiki.example/team' }],
    };
    configOverrides.mcpServers = Object.fromEntries(['onework', 'docs'].map((name) => [name, {
      transport: 'stdio', command: process.execPath,
      args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', tmp, '--server', name],
    }]));
  }
  const h = await startTestServer(configOverrides);
  let srv = h.srv;
  async function restart() {
    await srv.close();
    srv = await startServer({ dataDir: h.dataDir, configFile: h.configFile, port: 0, configOverrides });
    h.api = async (method, p, body, headers = {}) => {
      const res = await fetch(srv.url + p, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json', ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() };
    };
  }
  t.after(async () => { if (srv !== h.srv) await srv.close(); await h.close(); rmrf(tmp); });
  const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const child = (owner, stage) => waitFor(async () => (await sessions()).find((s) =>
    s.parentId === owner.id && s.sddParticipant?.stage === stage), { what: `SDD ${stage}` });
  const start = async (prompt) => {
    const res = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  return { h, repo, sessions, tool, child, start, restart, cli, procedureFile, issueURL, sa };
}

test('analytical request starts independent read-only research and forbids document writes', async (t) => {
  const { h, repo, tool, child, start, sessions, restart } = await setup(t);
  const s = await start('Исследуй SDD по существующему коду. Нужно независимое исследование #hang 5000');
  const reader = await child(s, 'research');
  const save = { path: 'docs/analysis.md', content: '# Analysis' };
  assert.equal(reader.readOnly, true);
  assert.equal((await tool(reader.id, 'write_sdd_document', save)).status, 403);
  assert.equal((await tool(s.id, 'write_sdd_document', save)).status, 403);
  assert.equal((await tool(reader.id, 'worker_start', { spec: 'Escape' })).status, 403);
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
  await restart();
  assert.equal((await tool(reader.id, 'sdd_report', { attempt: reader.sddParticipant.attempt, summary: 'Late report' })).status, 409);
  assert.equal((await sessions()).filter((item) => item.parentId === s.id).length, 1);
  const resumed = await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'Продолжай', clientMessageId: 'sdd-resume-research' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const retry = await waitFor(async () => (await sessions()).find((item) => item.parentId === s.id && item.id !== reader.id));
  assert.notEqual(retry.sddParticipant.attempt, reader.sddParticipant.attempt);
  await h.api('POST', `/api/sessions/${s.id}/stop`, {});
  assert.equal(fs.existsSync(path.join(repo, save.path)), false);
});

const artifacts = new Map([
  ['proposal.md', '# Proposal\n\n## Capabilities\n- `cache`: predictable cache'],
  ['specs/cache/spec.md', '# Cache\n\n## ADDED Requirements\n\n### Requirement: Cache TTL\nThe service SHALL retain its TTL.'],
  ['design.md', '# Design\nCache remains colocated with the service.'],
  ['tasks.md', '# Tasks\n\n- [ ] 1. Keep TTL.'],
]);

test('OneWork link prepares and reviews an SDD without starting implementation', async (t) => {
  const { h, repo, sessions, tool, child, issueURL, sa } = await setup(t, { linkedIssue: true });
  const response = await h.api('POST', '/api/handoff', {
    agent: 'mock', input: `Сгенерируй SDD по задаче ${issueURL} для change cache. #hang 6000`,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const owner = response.body.session;
  assert.equal(owner.workflow.documentAction, 'create');
  assert.equal(owner.workflow.taskSnapshot.key, 'PROJ-14904');
  await waitFor(async () => (await sessions()).some((item) => item.id === owner.id &&
    item.turnCount && item.status === 'idle' && !item.turnClosing));
  const document = await tool(owner.id, 'workflow_read_source', { kind: 'document', address: sa });
  assert.equal(document.body.status, 'read', JSON.stringify(document.body));
  assert.match(JSON.stringify(document.body), /TTL кэша 30 секунд/);
  const scope = await tool(owner.id, 'sdd_scope', {});
  assert.equal(scope.status, 200, JSON.stringify(scope.body));
  const prefix = 'openspec/changes/cache/';
  for (const [file, text] of artifacts) {
    const content = file.endsWith('/spec.md') ? text + ' The TTL SHALL be 30 seconds.' : text;
    const saved = await tool(owner.id, 'write_sdd_document', { path: prefix + file, content });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(fs.readFileSync(path.join(repo, prefix + file), 'utf8').trim(), content.trim());
  }
  assert.equal((await tool(owner.id, 'sdd_finish', {})).status, 200);
  const reviewer = await child(owner, 'review');
  const attempt = reviewer.sddParticipant.attempt;
  for (const file of artifacts.keys()) assert.equal((await tool(reviewer.id, 'sdd_read', { attempt, path: file })).status, 200);
  const review = await tool(reviewer.id, 'sdd_report', { attempt, summary: 'TTL matches the source', verdict: 'APPROVED', findings: [] });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal((await sessions()).filter((item) => item.sddImplementationOwner === owner.id).length, 0);
});

test('OpenSpec CLI creates the change and reports readiness before review, repair and dual handoff', async (t) => {
  const { h, repo, sessions, tool, start, cli } = await setup(t);
  const s = await start('Сгенерируй SDD для change cache с обязательной валидацией OpenSpec, затем реализуй его. #hang 5000');
  assert.equal(s.workflow.thenImplement, true);
  const [scope, repeated] = await Promise.all([tool(s.id, 'sdd_scope', {}), tool(s.id, 'sdd_scope', {})]);
  assert.equal(scope.status, 200, JSON.stringify(scope.body));
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  const calls = fs.readFileSync(cli.calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.filter(([cmd]) => cmd === 'new').map((args) => args.slice(0, 3)), [['new', 'change', 'cache']]);
  assert.ok(calls.some(([cmd]) => cmd === 'status'));
  assert.ok(calls.some(([cmd, id]) => cmd === 'instructions' && id === 'proposal'));
  assert.ok(fs.existsSync(path.join(repo, 'openspec', 'changes', 'cache', '.openspec.yaml')));
  const prefix = 'openspec/changes/cache/';
  const write = (file, content, previous) => tool(s.id, 'write_sdd_document', { path: prefix + file, content, previous });
  assert.equal((await write('tasks.md', '# Premature')).status, 409);
  assert.equal((await tool(s.id, 'sdd_finish', {})).status, 409);
  for (const [file, text] of artifacts) {
    const saved = await write(file, text);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }
  assert.equal((await write('tasks.md', artifacts.get('tasks.md'))).body.duplicate, true);
  assert.equal((await write('../unrelated/proposal.md', '# Escape')).status, 403);
  assert.equal((await sessions()).filter((child) => child.parentId === s.id).length, 0);
  const first = await tool(s.id, 'sdd_finish', {});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((await tool(s.id, 'sdd_finish', {})).body.duplicate, true);
  const reviewer = await waitFor(async () => (await sessions()).find((child) => child.sddParticipant?.attempt === first.body.attempt));
  const attempt = reviewer.sddParticipant.attempt;
  const report = (child, data) => tool(child.id, 'sdd_report', { attempt: child.sddParticipant.attempt, summary: 'Разобраны требования, решения и задачи', ...data });
  assert.equal((await tool(reviewer.id, 'write_sdd_document', { path: prefix + 'design.md', content: '# Escape' })).status, 403);
  assert.equal((await report(reviewer, { verdict: 'APPROVED', findings: [] })).status, 409);
  for (const file of artifacts.keys()) {
    const read = await tool(reviewer.id, 'sdd_read', { attempt, path: file });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.content, artifacts.get(file));
  }
  assert.equal((await report(reviewer, { verdict: 'CHANGES_REQUESTED', findings: [{ path: 'design.md', message: 'Укажи поведение при истечении TTL' }] })).status, 200);
  assert.equal((await sessions()).filter((child) => child.sddImplementationOwner === s.id).length, 0);
  assert.equal((await write('tasks.md', '# Forbidden', artifacts.get('tasks.md'))).status, 403);
  assert.equal((await tool(s.id, 'sdd_finish', {})).status, 409);
  const revised = '# Design\nUpon expiry the next read fetches the value again.';
  assert.equal((await write('design.md', revised, artifacts.get('design.md'))).status, 200);
  const second = await tool(s.id, 'sdd_finish', {});
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const next = await waitFor(async () => (await sessions()).find((child) => child.sddParticipant?.attempt === second.body.attempt));
  assert.notEqual(next.id, reviewer.id);
  for (const file of artifacts.keys()) {
    const read = await tool(next.id, 'sdd_read', { attempt: second.body.attempt, path: file });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    if (file === 'design.md') assert.equal(read.body.content, revised);
  }
  const accepted = await report(next, { verdict: 'APPROVED', findings: [] });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(fs.readFileSync(cli.calls, 'utf8').trim().split('\n').map(JSON.parse).filter(([cmd]) => cmd === 'validate').length, 2);
  assert.equal((await report(next, { verdict: 'APPROVED', findings: [] })).body.duplicate, true);
  const impl = (await sessions()).filter((child) => child.sddImplementationOwner === s.id);
  assert.equal(impl.length, 1);
  assert.equal(impl[0].cwd, repo);
  const transcript = await waitFor(async () => {
    const msgs = (await h.api('GET', `/api/sessions/${impl[0].id}/messages`)).body;
    return msgs.find((m) => m.kind === 'user' && m.runInfo);
  }, { what: 'implementation provider turn' });
  assert.match(transcript.text, /Проверенный комплект/);
});

test('complete CLI status cannot substitute for explicit validation when validate rejects the change', async (t) => {
  const { start, tool, sessions, cli } = await setup(t, { validate: false });
  const s = await start('Сгенерируй SDD для change cache с обязательной валидацией OpenSpec, затем реализуй его.');
  assert.equal(s.workflow.openSpecValidationRequired, true);
  assert.equal(s.workflow.thenImplement, true);
  assert.equal((await tool(s.id, 'sdd_scope', {})).status, 200);
  for (const [file, text] of artifacts) {
    const result = await tool(s.id, 'write_sdd_document', { path: 'openspec/changes/cache/' + file, content: text });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  const progress = await tool(s.id, 'sdd_scope', {});
  assert.equal(progress.body.progress.complete, true);
  const finish = await tool(s.id, 'sdd_finish', {});
  assert.equal(finish.status, 409, JSON.stringify(finish.body));
  assert.match(finish.body.error, /OpenSpec отклонил изменение cache/);
  const calls = fs.readFileSync(cli.calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls.some((args) => JSON.stringify(args) === JSON.stringify(['validate', 'cache', '--type', 'change', '--strict', '--json'])));
  const current = await sessions();
  assert.equal(current.find((item) => item.id === s.id).nativeWorkflow.phase, 'blocked');
  assert.ok(!current.some((item) => item.sddImplementationOwner === s.id || item.parentId === s.id));
});

async function repeatOpenSpecCycle(t, { validate = true, after = 'then implement it' } = {}) {
  const { h, repo, start, tool, sessions, cli } = await setup(t, { validate });
  const s = await start('Create OpenSpec change retention. #hang 5000');
  const current = async () => (await sessions()).find((item) => item.id === s.id);
  const implementations = async () => (await sessions()).filter((item) => item.sddImplementationOwner === s.id);
  const finish = () => tool(s.id, 'sdd_finish', {});
  const approve = async (result) => {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.phase, 'review');
    const { attempt } = result.body;
    const reviewer = await waitFor(async () => (await sessions()).find((item) => item.sddParticipant?.attempt === attempt));
    for (const file of artifacts.keys()) {
      assert.equal((await tool(reviewer.id, 'sdd_read', { attempt, path: file })).status, 200);
    }
    const report = () => tool(reviewer.id, 'sdd_report', {
      attempt, summary: 'Documents verified. Proceed with implementation.', verdict: 'APPROVED', findings: [],
    });
    const approved = await report();
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    return report;
  };

  assert.equal((await tool(s.id, 'sdd_scope', {})).status, 200);
  const prefix = 'openspec/changes/retention/';
  for (const [file, content] of artifacts) {
    const saved = await tool(s.id, 'write_sdd_document', { path: prefix + file, content });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  }
  await approve(await finish());
  assert.equal((await current()).nativeWorkflow.phase, 'done');
  assert.equal((await implementations()).length, 0);
  await waitFor(async () => {
    const owner = await current();
    return owner.status === 'idle' && !owner.turnClosing;
  });

  // The new request refers to the current change without repeating its ID.
  const sent = await h.api('POST', '/api/sessions/' + s.id + '/messages', {
    text: 'Revise the existing OpenSpec, require openspec validate, ' + after + '. #hang 5000',
    clientMessageId: 'sdd-update-retention',
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const owner = await waitFor(async () => {
    const session = await current();
    return session.workflow.documentAction === 'update' && session;
  });
  assert.equal(owner.workflow.change, 'retention');
  assert.equal(owner.workflow.changeDirectory, repo);
  const saved = await tool(s.id, 'write_sdd_document', {
    path: prefix + 'design.md', previous: artifacts.get('design.md'), content: '# Design\nRetain entries until expiry.',
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const validations = () => fs.readFileSync(cli.calls, 'utf8').trim().split('\n').map(JSON.parse).filter(([cmd]) => cmd === 'validate');
  return { h, s, current, implementations, approve, finish, validations };
}

test('repeated OpenSpec cycle blocks handoff when required validation fails', async (t) => {
  const { current, implementations, finish, validations } = await repeatOpenSpecCycle(t, { validate: false });
  const result = await finish();
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.deepEqual(validations(), [['validate', 'retention', '--type', 'change', '--strict', '--json']]);
  assert.equal((await current()).nativeWorkflow.phase, 'blocked');
  assert.equal((await implementations()).length, 0);
});

test('repeated OpenSpec cycle validates and hands off exactly once after review', async (t) => {
  const { current, implementations, approve, finish, validations } = await repeatOpenSpecCycle(t);
  const result = await finish();
  assert.equal(validations().length, 1);
  assert.equal((await implementations()).length, 0);
  const report = await approve(result);
  assert.equal((await report()).body.duplicate, true);
  assert.equal((await implementations()).length, 1);
  assert.equal((await current()).nativeWorkflow.phase, 'done');
});

test('repeated OpenSpec cycle waits for explicit implementation approval', async (t) => {
  const { h, s, current, implementations, approve, finish, validations } = await repeatOpenSpecCycle(t, {
    after: 'after my approval, implement it',
  });
  await approve(await finish());
  assert.equal((await current()).nativeWorkflow.phase, 'verified');
  assert.equal((await implementations()).length, 0);
  assert.equal(validations().length, 1);
  const messages = (await h.api('GET', '/api/sessions/' + s.id + '/messages')).body;
  const question = messages.find((m) => m.kind === 'question' && m.question.text.includes('Разрешить реализацию'));
  assert.ok(question);
  const decision = { questionId: question.id, expectedTurn: question.turn, answer: 'Разрешаю реализацию по проверенному SDD' };
  const answer = () => h.api('POST', '/api/sessions/' + s.id + '/answer', decision);
  assert.equal((await answer()).status, 200);
  await waitFor(async () => (await current()).nativeWorkflow.phase === 'done');
  assert.equal((await answer()).status, 200);
  assert.equal((await implementations()).length, 1);
});

test('unavailable OpenSpec offers an explicit switch to Markdown in the same chat', async (t) => {
  const { h, repo, tool, start, sessions } = await setup(t, { openSpec: false });
  const draft = await start('Сгенерируй SDD для change cache, затем реализуй его.');
  const scope = await tool(draft.id, 'sdd_scope', {});
  assert.equal(scope.status, 409, JSON.stringify(scope.body));
  assert.match(scope.body.error, /OpenSpec CLI не найден/);
  assert.equal(scope.body.alternative.kind, 'markdown');
  assert.equal((await sessions()).find((s) => s.id === draft.id).nativeWorkflow.phase, 'blocked');
  assert.equal(fs.existsSync(path.join(repo, 'openspec')), false);
  assert.equal((await tool(draft.id, 'write_sdd_document', { path: 'docs/sdd.md', content: '# Unauthorized' })).status, 409);
  assert.ok(!(await sessions()).some((s) => s.sddImplementationOwner === draft.id));

  const sent = await h.api('POST', `/api/sessions/${draft.id}/messages`, { text: scope.body.alternative.prompt, clientMessageId: 'sdd-use-markdown' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const markdown = await waitFor(async () => (await sessions()).find((item) => item.id === draft.id && item.workflow?.documentFormat === 'markdown'));
  assert.equal(markdown.workflow.thenImplement, undefined);
  assert.equal((await tool(draft.id, 'sdd_scope', {})).status, 200);
  assert.equal((await tool(draft.id, 'write_sdd_document', { path: 'docs/sdd.md', content: '# Authorized Markdown' })).status, 200);
  assert.equal((await tool(draft.id, 'sdd_finish', {})).body.phase, 'done');
  assert.equal(fs.readFileSync(path.join(repo, 'docs', 'sdd.md'), 'utf8'), '# Authorized Markdown');
  assert.equal(fs.existsSync(path.join(repo, 'openspec')), false);
});

test('plan mode cannot create a change through an installed OpenSpec executable', async (t) => {
  const { h, repo, tool, cli } = await setup(t);
  const res = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, approvalMode: 'plan',
    prompt: 'Сгенерируй SDD для change cache, затем реализуй его.' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await tool(res.body.id, 'sdd_scope', {})).status, 403);
  assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', 'cache')), false);
  assert.equal(fs.existsSync(cli.calls), false);
});

const declaredOutputs = ['requirements.md', 'evidence.md'];

test('an installed self-contained OPSX procedure can supply exact outputs without CLI validation', async (t) => {
  const procedure = 'Write requirements and evidence from local sources. In examples, use this syntax:\n\n```sh\necho example\n```\n';
  const { h, repo, start, tool, child, sessions, procedureFile } = await setup(t, { openSpec: false, procedure });
  const s = await start('Подготовь SDD для change cache. #hang 5000');
  await waitFor(async () => (await h.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.command?.text === procedure && m.runInfo));
  const scope = await tool(s.id, 'sdd_scope', { outputs: declaredOutputs });
  assert.equal(scope.status, 200, JSON.stringify(scope.body));
  assert.equal(scope.body.source, 'opsx-procedure');
  assert.equal(fs.existsSync(path.join(repo, 'openspec')), false);
  const save = (file) => tool(s.id, 'write_sdd_document', { path: `openspec/changes/cache/${file}`, content: '# ' + file });
  assert.equal((await save('proposal.md')).status, 403);
  assert.equal((await save('requirements.md')).status, 200);
  assert.equal((await tool(s.id, 'sdd_finish', { outputs: ['requirements.md'] })).status, 409);
  const saved = await save('evidence.md');
  assert.equal(saved.status, 200);
  assert.equal(saved.body.progress.outputsComplete, true);
  assert.equal(saved.body.progress.complete, false);
  assert.equal((await tool(s.id, 'sdd_finish', { outputs: ['proposal.md'] })).status, 409);
  const finish = await tool(s.id, 'sdd_finish', { outputs: declaredOutputs });
  assert.equal(finish.body.method, 'opsx-procedure');
  assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', 'cache', '.openspec.yaml')), false);
  const reviewer = await child(s, 'review');
  const attempt = reviewer.sddParticipant.attempt;
  for (const file of ['requirements.md', 'evidence.md']) {
    const read = await tool(reviewer.id, 'sdd_read', { attempt, path: file });
    assert.equal(read.body.content, '# ' + file);
  }
  const report = { attempt, summary: 'Checked files against the declared output list', verdict: 'APPROVED', findings: [] };
  fs.writeFileSync(procedureFile, 'Different methodology\n');
  assert.equal((await tool(reviewer.id, 'sdd_report', report)).status, 409);
  fs.writeFileSync(procedureFile, procedure);
  const review = await tool(reviewer.id, 'sdd_report', report);
  assert.equal(review.status, 200, JSON.stringify(review.body));
  const owner = (await sessions()).find((item) => item.id === s.id);
  assert.equal(owner.nativeWorkflow.documentationMethod, 'opsx-procedure');
  assert.equal(owner.nativeWorkflow.phase, 'done');

  const required = await start('Сгенерируй SDD для change verified-cache с обязательной валидацией OpenSpec, затем реализуй его. #hang 5000');
  await waitFor(async () => (await h.api('GET', `/api/sessions/${required.id}/messages`)).body.find((m) => m.command?.text === procedure && m.runInfo));
  assert.equal((await tool(required.id, 'sdd_scope', { outputs: declaredOutputs })).status, 200);
  for (const file of declaredOutputs) {
    assert.equal((await tool(required.id, 'write_sdd_document', { path: `openspec/changes/verified-cache/${file}`, content: '# ' + file })).status, 200);
  }
  assert.equal((await tool(required.id, 'sdd_finish', { outputs: declaredOutputs })).body.phase, 'review');
  const gatedReviewer = await child(required, 'review');
  for (const file of declaredOutputs) {
    assert.equal((await tool(gatedReviewer.id, 'sdd_read', { attempt: gatedReviewer.sddParticipant.attempt, path: file })).status, 200);
  }
  assert.equal((await tool(gatedReviewer.id, 'sdd_report', { ...report, attempt: gatedReviewer.sddParticipant.attempt })).status, 200);
  const gated = await sessions();
  assert.equal(gated.find((item) => item.id === required.id).nativeWorkflow.phase, 'blocked');
  assert.ok(!gated.some((item) => item.sddImplementationOwner === required.id));
});

test('an installed procedure requiring the missing CLI does not authorize its declared paths', async (t) => {
  const procedure = 'Run openspec status before creating documents.\n';
  const { h, repo, start, tool } = await setup(t, { openSpec: false, procedure });
  const s = await start('Подготовь SDD для change cache.');
  await waitFor(async () => (await h.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.command?.text === procedure && m.runInfo));
  const scope = await tool(s.id, 'sdd_scope', { outputs: declaredOutputs, requiresOpenSpecCli: true });
  assert.equal(scope.status, 409, JSON.stringify(scope.body));
  assert.match(scope.body.error, /OpenSpec CLI не найден/);
  assert.equal(scope.body.alternative.kind, 'markdown');
  assert.equal(fs.existsSync(path.join(repo, 'openspec')), false);
});

test('handoff manual approval survives restart and refuses a changed tree', async (t) => {
  const { h, repo, sessions, tool, child, restart } = await setup(t);
  const res = await h.api('POST', '/api/handoff', { agent: 'mock', input: 'Подготовь SDD в docs/cache.md, после моего согласования реализуй его. #hang 3000' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body.session;
  assert.equal(s.workflow.implementationApprovalRequired, true);
  assert.equal((await tool(s.id, 'sdd_scope', {})).status, 200);
  const save = { path: 'docs/cache.md', content: '# Cache\nMaintain TTL.' };
  const ask = await tool(s.id, 'ask', { question: 'В коде задан TTL. Сохраняем его в требованиях?' });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  assert.equal((await tool(s.id, 'write_sdd_document', save)).status, 409);
  const messages = () => h.api('GET', `/api/sessions/${s.id}/messages`).then((out) => out.body);
  const clarification = (await messages()).find((m) => m.id === ask.body.questionId);
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/answer`, {
    questionId: clarification.id, expectedTurn: clarification.turn, answer: 'Да, сохранить текущий TTL',
  })).status, 200);
  await waitFor(async () => (await messages()).find((m) => m.kind === 'user' && m.answerTo === clarification.id));
  assert.equal((await tool(s.id, 'write_sdd_document', save)).status, 200);
  assert.equal((await tool(s.id, 'sdd_finish', {})).status, 200);
  const reviewer = await child(s, 'review');
  const attempt = reviewer.sddParticipant.attempt;
  assert.equal((await tool(reviewer.id, 'sdd_read', { attempt, path: 'docs/cache.md' })).status, 200);
  const report = await tool(reviewer.id, 'sdd_report', { attempt, summary: 'TTL checked', verdict: 'APPROVED', findings: [] });
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.equal((await sessions()).filter((item) => item.sddImplementationOwner === s.id).length, 0);
  const question = (await messages()).find((m) => m.kind === 'question' && m.question.text.includes('Разрешить реализацию'));
  assert.ok(question);
  await restart();
  fs.writeFileSync(path.join(repo, 'README.md'), 'Different code context');
  const decision = { questionId: question.id, expectedTurn: question.turn, answer: 'Разрешаю реализацию по проверенному SDD' };
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/answer`, decision)).status, 200);
  await waitFor(async () => (await messages()).find((m) => m.text?.includes('Снимок SDD или полномочия изменились')));
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/answer`, decision)).status, 200);
  assert.equal((await sessions()).filter((item) => item.sddImplementationOwner === s.id).length, 0);
});

test('SDD reviewer waits behind the sole ephemeral executor', async (t) => {
  const { h, repo, sessions, tool, child, start } = await setup(t, {
    openSpec: false, orchestration: { maxActiveWorkers: 1, maxWorkersPerTask: 1, maxSubagentDepth: 1 },
  });
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.writeFileSync(path.join(repo, 'docs', 'cache.md'), '# Cache\nMaintain TTL.');
  const owner = await start('Проведи ревью SDD docs/cache.md.');
  await waitFor(async () => (await sessions()).some(s => s.id === owner.id && s.turnCount === 1 && s.status === 'idle'));
  const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
  const busy = await tool(parent.id, 'worker_run', { spec: '#hang 15000', background: true });
  assert.equal(busy.status, 200, JSON.stringify(busy.body));
  await waitFor(async () => (await sessions()).find(s => s.id === busy.body.sessionId)?.pid);
  assert.equal((await tool(owner.id, 'sdd_scope', {})).status, 200);
  const finish = await tool(owner.id, 'sdd_finish', {});
  assert.equal(finish.body.phase, 'review', JSON.stringify(finish.body));
  const reviewer = await child(owner, 'review');
  assert.equal(reviewer.turnCount, 0);
  assert.equal(reviewer.pid, null);
  await h.api('POST', '/api/sessions/' + busy.body.sessionId + '/stop');
  await waitFor(async () => (await sessions()).some(s => s.id === reviewer.id && s.turnCount === 1));
  assert.equal((await sessions()).filter(s => s.parentId === owner.id && s.sddParticipant?.stage === 'review').length, 1);
});

test('review-only first message reviews an existing file without authoring or spawning implementation', async (t) => {
  const { h, repo, sessions, tool, child } = await setup(t);
  const created = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
  fs.mkdirSync(path.join(repo, 'docs'));
  const file = 'docs/cache.md';
  fs.writeFileSync(path.join(repo, file), '# Existing specification');
  const url = `/api/sessions/${created.id}/messages`;
  const body = { text: 'Проведи ревью SDD docs/cache.md. #hang 3000', clientMessageId: 'sdd-review-only-first' };
  const sent = await h.api('POST', url, body);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal((await h.api('POST', url, body)).body.receipt.id, sent.body.receipt.id);
  assert.equal((await tool(created.id, 'sdd_scope', {})).status, 200);
  assert.equal((await tool(created.id, 'write_sdd_document', { path: file, content: '# Forbidden' })).status, 403);
  assert.equal((await tool(created.id, 'sdd_finish', {})).status, 200);
  const reviewer = await child(created, 'review');
  const attempt = reviewer.sddParticipant.attempt;
  assert.equal((await tool(reviewer.id, 'sdd_read', { attempt, path: file })).status, 200);
  const review = await tool(reviewer.id, 'sdd_report', { attempt, summary: 'Нет политики TTL', verdict: 'CHANGES_REQUESTED',
    findings: [{ path: file, message: 'Укажи поведение при истечении TTL' }] });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), '# Existing specification');
  assert.equal((await sessions()).filter((item) => item.sddImplementationOwner === created.id).length, 0);
});
