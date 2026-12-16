import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { composerCommands, installedCommandPaths } from '../server/launchers.js';
import { literalCommandPaths } from '../server/command-index-worker.js';

test('вложенные команды извлекаются из данных, выражения и посторонний текст не исполняются', () => {
  const source = `
    const leaf = { name: 'leaf', action() {} }
    const registered = {name: "delta", description: "PRIVATE", kind: Kind.BUILT_IN, subCommands: [
      {name: 'show', kind: Kind.BUILT_IN, subCommands: [{name:"tree", action() {}}, leaf]},
      {name: fetchName(), action() {}}, {name: "invalid path"}, ...generate(), unknown
    ]};
    const ignored = "{name:'pretend', subCommands:[{name:'bad'}]}";
    // {name:'also-ignored', subCommands:[{name:'bad'}]}
    const duplicate = {name:'ambiguous', kind: Kind.BUILT_IN, subCommands:[{name:'a'}], subCommands:[{name:'b'}]};
    const dynamic = {name:'script', kind: Kind.BUILT_IN, subCommands: factory()};
    throw Error('this bundle must not be evaluated');
  `;
  assert.deepEqual(literalCommandPaths(source).sort(), ['delta show', 'delta show leaf', 'delta show tree']);
  assert.deepEqual(literalCommandPaths('const t={name:"broken",kind:1,subCommands:[{name:"a"}]'), []);
});

test('ошибка в другом участке сборки не скрывает корректные подкоманды', () => {
  const source = `
    const invalid = ;
    const main = {name: "delta", kind: 1, subCommands: [{name:"valid"}]};
    const broken = {name: "broken", kind: 1, subCommands: [
      {name: "child", kind: 1, subCommands: [{name: "leaf"}]}, {name: "bad", field: }
    ]};
    const miss = {name: "badItem", field: };
    const last = {name: "gamma", action() {}, subCommands: [miss, {name:"other"}]};
  `;
  assert.deepEqual(literalCommandPaths(source).sort(), ['delta valid', 'gamma other']);
});

test('константы другого контекста и циклы ссылок не подставляют имена', () => {
  const source = `
    { const leaf = {name: "private-name"}; }
    const root = {name: "omega", kind: 1, subCommands: [leaf, root, {name: "good"}]};
  `;
  assert.deepEqual(literalCommandPaths(source), ['omega good']);
});

function install(t) {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const lib = path.join(dir, 'lib');
  const chunks = path.join(lib, 'chunks');
  fs.mkdirSync(chunks, { recursive: true });
  const entry = path.join(lib, 'cli-entry.js');
  fs.writeFileSync(entry, 'throw Error("do not run")');
  const file = path.join(chunks, 'bundle-changing-name.js');
  fs.writeFileSync(file, 'const root={name:"delta",kind:1,subCommands:[{name:"walk"},{name:"status"}]};throw Error("no launch")');
  return { dir, entry, chunks, file, agentCfg: { launcher: 'gigacode', cliEntry: entry, node: process.execPath } };
}

test('каталог установки изолирован, обновляется после замены пакета и не читает внешние ссылки', async t => {
  const { dir, file, chunks, agentCfg } = install(t);
  const outside = path.join(dir, 'outside.js');
  fs.writeFileSync(outside, 'const x={name:"outside",kind:1,subCommands:[{name:"hidden"}]};');
  try { fs.symlinkSync(outside, path.join(chunks, 'linked.js')); } catch (e) { if (e.code !== 'EPERM') throw e; }
  const rows = await Promise.all(Array.from({ length: 5 }, () => installedCommandPaths(agentCfg)));
  for (const names of rows) assert.deepEqual([...names].sort(), ['delta status', 'delta walk']);
  assert.deepEqual(await installedCommandPaths({ ...agentCfg, launcher: 'mock' }), []);
  const filtered = composerCommands({ agentCfg, cwd: dir, acpCommands: [{ name: 'other' }], installed: rows[0] });
  assert.ok(!filtered.some(x => x.name.startsWith('delta')));
  fs.writeFileSync(file, 'const x={name:"delta",kind:1,subCommands:[{name:"renamed"}]}');
  assert.deepEqual(await installedCommandPaths(agentCfg), ['delta renamed']);
});

test('установка через имя лаунчера в PATH даёт те же пути, что и прямое указание cliEntry', async t => {
  const { dir } = install(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const command = 'fixture-command-launcher.cmd';
  fs.writeFileSync(path.join(bin, command), 'exit /b 1');
  const previous = process.env.PATH;
  t.after(() => { process.env.PATH = previous; });
  process.env.PATH = bin + path.delimiter + previous;
  const found = await installedCommandPaths({ launcher: 'gigacode', command });
  assert.deepEqual(found.sort(), ['delta status', 'delta walk']);
});

test('композер получает дерево установленного клиента без старта агента и утечки исходника', async t => {
  const { dir, agentCfg } = install(t);
  const h = await startTestServer({ agents: { fixture: { ...agentCfg, command: 'absent', modelsDiscovery: null } },
    workspaces: { root: dir, repos: [] } });
  t.after(async () => {
    await h.close();
    // On Windows --test-force-exit can close a pending libuv handle twice
    // while the final loopback HTTP connections are still being released.
    if (process.platform === 'win32') await waitFor(() => !process.getActiveResourcesInfo().some(
      name => name === 'TCPServerWrap' || name === 'TCPSocketWrap'), { timeout: 3000, what: 'HTTP test connections to close' });
  });
  const response = await h.api('GET', '/api/agents/fixture/workflow-tools?composer=1&cwd=' + encodeURIComponent(dir));
  assert.equal(response.status, 200);
  const commands = response.body.commands.filter(x => x.name.startsWith('delta'));
  assert.deepEqual(commands.map(x => x.name).sort(), ['delta', 'delta status', 'delta walk']);
  assert.ok(commands.every(x => x.source === 'provider'));
  assert.doesNotMatch(JSON.stringify(commands), /no launch|bundle-changing-name|throw|cli-entry/);
});
