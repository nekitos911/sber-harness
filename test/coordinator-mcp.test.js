import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { resolveMcpAccess, runMcpNames, sessionSettings } from '../server/launchers.js';
import { tmpDir, rmrf } from './helpers.js';

test('a routed GigaCode coordinator keeps configured MCP at a non-Git root without gaining file or shell tools', t => {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const userSettingsPath = path.join(cwd, 'user.json');
  const server = { command: process.execPath, args: ['--version'] };
  fs.writeFileSync(userSettingsPath, JSON.stringify({ mcpServers: { enabled: server, disabled: server, off: server },
    mcp: { excluded: ['disabled'] } }));
  const agentCfg = { launcher: 'gigacode', userSettingsPath, approvalMode: 'auto-edit' };
  const config = { agents: { fixture: agentCfg }, mcpServersFrom: userSettingsPath, mcpDisabled: ['off'] };
  const settingsPath = path.join(cwd, 'launch.json');
  function launch(overrides, acpRecovery = false) {
    const session = { cwd, agent: 'fixture', kind: 'chat', routingId: 'run', atRoot: true, role: 'coordinator',
      readOnly: true, delegatedApprovalMode: 'auto-edit', approvalMode: 'default',
      workRoute: { state: 'ready', executionMode: 'solo' }, ...overrides };
    const access = resolveMcpAccess(config, { session, agentCfg, cwd });
    const data = sessionSettings({ session, agentCfg, managedMcpDeny: access.excludedNames, agentMcpServers: access.runServers,
      harnessMcp: { command: process.execPath }, noBuiltinAgent: true, acpRecovery });
    fs.writeFileSync(settingsPath, JSON.stringify(data));
    const names = runMcpNames({ settingsPath, cwd, userSettingsPath });
    assert.ok(!names.includes('disabled') && !names.includes('off') && names.includes('harness'));
    assert.ok(data.tools.exclude.includes('run_shell_command') && data.tools.exclude.includes('write_file'));
    return names.includes('enabled');
  }
  assert.ok(launch({}));
  for (const patch of [{ approvalMode: 'plan' }, { delegatedApprovalMode: 'plan' }, { investigationOnly: true },
    { mcpDisabled: ['enabled'] }, { workflow: { intent: 'draft-sdd' } }, { workRoute: { state: 'selection_required' } }]) {
    assert.equal(launch(patch), false);
  }
  assert.equal(launch({}, true), false);
});
