import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runMcpNames } from '../server/launchers.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const put = (root, relative, body) => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};

test('доступность каталога совпадает с настройками запуска GigaCode через ACP', async (t) => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const endpoint = (name) => ({ url: 'http://127.0.0.1:1/' + name });
  const native = { shared: endpoint('shared'), onework: endpoint('tracker'), sourcecontrol: endpoint('cli-code') };
  const userSettingsPath = put(temp, 'user.json', JSON.stringify({ mcpServers: native }));
  put(repo, '.gigacode/settings.json', JSON.stringify({ mcpServers: { shared: native.shared, project: endpoint('project'), onework: endpoint('project-tracker') } }));
  const secrets = put(temp, 'mcp-keys.json', JSON.stringify({ 'local/sourcecontrol/Authorization': 'fixture-only' }));
  const shim = put(temp, 'fixture-gigacode.cmd', '@echo off\r\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\r\n');
  const argvLog = path.join(temp, 'acp.jsonl');
  const settingsLog = path.join(temp, 'received-settings.json');
  const cliEntry = put(temp, 'fixture.mjs', [
    'import fs from "node:fs";',
    'const file = process.env.GIGACODE_SYSTEM_SETTINGS_PATH;',
    'const { mcp, mcpServers } = JSON.parse(fs.readFileSync(file, "utf8"));',
    'fs.writeFileSync(' + JSON.stringify(settingsLog) + ', JSON.stringify({ file, excluded: mcp?.excluded, names: Object.keys(mcpServers).sort() }));',
    'await import(' + JSON.stringify(new URL('../scripts/mock-acp-agent.js', import.meta.url).href) + ');',
  ].join('\n'));
  const h = await startTestServer({
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry, userSettingsPath,
      transport: 'acp', approvalMode: 'default', approvalModes: ['default', 'plan'], env: { MOCK_AGENT_ARGV_FILE: argvLog } } },
    mcpServersFrom: userSettingsPath, mcpSecretsFile: secrets,
    mcpServers: { cache: endpoint('cache'), audit: { ...endpoint('audit'), agentEnabled: false },
      sourcecontrol: { ...endpoint('app-code'), headers: { Authorization: '$secret:local/sourcecontrol/Authorization' } } },
    integrations: { tasks: { server: 'onework', enabled: false }, pr: { server: 'sourcecontrol', active: false } },
    orchestration: { mcpRoleExclude: { reviewer: ['shared'] } },
    workspaces: { repos: [repo] },
  });
  t.after(async () => { await h.close(); rmrf(temp); });

  const catalog = await h.api('GET', '/api/agents/fixture/workflow-tools?extensions=1&cwd=' + encodeURIComponent(repo));
  assert.equal(catalog.status, 200);
  const rows = catalog.body.extensions.mcp;
  assert.deepEqual(rows.filter(row => ['cache', 'audit', 'onework', 'sourcecontrol', 'shared', 'project'].includes(row.name))
    .map(row => row.name).sort(), ['audit', 'cache', 'onework', 'onework', 'project', 'shared', 'shared', 'sourcecontrol', 'sourcecontrol']);
  assert.equal(rows.filter(row => row.roles?.includes('tasks')).length, 1);
  assert.equal(rows.filter(row => row.roles?.includes('pr')).length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /fixture-only/);

  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo, prompt: 'Local catalog fixture' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const frame = await waitFor(() => {
    const first = fs.existsSync(argvLog) && fs.readFileSync(argvLog, 'utf8').split(/\r?\n/)[0];
    return first && JSON.parse(first);
  }, { what: 'локальный ACP session/new' });
  const settings = JSON.parse(fs.readFileSync(settingsLog, 'utf8'));
  assert.deepEqual(settings.names, ['cache', 'harness']);
  assert.ok(settings.excluded.includes('audit'));
  assert.deepEqual(frame.mcpServers.map(server => server.name), ['harness']);
  assert.deepEqual(runMcpNames({ settingsPath: settings.file, userSettingsPath, cwd: repo }).filter(name => name !== 'harness').sort(),
    rows.filter(row => row.available).map(row => row.name).sort());

  const plan = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo, approvalMode: 'plan' });
  assert.equal(plan.status, 200);
  const limited = await h.api('GET', '/api/agents/fixture/workflow-tools?extensions=1&sessionId=' + plan.body.id);
  const shared = limited.body.extensions.mcp.find(row => row.name === 'shared' && row.catalogScope === 'agent');
  assert.equal(shared.available, false);
  assert.match(shared.reason, /режимом сессии/);
  const seen = await h.api('POST', '/api/agent/inspect_context', { mcp_query: 'shared' }, { 'x-harness-session': plan.body.id });
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.ok(seen.body.facilities.mcp.length > 0);
  assert.ok(seen.body.facilities.mcp.every((row) => row.name === 'shared' && row.configured && !row.direct && !row.deferred && row.reported === null));
  assert.doesNotMatch(JSON.stringify(seen.body.facilities), /127\.0\.0\.1|fixture-only/);
});

