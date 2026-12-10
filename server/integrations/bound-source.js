// Task-bound reads through the existing MCP manager. Callers never supply a server, tool or argument map.
import { redactHistory } from '../acp-recovery.js';
import { receivedDocument } from '../document-observation.js';
import { canReadThroughMcp } from '../launchers.js';
import { toolResultValue } from '../mcp-client.js';
import { readPullRequest } from './pr.js';
import { readBoundIssue } from './tasks.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const MAX_SOURCE_BYTES = 64000;

function safeUrl(address) {
  if (typeof address !== 'string' || address.length > 2000) return null;
  try {
    const url = new URL(address);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        [...url.searchParams.keys()].some(key => /token|secret|password|credential|signature|^sig$|^api[_-]?key$/i.test(key))) return null;
    if (/%(?:2f|5c|25)/i.test(url.pathname)) return null;
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.split(/[\\/]/).some(part => /^(?:\.|secrets?(?:[._-]|$)|credentials?(?:[._-]|$)|private[-_]?key|id_rsa)/i.test(part))) return null;
    return url;
  } catch {
    return null;
  }
}

function documentReader(config, url) {
  const readers = Array.isArray(config.integrations?.documentReaders) ? config.integrations.documentReaders : [];
  const matches = readers.filter(reader => {
    if (reader?.enabled !== true || !/^(?:user:)?[\w.-]{1,96}$/.test(reader.server ?? '') ||
        !/^[\w.:-]{1,96}$/.test(reader.tool ?? 'read_document') || !/^[a-z][\w-]{0,47}$/i.test(reader.urlArg ?? 'url')) return false;
    const prefix = safeUrl(reader.urlPrefix);
    return prefix && !prefix.search && !prefix.hash && prefix.pathname !== '/' && url.origin === prefix.origin &&
      (url.pathname === prefix.pathname || url.pathname.startsWith(prefix.pathname.replace(/\/$/, '') + '/'));
  });
  return matches.length === 1 ? matches[0] : null;
}

export async function readBoundSource({ config, mcp, actor, task, kind, address }) {
  let server;
  let read;
  let policy;
  if (kind === 'task') {
    if (address != null) fail(400, 'Для задачи адрес берётся из привязанной карточки');
    const cfg = config.integrations?.tasks;
    policy = () => {
      const current = config.integrations?.tasks;
      return [current?.scopedRead, current?.server, current?.source, current?.format, current?.tools?.get];
    };
    server = cfg?.scopedRead === true && cfg.server;
    address = safeUrl(task.externalUrl) ? task.externalUrl : `OneWork:${task.externalId || task.id}`;
    read = async () => {
      const { key, title, description } = await readBoundIssue({ config, mcp, task });
      return { body: `# ${key}: ${title}\n\n${description}`, source: 'task' };
    };
  } else if (kind === 'pr') {
    if (address != null) fail(400, 'Для PR адрес берётся из привязанной карточки');
    address = task.pr?.url;
    const url = safeUrl(address);
    const target = url?.pathname.match(/\/([\w.-]+)\/([\w.-]+)\/(?:pulls|pull-requests)\/(\d+)\/?$/i);
    if (!target || Number(target[3]) !== Number(task.pr?.index)) fail(409, 'У карточки нет точной привязки PR');
    const cfg = config.integrations?.pr;
    policy = () => {
      const current = config.integrations?.pr;
      return [current?.scopedRead, current?.server, current?.getTool];
    };
    server = cfg?.scopedRead === true && cfg.server;
    read = async () => {
      const { title, description, state } = await readPullRequest({ config, mcp, exactOnly: true, address,
        project: target[1], repository: target[2], index: Number(target[3]) });
      if (typeof title !== 'string' || !title.trim()) throw new Error('Empty PR title');
      return { body: `# PR #${target[3]}: ${title}\n\n${typeof description === 'string' ? description : ''}`, source: 'pr', state };
    };
  } else if (kind === 'document') {
    const url = safeUrl(address);
    if (!url || task.sourceSnapshot?.status !== 'read' || !task.sourceSnapshot?.digest) fail(403, 'Нужна точная ссылка из актуальной привязанной задачи');
    const ref = [...(task.documentSources ?? []), ...(task.sourceSnapshot.referenceLinks ?? [])]
      .find(ref => (ref.url ?? ref.path) === address);
    const legacy = !ref?.classification && ref?.status === 'not-applicable' && ref.reason === 'Ссылка не обозначена как обязательная СА или SDD';
    const classification = legacy ? 'unknown' : ref?.classification ?? ref?.status;
    if (!ref || classification === 'not-applicable') fail(403, 'Ссылка не входит в доступные источники этой задачи');
    const reader = documentReader(config, url);
    policy = () => {
      const current = documentReader(config, url);
      return [current?.server, current?.tool, current?.urlArg, current?.urlPrefix];
    };
    server = reader?.server;
    read = async () => {
      const startedAt = Date.now();
      const value = toolResultValue(await mcp.callReadTool(server, reader.tool ?? 'read_document', { [reader.urlArg ?? 'url']: address }));
      const observed = receivedDocument(address, value, startedAt);
      if (observed.status !== 'read') return { reason: observed.reason };
      return { body: observed.body, readAt: observed.readAt, source: 'document',
        ...(['unknown', 'potential', 'reference', 'required'].includes(classification) ? { classification } : {}) };
    };
  } else fail(400, 'Неизвестный вид источника');

  const unavailable = reason => ({ address, status: 'unavailable', reason, readAt: Date.now() });
  if (!server) return unavailable('Для этого источника нет одобренной операции чтения');
  if (!canReadThroughMcp(config, actor, server)) return unavailable('Интеграция чтения отключена для этой сессии');
  const approval = JSON.stringify(policy());
  try {
    const { body, readAt = Date.now(), reason, ...metadata } = await read();
    if (JSON.stringify(policy()) !== approval || !canReadThroughMcp(config, actor, server)) {
      return unavailable('Доступ к интеграции изменился во время чтения');
    }
    if (reason) return unavailable(reason);
    if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > MAX_SOURCE_BYTES ||
        /^\s*(?:<!doctype\b|<html\b|<form\b|access denied\b|unauthori[sz]ed\b|forbidden\b|login required\b|sign in\b)/i.test(body)) {
      return unavailable('Интеграция не вернула подтверждённый текст допустимого размера');
    }
    return { address, body: redactHistory(body), readAt, status: 'read', metadata };
  } catch {
    return unavailable('Интеграция не подтвердила чтение привязанного источника');
  }
}
