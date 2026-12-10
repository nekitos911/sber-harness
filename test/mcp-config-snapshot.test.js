import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rmrf, tmpDir } from './helpers.js';
import { mcpConfigView } from '../server/mcp-settings.js';

test('one MCP settings view reads one version of definitions and secrets', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const settings = path.join(dir, 'agent-settings.json');
  const credentials = path.join(dir, 'credentials.json');
  for (const [key, file] of Object.entries({ CONSOLE_MCP_SETTINGS: settings, HARNESS_MCP_SECRETS: credentials })) {
    const saved = process.env[key];
    process.env[key] = file;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  const names = Array.from({ length: 20 }, (_, i) => 'example-' + i);
  const defs = Object.fromEntries(names.map((name) => [name, { command: 'sample-command' }]));
  fs.writeFileSync(settings, JSON.stringify({ mcpServers: defs }));
  fs.writeFileSync(credentials, JSON.stringify({ 'example-1/Key': 'synthetic-only' }));
  const config = { root: dir, dataDir: dir, mcpServers: Object.fromEntries(names.map((name) => [name, { enabled: false }])) };
  const mcp = { health() { assert.fail('Developer servers should not be probed by the settings view'); } };
  const read = fs.readFileSync;
  const count = { settings: 0, secrets: 0 };
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === settings) count.settings++;
    if (file === credentials) count.secrets++;
    return read.call(fs, file, ...args);
  });
  const first = mcpConfigView(config, mcp);
  assert.ok(first.serversFrom.names.includes('example-19'));
  assert.doesNotMatch(JSON.stringify(first), /synthetic-only/);
  assert.deepEqual(count, { settings: 1, secrets: 1 });
  fs.writeFileSync(settings, JSON.stringify({ mcpServers: { changed: { command: 'second-command' } } }));
  const next = mcpConfigView(config, mcp);
  assert.deepEqual(next.serversFrom.names, ['changed']);
  assert.deepEqual(count, { settings: 2, secrets: 2 });
});
