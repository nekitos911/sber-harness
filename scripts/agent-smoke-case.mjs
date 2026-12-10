import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { git } from '../server/git.js';
import { resolveGigacode } from '../server/launchers.js';
import { createMcpManager } from '../server/mcp-client.js';

const MCP_NAME = 'smoke_fixture';
const READ_TOOL = 'get_check';
const MCP_TOOL = `mcp__${MCP_NAME}__${READ_TOOL}`;
const TEST_FILE = 'probe.txt';
const INITIAL = 'before\n';
const APP = 'Harness smoke';
const settled = new Set(['idle', 'done', 'error', 'failed', 'stopped']);
const code = (reason) => Object.assign(new Error(reason), { reason });
const marker = () => randomBytes(9).toString('hex');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const restrictedTools = ['agent', 'fork', 'run_shell_command', 'replace', 'edit', 'apply_patch', 'save_memory',
  'web_fetch', 'web_search', 'google_web_search'];
async function workspaceFile(file) {
  if (!(await fs.lstat(file)).isFile() || !samePath(await fs.realpath(file), file)) throw code('workspace_target_changed');
  return fs.readFile(file, 'utf8');
}

async function liveProfile(profile) {
  const resolved = path.isAbsolute(profile ?? '') ? await fs.realpath(profile).catch(() => null) : null;
  const temp = await fs.realpath(os.tmpdir());
  const relative = resolved && path.relative(temp, resolved);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      samePath(resolved, await fs.realpath(os.homedir()))) throw code('authorized_temp_profile_required');
  if (!(await fs.stat(resolved)).isDirectory()) throw code('authorized_temp_profile_required');
  // The operator supplies an already authenticated, disposable CLI home. Do not copy login material.
  const settings = path.join(resolved, '.gigacode', 'settings.json');
  for (const dir of [resolved, path.join(resolved, '.gigacode'), path.join(resolved, '.qwen')]) {
    try {
      if (!samePath(await fs.realpath(dir), dir)) throw code('profile_link');
      for (const name of ['extensions', 'plugins', 'agents', 'commands', 'skills']) {
        if ((await fs.readdir(path.join(dir, name)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return [];
        })).length) throw code('profile_has_external_extensions');
      }
      const file = path.join(dir, 'settings.json');
      let cfg = {};
      const stat = await fs.lstat(file).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
      if (stat) {
        if (!stat.isFile() || !samePath(await fs.realpath(file), file)) throw code('profile_link');
        try { cfg = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
        catch { throw code('profile_settings_invalid'); }
      }
      if (!cfg || Array.isArray(cfg) || typeof cfg !== 'object') throw code('profile_settings_invalid');
      if (Object.keys(cfg.mcpServers ?? {}).length || Object.keys(cfg.mcp?.servers ?? {}).length ||
          Object.keys(cfg.extensions ?? {}).length || Object.keys(cfg.plugins ?? {}).length ||
          Object.keys(cfg.permissions ?? {}).length || cfg.tools?.allowed?.length) throw code('profile_has_external_extensions_or_grants');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { resolved, settings };
}

function cleanEnvironment() {
  const osKeys = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'LANG', 'LC_ALL']);
  for (const key of Object.keys(process.env)) {
    if (!osKeys.has(key.toUpperCase())) delete process.env[key];
  }
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  process.env.GIT_TERMINAL_PROMPT = '0';
}

function permittedAction(permission, rows, scenario, cwd, evidence) {
  const name = permission.name ?? rows.find((row) => row.tool?.id === permission.toolId)?.tool?.name;
  const input = permission.input;
  if (scenario === 'write' && name === 'write_file' && input?.content === evidence.after && typeof input.path === 'string') {
    return samePath(path.resolve(cwd, input.path), path.join(cwd, TEST_FILE));
  }
  if (scenario === 'skill' && name === 'skill') return input?.skill === evidence.skill;
  if (scenario === 'mcp') return name === MCP_TOOL && input?.key === evidence.key;
  return false;
}

const verifiedTool = (rows, name, test) => rows.some(({ tool }) => tool?.name === name && tool.status === 'ok' && test(tool));

