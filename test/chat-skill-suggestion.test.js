import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { SKILLS } from '../server/agent-instructions.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const suggestions = [
  ['m-one', 'Use after an unexpected outcome.'],
  ['m-two', 'Check the structure of the application.'],
];
function install(root, name, description, flags = '') {
  const dir = path.join(root, 'synthetic-suite', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description +
    '\n' + flags + '---\nPRIVATE-METHOD-BODY');
}

test('the agent can browse allowed skills in pages without naming a tool, a stack or a package', async t => {
  const cwd = tmpDir();
  t.mock.method(os, 'homedir', () => cwd);
  const skillsDir = path.join(cwd, 'skills');
  for (let i = 0; i < 16; ++i) install(skillsDir, 'unit-' + i, 'More than one page', 'purpose: specialty-' + i + '\n');
  install(skillsDir, 'a-private', 'role-only', 'role: reviewer\n');
  install(skillsDir, 'b-off', 'never load', 'disabled: true\n');
  install(skillsDir, 'c-manual', 'manual only', 'disable-model-invocation: true\n');
  install(skillsDir, 'd-paths', 'native only', 'paths: ["src/**"]\n');
  const h = await startTestServer({ agents: { fixture: { launcher: 'gigacode', isolatedHome: true,
    skillsDir, modelsDiscovery: null, userHooks: false, approvalModes: ['default', 'plan'] } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const session = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  const list = async query => {
    const result = await h.api('POST', '/api/agent/inspect_context', query, { 'x-harness-session': session.body.id });
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const page = await list({ skill_query: '*' });
  assert.deepEqual(Object.keys(page).sort(), ['catalogId', 'matchingSkills', 'nextSkillOffset']);
  assert.match(page.catalogId, /^[0-9a-f]{24}$/);
  const known = await list({ skill_query: '*', known_catalog: page.catalogId });
  assert.deepEqual(known, { catalogId: page.catalogId, unchanged: true, nextSkillOffset: 12 });
  assert.equal(page.matchingSkills.length, 12);
  assert.equal(page.nextSkillOffset, 12);
  const tail = await list({ skill_query: '*', skill_offset: page.nextSkillOffset });
  assert.deepEqual(Object.keys(tail).sort(), ['catalogId', 'matchingSkills']);
  assert.notEqual(tail.catalogId, page.catalogId);
  assert.deepEqual(await list({ skill_query: '*', skill_offset: 12, known_catalog: page.catalogId }), tail);
  assert.equal(tail.nextSkillOffset, undefined);
  const all = page.matchingSkills.concat(tail.matchingSkills);
  assert.equal(new Set(all.map(({ name }) => name)).size, 16);
  assert.equal(all.length, 16);
  assert.ok(all.every(row => row.purpose && row.description && !row.source));
  assert.doesNotMatch(JSON.stringify(all), /PRIVATE-METHOD-BODY|role-only|never load|manual only|native only/);
  const match = await list({ skill_query: 'specialty-7' });
  assert.deepEqual(match.matchingSkills.map(row => row.name), ['synthetic-suite:unit-7']);
  install(skillsDir, 'unit-0', 'Changed instructions');
  const changed = await list({ skill_query: '*', known_catalog: page.catalogId });
  assert.notEqual(changed.catalogId, page.catalogId);
  assert.ok(changed.matchingSkills.some(row => row.description === 'Changed instructions'));
});

test('new and warm turns offer the same route to the catalogue without choosing by wording', async t => {
  const cwd = tmpDir();
  t.mock.method(os, 'homedir', () => cwd);
  const entry = path.join(cwd, 'mock.cjs');
  const profile = path.join(cwd, 'settings.json');
  const shim = path.join(cwd, 'shim.cmd');
  const log = path.join(cwd, 'prompts.jsonl');
  const skillsDir = path.join(cwd, 'skills');
  fs.writeFileSync(profile, '{}');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  fs.writeFileSync(entry, [
    'const {createInterface} = require("node:readline"); const fs = require("node:fs");',
    'const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));',
    'createInterface({input:process.stdin}).on("line", line => {',
    'const {id,method,params} = JSON.parse(line); if(id === undefined) return;',
    'if(method === "initialize") return send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]}});',
    'if(method === "session/new") return send({id,result:{sessionId:"same-warm-provider"}});',
    'if(method === "session/prompt") {',
    'fs.appendFileSync(process.env.CHAT_SKILL_LOG, JSON.stringify(params.prompt[0].text)+"\\n");',
    'send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Mock response"}}}});',
    '}',
    'send({id,result:method === "session/prompt" ? {stopReason:"end_turn"} : {}});',
    '});',
  ].join('\n'));
  suggestions.forEach(([name, description]) => install(skillsDir, name, description));
  const h = await startTestServer({ workspaces: { repos: [cwd] }, agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
    cliEntry: entry, userSettingsPath: profile, modelsDiscovery: null, transport: 'acp', skillsDir, userHooks: false,
    isolatedHome: true, env: { CHAT_SKILL_LOG: log } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const rule = 'При работе с кодом выбери методику по задаче. Не загружай повторно.';
  const save = startupInstructions => h.api('PUT', '/api/settings', { agents: { fixture: { startupInstructions } } });
  assert.equal((await save('x'.repeat(4097))).status, 400);
  assert.equal((await save(42)).status, 400);
  assert.equal((await save(rule)).status, 200);
  assert.equal((await h.api('GET', '/api/settings')).body.agents.fixture.startupInstructions, rule);
  const workspaceId = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.path === cwd)?.id;
  assert.ok(workspaceId);
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, workspaceId });
  assert.equal(opened.status, 200, opened.body.error);
  const id = opened.body.id;
  for (const [index, text] of [
    'Поправь код', 'А здесь оно кульбитом после третьего щелчка 🤷', 'Исправь падение обработчика', 'Реализуй обработчик Spring Boot',
    'Выполни рповерку по спеке', 'Синхронизируй с основной спецификацией. Изменение оставь активным.',
  ].entries()) {
    const sent = await h.api('POST', '/api/sessions/' + id + '/messages', { text });
    assert.equal(sent.status, 200);
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s =>
      s.id === id && s.turnCount === index + 1 && s.warm && s.status === 'idle'), { timeout: 5000 });
    const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const actual = prompts.at(-1);
    assert.equal(prompts.length, index + 1);
    assert.equal(actual.split(rule).length - 1, index ? 0 : 1);
    assert.equal(actual.split(SKILLS).length - 1, 1, actual);
    assert.doesNotMatch(actual, /skill_query:"graph"|query_graph|graphify/i);
    assert.equal(actual.split('include_procedures:true').length - 1, 1);
    assert.equal(actual.split('check_in({})').length - 1, 1);
    assert.equal(actual.split('is_background:true').length - 1, 1);
    assert.ok(actual.includes('код выхода') && actual.includes('не запускай повторно'));
    assert.match(actual, /не запускай.*общую папку результатов/i);
    assert.match(actual, /проверяй журнал отдельным вызовом/i);
    assert.ok(actual.includes('workflow_procedure'));
    for (const stage of ['apply', 'verify', 'validate', 'sync', 'archive']) assert.ok(actual.includes(stage), stage);
    assert.doesNotMatch(actual, /PRIVATE-METHOD-BODY|synthetic-suite|m-one|m-two/);
  }
  const history = await h.api('GET', '/api/sessions/' + id + '/skill-activity');
  assert.deepEqual(history.body.items, []);
  assert.equal((await save('')).status, 200);
  assert.equal((await h.api('GET', '/api/settings')).body.agents.fixture.startupInstructions, '');
});
