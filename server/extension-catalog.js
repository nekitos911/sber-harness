import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.js';
import { redactHistory } from './acp-recovery.js';
import { cliReadsMcpFile, composerCommands, describeSkillSources, gigacodeFacilities, installedCommandPaths, resolveMcpAccess, routedCoordinator } from './launchers.js';
import { credentialScope, loadSecrets, mcpConnectionState, mcpIntegrationRoles, sameMcpConnection, serverDefs } from './mcp-client.js';
import { parseProfile, PROFILE_HEADER_BYTES } from './profile-header.js';
import { executionPolicy } from './orchestration-policy.js';
import { insidePath, samePath } from './workspace-paths.js';
import { scopedOperationCatalog } from './integrations/bound-source.js';
import { locate } from './runner.js';
import { hasSkillScope, hiddenSkill, skillDisabledReason, skillInvocationBlock, taskSkillCatalog, userSkillAccess } from './sdd-workflows.js';

const label = (value) => typeof value === 'string' ? redactHistory(value).replace(/https?:\/\/\S+/gi, '[ссылка]')
  .replace(/\s+/g, ' ').trim().slice(0, 180) : undefined;
const keyword = (value) => typeof value === 'string' && /^[\w.:\-]{1,100}$/.test(value) ? value : undefined;

function sourceOf(file, configured, cwd, projectDirs) {
  if (projectDirs.some((root) => insidePath(root, file) &&
      /(?:^|[\\/])\.(?:gigacode|agents)[\\/](?:commands|skills)[\\/]/.test(path.relative(root, file)))) return 'project';
  if (typeof configured === 'string') {
    try { if ((cwd || path.isAbsolute(expandHome(configured))) &&
      insidePath(fs.realpathSync(path.resolve(cwd ?? '.', expandHome(configured))), file)) return 'configured'; } catch {}
  }
  if (insidePath(os.homedir(), file)) return 'user';
  return undefined;
}

