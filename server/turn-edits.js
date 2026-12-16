import path from 'node:path';
import { redactHistory } from './acp-recovery.js';
import { editorTargets } from './launchers.js';
import { SERVICE_FILE } from './turn-edit-paths.js';

const PAGE_SIZE = 100;
const MAX_DIFF = 512 * 1024;
const key = (sessionId, turn) => JSON.stringify([sessionId, turn]);
const editName = /^(edit|replace|write_file|writefile|write|multiedit|notebookedit|apply_patch|create_file|str_replace\w*)$/i;
const successfulEdit = (m) => m?.kind === 'tool' && m.tool?.status === 'ok' &&
  !m.tool.exitCode && !m.tool.stillRunning && editName.test(m.tool.name);
const pathOf = (input) => input?.absolute_path ?? input?.file_path ?? input?.path ?? input?.notebook_path ?? input?.filePath;

let diffReader;
export function turnEditDiffReader() {
  // Node 22 releases before default type stripping still expose the complete path projection.
  return diffReader ??= import('../web/src/lib/chatDiff.ts').catch(error => {
    if (['ERR_UNKNOWN_FILE_EXTENSION', 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING'].includes(error.code)) return null;
    throw error;
  });
}

function editFiles(tool, cwd) {
  const isPatch = /^apply_patch$/i.test(tool.name);
  const input = isPatch && typeof tool.input === 'string' ? { patch: tool.input } : tool.input ?? {};
  const paths = input.paths ?? input.file_paths ?? input.absolute_paths ?? input.files;
  const patch = input.patch ?? input.input ?? input.patchText;
  const direct = pathOf(input);
  const targets = isPatch && typeof patch === 'string'
    ? editorTargets('apply_patch', input) : [];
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
        // A write with only new content can overwrite a file. There is no before-image.
        const contentOnly = typeof input.content === 'string' && !/^create_file$/i.test(tool.name);
        const editInput = fragments.get(fileKey(file));
        add(file, { ...tool, input: contentOnly ? { file_path: file } :
          editInput ? { file_path: file, edits: editInput.edits } : { ...input, file_path: file }, output: output || null });
      }
    }
  }
  return files;
}

export function transcriptTurnEdits(list, { from, to, diagnostic, offset }, cwd, reader = null, runningTurn = null) {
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
  const items = [];
  let position = 0;
  for (const group of groups.values()) {
    if (group.visibleTurn === null) continue;
    for (const m of group.messages) {
      for (const { file, tool } of editFiles(m.tool, cwd).values()) {
        if (position++ < start) continue;
        if (items.length === PAGE_SIZE) return { items, next: start + PAGE_SIZE };
        const summary = tool && reader?.chatEditSummary(tool);
        items.push({ id: m.id, sessionId: m.sessionId, turn: group.visibleTurn, sourceTurn: m.turn,
          file, added: summary?.added ?? null, removed: summary?.removed ?? null });
      }
    }
  }
  return { items, next: null };
}

export function transcriptTurnEditPreview(message, file, cwd = '', reader = null) {
  if (!successfulEdit(message)) return null;
  const match = [...editFiles(message.tool, cwd).values()].find(row => row.file === file);
  return match?.tool ? reader?.chatDiff(match.tool)?.lines ?? null : null;
}
