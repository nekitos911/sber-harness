import fs from 'node:fs';
import { agentMcpServersFor, managedMcpDeny, publicAgentMcp } from './launchers.js';
import {
  connectionDefinition, connectionList, credentialField, credentialScope, deleteSecret, loadSecrets, mcpIntegrationRoles,
  secretsFile, secretsSource, serverDefs, serverSettingsView, serversFromFile, setSecret,
} from './mcp-client.js';

export function mcpConfigView(config, mcp) {
  const fromFile = serversFromFile(config);
  const secrets = loadSecrets(config);
  const defs = serverDefs(config, fromFile.servers, secrets);
  const denied = new Set(managedMcpDeny(config, defs));
  const projected = agentMcpServersFor(config, { definitions: defs });
  return {
    system: { name: 'harness', owner: 'runtime', managed: true },
    servers: connectionList(config, defs, secrets).map((server) => {
      const name = server.name;
      const roles = mcpIntegrationRoles(config, name);
      const def = defs[name];
      const agentName = def.agentName;
      const globalOff = (config.mcpDisabled || []).includes(name) || (config.mcpDisabled || []).includes(agentName);
      const hostOnly = def.conflict && def.origin === 'local';
      const reason = denied.has(agentName) ? 'disabled' : hostOnly ? 'host-only' : null;
      const inherited = def.origin === 'user' || def.providerShadow;
      const agentAvailable = !hostOnly && (inherited || !!projected[agentName]);
      const explicit = config.agentMcpServers?.[agentName];
      const canOptIn = !hostOnly && !globalOff && (inherited || !!(explicit && explicit.enabled !== false) ||
        !!publicAgentMcp({ ...def, agentEnabled: true }));
      const roleExclusions = Object.entries(config.orchestration?.mcpRoleExclude || {})
        .filter(([, list]) => Array.isArray(list) && list.includes(agentName)).map(([role]) => role);
      return { ...server, id: defs[name].origin + ':' + name, origin: defs[name].origin,
        conflict: def.conflict, roles, roleExclusions, agentName, agentAvailable,
        managed: { allowed: !reason && agentAvailable, reason },
        backendEditable: !globalOff, agentEditable: canOptIn,
        ...(canOptIn ? { agentEnabled: !denied.has(agentName) && agentAvailable } : {}),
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
      const previous = config.mcpServers[params.name];
      const definition = body.transport === 'stdio' && body.args === undefined ? { ...body, args: previous.args ?? [] } : body;
      const def = connectionDefinition(config, params.name, definition, true);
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
      const def = serverDefs(config)[params.name];
      const name = def.agentName;
      if ((config.mcpDisabled ?? []).includes(name) || def.conflict && def.origin === 'local') fail(409, 'Это подключение приложения. Выберите строку подключения агента.');
      persistConfig({ mcpServers: { [name]: { agentEnabled: body.agentEnabled } } });
      return { agentEnabled: !managedMcpDeny(config).includes(name) };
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
    const keyed = typeof body?.key === 'string' && body.key.trim() && !params.name.includes('/');
    const name = keyed ? credentialScope(serverDefs(config)[params.name] ?? { name: params.name }) + '/' + body.key.trim() : params.name;
    const { value } = check(body, { value: 'string' });
    if (!setSecret(config, name, value)) return fail(400, `файл секретов ${secretsFile(config)} — некорректный JSON, правку отклонили, чтобы его не потерять`);
    mcp.invalidate(keyed ? params.name : name.split('/')[0]);
    return { name: name.trim(), names: [...loadSecrets(config).values()].map((s) => s.name).sort() };
  });
  route('DELETE', '/api/mcp/secrets/:name', ({ params, query }) => {
    if (/^env:/.test(secretsSource(config))) fail(403, 'Файл ключей меняет оператор');
    if (query.key !== undefined) {
      credentialField(config, params.name, { key: query.key, source: 'none' });
      const def = serverDefs(config)[params.name];
      const scope = credentialScope(def);
      const name = scope + '/' + query.key;
      const stored = [...loadSecrets(config).values()].find((item) => item.name.toLowerCase() === name.toLowerCase());
      if (!stored) fail(404, 'Сохранённый ключ подключения не найден');
      const fields = connectionList(config).find((row) => row.name === params.name)?.credentials ?? [];
      const key = fields.find((item) => (def.transport === 'http' ? item.key.toLowerCase() === query.key.toLowerCase() : item.key === query.key))?.key ?? query.key;
      persistConfig({ mcpCredentialFields: { [scope]: { [key]: null } } });
      mcp.invalidate(params.name);
      deleteSecret(config, stored.name);
      if ([...loadSecrets(config).values()].some((item) => item.name.toLowerCase() === name.toLowerCase())) fail(500, 'Ключ больше не передаётся, но удалить его из файла не удалось');
      return { removed: true };
    }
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
