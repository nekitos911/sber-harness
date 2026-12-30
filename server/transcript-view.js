import { commandTool, harnessDisplayMethod } from './command-tools.js';

// A send_message call can itself be the sender's history entry. Text, names and
// turn numbers are not unique, especially when several workers share a role.
function sentTo(m, target, receipt) {
  const sent = m.outgoingMessage;
  if (sent) return sent.receiptId === receipt && sent.targets?.length === 1 && sent.targets[0] === target;
  const t = m.tool;
  if (m.kind !== 'tool' || !t || t.status !== 'ok' || t.execution || t.mcpIdentityConflict ||
      t.outputTruncated || t.unconfirmed || typeof t.output !== 'string' || t.output.length > 65536 ||
      (t.input?.to !== target && t.input?.to !== 'parent')) return false;
  if (t.mcpCall && harnessDisplayMethod(t.mcpCall) !== 'send_message') return false;
  if (harnessDisplayMethod(t.name) !== 'send_message' && !(t.mcpCall ? t.name === 'tool' : t.name === 'send_message')) return false;
  try {
    const result = JSON.parse(t.output);
    return result?.accepted === true && result.target === target && result.receipt?.clientMessageId === receipt;
  } catch { return false; }
}

/** Match both ends of a direct delivery. Never search an unrelated team member's transcript. */
export function peerMessageId(messages, id, peer, receipt) {
  if (id === peer || typeof receipt !== 'string' || !/^agent-[a-f0-9]{40}$/.test(receipt)) return;
  const received = (m, from) => m.kind === 'user' && m.from === from && m.clientMessageId === receipt;
  const source = messages(peer);
  if (source.some(m => received(m, id))) return messages(id).find(m => sentTo(m, peer, receipt))?.id;
  if (source.some(m => sentTo(m, id, receipt))) return messages(id).find(m => received(m, peer))?.id;
}

/** Folded read-only previews for the browser. The stored message remains
 * unchanged for agents, searches, diagnostics and the detailed view. */
export function previewCompletedTool(tool) {
  if (tool.status !== 'ok' || tool.bgShell || tool.stillRunning || tool.subSessionId) return tool;
  const external = /^mcp__(?!harness__|web__)[\w.-]+?__[\w.-]+$/i.test(tool.name);
  const shell = commandTool(tool);
  if (!external && !shell && !/^(?:read_file|read_text_file|read_many_files|grep_search|search_file_content|list_directory|glob)$/i.test(tool.name)) return tool;
  // The client can read an exit code from the end of a wrapped command result.
  // Shorten only ordinary stdout so a failure cannot turn into a success.
  if (shell && (tool.exitCode || typeof tool.output !== 'string' || tool.output.startsWith('Command: ') ||
      (tool.output.startsWith('{') && tool.output.includes('shell_result')))) return tool;
  let preview = tool;
  if (typeof tool.output === 'string' && tool.output.length > 6000) {
    const output = tool.output.slice(0, 6000).replace(/[\uD800-\uDBFF]$/, '');
    preview = { ...tool, output, outputTruncated: true };
  }
  if (external && tool.input && JSON.stringify(tool.input).length > 8192) {
    const input = {};
    for (const key of ['key', 'path', 'file_path']) {
      const value = tool.input[key];
      if (typeof value === 'string' && value.length <= 2048) input[key] = value;
    }
    preview = { ...preview, input, inputDeferred: true };
  }
  return preview;
}

export function transcriptPage(list, { limit, before, after, around }, indexOf = (id) => list.findIndex((m) => m.id === id)) {
  const requested = Number(limit);
  const size = Number.isSafeInteger(requested) && requested > 0 ? Math.min(150, requested) : 100;
  const anchor = before ?? after ?? around;
  const index = anchor === undefined ? list.length : indexOf(anchor);
  if (index < 0) return null;
  let end = list.length;
  let start = Math.max(0, end - size);
  if (before !== undefined) {
    end = index;
    start = Math.max(0, end - size);
  } else if (after !== undefined) {
    start = index + 1;
    end = Math.min(list.length, start + size);
  } else if (around !== undefined) {
    start = Math.min(start, Math.max(0, index - Math.floor(size / 2)));
    end = Math.min(list.length, start + size);
  }
  return {
    items: list.slice(start, end), offset: start,
    before: start > 0 && start < end ? list[start].id : null,
    after: end < list.length && start < end ? list[end - 1].id : null,
  };
}

