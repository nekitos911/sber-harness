// Console-level MCP client: the harness itself calls MCP servers (task tracker, PR service).
// Servers: config.mcpServers merged over the mcpServers of config.mcpServersFrom (~/.gigacode/settings.json,
// env CONSOLE_MCP_SETTINGS). Transports: stdio (newline-delimited JSON-RPC) and streamable HTTP (POST; JSON or
// SSE response; Mcp-Session-Id). Reads share a connection. Writes use a fresh connection and are never replayed.
// Secrets (docs/ARCHITECTURE.md "Console MCP"): resolved at call time, never logged or returned by an API.
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { Agent } from 'undici';
import { createParser } from 'eventsource-parser';
import { deepMerge, expandHome } from './config.js';
import { readRpcFrames, rpcWrite, RPC_MAX_BYTES, validRpcMessage } from './rpc-frames.js';
import { resolveCommand, endChild, spawnOptions } from './runner.js';

const PROTOCOL = '2025-06-18';
const CLIENT_INFO = { name: 'sber-harness', version: '0.1.0' };
const fail = (status, message, extra = {}) => { throw Object.assign(new Error(message), { status, ...extra }); };

/** fetch() throws a bare «fetch failed»; the reason (refused, DNS, reset, proxy, expired certificate) is only in `cause`. */
export function networkReason(e) {
  for (let c = e?.cause, depth = 0; c && depth < 4; c = c.cause, depth++) {
    if (typeof c.code === 'string') return c.code === 'CERT_HAS_EXPIRED' ? 'срок сертификата сервера истёк' : c.code;
    const inner = c.errors?.find?.((x) => x?.code || x?.message);
    if (inner) return inner.code || inner.message;
    if (c.message) return c.message;
  }
  return e?.message || String(e);
}

/**
 * The machine's own trust, for a root that is not in Node's bundle: `mcpCa` / `mcpCaFile` (PEM text or a file, one per
 * server or for all) and `rejectUnauthorized` on a server definition (the explicit opt-out). The OS store is trusted by
 * default when it has roots Node's bundle lacks (a corporate root installed by policy — SberCA Root Ext): no PEM file to
 * configure. Returns undefined only when nothing adds to the bundle: plain fetch follows it — passing an explicit `ca`
 * array REPLACES that bundle in undici, so the bundle always comes along with whatever is added.
 */
export function tlsDispatcher(cfg = {}, config = {}, { store = systemRootCertificates() } = {}) {
  const files = [config.mcpCaFile, cfg.caFile].filter(Boolean).map((f) => path.resolve(config.root || process.cwd(), expandHome(f)));
  const pems = [config.mcpCa, cfg.ca].flat().filter((p) => typeof p === 'string' && p.trim());
  const rejectUnauthorized = cfg.rejectUnauthorized !== false;
  const bundle = tlsRootCertificates();
  // the OS store trusts more than Node's bundle (a corporate root installed by policy, like a bank's): trust it by
  // default, as a browser does — no PEM file to hand out to every new user
  const own = new Set(bundle);
  const wider = store.some((c) => !own.has(c));
  if (rejectUnauthorized && !files.length && !pems.length && !wider) return undefined;
  // an explicit ca list replaces undici's trust: the bundle always comes along with the store
  const ca = [...new Set([...store, ...bundle])];
  for (const f of files) {
    const pem = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) fail(500, `MCP TLS: в ${f} нет PEM-сертификата`);
    ca.push(pem);
  }
  ca.push(...pems);
  return new Agent({ connect: { ca, rejectUnauthorized } });
}

/** Root certificates Node trusts by itself ({@link tls.rootCertificates}); node:https does not export them. */
export const tlsRootCertificates = () => tls.rootCertificates || [];

/** Roots from the OS store (Windows, macOS, Linux). Node 22.9+ has them; before that the platform store is invisible. */
export const systemRootCertificates = () => {
  try {
    return tls.getCACertificates?.('system') || [];
  } catch {
    return [];
  }
};

/** Tool result -> value: structuredContent, else JSON of the first text content, else that text. */
export function toolResultValue(result) {
  if (result?.structuredContent !== undefined) return unwrapTextEnvelope(result.structuredContent);
  const text = Array.isArray(result?.content) ? result.content.find((c) => c.type === 'text')?.text : undefined;
  if (text === undefined) return result;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  return unwrapTextEnvelope(value);
}

/**
 * Some HTTP servers (onework) report a markdown answer TWICE: as content[{type:"text",text}] and as structuredContent
 * {"result":[{...}]}. The envelope is not data the callers can map, so the inner text (or its JSON) is returned instead;
 * otherwise every markdown parser sees a JSON wrapper and comes out empty.
 */
function unwrapTextEnvelope(value) {
  const inner = Array.isArray(value?.result) && value.result.every((c) => c?.type === 'text') && !Array.isArray(value.content)
    ? value.result.find((c) => typeof c?.text === 'string')?.text
    : undefined;
  if (typeof inner !== 'string') return value;
  try {
    return JSON.parse(inner);
  } catch {
    return inner;
  }
}

// ---- secrets ----

export function secretsFile(config) {
  const fromEnv = process.env.HARNESS_MCP_SECRETS || process.env.CONSOLE_MCP_SECRETS;
  if (fromEnv) return path.resolve(expandHome(fromEnv));
  if (config.mcpSecretsFile) return path.resolve(config.root, expandHome(config.mcpSecretsFile));
  return path.join(config.dataDir, 'mcp-secrets.json');
}

/** Where the secrets file path comes from: an env var wins over the config key, which wins over the default. */
export function secretsSource(config) {
  if (process.env.HARNESS_MCP_SECRETS) return 'env:HARNESS_MCP_SECRETS';
  if (process.env.CONSOLE_MCP_SECRETS) return 'env:CONSOLE_MCP_SECRETS';
  if (config.mcpSecretsFile) return 'config:mcpSecretsFile';
  return 'default';
}

