import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { composerCommands, selectedSkillPrompt } from '../server/launchers.js';
import { selectedSkills } from '../server/sdd-workflows.js';

// Two entries from the ACP transport trace in https://youtrack.jetbrains.com/issue/LLM-25770, session id redacted.
test('раннее объявление команд ACP действует только в своём чате', async t => {
  const cwd = tmpDir();
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', transport: 'acp', approvalMode: 'default',
    command: [process.execPath, path.resolve('scripts/mock-acp-agent.js')], env: { MOCK_ACP_COMMANDS: '1' } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const open = async prompt => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, prompt })).body.id;
  const catalog = async id => (await h.api('GET', '/api/agents/fixture/workflow-tools?composer=1&sessionId=' + id)).body.commands;
  const active = await open('hello'), other = await open();
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.some(s => s.id === active && s.warm && s.status === 'idle'));
  const command = (await catalog(active)).find(row => row.name === 'memory show');
  assert.equal(command?.source, 'provider');
  assert.ok(command.description);
  assert.equal((await catalog(other)).some(row => row.name === 'memory show'), false);
});

function install(root, relative, text) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

test('каталог ввода ограничен текущим проектом и не запускает агент при просмотре', async t => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const other = makeRepo(path.join(temp, 'other'));
  const log = path.join(temp, 'argv.jsonl');
  install(repo, '.gigacode/commands/reports/export.md', '---\ndescription: Экспорт данных\n---\nREPORT_BODY {{args}}');
  install(repo, '.gigacode/commands/format.toml', 'prompt = "SECRET_BODY"');
  install(repo, '.agents/skills/pack/inspect.1/SKILL.md', '---\ndescription: Проверка таблиц\n---\nTABLE_PROCEDURE');
  install(repo, '.gigacode/skills/hidden/SKILL.md', '---\ndisabled: true\n---\nSECRET_HIDDEN');
  install(other, '.agents/skills/neighbor/SKILL.md', 'OTHER_PROCEDURE');
  const h = await startTestServer({ workspaces: { repos: [repo, other] }, agents: { mock: {
    env: { MOCK_AGENT_ARGV_FILE: log }, modelsDiscovery: null,
  } }, orchestration: { smartFeatures: { skills: false } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
  const catalog = args => h.api('GET', '/api/agents/mock/workflow-tools?composer=1&' + new URLSearchParams(args));
  const { body, status } = await catalog({ sessionId: chat.id });
  assert.equal(status, 200);
  assert.ok(body.commands.some(item => item.name === 'reports:export' && item.source === 'project'));
  assert.ok(body.commands.some(item => item.name === 'format'));
  assert.ok(body.skills.some(item => item.name === 'pack:inspect.1' && item.description === 'Проверка таблиц'));
  assert.doesNotMatch(JSON.stringify(body), /REPORT_BODY|SECRET_BODY|TABLE_PROCEDURE|SECRET_HIDDEN|neighbor|"file"|"path"/);
  assert.equal((await catalog({ cwd: other, sessionId: chat.id })).status, 400);
  const outside = path.join(temp, 'unregistered');
  fs.mkdirSync(outside);
  assert.equal((await catalog({ cwd: outside })).status, 400);
  assert.ok((await catalog({ cwd: other })).body.skills.some(item => item.name === 'neighbor'));
  assert.equal(fs.existsSync(log), false);
  const send = async (text, n) => {
    assert.equal((await h.api('POST', '/api/sessions/' + chat.id + '/messages', { text })).status, 200);
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.some(s => s.id === chat.id && s.status === 'idle' && s.turnCount === n));
    const messages = (await h.api('GET', '/api/sessions/' + chat.id + '/messages')).body;
    assert.equal(messages.filter(m => m.kind === 'user' && m.from === 'user').at(-1).text, text);
    const { argv } = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1));
    return argv[argv.indexOf('-p') + 1];
  };
  const prompt = await send('[Изображение №1] $pack:inspect.1 проверь $pack:inspect.1', 1);
  assert.equal(prompt.split('TABLE_PROCEDURE').length, 2);
  assert.match(await send('/reports:export usage', 2), /REPORT_BODY usage/);
  assert.doesNotMatch(await send('Поясни `$pack:inspect.1` и $hidden', 3), /TABLE_PROCEDURE|SECRET_HIDDEN/);
});

test('только явный выбор пользователя загружает навык, известная команда CLI не дублируется', t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const options = { cwd: root, agentCfg: { launcher: 'gigacode' }, projectDirs: [root], homeDir: path.join(root, 'missing') };
  const file = install(root, '.gigacode/skills/inspect/SKILL.md', 'CHECK_BODY');
  install(root, '.gigacode/skills/openspec-sync-specs/SKILL.md', 'SYNC_BODY');
  const session = { providerTools: { skill: true }, providerCommands: { names: ['/compact', 'compact', '../bad'] } };
  const cmds = composerCommands({ ...options, session });
  assert.equal(cmds.filter(c => c.name === 'compact').length, 1);
  assert.ok(!cmds.some(c => c.name === '../bad'));
  const pick = (text, from = 'user') => selectedSkills([{ text, from }], options);
  assert.deepEqual(pick('$inspect', 'another-agent'), []);
  assert.deepEqual(pick('> $inspect\n```\n$inspect\n```'), []);
  assert.deepEqual(pick('$env:PATH $unknown'), []);
  const native = selectedSkillPrompt(pick('$inspect'), session);
  assert.match(native, /"skill":"inspect"/);
  assert.doesNotMatch(native, /CHECK_BODY/);
  const sync = selectedSkillPrompt(pick('$openspec-sync-specs example'), session);
  assert.match(sync, /workflow_procedure/);
  assert.doesNotMatch(sync, /SYNC_BODY/);
  fs.writeFileSync(file, '---\ndisabled: true\n---\nDO_NOT_SEND');
  assert.deepEqual(pick('$inspect'), []);
});
