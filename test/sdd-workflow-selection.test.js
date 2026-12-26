import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { discoverSddWorkflows, readSddWorkflow, resolveSddWorkflow } from '../server/sdd-workflows.js';

function fixture(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-choice-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, homeDir: null, projectDirs: [cwd] };
  const write = (relative, text = 'Local instructions') => {
    const file = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  return { options, write };
}

test('GigaCode exposes all twelve hyphenated OPSX commands and prefers them to nested aliases', t => {
  const { options, write } = fixture(t);
  const stages = ['update', 'verify', 'sync', 'propose', 'onboard', 'new', 'ff', 'explore', 'continue', 'bulk-archive', 'archive', 'apply'];
  for (const stage of stages) write('.gigacode/commands/opsx-' + stage + '.md');
  for (const stage of ['verify', 'apply']) write('.gigacode/commands/opsx/' + stage + '.md');
  const { resources, catalog } = discoverSddWorkflows({ ...options, includeCatalog: true });
  for (const stage of stages) {
    const name = 'opsx-' + stage;
    const command = catalog.find(entry => entry.stage === stage && entry.name === name);
    assert.equal(readSddWorkflow(command)?.invocation.command, '/' + name);
  }
  assert.equal(resources.apply.name, 'opsx-apply');
  assert.equal(resources.verify.name, 'opsx-verify');
  assert.equal(resources.validate, null);
});

test('catalog entries retain their read checks without exposing instruction bodies or enabling lifecycle actions', t => {
  const { options, write } = fixture(t);
  write('.agents/skills/openspec-propose/SKILL.md');
  write('.gigacode/commands/opsx/update.md');
  write('.gigacode/commands/opsx-sync.toml');
  write('.agents/skills/openspec-sync-specs/SKILL.md');
  write('.gigacode/commands/opsx/archive.md');
  const { resources, catalog } = discoverSddWorkflows({ ...options, includeCatalog: true });
  assert.equal(catalog.length, 5);
  assert.equal(resources.sync, undefined);
  assert.equal(resources.archive, undefined);
  for (const entry of catalog) {
    assert.ok(Object.isFrozen(entry));
    assert.deepEqual(Object.keys(entry).sort(), ['file', 'kind', 'name', 'stage']);
    assert.equal(readSddWorkflow(entry)?.text, 'Local instructions');
    assert.equal(readSddWorkflow({ ...entry }), null);
    const docs = readSddWorkflow(entry, { documentationOnly: true });
    if (['sync', 'archive'].includes(entry.stage)) assert.equal(docs, null);
    else assert.equal(docs?.text, 'Local instructions');
  }
  assert.equal(fs.existsSync(path.join(options.cwd, 'openspec')), false);
});

test('exact lookup rediscovers the selected kind and stage without trusting caller paths or stale files', t => {
  const { options, write } = fixture(t);
  const selector = { stage: 'sync', kind: 'command', name: 'opsx-sync' };
  const command = write('.gigacode/commands/opsx-sync.md', 'First version');
  write('.gigacode/skills/opsx-sync/SKILL.md', 'Skill version');
  const resolve = what => resolveSddWorkflow(options, what);
  for (const invalid of [null, {}, { name: selector.name }, { ...selector, stage: 'propose' },
    { ...selector, name: '/opsx-sync' }, { ...selector, name: 'opsx:sync' }, { ...selector, kind: 'cli' }]) {
    assert.equal(resolve(invalid), null);
  }
  const picked = resolve({ ...selector, file: 'untrusted' });
  assert.deepEqual(picked, { ...selector, file: command });
  assert.equal(readSddWorkflow(picked).invocation.command, '/opsx-sync');
  assert.equal(readSddWorkflow(picked, { documentationOnly: true }), null);
  assert.equal(readSddWorkflow(resolve({ ...selector, kind: 'skill' })).text, 'Skill version');
  fs.writeFileSync(command, 'Changed procedure');
  assert.equal(readSddWorkflow(picked), null);
  assert.equal(readSddWorkflow(resolve(selector)).text, 'Changed procedure');
  fs.unlinkSync(command);
  assert.equal(resolve(selector), null);
});

test('only physically installed short verify names resolve, respecting the pinned name and canonical preference', t => {
  const { options, write } = fixture(t);
  const exact = { stage: 'verify', kind: 'command', name: 'openspec:verify' };
  const flat = write('.gigacode/commands/openspec-verify.md');
  assert.equal(resolveSddWorkflow(options, exact), null);
  assert.equal(discoverSddWorkflows(options).resources.verify.file, flat);
  const nested = write('.gigacode/commands/openspec/verify.toml');
  const standard = write('.agents/skills/openspec-verify-change/SKILL.md');
  const short = write('.agents/skills/openspec-verify/SKILL.md');
  assert.equal(discoverSddWorkflows(options).resources.verify.file, standard);
  const pinned = { ...options, verifyName: exact.name };
  assert.equal(discoverSddWorkflows(pinned).resources.verify.file, nested);
  assert.equal(readSddWorkflow(resolveSddWorkflow(pinned, exact)).invocation.command, '/openspec:verify');
  const skill = { ...exact, kind: 'skill', name: 'openspec-verify' };
  assert.equal(resolveSddWorkflow(pinned, skill), null);
  assert.equal(resolveSddWorkflow(options, skill).file, short);
  assert.deepEqual(readSddWorkflow(resolveSddWorkflow(options, skill)).invocation, { tool: 'skill', args: { skill: skill.name } });
});
