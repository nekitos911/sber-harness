import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactHistory } from './acp-recovery.js';
import { fail } from './route-validation.js';
import { editorTargets } from './launchers.js';
import { SERVICE_FILE } from './turn-edit-paths.js';
import { chatDiff, chatEditSummary, EDIT_TOOL } from './chat-diff.js';

const PAGE_SIZE = 100;
const MAX_DIFF = 512 * 1024;
const key = (sessionId, turn) => JSON.stringify([sessionId, turn]);
const successfulEdit = (m) => m?.kind === 'tool' && m.tool?.status === 'ok' &&
  !m.tool.exitCode && !m.tool.stillRunning && EDIT_TOOL.test(m.tool.name);
const pathOf = (input) => input?.absolute_path ?? input?.file_path ?? input?.path ?? input?.notebook_path ?? input?.filePath;

const diffReader = { chatDiff, chatEditSummary };
export async function turnEditDiffReader() {
  return diffReader;
}

function editFiles(tool, cwd) {
  const isPatch = /^apply_patch$/i.test(tool.name);
  const input = isPatch && typeof tool.input === 'string' ? { patch: tool.input } : tool.input ?? {};
  const paths = input.paths ?? input.file_paths ?? input.absolute_paths ?? input.files;
  const field = isPatch && ['patch', 'input', 'patchText'].find(k => typeof input[k] === 'string');
  const direct = pathOf(input);
  // Only the transcript tolerates the hunk terminator. Admission sees the original patch.
  const targets = field
    ? editorTargets('apply_patch', { ...input, [field]: input[field].replace(/^\*\*\* End of File\r?\n/gm, '') }) : [];
  const body = !tool.outputTruncated && typeof tool.output === 'string' ? tool.output : '';
  const output = body.length <= MAX_DIFF ? body : '';
  const files = new Map();
  const fileKey = file => {
    const parts = file.replaceAll('\\', '/');
    const full = /^(?:[a-z]:)?\//i.test(parts) ? parts : `${cwd.replaceAll('\\', '/')}/${parts}`;
    return /^[a-z]:|^\/\//i.test(full) ? path.win32.normalize(full).toLowerCase() : path.posix.normalize(full);
  };
  const add = (file, editTool) => {
    if (typeof file !== 'string' || !file.trim() || file.length > 2048 || /[\r\n\0]/.test(file) || SERVICE_FILE.test(file)) return;
    const normalized = fileKey(file);
    if (!files.has(normalized) || editTool) files.set(normalized, { file: redactHistory(file), tool: editTool });
  };
  add(direct, null);
  for (const target of targets) add(target, null);
  for (const target of Array.isArray(paths) ? paths : []) add(typeof target === 'string' ? target : pathOf(target), null);
  const fragments = new Map();
  for (const edit of Array.isArray(input.edits) ? input.edits : []) {
    const file = pathOf(edit) ?? direct;
    if (typeof file !== 'string' || !file) continue;
    const normalized = fileKey(file);
    const row = fragments.get(normalized) ?? { file, edits: [] };
    row.edits.push(edit);
    fragments.set(normalized, row);
  }
  for (const { file, edits } of fragments.values()) add(file, { ...tool, input: { file_path: file, edits }, output: null });

  // ACP serializes consecutive before/after snapshots with two matching headers per file.
  const headers = [...body.matchAll(/^--- ([^\r\n]{1,2048})\r?\n\+\+\+ \1(?=\r?\n|$)/gm)];
  if (headers.length > 1 && headers[0].index === 0) {
    for (const [i, header] of headers.entries()) {
      const file = header[1];
      const next = headers[i + 1]?.index ?? body.length;
      const end = next === body.length ? next : next - (body[next - 2] === '\r' ? 2 : 1);
      add(file, end - header.index > MAX_DIFF ? null :
        { ...tool, input: { file_path: file }, output: body.slice(header.index, end) });
    }
  } else {
    // Unified diff sections carry their own paths. Verify each section with chatDiff.
    const sections = output.startsWith('diff --git ') ? output.split(/\n(?=diff --git )/) : [output];
    if (sections.length > 1) {
      for (const section of sections) {
        const file = /^\+\+\+ b\/(.+)$/m.exec(section)?.[1] ?? /^--- a\/(.+)$/m.exec(section)?.[1];
        if (file) add(file, { ...tool, input: { file_path: file }, output: section });
      }
    } else {
      const snapshot = headers[0]?.index === 0 ? headers[0][1] : null;
      const unified = /^@@ -/m.test(body)
        ? /^\+\+\+ b\/([^\r\n]{1,2048})\r?$/m.exec(body)?.[1] ?? /^--- a\/([^\r\n]{1,2048})\r?$/m.exec(body)?.[1]
        : null;
      const file = typeof direct === 'string' && direct ? direct : snapshot ?? unified;
      if (file && (output || !fragments.has(fileKey(file)))) {
        const editInput = fragments.get(fileKey(file));
        add(file, { ...tool, input: editInput ? { file_path: file, edits: editInput.edits } : { ...input, file_path: file },
          output: output || null });
      }
    }
  }
  return files;
}