const canon = (name) => String(name).replace(/\//g, '_').toLowerCase()

/** The server a bare secret name belongs to (the screen sends `<сервер>/<Заголовок>` for a server added here). */
const serverOf = (config, name) =>
  Object.keys(serverDefs(config))
    .sort((a, b) => b.length - a.length)
    .find((n) => name.toLowerCase().startsWith(n.toLowerCase() + '_'));

export function credentialScope(def) {
  return def.credentialScope ?? (def.conflict ? 'local/' + def.name : def.name);
}

function scopedSecrets(secrets, owners, server) {
  const own = Object.create(null);
  for (const { name, value } of secrets.values()) {
    if (server.includes('/')) {
      const prefix = server.toLowerCase() + '/';
      if (name.toLowerCase().startsWith(prefix)) own[name.slice(prefix.length)] = value;
      continue;
    }
    const slash = name.indexOf('/');
    if (/^(?:local|user)\//i.test(name) && name.indexOf('/', slash + 1) >= 0) continue;
    const owner = slash >= 0 ? name.slice(0, slash) : owners.find((n) => name.toLowerCase().startsWith(n.toLowerCase() + '_'));
    if (owner?.toLowerCase() === server.toLowerCase()) own[name.slice(owner.length + 1)] = value;
  }
  return own;
}

export function credentialField(config, name, body) {
  const def = serverDefs(config)[name];
  if (!def || name === 'harness') fail(404, 'Unknown MCP server');
  if (typeof body.key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,80}$/.test(body.key) || body.key in Object.prototype) fail(400, 'Invalid credential field');
  if (body.source === 'none') return null;
  if (body.source === 'env') {
    if (typeof body.variable !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(body.variable) || (body.bearer && def.transport !== 'http')) fail(400, 'Invalid credential environment binding');
    return (body.bearer ? 'Bearer ' : '') + '${env:' + body.variable + '}';
  }
  if (body.source === 'value') {
    if (body.bearer && def.transport !== 'http') fail(400, 'Bearer доступен для HTTP');
    return (body.bearer ? 'Bearer ' : '') + '$secret:' + credentialScope(def) + '/' + body.key;
  }
  fail(400, 'Invalid credential source');
}

function credentialFields(config, def) {
  return mergedFields(def.transport, def.transport === 'http' ? def.headers : def.env, config.mcpCredentialFields?.[credentialScope(def)]);
}

export function connectionList(config, defs = serverDefs(config), secrets = loadSecrets(config)) {
  const owners = [...new Set(Object.values(defs).map((def) => def.agentName))].sort((a, b) => b.length - a.length);
  return Object.entries(defs).filter(([name]) => name !== 'harness').map(([name, def]) => {
    const fields = credentialFields(config, def);
    const keys = mergedFields(def.transport, scopedSecrets(secrets, owners, credentialScope(def)), fields);
    const credentials = Object.entries(keys).filter(([, v]) => v !== null).map(([key]) => {
      const ref = /^(Bearer )?\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(fields?.[key] ?? '');
      return ref ? { key, variable: ref[2], bearer: !!ref[1] } : { key,
        ...(fields?.[key]?.startsWith?.('Bearer $secret:') ? { bearer: true } : {}) };
    });
    const scope = credentialScope(def).toLowerCase() + '/';
    const storedCredentialKeys = [...secrets.values()].filter(({ name }) => name.toLowerCase().startsWith(scope))
      .map(({ name }) => name.slice(scope.length)).filter((key) => /^[A-Za-z_][A-Za-z0-9_-]{0,80}$/.test(key));
    return { name, enabled: def.enabled, transport: def.transport, local: Object.hasOwn(config.mcpServers || {}, name), editable: config.mcpServers?.[name]?.managed === true, credentials, storedCredentialKeys, hasArgs: Array.isArray(def.args) && def.args.length > 0 };
  });
}

function mergedFields(transport, own, configured) {
  // HTTP field names ignore case. Keep the configured spelling and its precedence.
  const fields = new Map();
  for (const [key, value] of [...Object.entries(own || {}), ...Object.entries(configured || {})]) {
    fields.set(transport === 'http' ? key.toLowerCase() : key, [key, value]);
  }
  return Object.fromEntries(fields.values());
}

/** Secrets file -> Map(canonical name -> { name, value }). JSON map, `name=value` lines, or one bare value. */
export function loadSecrets(config) {
  const secrets = new Map();
  let text = '';
  try { text = readSecretsFile(secretsFile(config)).replace(/^﻿/, '').trim(); } catch {}
  const add = (name, value) => {
    if (name && typeof value === 'string') secrets.set(canon(name), { name: name.trim(), value });
  };
  if (text.startsWith('{')) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(text))) add(k, v);
    } catch {
      console.error(`[mcp] secrets file ${secretsFile(config)} is not valid JSON`);
    }
    return secrets;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length === 1 && !lines[0].includes('=')) add('onework/Authorization', lines[0]);
  else for (const l of lines) if (l.includes('=')) add(l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim());
  return secrets;
}

/** Update one scoped credential without returning values or replacing unrelated entries. */
export function saveServerSecret(config, name, key, value) {
  const def = serverDefs(config)[name];
  if (!def || name in Object.prototype || name === 'harness') fail(404, 'Сервер не найден');
  if (typeof key !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,100}$/.test(key) || key in Object.prototype ||
      typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) fail(400, 'Укажите имя и значение секрета в одну строку');
  if (!setSecret(config, credentialScope(def) + '/' + key, value)) fail(400, 'Исправьте существующий файл секретов');
}

/** A new local connection has its own name, so it cannot inherit credentials from a namesake. */
export function connectionDefinition(config, name, body, edit = false) {
  // `in` also sees Object.prototype's own keys (constructor), which a plain name check has to keep out
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(name) || name === 'harness' || ['constructor', 'prototype', '__proto__'].includes(name)) fail(400, 'Имя сервера может содержать буквы латиницы, цифры, точку и дефис');
  if (edit && !config.mcpServers[name]?.managed) fail(400, 'Этот сервер задан во внешней конфигурации');
  if (!edit && Object.keys(serverDefs(config)).some((n) => n.toLowerCase() === name.toLowerCase())) fail(409, 'Сервер с таким именем уже существует');
  if (body.transport === 'http') {
    let url;
    try { url = new URL(body.url); } catch { fail(400, 'Введите полный HTTP(S)-адрес MCP'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /\$/.test(url.href)) fail(400, 'Укажите HTTP(S)-адрес без учётных данных, параметров и фрагмента');
    return { transport: 'http', url: url.href };
  }
  if (body.transport !== 'stdio' || typeof body.command !== 'string' || !body.command.trim() || !Array.isArray(body.args) || !body.args.every((arg) => typeof arg === 'string')) fail(400, 'Укажите команду и аргументы для stdio');
  return { transport: 'stdio', command: body.command.trim(), args: body.args };
}