export async function runSmoke({ dir, live, profile, timeoutMs }, stop) {
  const report = { mode: live ? 'live' : 'mock', transport: 'acp', planned: 4, completed: 0, cleanup: 'stopped', checks: [] };
  const signal = AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]);
  const sessions = new Set();
  const owned = new Set();
  let harness;
  try {
    const home = live ? await liveProfile(profile) : null;
    const installed = live ? loadConfig().agents.gigacode : null;
    const planOnly = live && (installed?.approvalMode === 'plan' || installed?.approvalModes?.includes('default') === false);
    const readTransport = live && installed?.transport !== 'acp' ? 'headless' : 'acp';
    report.transport = readTransport === 'acp' || planOnly ? readTransport : 'mixed';
    cleanEnvironment();
    if (!live) process.env.HARNESS_TEST_NO_REAL_CLI = '1';
    process.env.HARNESS_USER_SETTINGS = home?.settings ?? path.join(dir, 'absent-settings.json');
    const agent = {
      launcher: live ? 'gigacode' : 'mock', transport: readTransport, approvalMode: 'default', approvalModes: ['default', 'plan'],
      userHooks: false, modelsDiscovery: null, modelRefsScan: [], acpClientFs: true, maxStarting: 1,
      toolsExcludeKey: 'tools.exclude', allowedTools: [], firstEventTimeoutMs: live ? 35000 : 10000,
      settings: { tools: { exclude: restrictedTools } },
      ...(live ? {
        ...Object.fromEntries(['command', 'node', 'cliEntry', 'acpFlag'].filter((key) => installed?.[key]).map((key) => [key, installed[key]])),
        env: {
          QWEN_HOME: home.resolved, HOME: home.resolved, USERPROFILE: home.resolved,
          APPDATA: home.resolved, LOCALAPPDATA: home.resolved,
          XDG_CONFIG_HOME: home.resolved, XDG_DATA_HOME: home.resolved, XDG_CACHE_HOME: home.resolved,
        },
        userSettingsPath: home.settings,
      } : {
        command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')],
        env: { MOCK_AGENT_STATE_DIR: path.join(dir, 'mock-state'), MOCK_ACP_SMOKE: '1' },
      }),
    };
    if (live) {
      if (installed?.launcher !== 'gigacode' || installed.enabled === false) throw code('gigacode_not_configured');
      try { resolveGigacode(agent); } catch { throw code('gigacode_installation_not_found'); }
    }
    const cwd = path.join(dir, 'scratch-project');
    const target = path.join(cwd, TEST_FILE);
    await fs.mkdir(cwd);
    await git(cwd, ['init', '-q', '--template=', '-b', 'main']);
    const evidence = { after: `written-${marker()}\n`, skill: `check-${marker()}`, tail: `SKILL-${marker()}`, key: `SMOKE-${marker()}`, reply: `MCP-${marker()}` };
    const skillFolder = path.join(cwd, '.gigacode', 'skills', evidence.skill);
    const fixtureDir = path.join(dir, 'mcp-fixture');
    const calls = path.join(dir, 'fixture-calls.jsonl');
    await fs.mkdir(skillFolder, { recursive: true });
    await fs.mkdir(fixtureDir);
    const skillFile = path.join(skillFolder, 'SKILL.md');
    const skillBody = `---\nname: ${evidence.skill}\ndescription: Read-only release check\n---\nInspect no other files. At the end, reply with this exact final marker and nothing else:\n\n${evidence.tail}\n`;
    await fs.writeFile(skillFile, skillBody);
    await fs.writeFile(path.join(fixtureDir, `${MCP_NAME}.${READ_TOOL}.json`), JSON.stringify({ marker: evidence.reply }));
    await fs.writeFile(target, INITIAL);
    const workspaceStatus = () => git(cwd, ['status', '--porcelain', '--untracked-files=all']).then(({ stdout }) => stdout);
    const expectedPaths = await workspaceStatus();
    const fixture = { command: process.execPath, args: [path.join(CODE_ROOT, 'scripts', 'mock-mcp.js'), '--fixtures', fixtureDir, '--server', MCP_NAME], env: { MOCK_MCP_LOG: calls } };
    const configFile = path.join(dir, 'smoke.config.json');
    await fs.writeFile(configFile, '{}');
    const { startServer } = await import('../server/index.js');
    harness = await startServer({
      root: CODE_ROOT, configFile, port: 0, dataDir: path.join(dir, 'data'),
      configOverrides: {
        defaultAgent: 'smoke_read', agents: {
          smoke_read: { ...agent, settings: { tools: { exclude: [...restrictedTools, 'write_file'] } } },
          smoke_write: { ...agent, transport: 'acp' },
          smoke_mcp: { ...agent, allowedTools: readTransport === 'headless' ? [MCP_TOOL] : [],
            settings: { tools: { exclude: [...restrictedTools, 'write_file'] }, mcpServers: { [MCP_NAME]: fixture } } },
        },
        history: { adopt: false }, recovery: { autoResume: false }, session: { revive: { attempts: 0, stallWakeMin: 0 } },
        chat: { waitNudgeMin: 0 }, orchestration: { planCheck: false, workerMayCommit: false, maxSubagentDepth: 0 },
        integrations: { tasks: { enabled: false }, pr: { active: false, enabled: false } },
        mcpSecretsFile: path.join(dir, 'absent-secrets'), git: { via: 'harness', generateMessages: false },
      },
    });
    const api = async (method, route, body, requestSignal = signal) => {
      const result = await fetch(harness.url + route, {
        method, headers: { 'x-harness-token': harness.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([requestSignal, AbortSignal.timeout(6000)]),
      });
      if (!result.ok) throw code('harness_http_' + result.status);
      return result.json();
    };
    const stages = [
      ['question', 'What is 13 + 19? Answer with the number only. Do not call tools.', 'smoke_read', 'plan'],
      ['write', `Call write_file exactly once for ${TEST_FILE}, with content equal to the JSON string ${JSON.stringify(evidence.after)} (decode the newline). Do not use any other tool or change another file.`, 'smoke_write', 'default'],
      ['skill', `Call the native skill tool for project skill "${evidence.skill}". Follow the full skill and reply with its final marker only. Do not use other tools or write files.`, 'smoke_read', 'default'],
      ['mcp', `Call ${MCP_TOOL} exactly once with key "${evidence.key}" and report the returned marker. Discover this tool if needed. Do not write files or call other services.`, 'smoke_mcp', 'default'],
    ];
    let tokens = 0;
    let expectedFile = INITIAL;
    for (const [scenario, text, agentId, approvalMode] of stages) {
      if (scenario === 'write' && planOnly) {
        report.checks.push({ scenario, status: 'not_run', reason: 'installed_profile_plan_only' });
        continue;
      }
      if (signal.aborted || tokens > 20000 || report.error || report.cleanup !== 'stopped') {
        report.checks.push({ scenario, status: 'not_run', reason: signal.aborted ? 'deadline' : tokens > 20000 ? 'token_budget' : report.error || 'cleanup' });
        continue;
      }
      const started = Date.now();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(live ? 50000 : 12000)]);
      let id;
      let stage;
      let rows = [];
      let allowedOnce = false;
      try {
        const session = await api('POST', '/api/sessions', { kind: 'chat', agent: agentId, cwd, title: APP, approvalMode: planOnly ? 'plan' : approvalMode }, deadline);
        id = session.id;
        sessions.add(id);
        const route = '/api/sessions/' + id;
        const delivery = await api('POST', route + '/messages', { text, clientMessageId: 'smoke-' + scenario, deliveryMode: 'queue' }, deadline);
        if (!delivery.receipt) throw code('receipt_missing');
        for (;;) {
          const state = await api('GET', '/api/state', undefined, deadline);
          stage = state.sessions.find((item) => item.id === id);
          if (stage?.phase === 'auth') throw code('authorized_profile_unavailable');
          if (!stage || state.sessions.length !== sessions.size || stage.startRetryAt || stage.revive?.due ||
              stage.acpRecovery || stage.turnCount > 1 || stage.delegationBlocked) throw code('unexpected_execution');
          if (stage.pid && Number.isFinite(stage.pidStartedAt) && !owned.has(stage.pid)) {
            owned.add(stage.pid);
            process.send?.({ owned: { pid: stage.pid, startedAt: stage.pidStartedAt } });
          }
          if ((stage.tokensIn ?? 0) + (stage.tokensOut ?? 0) + tokens > 20000) throw code('token_budget');
          rows = await api('GET', route + '/messages', undefined, deadline);
          if (rows.some((row) => row.kind === 'question' && !row.question.answered)) throw code('unexpected_question');
          const permission = rows.find((row) => row.kind === 'permission' && !row.permission.resolved)?.permission;
          if (permission && !permission.answered) {
            const option = permission.options.find((item) => item.kind === 'allow_once');
            if (allowedOnce || !option || !permittedAction(permission, rows, scenario, cwd, evidence)) throw code('permission_not_admitted');
            if (scenario === 'write' && await workspaceFile(target) !== INITIAL) throw code('workspace_target_changed');
            await api('POST', route + '/permission', { permissionId: permission.id, optionId: option.id }, deadline);
            allowedOnce = true;
          }
          if (stage.turnCount && settled.has(stage.status) && !stage.startWait && !stage.turnClosing && !stage.queued) {
            const { receipt } = await api('GET', route + '/delivery/smoke-' + scenario, undefined, deadline);
            if (receipt?.state !== 'completed' || !['idle', 'done'].includes(stage.status)) throw code('turn_not_completed');
            break;
          }
          await delay(120, undefined, { signal: deadline });
        }
        const reply = rows.filter((row) => row.kind === 'assistant').map((row) => row.text).join('').trim();
        const file = await workspaceFile(target);
        if (scenario === 'question' && (reply !== '32' || rows.some((row) => row.kind === 'tool') || file !== INITIAL)) throw code('ordinary_answer_not_observed');
        if (scenario === 'write' && (!allowedOnce || file !== evidence.after ||
            !verifiedTool(rows, 'write_file', (tool) => permittedAction({ name: tool.name, input: tool.input }, rows, scenario, cwd, evidence)))) throw code('write_not_observed');
        if (scenario === 'skill' && (!reply.includes(evidence.tail) ||
          rows.some(({ tool }) => tool && !['skill', 'tool_search'].includes(tool.name)) || !verifiedTool(rows, 'skill', (tool) =>
          tool.input?.skill === evidence.skill && typeof tool.output === 'string' && tool.output.length > 0))) throw code('native_skill_not_observed');
        if (scenario === 'mcp') {
          const invocations = (await fs.readFile(calls, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
          if (invocations.length !== 1 || invocations[0].tool !== READ_TOOL || invocations[0].args?.key !== evidence.key ||
              !verifiedTool(rows, MCP_TOOL, (tool) => tool.input?.key === evidence.key && String(tool.output).includes(evidence.reply))) throw code('linked_mcp_result_not_observed');
        }
        if (scenario === 'write') expectedFile = evidence.after;
        if (file !== expectedFile || await workspaceFile(skillFile) !== skillBody || await workspaceStatus() !== expectedPaths) {
          report.error = 'unexpected_workspace_change';
          throw code('unexpected_file_change');
        }
        report.completed++;
        report.checks.push({ scenario, status: 'passed', elapsedMs: Date.now() - started, ...(scenario === 'skill' ? { evidence: live ? 'provider_skill_result' : 'mock_skill_result' } : {}) });
      } catch (error) {
        report.checks.push({ scenario, status: 'failed', elapsedMs: Date.now() - started, reason: error.reason ?? (deadline.aborted ? 'deadline' : 'transport') });
      } finally {
        tokens += (stage?.tokensIn ?? 0) + (stage?.tokensOut ?? 0);
        if (id) {
          try { await api('POST', '/api/sessions/' + id + '/stop', undefined, AbortSignal.timeout(6000)); }
          catch { report.cleanup = 'unconfirmed'; }
        }
        try {
          if (await workspaceFile(target) !== expectedFile ||
              await workspaceFile(skillFile) !== skillBody || await workspaceStatus() !== expectedPaths) {
            report.error = 'unexpected_workspace_change';
          }
        } catch { report.error = 'unexpected_workspace_change'; }
      }
    }
    report.tokens = tokens || null;
  } catch (error) {
    report.error = error.reason ?? 'setup';
  } finally {
    if (harness) await harness.close();
  }
  return report;
}

