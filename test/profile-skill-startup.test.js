import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { selectedSkillPrompt } from '../server/launchers.js';
import { loadConfig } from '../server/config.js';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import * as skills from '../server/sdd-workflows.js';
import { waitFor } from './helpers.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-startup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const install = (root, name, body, header = '') => {
    const dir = path.join(home, root, ...name.split(':'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, '---\nname: ' + name + '\n' + header + '---\n' + body);
    return file;
  };
  return { home, install };
}

test('an allowed local pack resolves by exact name at profile start and on continuation', t => {
  const { home, install } = fixture(t);
  const name = 'synthetic-method';
  const file = install('.gigacode/extensions/example/skills', name, 'PACK MARKER '.repeat(700));
  const cfg = { launcher: 'gigacode', localSkillPacks: ['example'], startupSkills: [name] };
  assert.ok(skills.taskSkillCatalog({ agentCfg: cfg, homeDir: home }).some(row => row.resource.name === name));
  const prompt = skills.startupSkillPrompt(cfg, home);
  assert.match(prompt, /PACK MARKER/);
  const cursor = JSON.parse(/workflow_skill\((\{[^\n]+?\})\)/.exec(prompt)[1]);
  assert.match(skills.startupSkillPage(cfg, cursor, home).text, /PACK MARKER/);
  assert.equal(skills.startupSkillPage({ ...cfg, localSkillPacks: [] }, cursor, home), null);
  fs.appendFileSync(file, 'changed');
  assert.equal(skills.startupSkillPage(cfg, cursor, home), null);
});

test('explicit selection shares delivery only for the exact personal file and revision', t => {
  const { home, install } = fixture(t);
  const root = '.gigacode/skills';
  const name = 'synthetic-method';
  const file = install(root, name, 'PERSONAL MARKER');
  const cfg = { launcher: 'gigacode', startupSkills: [name] };
  const select = (text, cwd) => skills.selectedSkills([{ from: 'user', text }], { agentCfg: cfg, homeDir: home, cwd });
  const selected = select('$' + name);
  const events = [];
  assert.match(selectedSkillPrompt(selected, {}, events), /PERSONAL MARKER/);
  assert.doesNotMatch(skills.startupSkillPrompt(cfg, home, events, undefined, selected), /PERSONAL MARKER/);
  assert.deepEqual(events.map(({ source, state }) => [source, state]), [['selection', 'inline'], ['profile', 'inline']]);
  for (const quote of ['> $', '«Use $', '"Use $']) {
    assert.deepEqual(select(quote + name + ' here»"'), []);
  }
  assert.deepEqual(select('«Example:\n$' + name + '\n»'), []);
  const cwd = path.join(home, 'project');
  install('project/.agents/skills', name, 'PROJECT MARKER');
  assert.match(skills.startupSkillPrompt(cfg, home, [], undefined, select('$' + name, cwd)), /PERSONAL MARKER/);
  fs.appendFileSync(file, ' REVISED');
  assert.match(skills.startupSkillPrompt(cfg, home, [], undefined, selected), /REVISED/);
});

