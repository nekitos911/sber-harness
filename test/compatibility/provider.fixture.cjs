const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
const user = read(process.env.HARNESS_USER_SETTINGS);
let cwd = process.cwd();
while (!fs.existsSync(path.join(cwd, '.git')) && path.dirname(cwd) !== cwd) cwd = path.dirname(cwd);
const project = read(path.join(cwd, '.gigacode', 'settings.json'));
const run = read(process.env.GIGACODE_SYSTEM_SETTINGS_PATH);
const hooks = [];
if (!run.disableAllHooks) {
  const handlers = [user, project].flatMap(settings => settings.hooks.UserPromptSubmit.flatMap(group => group.hooks));
  for (const { name } of handlers) {
    const outcome = spawnSync(process.execPath, ['-e',
      'process.stdout.write(process.argv[1] === "native-hint" && process.env.GIGACODE_FULL_TASK_HINT === "1" ? "" : process.argv[1])', name],
    { windowsHide: true, encoding: 'utf8', timeout: 5000 });
    if (outcome.status !== 0) process.exit(1);
    if (outcome.stdout) hooks.push(outcome.stdout);
  }
}
const mcpNames = value => Array.isArray(value) ? value : Object.keys(value || {});
const mcp = [...new Set([user, project, run].flatMap(settings => mcpNames(settings.mcpServers)))]
  .filter(name => !(run.mcp?.excluded || []).includes(name));
const mcpDefinitions = { ...user.mcpServers, ...project.mcpServers };
const mcpResponded = mcp.filter(name => {
  const definition = mcpDefinitions[name];
  if (!definition?.command) return false;
  const request = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ].map(JSON.stringify).join('\n') + '\n';
  const child = spawnSync(definition.command, definition.args, { windowsHide: true, input: request, encoding: 'utf8', timeout: 5000 });
  return child.status === 0 && child.stdout.trim().split('\n').map(JSON.parse).some(row => row.id === 2 && Array.isArray(row.result?.tools));
});
const promptHas = ['project-command', 'custom-command', 'user-command', 'project-profile', 'custom-profile', 'user-profile']
  .filter(marker => prompt.includes(marker));
const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : null;
const mode = args.includes('--approval-mode') ? args[args.indexOf('--approval-mode') + 1] : null;
const extra = args.flatMap((arg, index) => arg === '--include-directories' ? [args[index + 1]] : []);
// The attachment directory is an additional root without a project context file.
const contextFiles = [cwd, ...extra].map(root => path.join(root, 'GIGACODE.md'))
  .filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
const session_id = 'fixture-' + process.env.HARNESS_SESSION_ID;
const record = value => process.stdout.write(JSON.stringify({ session_id, ...value }) + '\n');
record({ type: 'system', subtype: 'init', model, slash_commands: ['fixture-action'], agents: ['fixture-profile'],
  mcp_servers: mcp.map(name => ({ name, status: 'connected' })) });

async function readerCatalogue() {
  const { HARNESS_URL, HARNESS_TOKEN, HARNESS_SESSION_ID, HARNESS_CREDENTIAL_EXCHANGE } = process.env;
  const headers = { 'x-harness-token': HARNESS_TOKEN, 'x-harness-session': HARNESS_SESSION_ID };
  if (HARNESS_CREDENTIAL_EXCHANGE === '1') {
    const lease = await fetch(HARNESS_URL + '/api/agent/credential', { method: 'POST', headers, signal: AbortSignal.timeout(5000) });
    if (!lease.ok) throw new Error('Fixture credential exchange failed');
    headers['x-harness-token'] = (await lease.json()).token;
  }
  const response = await fetch(HARNESS_URL + '/api/agent/tools', { headers, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('Fixture tools discovery failed');
  return (await response.json()).map(tool => tool.name).filter(name => ['whoami', 'read_chat_history', 'task_create'].includes(name)).sort();
}

async function finish() {
  const catalogue = promptHas.includes('custom-profile') && await readerCatalogue();
  fs.appendFileSync(process.env.COMPAT_OUTPUT, JSON.stringify({
    id: process.env.HARNESS_SESSION_ID, hooks, mcp, mcpResponded, promptHas, model, mode, contextFiles, catalogue,
    permissionsWritten: 'permissions' in run, builtInWriterExcluded: !!run.tools?.exclude?.includes('write_file'),
  }) + '\n');
  record({ type: 'result', status: 'success', result: 'Fixture completed' });
}
finish().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
