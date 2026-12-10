import fs from 'node:fs';
import { managedMcpDeny } from './launchers.js';
import {
  connectionDefinition, connectionList, credentialField, credentialScope, deleteSecret, loadSecrets, mcpIntegrationRoles,
  secretsFile, secretsSource, serverDefs, serverSettingsView, serversFromFile, setSecret,
} from './mcp-client.js';

export function mcpConfigView(config, mcp) {
  const fromFile = serversFromFile(config);
  const defs = serverDefs(config, fromFile.servers);
  const secrets = loadSecrets(config);
  const denied = new Set(managedMcpDeny(config, defs));
  return {
    system: { name: 'harness', owner: 'runtime', managed: true },
    servers: connectionList(config, defs, secrets).map((server) => {
      const name = server.name;
      const roles = mcpIntegrationRoles(config, name);
      const globalOff = (config.mcpDisabled || []).includes(name);
      const reason = denied.has(name) ? (defs[name].managedEnabled && roles.length ? 'integration-only' : 'disabled') : null;
      const roleExclusions = Object.entries(config.orchestration?.mcpRoleExclude || {})
        .filter(([, list]) => Array.isArray(list) && list.includes(name)).map(([role]) => role);
      return { ...server, id: defs[name].origin + ':' + name, origin: defs[name].origin,
        conflict: defs[name].conflict, roles, roleExclusions, managed: { allowed: !reason, reason },
        backendEditable: roles.length > 0 && !globalOff, ...(defs[name].managedEnabled && roles.length ? { agentEnabled: !denied.has(name) } : {}),
        health: roles.length === 0 ? { state: 'unknown', checkedAt: null } : server.enabled ? mcp.health(name) : { state: 'disabled', checkedAt: null } };
    }),
    // where they come from: the agent's own settings file is read at every start, so its servers come along by
    // themselves; `mcpServersFrom` is null when nobody named the file — the screen then says how to name it
    serversFrom: { configured: config.mcpServersFrom || null, path: fromFile.path, names: Object.keys(fromFile.servers).sort(), error: fromFile.error },
    secrets: {
      path: secretsFile(config),
      source: secretsSource(config), // env:HARNESS_MCP_SECRETS | env:CONSOLE_MCP_SECRETS | config:mcpSecretsFile | default
      exists: fs.existsSync(secretsFile(config)),
      names: [...secrets.values()].map((s) => s.name).sort(),
      writable: !/^env:/.test(secretsSource(config)), // a path from the environment is the operator's, not the screen's
      // how to name a secret so that a server `name` picks it up without a $secret: reference
      ownPrefix: { server: '<сервер>', meaning: 'секреты вида <сервер>/<Имя> уходят серверу в заголовках (http) или в env (stdio)' },
    },
    custom: serverSettingsView(config, fromFile.servers, defs), // config.mcpServers, $secret: refs as written
  };
}