test('profile choices read bounded metadata from uniquely resolved personal sources', t => {
  const { home, install } = fixture(t);
  const direct = '.agents/skills';
  const pack = '.gigacode/extensions/example/skills';
  const second = '.gigacode/extensions/another/skills';
  const project = path.join(home, 'project');
  install(direct, 'large', 'x'.repeat(70000));
  install(pack, 'group:method', 'pack body');
  install(pack, 'clash', 'first body');
  install(second, 'clash', 'second body');
  install(pack, 'overlap', 'pack body');
  install(direct, 'overlap', 'personal body');
  install(direct, 'duplicate', 'personal body');
  install('.gigacode/skills', 'duplicate', 'native body');
  install('extra', 'extra-method', 'configured body');
  install('project/.agents/skills', 'project-only', 'project body');
  install('.gigacode/extensions/unapproved/skills', 'unapproved', 'other body');
  fs.symlinkSync(path.join(home, '.gigacode/extensions/unapproved'),
    path.join(home, '.gigacode/extensions/linked'), 'junction');
  install(pack, 'alias-dir', 'alias body', 'description: ignored\n');
  fs.writeFileSync(path.join(home, pack, 'alias-dir', 'SKILL.md'), '---\nname: alias\n---\nbody');
  for (const [name, header] of [
    ['manual', 'disable-model-invocation: true\n'],
    ['hidden', 'user-invocable: false\ndisable-model-invocation: true\n'],
    ['paths', 'paths: [src/**]\n'],
    ['scoped', 'role: reviewer\nstage: review\n'],
    ['disabled', 'enabled: false\n'],
    ['profile-disabled', ''],
    ['opsx-apply', ''],
  ]) install(pack, name, 'ineligible body', header);
  const cfg = { localSkillPacks: ['example', 'another', '../unapproved', 'example', 'linked'], cwd: project,
    skillsDir: path.join(home, 'extra'), disabledSkills: ['profile-disabled'] };
  const readSync = fs.readSync;
  const read = t.mock.method(fs, 'readSync', (...args) => {
    assert.ok(args[3] <= 4096);
    return readSync(...args);
  });
  assert.deepEqual(skills.profileSkillChoices(cfg, home), ['group:method', 'large']);
  assert.ok(read.mock.callCount() > 0);
  read.mock.restore();
  for (const name of ['clash', 'duplicate', 'overlap', 'paths', 'manual', 'hidden', 'opsx-apply']) {
    assert.equal(skills.startupSkillPage({ ...cfg, startupSkills: [name] }, { name }, home), null);
  }
  assert.match(skills.startupSkillPrompt({ ...cfg, startupSkills: ['group:method'] }, home), /pack body/);
  const scoped = { ...cfg, startupSkills: ['scoped'] };
  assert.equal(skills.startupSkillPage(scoped, { name: 'scoped' }, home), null);
  assert.match(skills.startupSkillPage(scoped, { name: 'scoped' }, home, undefined, undefined,
    { role: 'reviewer', phase: 'review' }).text, /ineligible body/);
});

test('long personal methods share 8192 UTF-8 bytes and finish via workflow_skill', t => {
  const { home, install } = fixture(t);
  const bodies = {
    first: '🎯Проверка '.repeat(5100) + 'TAIL FIRST',
    second: '界 Ω\n'.repeat(2800) + 'TAIL SECOND',
    small: 'SHORT METHOD',
  };
  const files = Object.entries(bodies).map(([name, body]) =>
    install('.gigacode/extensions/example/skills', name, body, 'description: ' + 'x'.repeat(3500) + '\n'));
  const cfg = { localSkillPacks: ['example'], startupSkills: Object.keys(bodies) };
  const events = [];
  const prompt = skills.startupSkillPrompt(cfg, home, events);
  assert.ok(Buffer.byteLength(prompt) <= 8192);
  assert.match(prompt, /SHORT METHOD/);
  assert.deepEqual(events.map(event => event.state), ['partial', 'partial', 'inline']);
  t.mock.method(os, 'homedir', () => home);
  const workflow = createNativeWorkflow({ store: { db: {} }, config: { agents: { fixture: cfg } },
    sessions: { mcpAttempt: () => ({ id: 'attempt' }) } });
  const chat = { id: 'chat', agent: 'fixture', kind: 'chat', status: 'running' };
  const slices = [...prompt.matchAll(/Методика профиля ([a-z]+)\n([\s\S]+?)\n\nДочитай инструкцию через workflow_skill\((\{[^\n]+?\})\)/g)];
  assert.equal(slices.length, 2);
  for (const [index, [, name, excerpt, json]] of slices.entries()) {
    const raw = fs.readFileSync(files[index]);
    let cursor = JSON.parse(json);
    assert.ok(Buffer.byteLength(excerpt) > 3000);
    assert.equal(cursor.offset, raw.length - Buffer.byteLength(bodies[name]) + Buffer.byteLength(excerpt));
    let assembled = excerpt;
    for (let pages = 0; cursor.offset != null && pages < 20; pages++) {
      const page = workflow.skill(chat, cursor);
      assert.equal(page.available, true);
      assembled += page.text;
      cursor = { ...cursor, offset: page.nextOffset };
    }
    assert.equal(assembled, bodies[name]);
  }
});