/** Every secret as MCP_SECRET_<NAME> ("/" -> "_"), for stdio MCP children and agent processes. */
export function secretEnv(config) {
  const env = {};
  for (const { name, value } of loadSecrets(config).values()) env[`MCP_SECRET_${name.replace(/\//g, '_')}`] = value;
  return env;
}

const envReferences = (value) => [...(JSON.stringify(value ?? {}) || '').matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((hit) => hit[1]);

export function mcpChildEnv(config, env, requested = {}, definitions = serverDefs(config || {})) {
  const owners = new Map();
  for (const def of Object.values(definitions)) {
    const own = config.mcpServers?.[def.name];
    const declared = mergedFields(def.transport, def.transport === 'http' ? own?.headers : own?.env,
      config.mcpCredentialFields?.[credentialScope(def)]);
    for (const name of envReferences(declared)) {
      const key = name.toUpperCase();
      if (!owners.has(key)) owners.set(key, new Set());
      owners.get(key).add(def.agentName);
    }
  }
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const upper = key.toUpperCase();
    if (upper.startsWith('MCP_SECRET_') || ['HARNESS_TOKEN', 'HARNESS_CREDENTIAL_EXCHANGE', 'HARNESS_MCP_SECRETS', 'CONSOLE_MCP_SECRETS'].includes(upper)) return false;
    const servers = owners.get(upper);
    if (!servers) return true;
    if (servers.size !== 1) return false;
    const [owner] = servers;
    return envReferences(requested[owner]).some((name) => name.toUpperCase() === upper);
  }));
}

const dpapiCache = new Map();
const DPAPI_HEADER = 'dpapi:v1\n';

function dpapi(operation, input) {
  if (process.platform !== 'win32') fail(424, 'Для этого файла секретов нужен профиль Windows');
  const program = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$data = [Console]::In.ReadToEnd()',
    operation === 'protect'
      ? '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($data), $null, "CurrentUser")))'
      : '[Console]::Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($data), $null, "CurrentUser")))',
  ].join('; ');
  const command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', program], {
    input, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || (operation === 'protect' && !result.stdout)) fail(424, 'Windows DPAPI не смог открыть хранилище секретов');
  return result.stdout;
}

function readSecretsFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.startsWith(DPAPI_HEADER)) return raw;
  const cached = dpapiCache.get(file);
  if (cached?.raw === raw) return cached.value;
  const value = dpapi('unprotect', raw.slice(DPAPI_HEADER.length).trim());
  dpapiCache.set(file, { raw, value });
  return value;
}

function replaceSecretsFile(config, file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    let encrypted = false;
    try {
      const current = fs.readFileSync(file, 'utf8');
      encrypted = current.startsWith(DPAPI_HEADER);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const raw = encrypted || config.mcp?.protectSecrets ? DPAPI_HEADER + dpapi('protect', data) + '\n' : data;
    fs.writeFileSync(tmp, raw, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    dpapiCache.delete(file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

const SECRET_NAME = /^[\w.\-/]{1,80}$/;

/**
 * Adds or replaces one secret in the secrets file, keeping the file's format: a JSON map stays JSON, `name=value`
 * lines stay lines. Returns false when the file is JSON but broken — such a file is never overwritten.
 */
export function setSecret(config, name, value) {
  let clean = String(name).trim();
  if (!SECRET_NAME.test(clean)) fail(400, 'имя секрета: буквы, цифры и . - _ / (например sourcecontrol/Authorization)');
  if (typeof value !== 'string' || !value.trim()) fail(400, 'значение секрета пустое');
  // a `name=value` file holds one value per line: a line break would inject another secret
  if (/[\r\n\0]/.test(value)) fail(400, 'значение секрета — одна строка, без переводов строк');
  const file = secretsFile(config);
  let text = '';
  try { text = readSecretsFile(file).replace(/^﻿/, ''); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const json = text.trim().startsWith('{');
  const entries = text.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith('#'));
  if (!json && entries.length === 1 && !entries[0].includes('=')) {
    text = text.replace(entries[0], 'onework/Authorization=' + entries[0].trim());
  }
  // the screen writes `<сервер>/<Заголовок>`; a bare name names the server when the server list makes it unambiguous
  const own = json || clean.includes('/') ? undefined : serverOf(config, clean);
  if (own) clean = `${own}/${clean}`;
  let next;
  if (text.trim().startsWith('{')) {
    let map;
    try { map = JSON.parse(text); } catch { return false; }
    const kept = Object.fromEntries(Object.entries(map).filter(([name]) => name.toLowerCase() !== clean.toLowerCase()));
    next = `${JSON.stringify({ ...kept, [clean]: value }, null, 2)}\n`;
  } else {
    const kept = text.split(/\r?\n/).filter((l) => l.trim() && l.split('=')[0].trim().toLowerCase() !== clean.toLowerCase());
    next = `${[...kept, `${clean}=${value}`].join('\n')}\n`;
  }
  replaceSecretsFile(config, file, next);
  return true;
}

/** Removes one secret by name, keeping the file's format. Missing file or broken JSON: nothing to do. */
export function deleteSecret(config, name) {
  let clean = String(name).trim();
  const file = secretsFile(config);
  let text = '';
  try { text = readSecretsFile(file).replace(/^﻿/, ''); } catch { return; }
  if (text.trim().startsWith('{')) {
    let map;
    try { map = JSON.parse(text); } catch { return; }
    for (const key of Object.keys(map)) if (key.toLowerCase() === clean.toLowerCase()) delete map[key];
    replaceSecretsFile(config, file, JSON.stringify(map, null, 2) + '\n');
    return;
  }
  if (!clean.includes('/')) {
    const own = serverOf(config, clean);
    if (own) clean = `${own}/${clean}`;
  }
  const entries = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const legacy = clean.toLowerCase() === 'onework/authorization' && entries.length === 1 && !entries[0].includes('=') ? entries[0] : null;
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && l.split('=')[0].trim().toLowerCase() !== clean.toLowerCase() && l.trim() !== legacy);
  replaceSecretsFile(config, file, lines.length ? `${lines.join('\n')}\n` : '');
}

/** Replaces ${env:NAME}, ${secret:scope/header}, $secret:scope/header in every string of `value`. */
function resolveRefs(value, secrets, env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{env:([^}]+)\}|\$\{secret:([^}]+)\}|\$secret:([\w.\-/]+)/g, (m, envName, s1, s2) => {
      const name = envName || s1 || s2;
      const v = envName && env[envName] !== undefined ? env[envName] : secrets.get(canon(name))?.value;
      if (v === undefined) fail(424, `нет секрета ${name}`, { problem: true });
      return v;
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, secrets, env));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, secrets, env)]));
  return value;
}