test('каталог читает настройки выбранного проекта без запуска CLI и отделяет одноимённые MCP', async (t) => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const other = makeRepo(path.join(temp, 'other'));
  const marker = 'synthetic-only-server-credential';
  const userSettings = put(temp, 'user.json', JSON.stringify({
    mcpServers: { same: { url: 'https://example.invalid/mcp?token=' + marker, headers: { Authorization: marker } } },
    hooks: { BeforeTool: [{ command: 'secret-hook-command ' + marker }] },
  }));
  const profileDir = path.join(temp, 'profiles');
  const profile = put(profileDir, 'existing.md', '---\ndescription: Existing profile\nmodel: supported-model\nrole: reviewer\ntools: [read_file, git_status]\n---\nPrivate profile body');
  put(repo, '.gigacode/settings.json', JSON.stringify({ mcpServers: { same: { command: 'process-not-to-start' } },
    hooks: { AfterTool: [{ command: 'private-hook-command' }] } }));
  put(repo, '.gigacode/commands/review.md', '# Review');
  put(repo, '.gigacode/skills/known/SKILL.md', '---\nname: known\ndescription: Useful project skill\n---\nBody');
  put(other, '.gigacode/commands/foreign.md', '# Foreign');
  const original = fs.readFileSync(userSettings, 'utf8');
  const originalProfile = fs.readFileSync(profile, 'utf8');
  const h = await startTestServer({ mcpServersFrom: userSettings, agents: { fixture: {
    launcher: 'gigacode', command: path.join(temp, 'unavailable-agent'), userSettingsPath: userSettings, agentsDir: profileDir, userHooks: false,
  } }, workspaces: { repos: [repo, other] }, integrations: { tasks: { server: 'same', enabled: false } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const result = await h.api('GET', '/api/agents/fixture/workflow-tools?catalog=1&extensions=1&cwd=' + encodeURIComponent(repo));
  assert.equal(result.status, 200);
  const info = result.body.extensions;
  assert.ok(info.commands.some((item) => item.name === 'review' && item.source === 'project'));
  assert.ok(!info.commands.some((item) => item.name === 'foreign'));
  assert.deepEqual(info.profiles.find((item) => item.name === 'existing').tools, ['read_file', 'git_status']);
  assert.equal(info.profiles.find((item) => item.name === 'existing').file, profile);
  assert.equal(info.skills.find((item) => item.name === 'known').description, 'Useful project skill');
  assert.ok(info.hooks.some((item) => item.event === 'AfterTool' && item.source === 'project' &&
    item.scope === repo && item.state === 'disabled'));
  const same = info.mcp.filter((item) => item.name === 'same');
  assert.ok(same.some((item) => item.source === 'user' && item.transport === 'http' && item.roles.includes('tasks')));
  assert.ok(same.some((item) => item.source === 'project' && item.transport === 'stdio'));
  assert.ok(same.every((item) => item.reported === undefined && !item.verified?.checkedAt));
  assert.doesNotMatch(JSON.stringify(info), /synthetic-only-server-credential|secret-hook-command|private-hook-command|process-not-to-start|Private profile body/);
  assert.equal(fs.readFileSync(userSettings, 'utf8'), original);
  assert.equal(fs.readFileSync(profile, 'utf8'), originalProfile);
  assert.equal((await h.api('GET', '/api/agents/fixture/workflow-tools?extensions=1&cwd=' + encodeURIComponent(path.dirname(put(temp, 'unregistered/readme.txt', 'dummy'))))).status, 400);
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  assert.equal((await h.api('GET', '/api/agents/fixture/workflow-tools?extensions=1&sessionId=' + opened.body.id)).status, 400);
});

test('пассивная диагностика не запускает MCP, явная проверка касается одной интеграции', async (t) => {
  const temp = tmpDir();
  const program = new URL('../scripts/mock-mcp.js', import.meta.url).href;
  const launch = (name) => {
    const marker = path.join(temp, name + '.log');
    const script = put(temp, name + '.mjs', 'import fs from "node:fs"; fs.appendFileSync(' + JSON.stringify(marker) + ', "started\\n"); await import(' + JSON.stringify(program) + ');');
    return { marker, def: { transport: 'stdio', command: process.execPath, args: [script] } };
  };
  const tracker = launch('tracker');
  const pr = launch('pulls');
  const h = await startTestServer({ mcpServers: { tracker: tracker.def, pulls: pr.def },
    integrations: { tasks: { server: 'tracker', enabled: false }, pr: { server: 'pulls', active: false } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const passive = await h.api('GET', '/api/integrations/check?passive=1');
  assert.equal(passive.status, 200);
  assert.equal(passive.body.tasks.checked, false);
  assert.equal(fs.existsSync(tracker.marker), false);
  assert.equal(fs.existsSync(pr.marker), false);
  const explicit = await h.api('GET', '/api/integrations/check?kind=tasks');
  assert.equal(explicit.body.tasks.checked, true);
  assert.ok(explicit.body.tasks.checkedAt);
  assert.equal(explicit.body.pr.checked, false);
  assert.equal(fs.existsSync(tracker.marker), true);
  assert.equal(fs.existsSync(pr.marker), false);
});

test('ключ HTTP заменяется и удаляется явно, каталог не возвращает значение', async (t) => {
  const temp = tmpDir();
  const secrets = put(temp, 'keys', '# keep this comment\nother/Authorization=unrelated\n');
  const h = await startTestServer({ mcpSecretsFile: secrets, mcpServers: { service: { transport: 'http', url: 'https://example.invalid/mcp' } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const save = (key, value) => h.api('PUT', '/api/mcp/secrets/service', { key, source: 'value', bearer: true, value });
  assert.equal((await save('Authorization', 'initial-synthetic-value')).status, 200);
  assert.equal((await save('authorization', 'replacement-synthetic-value')).status, 200);
  const meta = await h.api('GET', '/api/mcp/config');
  const entry = meta.body.servers.find(({ name }) => name === 'service');
  assert.equal(entry.credentials[0].bearer, true);
  assert.doesNotMatch(JSON.stringify(meta.body), /initial-synthetic-value|replacement-synthetic-value|unrelated/);
  assert.doesNotMatch(fs.readFileSync(secrets, 'utf8'), /initial-synthetic-value/);
  const removed = await h.api('DELETE', '/api/mcp/secrets/service?key=Authorization');
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { removed: true });
  const after = fs.readFileSync(secrets, 'utf8');
  assert.doesNotMatch(after, /service\/Authorization|replacement-synthetic-value/i);
  assert.match(after, /# keep this comment\nother\/Authorization=unrelated/);
  assert.equal((await h.api('GET', '/api/mcp/config')).body.servers.find(({ name }) => name === 'service').credentials.length, 0);
});

test('смена команды подключения сохраняет ранее заданные аргументы', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const created = await h.api('POST', '/api/mcp/servers', {
    name: 'local-tool', transport: 'stdio', command: 'node', args: ['existing-file.mjs', '--configured'],
  });
  assert.equal(created.status, 200);
  const updated = await h.api('PUT', '/api/mcp/servers/local-tool', { transport: 'stdio', command: process.execPath });
  assert.equal(updated.status, 200);
  const config = JSON.parse(fs.readFileSync(h.configFile.replace(/\.json$/, '.local.json'), 'utf8'));
  assert.deepEqual(config.mcpServers['local-tool'].args, ['existing-file.mjs', '--configured']);
});

test('scoped MCP policy can restore exclusions without rebinding a different connection', async (t) => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const server = (name) => ({ url: 'https://example.invalid/' + name });
  const userSettings = put(temp, 'user.json', JSON.stringify({ mcpServers: {
    same: server('user-endpoint'), shared: server('same-endpoint'), denied: server('legacy'),
  } }));
  const projectFile = put(repo, '.gigacode/settings.json', JSON.stringify({
    mcpServers: Object.fromEntries(['same', 'shared', 'profileOff', 'teamOff', 'projectOff', 'roleOff', 'workerRoleOff', 'legacyProjectOff']
      .map((name) => [name, server(name === 'shared' ? 'same-endpoint' : name)])),
    mcp: { excluded: ['projectOff'] }, excludeMCPServers: ['legacyProjectOff'],
  }));
  const secrets = put(temp, 'keys', 'appPrivate/Authorization=synthetic-backend-only\n');
  const h = await startTestServer({
    mcpServersFrom: userSettings, mcpSecretsFile: secrets,
    mcpServers: { denied: { agentEnabled: false }, appPrivate: { ...server('host-only'), headers: { Authorization: '$secret:appPrivate/Authorization' } },
      own: server('local-public'), explicitOff: server('local-disabled'), explicit: server('application-url') },
    agentMcpServers: { explicitOff: { ...server('disabled'), enabled: false }, explicit: server('agent-url') },
    agents: { fixture: { launcher: 'gigacode', command: path.join(temp, 'unavailable-agent'),
      userSettingsPath: userSettings, mcpExclude: ['profileOff'] } },
    orchestration: { subagentMcpExclude: ['teamOff'], mcpRoleExclude: { solo: ['roleOff'], worker: ['workerRoleOff'] } },
    workspaces: { repos: [repo] },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const read = fs.readFileSync;
  const counts = { user: 0, project: 0, secrets: 0 };
  const tracked = new Map([[userSettings, 'user'], [projectFile, 'project'], [secrets, 'secrets']]);
  const spy = t.mock.method(fs, 'readFileSync', function (file, ...args) {
    const key = tracked.get(file);
    if (key) counts[key]++;
    return read.call(fs, file, ...args);
  });
  const catalog = async () => {
    const result = await h.api('GET', '/api/agents/fixture/workflow-tools?extensions=1&cwd=' + encodeURIComponent(repo));
    assert.equal(result.status, 200);
    return result.body.extensions.mcp;
  };
  const rows = await catalog();
  spy.mock.restore();
  assert.deepEqual(counts, { user: 1, project: 1, secrets: 1 });
  const row = (name, source = 'project') => rows.find((entry) => entry.name === name && entry.source === source);
  const policy = ({ available, workerAvailable, chatConfigurable, teamConfigurable }) => [available, workerAvailable, chatConfigurable, teamConfigurable];
  const agentRows = rows.filter(entry => entry.catalogScope === 'agent');
  assert.deepEqual(agentRows.filter(entry => entry.name === 'same').map(entry => entry.source), ['project']);
  assert.equal(row('same', 'user').catalogScope, 'overridden');
  assert.equal(row('appPrivate', 'harness-config').catalogScope, 'application');
  assert.ok(!agentRows.some(entry => entry.name === 'appPrivate'));

  assert.equal(row('same', 'user').connectionRef, 'same');
  assert.deepEqual(policy(row('same', 'user')), [false, false, false, false]);
  assert.equal(row('same').connectionRef, undefined);
  assert.deepEqual(policy(row('same')), [true, true, true, true]);
  assert.equal(row('shared').connectionRef, 'shared');
  assert.deepEqual(policy(row('profileOff')), [false, false, true, false]);
  assert.deepEqual(policy(row('teamOff')), [true, false, true, true]);
  assert.deepEqual(policy(row('workerRoleOff')), [true, false, true, false]);
  for (const name of ['projectOff', 'roleOff', 'legacyProjectOff']) assert.deepEqual(policy(row(name)), [false, false, false, false]);
  assert.deepEqual(policy(row('denied', 'user')), [false, false, false, false]);
  assert.deepEqual(policy(row('appPrivate', 'harness-config')), [false, false, false, false]);
  assert.deepEqual(policy(row('own', 'harness-config')), [true, true, true, true]);
  assert.deepEqual(policy(row('explicitOff', 'managed-agent')), [false, false, false, false]);
  assert.equal(row('explicit', 'managed-agent').connectionRef, undefined);
  assert.deepEqual(policy(row('explicit', 'managed-agent')), [true, true, true, true]);
  assert.doesNotMatch(JSON.stringify(rows), /synthetic-backend-only|example\.invalid/);

  assert.equal((await h.api('PUT', '/api/settings', { agents: { fixture: { mcpExclude: ['same'] } } })).status, 200);
  const off = (await catalog()).find((entry) => entry.name === 'same' && entry.source === 'project');
  assert.deepEqual(policy(off), [false, false, true, false]);
  assert.equal((await h.api('PUT', '/api/settings', { agents: { fixture: { mcpExclude: [] } } })).status, 200);
  const restored = (await catalog()).find((entry) => entry.name === 'same' && entry.source === 'project');
  assert.deepEqual(policy(restored), [true, true, true, true]);
  assert.equal(restored.connectionRef, undefined);
});
