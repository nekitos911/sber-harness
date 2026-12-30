import fs from 'node:fs';
import path from 'node:path';

export function initializeOpenSpecFixtureProject(cwd) {
  fs.mkdirSync(path.join(cwd, 'openspec', 'changes', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'openspec', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'openspec', 'config.yaml'), 'schema: spec-driven\n', { flag: 'wx' });
}

export function installOpenSpecFixture(root, { validate = true, schema = 'spec-driven', outputsById = {} } = {}) {
  const bin = path.join(root, 'node_modules', '.bin');
  const pkg = path.join(root, 'node_modules', '@fission-ai', 'openspec');
  const entry = path.join(pkg, 'bin', 'openspec.js');
  const calls = path.join(root, 'openspec-calls.jsonl');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@fission-ai/openspec', bin: { openspec: './bin/openspec.js' }, type: 'module',
  }));
  fs.writeFileSync(entry, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const cwd = fs.realpathSync(process.cwd());
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (!args.includes('--json') || process.env.OPENSPEC_TELEMETRY !== '0') process.exit(2);
const [command, artifact] = args;
const creating = command === 'new' && artifact === 'change';
const changeName = creating ? args[2] : command === 'validate' ? artifact : args[args.indexOf('--change') + 1];
const root = { path: cwd, source: 'nearest' };
const changeDir = path.join(cwd, 'openspec', 'changes', changeName);
const schemaName = ${JSON.stringify(schema)};
if (creating) {
  fs.mkdirSync(changeDir);
  const metadataPath = path.join(changeDir, '.openspec.yaml');
  fs.writeFileSync(metadataPath, 'schema: spec-driven\\n');
  console.log(JSON.stringify({ change: { id: changeName, path: changeDir, metadataPath, schema: schemaName }, root }));
  process.exit();
}
const patterns = ${JSON.stringify({ proposal: 'proposal.md', specs: 'specs/**/*.md', design: 'design.md', tasks: 'tasks.md', ...outputsById })};
const needs = { proposal: [], specs: ['proposal'], design: ['proposal'], tasks: ['specs', 'design'] };
const markdown = fs.readdirSync(changeDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => path.join(entry.parentPath, entry.name));
const outputs = Object.fromEntries(Object.entries(patterns).map(([id, outputPath]) => {
  const resolvedOutputPath = path.join(changeDir, outputPath);
  const existingOutputPaths = markdown.filter((file) => outputPath.endsWith('/**/*.md')
    ? file.startsWith(path.join(changeDir, outputPath.split('/')[0]) + path.sep) : file === resolvedOutputPath);
  return [id, { outputPath, resolvedOutputPath, existingOutputPaths }];
}));
const artifacts = Object.entries(patterns).map(([id, outputPath]) => {
  const requires = needs[id];
  const missingDeps = requires.filter((dep) => !outputs[dep].existingOutputPaths.length);
  const status = outputs[id].existingOutputPaths.length ? 'done' : missingDeps.length ? 'blocked' : 'ready';
  return { id, outputPath, requires, status, ...(missingDeps.length ? { missingDeps } : {}) };
});
if (command === 'validate') {
  const valid = ${JSON.stringify(validate)} && args.includes('--strict') && args[args.indexOf('--type') + 1] === 'change';
  console.log(JSON.stringify({ items: [{ id: changeName, type: 'change', valid, issues: [], durationMs: 1 }],
    summary: { totals: { items: 1, passed: valid ? 1 : 0, failed: valid ? 0 : 1 } }, version: '1.0', root }));
  process.exitCode = valid ? 0 : 1;
} else if (command === 'status') {
  const isComplete = artifacts.every(({ status }) => status === 'done');
  console.log(JSON.stringify({ changeName, changeRoot: changeDir, schemaName, root, isComplete,
    isPlanningComplete: isComplete, artifacts, artifactPaths: outputs }));
} else if (command === 'instructions' && outputs[artifact]) {
  console.log(JSON.stringify({ changeName, changeDir, schemaName, root, artifactId: artifact, ...outputs[artifact],
    instruction: 'Fixture artifact', template: '# Fixture ' + artifact,
    dependencies: needs[artifact].map((id) => ({ id, done: outputs[id].existingOutputPaths.length > 0, path: patterns[id] })) }));
} else process.exit(3);
`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'openspec.cmd'), '@exit /b 99\n');
  else {
    fs.chmodSync(entry, 0o755);
    fs.symlinkSync(entry, path.join(bin, 'openspec'));
  }
  const env = { ...process.env };
  const key = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[key] = bin + path.delimiter + (env[key] ?? '');
  return { bin, calls, env };
}