export function transcriptRefs(list, session) {
  const shells = new Set(session?.bgShells ?? []);
  const refs = [];
  let first = null;
  let ask = null;
  for (const m of list) {
    if (m.kind === 'user') {
      first ??= m;
      if (!m.from || m.from === 'user' || m.from === session?.parentId) ask = null;
    }
    const p = m.permission;
    const q = m.question;
    if (shells.has(m.id) || (p && !(p.resolved || p.choice || p.answered)) || (q && !(q.answer || q.answered))) refs.push(m);
    if (session?.waitingFor === 'answer' && m.tool?.status !== 'error' &&
        /^(mcp__)?harness(\.|__)ask$/.test(m.tool?.name ?? '') && String(m.tool.input?.question ?? '').trim()) ask = m;
  }
  if (ask) refs.push(ask);
  return { first, refs };
}

export const TRANSCRIPT_SEARCH_LIMIT = 500;

export function transcriptSearch(list, query, offset) {
  const needle = query.trim().toLowerCase();
  const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  const page = { ids: [], total: 0 };
  if (offset !== undefined) page.offset = start;
  if (!needle) return page;
  for (const m of list) {
    if (![m.text, m.question?.text, m.tool?.name].some((text) => text?.toLowerCase().includes(needle))) continue;
    if (page.total++ >= start && page.ids.length < TRANSCRIPT_SEARCH_LIMIT) page.ids.push(m.id);
  }
  return page;
}

export function transcriptContext(list) {
  return list.flatMap((m) => {
    if (m.kind === 'tool' && m.tool) {
      const { progress, bgShell, ...tool } = m.tool;
      return [{ ...m, tool: { ...tool, output: null } }];
    }
    return ['user', 'error', 'question', 'permission'].includes(m.kind) || m.options?.length ? [m] : [];
  });
}

const skillDeliveryStates = new Set([
  'inline', 'partial', 'native', 'reference', 'procedure', 'disabled', 'manual', 'scoped', 'unavailable',
]);
const skillCallStates = new Set(['running', 'ok', 'error', 'skipped']);
const skillSources = new Set(['profile', 'selection', 'automatic', 'workflow']);
const skillName = (value) => typeof value === 'string' && /^[a-z0-9][\w.-]{0,79}(?::[a-z0-9][\w.-]{0,79})?$/i.test(value);
const workflowSkillTool = /^(?:mcp__harness__|harness\.)?workflow_skill$/;
export const SKILL_ACTIVITY_LIMIT = 100;
const skillCallKey = (msg, toolId) => JSON.stringify([msg.sessionId, msg.turn, toolId]);

/** Project the local API response, never the provider's recorded output. */
export function workflowSkillActivity(result, requestedName) {
  const { available, invocation, nextOffset } = result ?? {};
  const name = result?.name ?? (available === false ? requestedName : undefined);
  if (!skillName(name)) return null;
  if (available === false) return { name, source: 'workflow', state: 'unavailable' };
  if (available !== true) return null;
  if (typeof result.text === 'string' && result.text.length) {
    return { name, source: 'workflow', state: Number.isSafeInteger(nextOffset) && nextOffset > 0 ? 'partial' : 'inline' };
  }
  return invocation?.tool === 'skill' ? { name, source: 'workflow', state: 'native' } : null;
}

export function promptSkillActivity(context) {
  if (!context?.text || !Array.isArray(context.deliveries)) return [];
  return context.deliveries.flatMap(delivery => {
    if (!skillName(delivery?.name)) return [];
    const state = delivery.invocation?.tool === 'skill' ? 'native'
      : delivery.state === 'full' ? 'inline' : delivery.state === 'partial' ? 'partial' : null;
    return state ? [{ name: delivery.name, source: 'automatic', state }] : [];
  });
}