// ---- server definitions ----

/** A declaration or grant is not a successful connection. Only reuse checks attached to the same endpoint. */
export function mcpConnectionState(reported, verified) {
  if (['connected', 'disconnected', 'failed'].includes(reported)) return { connectionState: reported,
    connectionReason: reported === 'connected' ? 'available' : 'connection_failed', connectionSource: 'provider_report' };
  if (verified?.checkedAt && ['ready', 'unavailable'].includes(verified.state)) {
    return { connectionState: verified.state === 'ready' ? 'connected' : 'failed', connectionReason: verified.state === 'ready' ? 'available' : 'connection_failed', connectionSource: 'backend_probe' };
  }
  if (reported === 'configured') return { connectionState: 'configured', connectionReason: 'connection_unknown', connectionSource: 'provider_report' };
  return { connectionState: 'unknown', connectionReason: 'connection_unknown', connectionSource: 'not_checked' };
}

export function mcpIntegrationRoles(config, name) {
  return ['tasks', 'pr'].filter((kind) => config.integrations?.[kind]?.server === name);
}

function mcpTransport(def) {
  if (def.transport) return /^(http|streamable-http|sse)$/i.test(def.transport) ? 'http' : 'stdio';
  return /^(http|streamable-http|sse)$/i.test(def.type ?? '') || def.httpUrl || (def.url && !def.command) ? 'http' : 'stdio';
}

export function sameMcpConnection(a, b) {
  if (!a || !b || mcpTransport(a) !== mcpTransport(b)) return false;
  const http = mcpTransport(a) === 'http';
  const fields = (def) => Object.entries((http ? def.headers : def.env) ?? {})
    .map(([key, value]) => [http ? key.toLowerCase() : key, value]).sort(([x], [y]) => x.localeCompare(y));
  if (JSON.stringify(fields(a)) !== JSON.stringify(fields(b))) return false;
  const endpoint = (def) => URL.parse(def.url || def.httpUrl)?.href ?? (def.url || def.httpUrl);
  return http ? endpoint(a) === endpoint(b)
    : a.command === b.command && JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []);
}

export function serverDefs(config, fromFile = serversFromFile(config).servers, secrets) {
  const defs = Object.create(null);
  const localServers = config.mcpServers ?? {};
  const globallyOff = new Set(config.mcpDisabled ?? []);
  let storedScopes;
  const bind = (ref, agentName, cfg, origin, metadata = {}) => {
    defs[ref] = { ...cfg, ...metadata, name: ref, agentName, origin, transport: mcpTransport(cfg), url: cfg.url || cfg.httpUrl,
      enabled: !globallyOff.has(ref) && !globallyOff.has(agentName) && (cfg.backendEnabled ?? cfg.enabled) !== false,
      managedEnabled: !globallyOff.has(agentName) && (cfg.agentEnabled ?? cfg.enabled) !== false };
  };
  for (const name of new Set([...Object.keys(fromFile), ...Object.keys(localServers)])) {
    if (name === 'harness' || name in Object.prototype || name.startsWith('user:')) continue;
    const local = localServers[name];
    const imported = fromFile[name];
    const ownsConnection = !!(local?.command || local?.url || local?.httpUrl);
    const overlap = !!(ownsConnection && imported);
    const ref = 'user:' + name;
    const cfg = ownsConnection ? local : deepMerge(imported || {}, local || {});
    const localScope = 'local/' + name;
    if ((imported || ownsConnection) && !storedScopes) {
      storedScopes = new Set([...(secrets ?? loadSecrets(config)).values()].map(({ name }) => {
        const parts = name.toLowerCase().split('/');
        return ['local', 'user'].includes(parts[0]) ? parts.slice(0, 2).join('/') : parts[0];
      }));
    }
    const scope = overlap || (ownsConnection && (storedScopes?.has(localScope.toLowerCase()) ||
      Object.hasOwn(config.mcpCredentialFields ?? {}, localScope))) ? localScope : name;
    const hasBackendCredentials = Object.hasOwn(config.mcpCredentialFields ?? {}, scope) ||
      storedScopes?.has(scope.toLowerCase()) ||
      (overlap && (Object.hasOwn(config.mcpCredentialFields ?? {}, name) || storedScopes?.has(name.toLowerCase())));
    const distinct = !!imported && (!sameMcpConnection(cfg, imported) || !!hasBackendCredentials);
    // Keep an imported reference valid after changing the local endpoint or credential binding.
    const keepRef = !!imported && (distinct || Object.hasOwn(localServers, ref) || mcpIntegrationRoles(config, ref).length > 0);
    bind(name, name, cfg, distinct || ownsConnection || !imported ? 'local' : 'user', {
      conflict: distinct,
      credentialScope: scope,
      agentEnabled: local?.agentEnabled ?? imported?.agentEnabled,
      providerShadow: distinct || overlap,
      providerEnabled: imported?.enabled,
    });
    if (keepRef) {
      bind(ref, name, { ...imported, backendEnabled: localServers[ref]?.backendEnabled ?? imported.backendEnabled }, 'user', {
        credentialScope: 'user/' + name,
      });
    }
  }
  return defs;
}