export function registerMcpSettings({ route, config, mcp, persistConfig, schedulePrs, check, fail }) {
  route('GET', '/api/mcp/config', () => mcpConfigView(config, mcp));
  route('POST', '/api/mcp/servers', ({ body }) => {
    check(body, { name: 'string', transport: 'string' });
    const def = connectionDefinition(config, body.name, body);
    persistConfig({ mcpServers: { [body.name]: { ...def, enabled: true, managed: true } } });
    schedulePrs();
    return { name: body.name };
  });
  route('PUT', '/api/mcp/servers/:name', ({ params, body }) => {
    if (!Object.hasOwn(serverDefs(config), params.name) || params.name in Object.prototype || params.name === 'harness') fail(404, 'Сервер не найден');
    if (body.transport) {
      if (body.transport !== config.mcpServers[params.name]?.transport) fail(400, 'Для другого типа подключения добавьте отдельный сервер');
      const def = connectionDefinition(config, params.name, body, true);
      const previous = config.mcpServers[params.name];
      const changed = def.url !== previous.url || def.command !== previous.command ||
        JSON.stringify(def.args || []) !== JSON.stringify(previous.args || []);
      if (changed && connectionList(config).find((row) => row.name === params.name)?.credentials.length) {
        fail(409, 'Перед сменой адреса или команды отключите ключи доступа к этому подключению.');
      }
      persistConfig({ mcpServers: { [params.name]: def } });
      mcp.invalidate(params.name);
      return { name: params.name };
    }
    if (typeof body?.agentEnabled === 'boolean') {
      if (!serverDefs(config)[params.name].managedEnabled) fail(409, 'Доступ к серверу выключен в конфигурации');
      persistConfig({ mcpServers: { [params.name]: { agentEnabled: body.agentEnabled } } });
      return { agentEnabled: !managedMcpDeny(config).includes(params.name) };
    }
    if (typeof body?.backendEnabled === 'boolean') {
      persistConfig({ mcpServers: { [params.name]: { backendEnabled: body.backendEnabled } } });
      mcp.invalidate(params.name);
      schedulePrs();
      return { enabled: serverDefs(config)[params.name].enabled };
    }
    if (typeof body?.enabled !== 'boolean') fail(400, 'Укажите, включён ли сервер');
    persistConfig({ mcpServers: { [params.name]: { enabled: body.enabled } } });
    mcp.invalidate(params.name);
    schedulePrs();
    return { enabled: body.enabled };
  });
  route('GET', '/api/mcp/servers', ({ query }) => mcp.status(undefined, { probe: query.passive !== '1' }));
  /** «Переподключить» у сервиса: initialize + tools/list by the server's own config, with the secrets read now. → its row */
  route('POST', '/api/mcp/servers/:name/reconnect', async ({ params }) => {
    const def = serverDefs(config)[params.name] || fail(404, `MCP-сервер «${params.name}» не настроен (mcpServers)`);
    if (!mcpIntegrationRoles(config, params.name).length) fail(409, 'Этот MCP-сервер подключается из чата агента');
    const row = { name: params.name, enabled: def.enabled, transport: def.transport, ok: false, tools: [] };
    if (!row.enabled) fail(400, `MCP-сервер «${params.name}» выключен (mcpServers.${params.name}.enabled)`);
    try {
      mcp.invalidate(params.name);
      row.tools = (await mcp.listTools(params.name)).map((t) => ({ name: t.name, description: t.description || '' }));
      row.ok = true;
      mcp.recordHealth(params.name, true);
    } catch (e) {
      mcp.recordHealth(params.name, false);
      return { ...row, error: e.message, ...(e.problem ? { problem: e.message } : {}) };
    }
    return row;
  });
  route('PUT', '/api/mcp/secrets/:name', ({ params, body }) => {
    // the screen names a secret `<сервер>/<Заголовок>`; the older shape `{ key, value }` says the same with the server
    // from the URL, so a secret stays scoped to its server either way
    const name = typeof body?.key === 'string' && body.key.trim() && !params.name.includes('/') ? `${params.name}/${body.key.trim()}` : params.name;
    const fileWritable = !/^env:/.test(secretsSource(config));
    if (!fileWritable && (body.source === 'value' || body.source === undefined)) fail(403, 'MCP secrets file is managed by the operator');
    if (body.source !== undefined) {
      const field = credentialField(config, params.name, body);
      const scope = credentialScope(serverDefs(config)[params.name]);
      const scopedName = scope + '/' + body.key;
      if (body.source === 'value') {
        if (!setSecret(config, scopedName, body.value)) fail(400, 'Invalid secrets file');
      }
      persistConfig({ mcpCredentialFields: { [scope]: { [body.key]: field } } });
      mcp.invalidate(params.name);
      return { name: scopedName };
    }
    const { value } = check(body, { value: 'string' });
    if (!setSecret(config, name, value)) return fail(400, `файл секретов ${secretsFile(config)} — некорректный JSON, правку отклонили, чтобы его не потерять`);
    mcp.invalidate(name.split('/')[0]);
    return { name: name.trim(), names: [...loadSecrets(config).values()].map((s) => s.name).sort() };
  });
  route('DELETE', '/api/mcp/secrets/:name', ({ params }) => {
    if (/^env:/.test(secretsSource(config))) fail(403, 'MCP secrets file is managed by the operator');
    deleteSecret(config, params.name);
    mcp.invalidate(params.name.split('/')[0]);
    return { names: [...loadSecrets(config).values()].map((s) => s.name).sort() };
  });
  /** «Проверить» у своего сервера: initialize + tools/list with the definition as typed (secrets resolved). */
  route('POST', '/api/mcp/check', async ({ body }) => {
    check(body, { name: 'string', transport: 'string?', url: 'string?', command: 'string?', args: 'array?', timeoutMs: 'number?' });
    const name = body.name.trim();
    const definition = connectionDefinition(config, name, { ...body, transport: body.transport || (body.command ? 'stdio' : 'http') });
    const tools = await mcp.probe({ ...definition, name, timeoutMs: Math.max(1000, Math.min(15000, body.timeoutMs || 15000)) })
      .catch((e) => fail(e.status || 502, e.message));
    return { name: body.name.trim(), ok: true, tools };
  });
}
