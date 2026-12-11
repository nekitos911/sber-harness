import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.js';
import { redactHistory } from './acp-recovery.js';
import { agentMcpServersFor, cliReadsMcpFile, gigacodeFacilities, managedMcpDeny, mcpSessionRole, profileMcpExclusions, restrictedMcp, roleMcpExclusions } from './launchers.js';
import { credentialScope, loadSecrets, mcpIntegrationRoles, sameMcpConnection, serverDefs } from './mcp-client.js';
import { parseProfile } from './orchestration.js';
import { scopedOperationCatalog } from './integrations/bound-source.js';
import { locate } from './runner.js';
import { taskSkillCatalog } from './sdd-workflows.js';

const label = (value) => typeof value === 'string' ? redactHistory(value).replace(/\s+/g, ' ').trim().slice(0, 180) : undefined;
const keyword = (value) => typeof value === 'string' && /^[\w.:\-]{1,100}$/.test(value) ? value : undefined;
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

function sourceOf(file, configured, cwd, projectDirs) {
  if (projectDirs.some((root) => within(root, file))) return 'project';
  if (typeof configured === 'string') {
    try { if (within(fs.realpathSync(path.resolve(cwd ?? '.', expandHome(configured))), file)) return 'configured'; } catch {}
  }
  if (within(os.homedir(), file)) return 'user';
  return undefined;
}

