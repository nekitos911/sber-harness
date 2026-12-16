/** Folded read-only previews for the browser. The stored message remains
 * unchanged for agents, searches, diagnostics and the detailed view. */
export function previewCompletedTool(tool) {
  if (tool.status !== 'ok' || tool.bgShell || tool.stillRunning || tool.subSessionId) return tool;
  const external = /^mcp__(?!harness__|web__)[\w.-]+?__[\w.-]+$/i.test(tool.name);
  const shell = /^(?:run_shell_command|bash|shell|exec_command)$/i.test(tool.name);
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

export function transcriptSearch(list, query) {
  const needle = query.trim().toLowerCase();
  const ids = [];
  let total = 0;
  if (!needle) return { ids, total };
  for (const m of list) {
    if (![m.text, m.question?.text, m.tool?.name].some((text) => text?.toLowerCase().includes(needle))) continue;
    total++;
    if (ids.length < 500) ids.push(m.id);
  }
  return { ids, total };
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
