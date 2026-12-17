import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { extensionCatalog } from '../server/extension-catalog.js';
import { createContextInspection } from '../server/orchestration-context.js';
import { rmrf, tmpDir } from './helpers.js';

const group = { matcher: 'fixture-matcher', hooks: [
  { type: 'command', command: 'fixture-payload', args: ['fixture-args'], cwd: '/fixture/absolute' },
] };
const declarations = { hooks: { SessionStart: [group, group], CustomEvent: [group], BadEvent: [{ hooks: group.hooks }],
  '/fixture/path': [group] }, description: 'fixture-description' };

function fixture(t) {
  const root = tmpDir('extension-hooks-');
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  const profile = path.join(home, '.gigacode', 'extensions');
  const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmrf(root);
  });
  function write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  const userSettingsPath = path.join(home, '.gigacode', 'settings.json');
  const projectSettings = path.join(cwd, '.gigacode', 'settings.json');
  write(userSettingsPath, {});
  write(projectSettings, {});
  const agentCfg = { launcher: 'gigacode', userSettingsPath, localSkillPacks: ['arbitrary-pack', 'arbitrary-pack'] };
  const config = { root, agents: { fixture: agentCfg }, mcpSecretsFile: path.join(root, 'no-secrets') };
  const pack = name => path.join(profile, name);
  const document = (name, skill = 'ordinary') => path.join(pack(name), 'skills', skill, 'SKILL.md');
  const hookFile = name => path.join(pack(name), 'hooks', 'hooks.json');
  const install = (name, payload = declarations) => {
    write(path.join(pack(name), 'gigacode-extension.json'), {});
    write(document(name), 'Local fixture');
    write(hookFile(name), payload);
  };
  const catalog = hookAccess => extensionCatalog({ config, mcp: {}, agentId: 'fixture', agentCfg,
    cwd, projectDirs: [cwd], tools: {}, hookAccess }).hooks;
  return { root, cwd, agentCfg, write, userSettingsPath, projectSettings, pack, document, hookFile, install, catalog };
}

test('settings show the registered handler names, local files and disabled entries without exposing commands', t => {
  const { write, userSettingsPath, catalog, install } = fixture(t);
  const file = path.join(path.dirname(userSettingsPath), 'hooks', 'example-start.cjs');
  write(file, 'throw Error("must never execute")');
  write(userSettingsPath, { hooks: { SessionStart: [{ matcher: 'private pattern', hooks: [
    { type: 'command', name: 'first', command: 'node "' + file + '" --token=secret' },
    { type: 'command', name: 'second', command: 'node "' + file.replace('example-start', 'missing') + '"' },
    { type: 'command', name: 'BAD=token', command: 'private value', enabled: false },
  ] }] } });
  install('arbitrary-pack', { hooks: { SessionStart: [{ matcher: 'startup', hooks: [
    { type: 'command', name: 'plugin-start', command: 'private value' },
  ] }] } });
  const rows = catalog();
  assert.deepEqual(rows[0].handlers, [
    { name: 'first', fileState: 'present' }, { name: 'second', fileState: 'missing' }, { disabled: true },
  ]);
  assert.deepEqual(rows[1].handlers, [{ name: 'plugin-start' }]);
  assert.doesNotMatch(JSON.stringify(rows), /BAD|token|secret|private|must never|example-start|matcher/);
  assert.equal(catalog({ trusted: false })[0].state, 'disabled');
});