function profileMetadata(item) {
  if (!item.file) return item;
  let fd;
  try {
    fd = fs.openSync(item.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) return item;
    const bytes = Buffer.alloc(4096);
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, null));
    const { meta } = parseProfile(text);
    return { ...item, description: label(meta.description), model: keyword(meta.model), role: keyword(meta.role),
      approvalMode: keyword(meta.approvalMode), tools: Array.isArray(meta.tools) ? meta.tools.map(keyword).filter(Boolean).slice(0, 24) : [] };
  } catch { return item; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function installedProfiles({ agentCfg, cwd, projectDirs, session }) {
  return gigacodeFacilities({ agentCfg, cwd, projectDirs, session, extensions: true }).profiles.map(profileMetadata);
}

export function extensionCatalog({ config, mcp, agentId, agentCfg, session, cwd, projectDirs, workspaceId, tools }) {
  const facilities = agentCfg.launcher === 'gigacode'
    ? gigacodeFacilities({ agentCfg, session, cwd, projectDirs, extensions: true }) : null;
  const skills = taskSkillCatalog({ cwd, agentCfg, projectDirs }).map(({ resource, metadata }) => ({
    name: resource.name, file: resource.file, description: label(metadata?.description),
    source: sourceOf(resource.file, agentCfg.skillsDir, cwd, projectDirs),
    enabled: metadata?.enabled !== 'false' && metadata?.disabled !== 'true',
  }));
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
  const deny = new Set(managedMcpDeny(config, defs));
  const declarations = facilities?.mcpDefinitions ?? [];
  const projected = agentMcpServersFor(config, {
    agentCfg: { ...agentCfg, mcpExclude: [], settings: { mcpServers: agentCfg.settings?.mcpServers } }, cwd, definitions: defs,
    // Classify the connection before applying the selected workspace's exclusions in scopePolicy.
    inheritedSettings: nativeSettings.map(settings => ({ mcpServers: settings.mcpServers ?? settings.mcp?.servers })),
  });
  const actor = session ?? { kind: 'chat', agent: agentId, role: 'solo', cwd, workspaceId };
  const chatDenied = new Set(roleMcpExclusions(config, actor));
  const teamDenied = new Set(roleMcpExclusions(config, { role: 'worker' }));
  const profileDenied = new Set(profileMcpExclusions(agentCfg));
  const teamOff = new Set(config.orchestration?.subagentMcpExclude ?? []);
  const sourceDenied = new Set(nativeSettings.flatMap((settings) =>
    [settings.mcp?.excluded, settings.excludeMCPServers].flatMap((list) => Array.isArray(list) ? list : [])));
  const restricted = restrictedMcp(actor, agentCfg);
  const deniedReason = (name) => {
    if (chatDenied.has(name)) return 'Исключён для роли: ' + mcpSessionRole(actor);
    if (restricted) return 'Прямой доступ ограничен режимом сессии';
    if (sourceDenied.has(name) || profileDenied.has(name)) return 'Исключён настройками профиля, пользователя или проекта';
    if (session?.parentId && teamOff.has(name) && !session.mcpInclude?.includes(name)) return 'Исключён настройками команды';
    return 'Закрыт действующей политикой агента';
  };
  const scopePolicy = (name, effective) => {
    const allowed = effective && !restricted && !deny.has(name) && !sourceDenied.has(name);
    const chatConfigurable = allowed && !chatDenied.has(name);
    const available = chatConfigurable && !profileDenied.has(name);
    const teamConfigurable = available && !teamDenied.has(name);
    return { available: available && !(session?.parentId && teamOff.has(name) && !session.mcpInclude?.includes(name)),
      workerAvailable: teamConfigurable && !teamOff.has(name), chatConfigurable, teamConfigurable };
  };

  const inherited = declarations.filter((entry) => entry.source !== 'agent');
  const effective = new Map(inherited.map((entry) => [entry.name, entry]));
  const explicit = { ...config.agentMcpServers, ...agentCfg.settings?.mcpServers };
  const rows = inherited.map(({ definition: _definition, ...entry }, index) => {
    const wins = effective.get(entry.name) === inherited[index] && !Object.hasOwn(explicit, entry.name);
    const policy = scopePolicy(entry.name, entry.enabled && wins);
    return { ...entry, id: 'cli:' + index + ':' + entry.name, catalogScope: wins ? 'agent' : 'overridden', ...policy,
      reason: !entry.enabled ? 'Выключен в этом источнике' : !wins ? 'Действует другая запись' :
        !policy.available ? deniedReason(entry.name) : null };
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
    const active = !Object.hasOwn(explicit, name) && def.name === name && !!projected[name];
    const policy = scopePolicy(name, active);
    rows.push({ id: 'harness:' + def.name, name, catalogScope: active ? 'agent' : 'application', source: def.origin === 'user' ? 'harness-imported' : 'harness-config',
      transport: def.transport, enabled: def.enabled, ...policy, ...backend(def),
      reason: deny.has(name) ? 'Выключен для агентов' : !active ? 'Отдельное подключение приложения' : !policy.available ? deniedReason(name) : null });
  }
  for (const [name, def] of Object.entries(explicit)) {
    if (name === 'harness' || !keyword(name) || !def || typeof def !== 'object') continue;
    const policy = scopePolicy(name, !!projected[name]);
    const matched = Object.values(defs).find((candidate) => candidate.agentName === name && identityMatches(candidate, def));
    rows.push({ id: 'managed-agent:' + name, name, catalogScope: 'agent', source: 'managed-agent', enabled: def.enabled !== false,
      transport: def.url || def.httpUrl || /^(?:http|streamable-http|sse)$/i.test(def.transport ?? def.type) ? 'http' : def.command ? 'stdio' : null,
      ...policy, reason: def.enabled === false ? 'Выключен в этом источнике' : !policy.available ? deniedReason(name) : null,
      ...(matched && policy.chatConfigurable ? backend(matched) : {}) });
  }
  for (const { name, status } of facilities?.mcp ?? []) {
    if (name === 'harness') continue;
    const matches = rows.filter((row) => row.name === name && row.catalogScope === 'agent');
    if (matches.length === 1) matches[0].reported = status;
    else rows.push({ id: 'provider:' + name, name, source: 'provider', catalogScope: matches.length ? 'overridden' : 'agent', reported: status,
      available: false, workerAvailable: false, chatConfigurable: false, teamConfigurable: false, reason: matches.length ? 'CLI не указал источник' : null });
  }
  return {
    commands, skills, profiles: (facilities?.profiles ?? []).map(profileMetadata), hooks: facilities?.hooks ?? [],
    mcp: rows, scopedOperations: scopedOperationCatalog(config, actor, defs), system: { name: 'harness', reported: facilities?.mcp.find((entry) => entry.name === 'harness')?.status ?? null },
    openSpecCli: !!locate('openspec'), sddStorage: typeof agentCfg.sddStorage === 'string' ? agentCfg.sddStorage : null,
  };
}