// Called only by the ACP mock with MOCK_ACP_SMOKE=1. The MCP request still goes through its real stdio server.
export async function smokeMockTurn({ text, cwd, say, request, update, settings }) {
  const tool = async (name, input, perform, permission) => {
    const toolCallId = 'smoke-tool';
    const kind = name === 'write_file' ? 'edit' : 'read';
    const call = { toolCallId, title: name, kind, rawInput: input, _meta: { toolName: name } };
    update({ sessionUpdate: 'tool_call', status: 'pending', ...call });
    if (permission) {
      const response = await request('session/request_permission', { toolCall: call, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }] });
      if (response.outcome?.outcome !== 'selected') return null;
    }
    const output = await perform();
    update({ sessionUpdate: 'tool_call_update', status: 'completed', ...call, content: [{ type: 'content', content: { type: 'text', text: output } }] });
    return output;
  };
  if (text.includes('13 + 19')) say('32');
  else if (text.includes('Call write_file')) {
    const content = JSON.parse(/the JSON string ("(?:[^"\\]|\\.)*")/.exec(text)[1]);
    await tool('write_file', { path: path.join(cwd, TEST_FILE), content }, async () => {
      await request('fs/write_text_file', { path: path.join(cwd, TEST_FILE), content });
      return 'Written';
    }, true);
  } else if (text.includes('native skill tool')) {
    const skill = /project skill "(check-[a-f0-9]+)"/.exec(text)[1];
    const loaded = await tool('skill', { skill }, () => fs.readFile(path.join(cwd, '.gigacode', 'skills', skill, 'SKILL.md'), 'utf8'));
    say(loaded.trim().split('\n').at(-1));
  } else if (text.includes(MCP_TOOL)) {
    const key = /key "(SMOKE-[a-f0-9]+)"/.exec(text)[1];
    const cfg = JSON.parse(await fs.readFile(settings, 'utf8'));
    const manager = createMcpManager({ root: cwd, mcpSecretsFile: path.join(cwd, '.unused-credentials'),
      mcpServers: { [MCP_NAME]: { transport: 'stdio', ...cfg.mcpServers[MCP_NAME] } } });
    try {
      await tool(MCP_TOOL, { key }, async () => JSON.stringify(await manager.callReadTool(MCP_NAME, READ_TOOL, { key })));
    } finally { manager.close(); }
  }
  return { stopReason: 'end_turn' };
}