test('only approved extension events appear, deduplicated and without nested data', t => {
  const { agentCfg, write, document, install, catalog, hookFile } = fixture(t);
  install('arbitrary-pack');
  write(document('arbitrary-pack', 'second'), 'A second skill from the same package');
  install('unknown-pack');
  install('shadowed-pack');
  install('file-disabled');
  write(document('file-disabled'), '---\ndisabled: true\n---\nDisabled');
  write(document('shadowed-pack'), 'Another skill using the already selected name ordinary');
  agentCfg.localSkillPacks.push('shadowed-pack', 'file-disabled');
  // Give the disabled package a distinct name so its metadata is reached.
  fs.renameSync(path.dirname(document('file-disabled')), path.dirname(document('file-disabled', 'off')));

  const opened = fs.openSync;
  const probe = t.mock.method(fs, 'openSync', (...args) => opened(...args));
  const rows = catalog();
  assert.deepEqual(rows, [
    { extension: 'arbitrary-pack', event: 'SessionStart', state: 'declared' },
    { extension: 'arbitrary-pack', event: 'CustomEvent', state: 'declared' },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /fixture-|path|matcher|command|args/);
  for (const name of ['unknown-pack', 'shadowed-pack', 'file-disabled']) {
    assert.ok(!probe.mock.calls.some(call => call.arguments[0] === hookFile(name)), name);
  }
});

test('unsafe candidates and unconfirmed or malformed declarations are ignored', t => {
  const { root, agentCfg, write, install, catalog, pack, hookFile, document } = fixture(t);
  install('arbitrary-pack', { SessionStart: [group] });
  install('malformed', '{');
  write(document('no-manifest', 'distinct'), 'A skill without a manifest');
  write(hookFile('no-manifest'), declarations);
  install('linked-hooks');
  const redirected = path.join(root, 'redirected');
  write(path.join(redirected, 'hooks.json'), declarations);
  fs.renameSync(path.dirname(hookFile('linked-hooks')), path.join(pack('linked-hooks'), 'original'));
  fs.symlinkSync(redirected, path.dirname(hookFile('linked-hooks')), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(pack('linked-hooks'), pack('linked-pack'), process.platform === 'win32' ? 'junction' : 'dir');
  const absolute = path.join(root, 'outside-pack');
  write(path.join(absolute, 'skills', 'outside', 'SKILL.md'), 'Outside the personal extensions tree');
  write(path.join(absolute, 'gigacode-extension.json'), {});
  write(path.join(absolute, 'hooks', 'hooks.json'), declarations);
  agentCfg.skillsDir = path.join(absolute, 'skills');
  for (const name of ['malformed', 'linked-hooks']) {
    fs.renameSync(path.dirname(document(name)), path.dirname(document(name, name)));
  }
  agentCfg.localSkillPacks.push('malformed', 'no-manifest', 'linked-hooks', 'linked-pack', absolute);
  assert.deepEqual(catalog(), []);
  write(hookFile('arbitrary-pack'), ' '.repeat(64 * 1024) + JSON.stringify(declarations));
  assert.deepEqual(catalog(), []);
});

test('extension declarations respect effective user, project and profile hook restrictions', t => {
  const { agentCfg, userSettingsPath, projectSettings, install, write, catalog } = fixture(t);
  install('arbitrary-pack', { hooks: { SessionStart: [group] } });
  const states = access => catalog(access).map(row => row.state);
  write(userSettingsPath, { disableAllHooks: true });
  assert.deepEqual(states(), ['disabled']);
  write(projectSettings, { disableAllHooks: false });
  assert.deepEqual(states(), ['declared']);
  assert.deepEqual(states({ trusted: true, hooks: 'off' }), ['disabled']);
  assert.deepEqual(states({ trusted: false }), ['disabled']);
  agentCfg.userHooks = false;
  assert.deepEqual(states({ trusted: true }), ['disabled']);
  assert.deepEqual(catalog(), [{ extension: 'arbitrary-pack', event: 'SessionStart', state: 'disabled' }]);
});

test('facility inspection keeps distinct extension declarations and effective hook policy', t => {
  const { root, cwd, agentCfg, document, write, install } = fixture(t);
  const packs = ['arbitrary-pack', 'second-pack'];
  agentCfg.localSkillPacks = packs;
  for (const pack of packs) {
    install(pack, { hooks: { SessionStart: [group] } });
    fs.renameSync(path.dirname(document(pack)), path.dirname(document(pack, pack)));
  }
  write(path.join(cwd, '.gigacode', 'settings.json'), { hooks: { SessionStart: [group] } });
  let hookAccess = { trusted: true };
  const config = { root, agents: { fixture: agentCfg }, mcpSecretsFile: path.join(root, 'no-secrets') };
  const caller = { id: 'chat', agent: 'fixture', kind: 'chat', cwd, role: 'solo' };
  const { inspectFacilities } = createContextInspection({ config, mcp: {}, sessions: { chatAccess: () => hookAccess },
    teamMembership: () => null, findWs: () => undefined, toolAllowed: () => false });
  for (const state of ['declared', 'disabled']) {
    if (state === 'disabled') hookAccess = { trusted: true, hooks: 'off' };
    const hooks = JSON.parse(JSON.stringify(inspectFacilities(caller, { full_facilities: true }).hooks));
    assert.deepEqual(hooks.filter(row => !row.source), packs.map(extension => ({ extension, event: 'SessionStart', state })));
    assert.equal(hooks.filter(row => row.source === 'project').length, 1);
    assert.doesNotMatch(JSON.stringify(hooks), /matcher|command|fixture-/);
  }
});