export function skillRefusals(list) {
  const refusals = new Set();
  for (const msg of list) {
    const p = !msg.imported && msg.kind === 'permission' ? msg.permission : null;
    if (!p?.toolId || Object.hasOwn(p, 'fromSubSessionId')) continue;
    const choice = p.resolved ?? p.choice;
    const kind = p.options?.find(option => option.id === choice)?.kind;
    const rejected = kind ? kind.startsWith('reject_') : choice === 'reject';
    // Headless cards record a CLI refusal. Any later approval applies to a retry.
    if (p.transport === 'headless' || rejected) refusals.add(skillCallKey(msg, p.toolId));
  }
  return refusals;
}

export function workflowReceiptTurns(list) {
  const turns = new Set();
  for (const msg of list) {
    if (msg.imported || msg.kind !== 'user') continue;
    const info = msg.runInfo;
    const mark = turn => {
      if (Number.isSafeInteger(turn) && turn >= msg.turn) turns.add(turn);
    };
    for (const turn of Array.isArray(info?.workflowReceiptTurns) ? info.workflowReceiptTurns : []) mark(turn);
    // Transcripts from the first version of receipts did not carry a turn marker.
    for (const event of Array.isArray(info?.skillEvents) ? info.skillEvents : []) {
      if (event?.source === 'workflow' && skillName(event.name) && skillDeliveryStates.has(event.state)) mark(event.turn ?? msg.turn);
    }
  }
  return turns;
}

// Project only structured records. This also runs on the browser's live message window.
export function messageSkillActivity(msg, position, refusals) {
  if (msg.imported) return [];
  const rows = [];
  const seen = new Set();
  const turn = Number.isSafeInteger(msg.turn) && msg.turn >= 0 ? msg.turn : 0;
  const events = msg.kind === 'user' ? msg.runInfo?.skillEvents : null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!skillName(event?.name) || !skillDeliveryStates.has(event.state) || !skillSources.has(event.source)) continue;
    const eventTurn = Number.isSafeInteger(event.turn) && event.turn >= turn ? event.turn : turn;
    const key = JSON.stringify([eventTurn, event.source, event.name, event.state]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ position, turn: eventTurn, name: event.name, kind: 'delivery', source: event.source, state: event.state });
  }
  const tool = msg.kind === 'tool' ? msg.tool : null;
  if (!tool?.input || typeof tool.input !== 'object' || Array.isArray(tool.input) || !skillCallStates.has(tool.status)) return rows;
  const native = tool.name === 'skill' && !tool.mcpCall;
  if (!native && (!workflowSkillTool.test(tool.name) || (tool.mcpCall && !workflowSkillTool.test(tool.mcpCall)))) return rows;
  // A turn-level receipt cannot identify the tool call that produced it.
  const name = native ? tool.input.skill ?? tool.input.name : tool.input.name;
  if (skillName(name)) {
    const failed = tool.status === 'error' || tool.status === 'skipped';
    const state = failed && !tool.autoApproved && refusals.has(skillCallKey(msg, tool.id)) ? 'denied' : tool.status;
    rows.push({ position, turn, name, kind: native ? 'skill' : 'workflow_skill', state });
  }
  return rows;
}

export function transcriptSkillActivity(list, limit) {
  const requested = Number(limit);
  const size = Number.isSafeInteger(requested) && requested > 0 ? Math.min(SKILL_ACTIVITY_LIMIT, requested) : SKILL_ACTIVITY_LIMIT;
  const items = [];
  let total = 0;
  const refusals = skillRefusals(list);
  const turns = workflowReceiptTurns(list);
  for (let i = list.length - 1; i >= 0; i--) {
    const rows = messageSkillActivity(list[i], i, refusals);
    total += rows.length;
    for (let j = rows.length - 1; j >= 0 && items.length < size; j--) items.push(rows[j]);
  }
  return { items: items.reverse(), total, ...(turns.size && { workflowReceiptTurns: [...turns] }) };
}