/** `mcpServers` of the agent's own settings file (mcpServersFrom); `error` when that file exists but cannot be read. */
export function serversFromFile(config) {
  const from = process.env.CONSOLE_MCP_SETTINGS || config.mcpServersFrom;
  if (!from) return { path: null, servers: {}, error: null };
  const file = path.resolve(config.root, expandHome(from));
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const direct = settings.mcpServers;
    const servers = direct && !Array.isArray(direct) ? direct : settings.mcp?.servers;
    return { path: file, servers: servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {}, error: null };
  } catch (e) {
    if (e.code === 'ENOENT') return { path: file, servers: {}, error: null };
    const reason = e.code || 'invalid JSON';
    console.error('[mcp] mcpServersFrom: ' + reason);
    return { path: file, servers: {}, error: reason };
  }
}

/** Servers the person added in the settings screen (config.mcpServers), with their `$secret:` refs left as written. */
export function serverSettingsView(config, fromFile = serversFromFile(config).servers, defs = serverDefs(config, fromFile)) {
  const references = (fields) => Object.fromEntries(Object.entries(fields || {}).filter(([, value]) =>
    typeof value === 'string' && /^(?:Bearer )?(?:\$\{(?:env|secret):[\w./-]+\}|\$secret:[\w./-]+)$/.test(value)));
  return customServers(config, fromFile, defs).map(({ args: _args, headers, env, url, ...entry }) => {
    let address = '';
    try { const u = new URL(url); address = u.origin + u.pathname; } catch {}
    return { ...entry, url: address, args: [], headers: references(headers), env: references(env) };
  });
}

export function customServers(config, fromFile = serversFromFile(config).servers, defs = serverDefs(config, fromFile)) {
  return Object.entries(config.mcpServers || {}).map(([name, cfg]) => {
    // the switch of a server the settings file defines; that file keeps the rest of its setup
    const own = { enabled: cfg.enabled !== false, args: cfg.args || [], headers: cfg.headers || {}, env: cfg.env || {}, ...(cfg.timeoutMs ? { timeoutMs: cfg.timeoutMs } : {}) };
    const full = { transport: cfg.transport === 'http' ? 'http' : 'stdio', url: cfg.url || '', command: cfg.command || '', ...own };
    if (!fromFile[name]) return { name, ...full };
    const known = defs[name];
    const local = { ...(cfg.command ? { command: cfg.command } : {}), ...(cfg.url ? { url: cfg.url } : {}), ...(cfg.transport ? { transport: cfg.transport } : {}) };
    return { name, transport: known?.transport || full.transport, url: known?.url || '', command: known?.command || '', ...own, ...local, fromFile: true };
  });
}

// ---- transports ----

function redactMcpValues(text, values) {
  const candidates = values.flatMap((value) => typeof value === 'string' && /^(?:Bearer|Basic) /i.test(value)
    ? [value, value.slice(value.indexOf(' ') + 1)] : [value]);
  for (const value of [...new Set(candidates)].filter((value) => typeof value === 'string' && value.length).sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(value, '[redacted]');
  }
  return text;
}

function safeMcpText(config, cfg, message) {
  const values = [...Object.values(cfg?.headers || {}), ...Object.values(cfg?.env || {}),
    ...[...loadSecrets(config).values()].map((item) => item.value)];
  return redactMcpValues(String(message ?? ''), values);
}

function safeMcpError(config, cfg, message) {
  return safeMcpText(config, cfg, message).slice(0, 500);
}

function rpcError(name, err) {
  const kind = err.kind || (err.code === -32601 ? 'unsupported' : 'protocol');
  return Object.assign(new Error('MCP ' + name + ': ' + (err.message || JSON.stringify(err))), { status: 502, kind, ...((['auth', 'permission', 'unsupported'].includes(kind) || err.code === -32602) ? { mutationOutcome: 'rejected' } : {}) });
}

function timeoutError(name, method, ms) {
  return Object.assign(new Error(`MCP ${name}: ${method} — нет ответа за ${ms} мс`), { status: 504, kind: 'timeout' });
}

function stdioTransport(name, cfg, root, disconnected) {
  const { file, args } = resolveCommand(cfg.command);
  const child = spawn(file, [...args, ...(cfg.args || [])], spawnOptions({
    cwd: cfg.cwd ? path.resolve(root, cfg.cwd) : root,
    env: { ...cfg.baseEnv, ...cfg.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  const pending = new Map();
  let seq = 0;
  let stderr = '';
  let dead = false;

  const send = (msg, done = (error) => { if (error) die(error); }) => rpcWrite(child.stdin, msg, done);
  const die = (err) => {
    if (dead) return;
    dead = true;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    disconnected?.();
  };

  readRpcFrames(child.stdout, (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!validRpcMessage(msg)) return;
    if (msg.method && msg.id != null) {
      if (msg.method === 'ping') send({ jsonrpc: '2.0', id: msg.id, result: {} });
      else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
    } else if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(rpcError(name, msg.error));
      else p.resolve(msg.result);
    }
  }, (error) => { die(error); endChild(child); });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-2000); });
  child.stdin.on('error', die);
  child.stdout.on('error', die);
  child.stderr.on('error', die);
  child.stdout.on('close', () => die(new Error('MCP output closed')));
  child.on('error', (e) => die(rpcError(name, e)));
  child.on('exit', (code) => die(rpcError(name, { message: `сервер завершился с кодом ${code}${stderr ? `: ${stderr.trim()}` : ''}` })));

  return {
    request(method, params, ms) {
      if (pending.size >= 16) return Promise.reject(new Error('MCP stdio queue is full'));
      if (dead) return Promise.reject(rpcError(name, { message: 'сервер не запущен' }));
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(timeoutError(name, method, ms));
        }, ms);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
    idle() {
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.unref?.();
    },
    notify: (method, params) => new Promise((resolve, reject) => send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }, (error) => error ? reject(error) : resolve())),
    close() {
      die(new Error('MCP connection closed'));
      endChild(child); // a late taskkill /T on a reused pid killed the next server we had just spawned
    },
  };
}