function profileMetadata(item, agentCfg) {
  if (!item.file) return item;
  let fd;
  try {
    fd = fs.openSync(item.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return item;
    const bytes = Buffer.alloc(Math.min(stat.size, agentCfg ? PROFILE_HEADER_BYTES + 1 : 4096));
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, null));
    const { meta } = parseProfile(text, { approvalModes: agentCfg?.approvalModes });
    return { ...item, description: label(meta.description), model: keyword(meta.model), role: keyword(meta.role),
      approvalMode: keyword(meta.approvalMode), tools: Array.isArray(meta.tools) ? meta.tools.map(keyword).filter(Boolean).slice(0, 24) : [] };
  } catch { return item; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function installedProfiles({ agentCfg, cwd, projectDirs, session }) {
  return gigacodeFacilities({ agentCfg, cwd, projectDirs, session, extensions: true }).profiles.map(item => profileMetadata(item, agentCfg));
}

/** No MCP probes, secret loading or full instruction bodies on the typing path. */
export async function composerCatalog({ agentCfg, session, cwd, projectDirs = [], acpCommands, skillContext }) {
  const source = value => value === 'configured' ? 'profile' : value ?? 'user';
  const installed = await installedCommandPaths(agentCfg);
  const commands = composerCommands({ agentCfg, session, cwd, projectDirs, acpCommands, installed }).map(item => ({
    name: item.name, source: source(item.source), description: label(item.description) ?? profileMetadata(item).description,
  }));
  const skillOptions = { cwd, agentCfg, projectDirs, composer: true, ...skillContext?.() };
  const skills = taskSkillCatalog(skillOptions, { refresh: true })
    .filter(entry => userSkillAccess(entry, skillOptions))
    .map(({ resource, metadata }) => ({ name: resource.name, description: label(metadata.description),
      source: resource.name.includes(':') ? 'plugin' : source(sourceOf(resource.file, agentCfg.skillsDir, cwd, projectDirs)) }));
  return { commands, skills };
}

export function extensionCatalog({ config, mcp, agentId, agentCfg, session, workerSession, cwd, projectDirs = [], workspaceId, tools, hookAccess }) {
  const skillOptions = { cwd, agentCfg, projectDirs };
  const skills = taskSkillCatalog(skillOptions, { refresh: true }).filter(({ metadata }) => !hiddenSkill(metadata))
    .map(entry => {
      const { resource, metadata } = entry;
      const disabledSkills = agentCfg.disabledSkills;
      const reason = skillDisabledReason(resource, metadata, disabledSkills);
      const modelBlock = skillInvocationBlock(resource, metadata, { disabledSkills });
      const userInvocable = !!userSkillAccess(entry, skillOptions);
      const pathGated = !!metadata && Object.hasOwn(metadata, 'paths');
      // The settings catalogue has no active role or workflow stage.
      const scoped = !hasSkillScope(metadata?.role) || !hasSkillScope(metadata?.stage);
      const userBlock = userInvocable ? null : metadata?.['user-invocable']?.toLowerCase() === 'false' ? 'hidden' : 'delivery';
      const invocationReason = reason ? 'disabled' : scoped ? 'scoped' : modelBlock ?? userBlock;
      return { name: resource.name, file: resource.file, description: label(metadata?.description),
        source: sourceOf(resource.file, agentCfg.skillsDir, cwd, projectDirs),
        enabled: !reason, reason, userInvocable, modelInvocable: !modelBlock, pathGated, invocationReason };
    });
  const facilities = agentCfg.launcher === 'gigacode'
    ? gigacodeFacilities({ agentCfg, session, cwd, projectDirs, extensions: true, hookAccess,
      extensionSkills: skills.filter(skill => skill.enabled && (skill.userInvocable || skill.modelInvocable)) }) : null;
  if (facilities && tools.catalog && skills.length) describeSkillSources(skills, agentCfg, cwd, projectDirs);
  const cliCommands = facilities?.localCommands ?? [];
  const commands = [...cliCommands, ...(tools.catalog ?? []).filter(({ kind, name }) => kind === 'command' &&
    !cliCommands.some((item) => item.name === name)).map((item) => ({ ...item, source: sourceOf(item.file, agentCfg.commandsDir, cwd, projectDirs) }))];
  for (const name of facilities?.commands?.names ?? []) {
    const command = name.replace(/^\//, '');
    if (!commands.some((item) => item.name === command)) commands.push({ name: command, source: 'provider', observed: true });
  }
  const nativeSettings = facilities?.mcpLayers ?? [];
  const userSettings = nativeSettings[0];
  const imported = userSettings?.mcpServers ?? userSettings?.mcp?.servers;
  const sharedUserFile = !!userSettings && cliReadsMcpFile(config, agentCfg);
  const from = sharedUserFile ? (imported && !Array.isArray(imported) ? imported : {}) : undefined;
  const secrets = loadSecrets(config);
  const defs = serverDefs(config, from, secrets);
  const declarations = facilities?.mcpDefinitions ?? [];
  const actor = session ?? { kind: 'chat', agent: agentId, role: 'solo', cwd, workspaceId };
  // An admitted routed writer is supplied by the orchestration layer after checking its exact workspace.
  // An ordinary hypothetical child goes through the same approval-mode inheritance as worker_start.
  const inheritsReadOnly = config.orchestration?.strategy === 'plan' || actor.approvalMode === 'plan' ||
    actor.plan?.access === 'read' || actor.investigationOnly || actor.workflowVerifier || actor.sddParticipant ||
    actor.role === 'reviewer' || actor.workflow?.intent === 'draft-sdd' || (actor.readOnly && !routedCoordinator(actor));
  let worker = workerSession;
  if (worker) {
    if (worker.agent !== agentId || !cwd || !worker.cwd || !samePath(worker.cwd, cwd) || worker.workspaceId !== workspaceId) {
      throw Object.assign(new Error('Проекция MCP не совпадает с областью исполнителя'), { status: 409 });
    }
  } else {
    const policy = executionPolicy(config, { caller: session, agent: agentId, readOnly: !!inheritsReadOnly });
    worker = { kind: 'chat', agent: agentId, role: 'worker', cwd, workspaceId, approvalMode: policy.mode, readOnly: policy.readOnly };
  }
  const child = { ...worker, readOnly: !!(worker.readOnly || inheritsReadOnly), parentId: worker.parentId || actor.id || 'preview' };
  const inputs = { agentCfg, cwd, definitions: defs, ...(facilities && { inheritedSettings: nativeSettings }) };
  const chatAccess = resolveMcpAccess(config, { ...inputs, session: actor });
  const teamAccess = resolveMcpAccess(config, { ...inputs, session: { ...child, mcpInclude: [] } });
  const workerAccess = resolveMcpAccess(config, { ...inputs, session: child });
  const denied = permissionReason => ({ available: false, permissionReason });
  const scopePolicy = (name, reason) => {
    const decide = access => {
      const policy = access.permission(name);
      return reason && (policy.available || policy.permissionReason === 'not_agent_connection') ? denied(reason) : policy;
    };
    const chat = decide(chatAccess);
    const team = decide(teamAccess);
    const worker = decide(workerAccess);
    return { available: chat.available, workerAvailable: worker.available,
      chatConfigurable: chat.available || !reason && chat.permissionReason === 'profile_excluded',
      teamConfigurable: team.available || !reason && team.permissionReason === 'on_request',
      permissionReason: chat.permissionReason, scopes: { chat, team, worker } };
  };
  const explanation = {
    globally_disabled: 'Выключен для агентов', source_disabled: 'Выключен в этом источнике', overridden: 'Действует другая запись',
    role_excluded: 'Исключён для роли', session_restricted: 'Прямой доступ ограничен режимом сессии',
    profile_excluded: 'Исключён настройками профиля', user_excluded: 'Исключён настройками пользователя', project_excluded: 'Исключён настройками проекта',
    team_excluded: 'Запрещён для команды', on_request: 'Подключается по запросу исполнителя', session_disabled: 'Отключён в этой сессии', not_agent_connection: 'Отдельное подключение приложения',
    observed_only: 'CLI не указал подтверждённое подключение',
  };

  const inherited = declarations.filter((entry) => entry.source !== 'agent');
  const effective = new Map(inherited.map((entry) => [entry.name, entry]));
  const explicit = { ...config.agentMcpServers, ...agentCfg.settings?.mcpServers };
  const rows = inherited.map(({ definition: _definition, ...entry }, index) => {
    const wins = effective.get(entry.name) === inherited[index];
    const policy = scopePolicy(entry.name, !wins ? 'overridden' : null);
    return { ...entry, id: 'cli:' + index + ':' + entry.name, catalogScope: wins ? 'agent' : 'overridden', ...policy,
      reason: explanation[policy.permissionReason] ?? null };
  });
  const storedNames = [...secrets.values()].map(({ name }) => name.toLowerCase());
  const identityMatches = (def, declared) => {
    const scope = credentialScope(def);
    const prefix = scope.toLowerCase();
    return sameMcpConnection(def, declared) && !Object.keys(config.mcpCredentialFields?.[scope] ?? {}).length &&
      !storedNames.some((name) => name.startsWith(prefix + '/') || (!scope.includes('/') && name.startsWith(prefix + '_')));
  };
  const backend = (def) => {
    const roles = mcpIntegrationRoles(config, def.name);
    return { connectionRef: def.name, roles, verified: roles.length && def.enabled ? mcp.health(def.name) : null };
  };
  for (const def of Object.values(defs)) {
    const { agentName: name } = def;
    const candidates = inherited.filter((entry) => entry.name === name);
    const winner = effective.get(name);
    const match = winner && identityMatches(def, winner.definition) ? winner
      : candidates.find((entry) => identityMatches(def, entry.definition));
    const same = match && rows[inherited.indexOf(match)];
    if (same && !same.connectionRef) {
      Object.assign(same, backend(def));
      continue;
    }
    const projected = !Object.hasOwn(explicit, name) && def.name === name && chatAccess.projectionOf(name);
    const shared = projected && identityMatches(def, projected);
    if (projected && !shared) {
      // Public transport can be offered without the backend's credentials. Its probe then says nothing about this run.
      const policy = scopePolicy(name);
      rows.push({ id: 'public-agent:' + name, name, catalogScope: 'agent', source: 'managed-agent',
        transport: def.transport, enabled: def.managedEnabled, ...policy, reason: explanation[policy.permissionReason] ?? null });
    }
    const policy = scopePolicy(name, shared ? null : 'not_agent_connection');
    rows.push({ id: 'harness:' + def.name, name, catalogScope: shared ? 'agent' : 'application', source: def.origin === 'user' ? 'harness-imported' : 'harness-config',
      transport: def.transport, enabled: shared ? def.managedEnabled : def.enabled, ...policy, ...backend(def),
      reason: explanation[policy.permissionReason] ?? null });
  }
  for (const [name, def] of Object.entries(explicit)) {
    if (name === 'harness' || !keyword(name) || !def || typeof def !== 'object') continue;
    const overridden = effective.has(name);
    const policy = scopePolicy(name, overridden ? 'overridden' : null);
    const matched = Object.values(defs).find((candidate) => candidate.agentName === name && identityMatches(candidate, def));
    rows.push({ id: 'managed-agent:' + name, name, catalogScope: overridden ? 'overridden' : 'agent',
      source: Object.hasOwn(agentCfg.settings?.mcpServers ?? {}, name) ? 'agent' : 'managed-agent', enabled: def.enabled !== false,
      transport: def.url || def.httpUrl || /^(?:http|streamable-http|sse)$/i.test(def.transport ?? def.type) ? 'http' : def.command ? 'stdio' : null,
      ...policy, reason: explanation[policy.permissionReason] ?? null,
      ...(matched ? backend(matched) : {}) });
  }
  for (const { name, status } of facilities?.mcp ?? []) {
    if (name === 'harness') continue;
    const matches = rows.filter((row) => row.name === name && row.catalogScope === 'agent');
    if (matches.length === 1) matches[0].reported = status;
    else rows.push({ id: 'provider:' + name, name, source: 'provider', catalogScope: matches.length ? 'overridden' : 'agent', reported: status,
      ...scopePolicy(name, 'observed_only'), reason: explanation.observed_only });
  }
  for (const row of rows) {
    const def = row.connectionRef && defs[row.connectionRef];
    row.scopes.backend = def?.enabled ? { available: true, permissionReason: 'available' }
      : denied(def ? 'backend_disabled' : 'not_backend_connection');
    Object.assign(row, mcpConnectionState(row.reported, row.verified));
  }
  return {
    commands, skills, profiles: (facilities?.profiles ?? []).map(item => profileMetadata(item, agentCfg)), hooks: facilities?.hooks ?? [],
    mcp: rows, scopedOperations: scopedOperationCatalog(config, actor, defs), system: { name: 'harness', reported: facilities?.mcp.find((entry) => entry.name === 'harness')?.status ?? null },
    openSpecCli: !!locate('openspec'), sddStorage: typeof agentCfg.sddStorage === 'string' ? agentCfg.sddStorage : null,
  };
}