test('a cold prompt records the shared delivery after activity and a warm turn does not repeat it', async t => {
  let sessions, store;
  t.after(async () => { await sessions?.close(); store?.close(); });
  const { home, install } = fixture(t);
  t.mock.method(os, 'homedir', () => home);
  install('.gigacode/extensions/example/skills', 'synthetic-method', 'UNIQUE_METHOD_BODY');
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd);
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  const configFile = path.join(home, 'harness.config.json');
  const settings = path.join(home, 'settings.json');
  const entry = path.join(home, 'headless.cjs');
  const cold = path.join(home, 'cold.txt');
  const warm = path.join(home, 'warm.txt');
  const release = path.join(home, 'confirmed');
  fs.writeFileSync(configFile, '{}');
  fs.writeFileSync(settings, '{}');
  fs.writeFileSync(entry, [
    'const fs = require("node:fs");',
    'const text = process.argv[process.argv.indexOf("-p") + 1];',
    'const cold = text.includes("COLD_REQUEST");',
    'fs.writeFileSync(cold ? ' + JSON.stringify(cold) + ' : ' + JSON.stringify(warm) + ', text);',
    'console.log(JSON.stringify({type:"system",subtype:"init",session_id:"fixture-session"}));',
    'const timer = setInterval(() => {',
    '  if (cold && !fs.existsSync(' + JSON.stringify(release) + ')) return;',
    '  console.log(JSON.stringify({type:"result",status:"success"}));',
    '  clearInterval(timer);',
    '}, 25);',
  ].join('\n'));
  store = createStore(dataDir);
  const config = loadConfig({ dataDir, configFile, overrides: { defaultAgent: 'mock', mcpServersFrom: null,
    agents: { mock: { launcher: 'mock', command: [process.execPath, entry], modelsDiscovery: null, userHooks: false,
      userSettingsPath: settings, localSkillPacks: ['example'], startupSkills: ['synthetic-method'] } } } });
  sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  const chat = await sessions.create({ cwd, prompt: 'COLD_REQUEST $synthetic-method' });
  const messages = () => store.messages(chat.id);
  await waitFor(() => chat.externalSessionId && fs.existsSync(cold), { what: 'synthetic CLI init' });
  assert.equal(fs.readFileSync(cold, 'utf8').match(/UNIQUE_METHOD_BODY/g)?.length, 1);
  assert.ok(messages().every(message => !message.runInfo?.skillEvents));
  fs.writeFileSync(release, '');
  await waitFor(() => chat.status === 'idle', { what: 'accepted cold turn' });
  const events = () => messages().flatMap(message => message.runInfo?.skillEvents ?? []);
  const expected = [
    { source: 'selection', name: 'synthetic-method', state: 'inline', turn: 1 },
    { source: 'profile', name: 'synthetic-method', state: 'inline', turn: 1 },
  ];
  assert.deepEqual(events(), expected);
  sessions.deliver(chat.id, { text: 'WARM_REQUEST', manualSend: true });
  await waitFor(() => chat.turnCount === 2 && chat.status === 'idle' && fs.existsSync(warm), { what: 'accepted warm turn' });
  assert.equal(chat.externalSessionId, 'fixture-session');
  assert.doesNotMatch(fs.readFileSync(warm, 'utf8'), /UNIQUE_METHOD_BODY/);
  assert.deepEqual(events(), expected);
});