async function readSseResponse(response, id) {
  const decoder = new TextDecoder();
  let size = 0;
  let reply = null;
  const parser = createParser({
    onEvent({ data }) {
      // One network chunk can contain several events. Once matched, a
      // duplicate or a later notification must not replace the first reply.
      if (reply) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (validRpcMessage(msg) && msg.id === id && !Object.hasOwn(msg, 'method')) reply = msg;
    },
  });
  // Returning from the stream iterator cancels the unread body.
  for await (const chunk of response.body || []) {
    size += chunk.byteLength;
    if (size > RPC_MAX_BYTES) throw new Error('MCP response exceeds byte limit');
    parser.feed(decoder.decode(chunk, { stream: true }));
    if (reply) return reply;
  }
  // EOF is not an event boundary. Never consume an unfinished message.
  return null;
}

/** Streamable HTTP transport; `getHeaders` lets a not yet saved server be checked with its own headers. */
async function boundedResponse(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.byteLength;
    if (size > RPC_MAX_BYTES) throw new Error('MCP response exceeds byte limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

function httpTransport(name, cfg, getHeaders = () => cfg.headers) {
  let sessionId = null;
  let protocolVersion = null;
  let seq = 0;
  const dispatcher = cfg.dispatcher;

  async function post(body, ms) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...getHeaders() };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
    let res, message;
    const signal = AbortSignal.timeout(ms);
    try {
      res = await fetch(cfg.url, { method: 'POST', redirect: 'error', headers, body: JSON.stringify(body), signal, ...(dispatcher ? { dispatcher } : {}) });
      sessionId = res.headers.get('mcp-session-id') || sessionId;
      if (res.ok && body.id != null) {
        message = (res.headers.get('content-type') || '').includes('text/event-stream')
          ? await readSseResponse(res, body.id) : await boundedResponse(res);
      }
      else await res.body?.cancel();
    } catch (e) {
      // a bare «fetch failed» says nothing about what to fix: name the reason and the address that did not answer
      if (signal.aborted || e.name === 'TimeoutError') throw timeoutError(name, body.method, ms);
      throw Object.assign(new Error(`MCP ${name}: сеть — ${networkReason(e)} (${cfg.url})`), { status: 502, network: true, kind: 'transport' });
    }
    if (!res.ok) {
      const kind = res.status === 401 ? 'auth' : res.status === 403 ? 'permission' : 'transport';
      throw rpcError(name, { message: 'HTTP ' + res.status, kind });
    }
    if (body.id == null) return null;
    const msg = typeof message === 'string' ? JSON.parse(message) : message;
    if (!validRpcMessage(msg) || msg.id !== body.id || msg.method) throw rpcError(name, { message: 'в потоке событий нет ответа JSON-RPC' });
    if (msg.error) throw rpcError(name, msg.error);
    return msg.result;
  }

  return {
    async request(method, params, ms) {
      const result = await post({ jsonrpc: '2.0', id: ++seq, method, params }, ms);
      if (method === 'initialize') protocolVersion = result?.protocolVersion || PROTOCOL;
      return result;
    },
    notify: (method, params) => post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }, cfg.timeoutMs || 15000),
    reusable: () => !!sessionId,
    close() {
      if (sessionId) fetch(cfg.url, { method: 'DELETE', redirect: 'error', headers: { 'mcp-session-id': sessionId, ...cfg.headers }, signal: AbortSignal.timeout(2000), ...(dispatcher ? { dispatcher } : {}) }).then((res) => res.body?.cancel()).catch(() => {}).finally(() => dispatcher?.destroy().catch(() => {}));
      else dispatcher?.destroy().catch(() => {});
    },
  };
}

// ---- manager ----

