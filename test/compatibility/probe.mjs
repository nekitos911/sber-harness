import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [source, fixture, output, data] = process.argv.slice(2);
const load = name => import(pathToFileURL(path.join(source, 'server', name)).href);
const { startServer } = await load('index.js');
const { discoverTaskSkills, readSddWorkflow } = await load('sdd-workflows.js');
const { launchers, runMcpNames } = await load('launchers.js');
const home = process.env.HOME;
const cwd = path.join(fixture, 'projects', 'repo', 'nested');
const include = path.join(fixture, 'included');
const custom = path.join(fixture, 'custom');
const agentCfg = {
  launcher: 'gigacode', command: path.join(fixture, 'fixture.cmd'), node: process.execPath,
  cliEntry: path.join(import.meta.dirname, 'provider.fixture.cjs'), transport: 'headless',
  commandsDir: path.join(custom, 'commands'), agentsDir: path.join(custom, 'agents'), skillsDir: path.join(custom, 'skills'),
  mcpExclude: ['disabled-service'],
  modelsDiscovery: null, approvalMode: 'default', approvalModes: ['default', 'plan', 'auto'],
  settings: { agents: { modelGrades: { default: 'Fixture-Default', review: 'Fixture-Review-128k',
    project: 'Fixture-project-128k', user: 'Fixture-user-128k' } } },
  env: { COMPAT_OUTPUT: output, HARNESS_USER_SETTINGS: process.env.HARNESS_USER_SETTINGS },
};
const server = await startServer({
  port: 0, dataDir: data, configFile: path.join(fixture, 'config.json'),
  configOverrides: { defaultAgent: 'fixture', agents: { fixture: agentCfg }, workspaces: { root: path.join(fixture, 'projects'), repos: ['repo'] } },
});
const checked = async (method, endpoint, body, session) => {
  const res = await fetch(server.url + endpoint, {
    method, signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', 'x-harness-token': server.token, ...(session ? { 'x-harness-session': session } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await res.json();
  assert.ok(res.ok, JSON.stringify({ endpoint, status: res.status, error: payload?.error }));
  return payload;
};
const open = (prompt, extra = {}) => checked('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, ...extra, ...(prompt ? { prompt } : {}) });
const rows = () => fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
async function observe(id) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    const row = rows().find(record => record.id === id);
    if (row) {
      const state = await checked('GET', '/api/state');
      const session = state.sessions.find(s => s.id === id);
      if (session?.pid || session?.status === 'running') {
        await delay(50);
        continue;
      }
      const { id: _id, ...result } = row;
      return { ...result, readOnly: session?.readOnly === true };
    }
    await delay(50);
  }
  assert.fail('Fixture provider did not observe the session');
}
try {
  const result = {};
  const ordinary = await open('Describe this sample?', { includeDirs: [include] });
  result.ordinary = await observe(ordinary.id);
  const catalogue = await checked('GET', '/api/agents/fixture/workflow-tools?catalog=1&sessionId=' + ordinary.id);
  result.facilities = catalogue.facilities ?? null;
  result.native = await observe((await open('Исправь чтение кеша по описанию, сохрани TTL.')).id);
  result.customOnlyCommand = await observe((await open('/custom-only sample')).id);
  for (const layer of ['project', 'custom', 'user']) {
    result[layer + 'Command'] = await observe((await open('/' + layer + '-action sample')).id);
    const parent = await open();
    const child = await checked('POST', '/api/agent/worker_run', {
      spec: 'Read the sample', profile: layer + '-reader', approvalMode: 'auto', background: true,
    }, parent.id);
    result[layer + 'Profile'] = await observe(child.sessionId);
    await checked('POST', '/api/agent/worker_done', { status: 'done', summary: 'Fixture completed' }, child.sessionId);
  }
  result.skills = discoverTaskSkills(['sample-shared', 'sample-custom', 'sample-user'], { cwd, agentCfg, homeDir: home })
    .map(skill => readSddWorkflow(skill)?.text.trim());
  const root = path.dirname(cwd);
  const settingsPath = path.join(data, 'array-settings.json');
  const arrayPath = path.join(fixture, 'array-user-settings.json');
  const ctx = { agentCfg: { ...agentCfg, userSettingsPath: arrayPath }, session: { cwd: root, atRoot: true, workflow: { harness: true } },
    harnessMcp: { command: process.execPath }, settingsPath, noBuiltinAgent: true, agentMcpServers: {} };
  launchers.gigacode.prepare(ctx);
  result.arrayCoordinatorMcp = runMcpNames({ settingsPath, cwd: root, userSettingsPath: arrayPath });
  await fs.promises.writeFile(output + '.json', JSON.stringify(result, null, 2));
} finally {
  const state = await checked('GET', '/api/state').catch(() => null);
  for (const running of state?.sessions.filter(s => s.kind === 'chat' && s.pid) || []) {
    await checked('POST', '/api/sessions/' + running.id + '/stop').catch(() => {});
  }
  await server.close();
}
