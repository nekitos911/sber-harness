import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorkerProfiles, parseProfile } from '../server/orchestration-profiles.js';
import { installedProfiles } from '../server/extension-catalog.js';
import { executionPolicy } from '../server/orchestration-policy.js';
import { profileGrade } from '../server/models.js';
import { rmrf, startTestServer, tmpDir } from './helpers.js';

const owner = { agent: 'mock', approvalMode: 'auto' };
const header = fields => `---\n${fields}\n---\nRole prompt`;

test('a comment after plan cannot grant a profile the full access of its parent', () => {
  const { meta } = parseProfile(header('approvalMode: plan # read only'));
  const policy = executionPolicy({ agents: { mock: {} } }, {
    caller: owner, agent: owner.agent, requested: meta.approvalMode, profile: true, preset: true,
  });
  assert.deepEqual(policy, { mode: 'default', readOnly: true });
});

test('a commented tools list stays a list for role grading', () => {
  const { meta } = parseProfile(header('name: explorer\ntools: [read_file, "grep_search"] # safe'));
  assert.equal(profileGrade(meta), 'explore');
  assert.deepEqual(meta.tools, ['read_file', 'grep_search']);
});

test('profile metadata preserves quoted values, block lists, extra fields and the prompt', () => {
  const text = ['\uFEFF---  ', 'approvalMode: "plan" # mode', 'model: "007"', 'description: >-',
    '  Read a file', '  and report', 'tools:', "- 'read,first' # tool", '- "text # 2"',
    'extension:', '  flags: [true, off]', '--- ', 'Role', '---', 'More'].join('\r\n');
  assert.deepEqual(parseProfile(text), {
    meta: { approvalMode: 'plan', model: '007', description: 'Read a file and report',
      tools: ['read,first', 'text # 2'], extension: { flags: ['true', 'off'] } },
    body: 'Role\r\n---\r\nMore',
  });
  assert.deepEqual(parseProfile('Plain\n---\nrole'), { meta: {}, body: 'Plain\n---\nrole' });
  assert.deepEqual(parseProfile('---\n---\nRole'), { meta: {}, body: 'Role' });
  assert.deepEqual(parseProfile('---\ntools:\n---').meta.tools, []);
});

test('malformed or ambiguous profile headers fail without echoing their contents', () => {
  for (const fields of [
    'approvalMode: plan\napprovalMode: auto', 'approvalMode: plan\n"approvalMode": auto',
    'approvalMode: typo', 'approvalMode: ', 'approvalMode: [plan]', 'approval_mode: plan',
    'approvalMode: "plan', 'tools: read_file', 'tools: ""', 'tools: [read_file, {}]', 'model: [a]',
    'mode: &mode plan\napprovalMode: *mode', '<<: {approvalMode: plan}', 'mode: !custom foo',
    '- approvalMode: plan', 'description: [private-example',
  ]) {
    assert.throws(() => parseProfile(header(fields)), error =>
      error.status === 409 && !error.message.includes('private-example'), fields);
  }
  assert.throws(() => parseProfile('---\napprovalMode: plan\n---bad'), /---/);
  assert.throws(() => parseProfile('---bad\napprovalMode: plan\n---'), /---/);
  assert.throws(() => parseProfile(header('field: ' + '['.repeat(80) + ']'.repeat(80))), /вложенные/);
  assert.throws(() => parseProfile(header('description: ' + 'ы'.repeat(33000))), /64 КиБ/);
});

test('bad profiles block only their own plan node and are never suggested as alternatives', t => {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const agentCfg = { launcher: 'mock', agentsDir: cwd, commandsDir: cwd, userSettingsPath: path.join(cwd, 'settings.json') };
  const put = (name, text) => fs.writeFileSync(path.join(cwd, name + '.md'), text);
  put('reader', header('description: ' + 'x'.repeat(5000) + '\napprovalMode: plan # role\ntools: [read_file] # tools'));
  put('broken', header('approvalMode: typo'));
  put('writer', 'Plain prompt');
  const { planProfileIssue } = createWorkerProfiles({
    config: { agents: { mock: agentCfg } }, findWs: () => ({ id: 'one', path: cwd, isGit: true }),
  });
  const issue = profile => planProfileIssue(owner, { workspaceId: 'one', access: 'write', profile });
  assert.match(issue('broken').reason, /broken.*approvalMode/);
  assert.deepEqual(issue('broken').alternatives, ['writer']);
  assert.match(issue('reader').reason, /только для чтения/);
  assert.equal(issue('writer'), null);
  const reader = installedProfiles({ agentCfg, cwd, projectDirs: [cwd] }).find(p => p.name === 'reader');
  assert.equal(reader.approvalMode, 'plan');
  assert.deepEqual(reader.tools, ['read_file']);
});

test('worker_run refuses a broken profile before creating a session and enforces a commented plan', async t => {
  const cwd = tmpDir();
  const h = await startTestServer({ agents: { mock: { agentsDir: cwd } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const caller = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, approvalMode: 'auto' });
  const run = () => h.api('POST', '/api/agent/worker_run',
    { profile: 'review', approvalMode: 'auto', spec: '#done ok', background: true }, { 'x-harness-session': caller.body.id });
  const children = async () => (await h.api('GET', '/api/state')).body.sessions.filter(s => s.parentId === caller.body.id);
  const profile = path.join(cwd, 'review.md');
  fs.writeFileSync(profile, header('approvalMode: plan\napprovalMode: auto'));
  const failure = await run();
  assert.equal(failure.status, 409, JSON.stringify(failure.body));
  assert.match(failure.body.error, /review.*повторяющиеся/);
  assert.deepEqual(await children(), []);
  fs.writeFileSync(profile, header('approvalMode: plan # read only\ntools: [read_file] # list'));
  const success = await run();
  assert.equal(success.status, 200, JSON.stringify(success.body));
  const [child] = await children();
  assert.equal(child.readOnly, true);
  assert.equal(child.approvalMode, 'default');
});