function turnEditPages(list, { from, to, diagnostic, offset }, cwd, reader, runningTurn) {
  const low = Number(from), high = Number(to), start = Number(offset ?? 0);
  if (![low, high, start].every(n => Number.isSafeInteger(n) && n >= 0) || low > high) return null;
  const groups = new Map();
  const questions = new Set();
  const continuations = new Set();
  for (const m of list) {
    if (!Number.isSafeInteger(m.turn)) continue;
    const turn = key(m.sessionId, m.turn);
    if (diagnostic !== '1' && m.kind === 'question') questions.add(key(turn, m.id));
    if (m.kind === 'user' && m.from === 'user' && !m.imported) {
      if (m.answerTo && questions.has(key(key(m.sessionId, m.turn - 1), m.answerTo))) continuations.add(turn);
      else if (!m.answerTo) continuations.delete(turn);
    }
    if (m.turn === runningTurn || !successfulEdit(m)) continue;
    let group = groups.get(turn);
    if (!group && continuations.has(turn)) {
      const previous = key(m.sessionId, m.turn - 1);
      group = groups.get(previous);
      groups.delete(previous);
    }
    group ??= { messages: [], visibleTurn: null };
    if (m.turn >= low && m.turn <= high) group.visibleTurn = m.turn;
    group.messages.push(m);
    groups.set(turn, group);
  }
  const selected = [...groups.values()].filter(group => group.visibleTurn !== null);
  // Sessions replace m.tool on updates. Capture the selected calls before yielding a page.
  for (const group of selected) {
    group.messages = group.messages.map(({ id, sessionId, turn, tool }) => ({ id, sessionId, turn, tool }));
  }
  return pages(selected, cwd, reader, start);
}

function* pages(groups, cwd, reader, start) {
  let items = [];
  let position = 0;
  for (const group of groups) {
    for (const m of group.messages) {
      for (const { file, tool } of editFiles(m.tool, cwd).values()) {
        if (position++ < start) continue;
        if (items.length === PAGE_SIZE) {
          start += items.length;
          yield { items, next: start };
          items = [];
        }
        const summary = tool && reader?.chatEditSummary(tool);
        items.push({ id: m.id, sessionId: m.sessionId, turn: group.visibleTurn, sourceTurn: m.turn,
          file, added: summary?.added ?? null, removed: summary?.removed ?? null });
      }
    }
  }
  return { items, next: null };
}

export function transcriptTurnEdits(list, query, cwd, reader = diffReader, runningTurn = null) {
  return turnEditPages(list, query, cwd, reader, runningTurn)?.next().value ?? null;
}

// Keep only active iterators and one replayable page per request. A cancelled
// client must not pin the journal indefinitely or force another client to mix pages.
export function createTurnEditPager() {
  const pending = new Map();
  return (id, query, getList, cwd, reader, runningTurn) => {
    const { from, to, diagnostic, live, snapshot } = query;
    const scope = JSON.stringify([id, from, to, diagnostic, live]);
    const offset = Number(query.offset ?? 0);
    if (snapshot !== undefined) {
      const state = pending.get(snapshot);
      if (!state || state.scope !== scope || !Number.isSafeInteger(offset) ||
          (offset !== state.offset && offset !== state.page.next)) fail(409, 'Обновите список изменений');
      if (offset !== state.offset) {
        state.page = state.pages.next().value;
        state.offset = offset;
      }
      return { ...state.page, snapshot };
    }
    const pages = turnEditPages(getList(), query, cwd, reader, runningTurn);
    if (!pages) return null;
    const page = pages.next().value;
    if (page.next === null) return page;
    const token = randomUUID();
    if (pending.size >= 8) {
      const [oldest, state] = pending.entries().next().value;
      clearTimeout(state.timer);
      pending.delete(oldest);
    }
    const timer = setTimeout(() => pending.delete(token), 90_000).unref();
    pending.set(token, { scope, pages, page, offset, timer });
    return { ...page, snapshot: token };
  };
}

export function transcriptTurnEditPreview(message, file, cwd = '', reader = diffReader) {
  if (!successfulEdit(message)) return null;
  const match = [...editFiles(message.tool, cwd).values()].find(row => row.file === file);
  return match?.tool ? reader?.chatDiff(match.tool)?.lines ?? null : null;
}