export function createMcpManager(config) {
  /** Server config with secrets applied; throws { problem: true } when a referenced secret is missing. */
  function prepared(name) {
    const secrets = loadSecrets(config);
    const defs = serverDefs(config, undefined, secrets);
    const def = defs[name] || fail(404, `MCP-сервер «${name}» не настроен (mcpServers)`);
    if (!def.enabled) fail(400, `MCP-сервер «${name}» выключен (mcpServers.${name}.enabled)`);
    const owners = [...new Set(Object.values(defs).map((def) => def.agentName))].sort((a, b) => b.length - a.length);
    const scope = credentialScope(def);
    const own = scopedSecrets(secrets, owners, scope);
    const fields = credentialFields(config, def);
    const refs = new Set(envReferences(fields));
    const permitted = new Map(Object.entries(own).flatMap(([key, value]) => {
      const entry = { name: scope + '/' + key, value };
      return [[canon(entry.name), entry], [canon('MCP_SECRET_' + entry.name), entry]];
    }));
    for (const ref of refs) {
      // Legacy unscoped names are accepted only when a single definition references them.
      const legacy = secrets.get(canon(ref));
      if (legacy && !legacy.name.includes('/') && !owners.some((owner) => legacy.name.toLowerCase().startsWith(owner.toLowerCase() + '_')) &&
          Object.values(defs).filter((server) => envReferences(credentialFields(config, server)).includes(ref)).length === 1) {
        permitted.set(canon(ref), legacy);
      }
    }
    const approvedEnv = Object.create(null);
    for (const ref of refs) {
      if (/^(HARNESS_TOKEN|HARNESS_CREDENTIAL_EXCHANGE|HARNESS_MCP_SECRETS|CONSOLE_MCP_SECRETS)$/i.test(ref)) fail(424, 'Reserved MCP environment reference');
      if (/^MCP_SECRET_/i.test(ref) && !permitted.has(canon(ref))) fail(424, 'MCP credential belongs to another connection');
      if (process.env[ref] !== undefined) approvedEnv[ref] = process.env[ref];
    }
    const resolved = resolveRefs(fields, permitted, approvedEnv);
    const http = def.transport === 'http';
    if (/\$\{(?:env|secret):|\$secret:/.test(JSON.stringify([def.command, def.args, def.url]))) fail(400, 'Credential references belong in MCP headers or env');
    const merged = mergedFields(def.transport, own, resolved);
    const injected = Object.fromEntries(Object.entries(merged).filter(([, v]) => !http || v !== null).map(([k, v]) => [k, v ?? undefined]));
    const { agentEnabled: _chatAccess, managedEnabled: _managedAccess, ...backend } = def;
    return {
      ...backend,
      headers: http ? injected : {},
      env: http ? {} : {
        ...(def.managed ? {} : Object.fromEntries(Object.keys(own).filter((key) => merged[key] != null)
          .map((key) => ['MCP_SECRET_' + name + '_' + key.replaceAll('/', '_'), merged[key]]))),
        ...injected,
      },
      baseEnv: http ? {} : mcpChildEnv(config, process.env, {}, defs),
    };
  }

  const pool = new Map();
  const seen = new Map();
  const health = new Map();
  const failures = new Map();
  const idleMs = 30000;
  let closed = false;

  async function open(name, cfg, disconnected) {
    const ms = cfg.timeoutMs || 15000;
    const transport = cfg.transport === 'http'
      ? httpTransport(name, { ...cfg, dispatcher: tlsDispatcher(cfg, config) })
      : stdioTransport(name, cfg, config.root, disconnected);
    try {
      const init = await transport.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO }, ms);
      await transport.notify('notifications/initialized');
      return { transport, resources: !!init?.capabilities?.resources && typeof init.capabilities.resources === 'object' &&
        !Array.isArray(init.capabilities.resources), request: async (method, params) => {
        try { return await transport.request(method, params, ms); }
        catch (error) {
          error.message = safeMcpError(config, cfg, error.message);
          throw error;
        }
      } };
    } catch (error) {
      transport.close();
      error.message = safeMcpError(config, cfg, error.message);
      throw error;
    }
  }

  async function talk(name, cfg, fn) {
    if (closed) fail(503, 'MCP manager is closed');
    let connection;
    try { connection = await open(name, cfg); }
    catch (error) { error.mutationOutcome = 'rejected'; throw error; }
    const { transport, request } = connection;
    try { return await fn(request, cfg); } finally { transport.close(); }
  }

  function retire(name, entry) {
    clearTimeout(entry.timer);
    if (pool.get(name) === entry) pool.delete(name);
    entry.retired = true;
    if (!entry.active && !entry.disposal) entry.disposal = entry.connection.then(({ transport }) => transport.close(), () => {});
    return entry.disposal;
  }

  function invalidate(name) {
    if (name) { seen.delete(name); health.delete(name); failures.delete(name); }
    else { seen.clear(); health.clear(); failures.clear(); }
    for (const [id, entry] of pool) {
      if (!name || id === name) retire(id, entry);
    }
  }

  async function withRead(name, fn, checkConnection) {
    if (closed) fail(503, 'MCP manager is closed');
    let cfg;
    try { cfg = prepared(name); } catch (error) { invalidate(name); throw error; }
    checkConnection?.(cfg);
    const revision = createHash('sha256').update(JSON.stringify(cfg)).digest('hex');
    const previousFailure = failures.get(name);
    if (previousFailure?.revision === revision && previousFailure.until > Date.now()) {
      fail(503, 'MCP connection is temporarily unavailable', { kind: 'transport' });
    }
    let entry = pool.get(name);
    if (entry?.revision !== revision) {
      if (entry) invalidate(name);
      entry = { revision, cfg, active: 0, tools: null };
      entry.connection = open(name, cfg, () => {
        // Active requests handle their own failures and cooldown. An idle exit has no waiter.
        if (!entry.active && pool.get(name) === entry) invalidate(name);
      });
      pool.set(name, entry);
    }
    if (entry.active >= 16) fail(503, 'MCP read queue is full');
    clearTimeout(entry.timer);
    entry.active++;
    try {
      const { request, resources } = await entry.connection;
      if (entry.retired) fail(503, 'MCP connection changed');
      const value = await fn(request, entry, resources);
      if (pool.get(name) === entry) failures.delete(name);
      return value;
    } catch (error) {
      if (pool.get(name) === entry) {
        invalidate(name);
        if (['transport', 'timeout', 'protocol'].includes(error.kind)) {
          const count = previousFailure?.revision === revision ? previousFailure.count + 1 : 1;
          failures.set(name, { revision, count, until: count >= 3 ? Date.now() + 10000 : 0 });
        }
      }
      throw error;
    } finally {
      entry.active--;
      const ready = await entry.connection.catch(() => null);
      if (entry.retired || ready?.transport.reusable?.() === false) await retire(name, entry);
      else if (!entry.active) {
        ready?.transport.idle?.();
        entry.timer = setTimeout(() => retire(name, entry), idleMs);
        entry.timer.unref?.();
      }
    }
  }

  async function collectTools(request) {
    const tools = [];
    const cursors = new Set();
    let cursor;
    do {
      const result = await request('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(result?.tools) || result.tools.some((tool) => typeof tool?.name !== 'string')) fail(502, 'Invalid MCP tools list');
      // One valid RPC frame can contain more entries than V8 permits as call arguments.
      for (const tool of result.tools) tools.push(tool);
      cursor = result.nextCursor;
      if (cursor && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 99)) fail(502, 'Invalid MCP tools cursor');
      cursors.add(cursor);
    } while (cursor);
    return tools;
  }

  const listTools = (name) => withRead(name, async (request, entry) => {
    if (!entry.tools || Date.now() >= entry.tools.until) {
      entry.tools = { until: Date.now() + idleMs, result: collectTools(request) };
    }
    const tools = await entry.tools.result;
    if (!entry.retired) seen.set(name, tools.map((t) => t.name));
    return tools;
  });

  async function invoke(request, name, tool, args, cfg) {
    const result = await request('tools/call', { name: tool, arguments: args });
    if (!result || typeof result !== 'object' || Array.isArray(result)) fail(502, 'Invalid MCP tool result');
    if (result.isError) throw rpcError(name, { message: tool + ': ' + safeMcpError(config, cfg, JSON.stringify(toolResultValue(result))) });
    return result;
  }

  const callTool = (name, tool, args = {}) => {
    let cfg;
    try { cfg = prepared(name); }
    catch (error) { error.mutationOutcome = 'rejected'; throw error; }
    return talk(name, cfg, (request, ready) => invoke(request, name, tool, args, ready));
  };
  function matchesPin(cfg, pin, resource = false) {
    if (!pin || cfg.transport !== pin.transport || credentialScope(cfg) !== pin.credentialScope) return false;
    if (pin.authorizationSha256 !== undefined && (typeof pin.authorizationSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.authorizationSha256))) return false;
    if (cfg.transport !== 'http') return !resource && pin.authorizationSha256 === undefined &&
      cfg.command === pin.command && (cfg.cwd ?? null) === (pin.cwd ?? null) && JSON.stringify(cfg.args ?? []) === JSON.stringify(pin.args);
    if (cfg.url !== pin.url || resource && (cfg.rejectUnauthorized === false || pin.readOnlyPrincipal !== true)) return false;
    if (!resource && pin.authorizationSha256 === undefined) return true;
    const headers = Object.entries(cfg.headers);
    const auth = headers.length === 1 && headers[0][0].toLowerCase() === 'authorization' && headers[0][1];
    return pin.authorizationSha256 ? typeof auth === 'string' && createHash('sha256').update(auth).digest('hex') === pin.authorizationSha256 : !headers.length;
  }

  const callReadTool = (name, tool, args = {}, { authorize, connection, redact, exactHttpPrincipal = false } = {}) => {
    const check = (cfg) => {
      authorize?.();
      if (connection && !matchesPin(cfg, connection, exactHttpPrincipal)) fail(403, 'Не подтверждена идентичность подключения');
    };
    return withRead(name, async (request, entry) => {
      const current = () => {
        if (entry.retired) fail(409, 'Политика изменилась во время выполнения');
        const live = prepared(name);
        check(live);
        if (entry.revision !== createHash('sha256').update(JSON.stringify(live)).digest('hex')) fail(409, 'Изменилось подключение операции');
      };
      current();
      const result = await invoke(request, name, tool, args, entry.cfg);
      current();
      redact?.(text => safeMcpText(config, entry.cfg, text));
      return result;
    }, check);
  };

  function readDeclaredResource(name, uri, { connection, authorize }) {
    function checkConnection(cfg) {
      authorize();
      if (!matchesPin(cfg, connection, true)) fail(403, 'MCP resource identity changed');
    }
    return withRead(name, async (request, entry, resources) => {
      if (!resources) fail(424, 'Сервер не объявил поддержку ресурсов MCP');
      const current = () => {
        if (entry.retired) fail(409, 'Политика изменилась во время выполнения');
        const live = prepared(name);
        checkConnection(live);
        if (createHash('sha256').update(JSON.stringify(live)).digest('hex') !== entry.revision) {
          fail(409, 'Политика изменилась во время выполнения');
        }
      };
      const cursors = new Set();
      let cursor;
      do {
        current();
        const page = await request('resources/list', cursor ? { cursor } : {});
        if (!Array.isArray(page?.resources) || page.resources.length > 2000 ||
            page.resources.some((item) => typeof item?.uri !== 'string')) fail(502, 'Сервер вернул некорректный список ресурсов');
        if (page.resources.some((item) => item.uri === uri)) {
          current();
          const response = await request('resources/read', { uri });
          current();
          const content = response?.contents;
          if (!Array.isArray(content) || content.length !== 1 || content[0]?.uri !== uri ||
              typeof content[0].text !== 'string' || Object.hasOwn(content[0], 'blob')) fail(502, 'Сервер не подтвердил точный текстовый ресурс');
          const { mimeType, text } = content[0];
          return { uri, mimeType, text: safeMcpText(config, entry.cfg, text) };
        }
        cursor = page.nextCursor;
        if (cursor && (typeof cursor !== 'string' || cursor.length > 2000 || cursors.has(cursor) || cursors.size >= 7)) {
          fail(424, 'Список ресурсов превысил предел доступных страниц');
        }
        cursors.add(cursor);
      } while (cursor);
      fail(404, 'Сервер не объявил этот ресурс');
    }, checkConnection);
  }

  return {
    listTools,
    callTool,
    callReadTool,
    readDeclaredResource,
    scopedConnectionAvailable(name, pin, resource) {
      try { return matchesPin(prepared(name), pin, resource); } catch { return false; }
    },
    toolsSeen: (name) => seen.get(name) ?? null,
    health: (name) => health.get(name) ?? { state: 'unknown', checkedAt: null },
    recordHealth(name, ok) {
      health.set(name, { state: ok ? 'ready' : 'unavailable', checkedAt: Date.now() });
    },
    /** Connects a definition that is not saved yet (the settings form): same secret scoping and TLS as a saved server. */
    async probe(def) {
      const cfg = { ...def, headers: {}, env: {}, baseEnv: mcpChildEnv(config, process.env) };
      const tools = await talk(def.name, cfg, collectTools);
      return tools.map((t) => ({ name: t.name, description: t.description || '' }));
    },
    async status(onlyName, { probe = true } = {}) {
      const defs = serverDefs(config);
      if (onlyName && !Object.hasOwn(defs, onlyName)) fail(404, 'Сервис не найден');
      return Promise.all(Object.entries(defs).filter(([name]) => !onlyName || name === onlyName).map(async ([name, def]) => {
        const roles = mcpIntegrationRoles(config, name);
        if (!probe) {
          const previous = this.health(name).state;
          const checked = def.enabled && roles.length > 0 && previous !== 'unknown';
          return { name, roles, enabled: def.enabled, transport: def.transport, checked,
            ok: checked ? previous === 'ready' : null, tools: (seen.get(name) ?? []).map((name) => ({ name, description: '' })) };
        }
        const checked = roles.length > 0;
        const row = { name, roles, enabled: def.enabled, transport: def.transport, ok: checked ? false : null, checked, tools: [] };
        if (!row.checked || !row.enabled) return row;
        try {
          row.tools = (await listTools(name)).map((t) => ({ name: t.name, description: t.description || '' }));
          row.ok = true;
          this.recordHealth(name, true);
        } catch (e) {
          this.recordHealth(name, false);
          row.error = e.message;
          if (e.problem) row.problem = e.message;
        }
        return row;
      }));
    },
    invalidate,
    close() {
      closed = true;
      invalidate();
    },
  };
}
