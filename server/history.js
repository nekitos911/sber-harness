// CLI session history: chats the agent CLI recorded itself (chatRecording), e.g. sessions started in a terminal outside
// the harness. Read-only; VERIFY the real GigaCode location/format (docs/GIGACODE-FACTS.md, open question 12).
// Expected Gemini/Qwen-style records: <dir>/<projectHash>/chats/*.json = { sessionId, projectHash, startTime, lastUpdated,
// messages: [{ id, timestamp, type: 'user'|'gemini'|'assistant', content, thoughts?, toolCalls?, model? }] }.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expandHome } from './config.js';
import { recordedCliMessage } from './launchers.js';
import { redactHistory } from './acp-recovery.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** `*` in any path segment (e.g. ~/.gigacode/tmp/*\/chats); directories only. */
export function globDirs(pattern) {
  const abs = path.resolve(expandHome(pattern));
  const { root } = path.parse(abs);
  let found = [root];
  for (const seg of abs.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    if (!seg.includes('*')) {
      found = found.map((d) => path.join(d, seg)); // the next readdir or final stat checks existence
      continue;
    }
    const re = new RegExp(`^${seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
    found = found.flatMap((d) => {
      try {
        return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && re.test(e.name)).map((e) => path.join(d, e.name));
      } catch {
        return [];
      }
    });
  }
  return found.filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return content?.text ?? '';
};

/** Text of a message: older records keep it in `content`, newer ones in `parts` ({ text } | { functionCall } | { functionResponse }). */
const partsOf = (m) => (Array.isArray(m?.message?.parts) ? m.message.parts : null);

/** The folder GigaCode repeats on a line of its own above a user message (older builds: the first message only). */
// POSIX: «/home/u/proj» reads like a slash command («/full-task …»), so it counts only as a folder that exists
export const FOLDER_LINE = (line) => {
  const l = line.trim();
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(l)) return path.isAbsolute(l);
  if (!l.startsWith('/') || !path.isAbsolute(l)) return false;
  try {
    return fs.statSync(l).isDirectory();
  } catch {
    return false;
  }
};

/** A user message as the person wrote it: the folder line the CLI keeps above it left out. */
function withoutFolderLine(text) {
  const lines = text.split(/\r?\n/);
  return lines.length > 1 && FOLDER_LINE(lines[0]) ? lines.slice(1).join('\n') : text;
}

// Tool arguments/results may be JSON objects. Match credential fields exactly so token counts and code identifiers survive.
const credentialField = /^(?:authorization|proxy-authorization|cookie|set-cookie|access[ _-]?token|refresh[ _-]?token|(?:x-)?api[ _-]?key|client[ _-]?secret|password|token|secret)$/i;
function redactHistoryValue(value) {
  if (typeof value === 'string') return redactHistory(value);
  if (Array.isArray(value)) return value.map(redactHistoryValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, credentialField.test(key) ? '[скрыто]' : redactHistoryValue(item),
  ]));
}

/** A stored tool result: { output, error } of a functionResponse's response before projection. */
const resultOf = (response) => {
  if (response == null) return null;
  if (typeof response === 'string') return { text: response, error: false };
  const text = response.output ?? response.content ?? response.result ?? response;
  return { text, error: !!(response.isError ?? response.error) };
};

/** One file -> a record { id, projectHash, cwd, startedAt, updatedAt, model, messages } or { raw: true, ... }. */
export function parseHistoryFile(file, text) {
  const base = path.basename(file).replace(/\.(jsonl?|ndjson)$/i, '');
  const dirHash = path.basename(path.dirname(path.dirname(file))); // <hash>/chats/<file>
  let rec = null;
  try {
    const obj = JSON.parse(text);
    if (obj && Array.isArray(obj.messages)) rec = obj;
  } catch {
    // JSONL: one message (or event) per line
    const lines = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    if (lines.length && lines.every(Boolean)) rec = { sessionId: lines.find(l => l.sessionId)?.sessionId ?? lines.find(l => l.session_id)?.session_id, messages: lines.filter((l) => l.type || l.role) };
  }
  if (!rec) return { id: base, raw: true, text: text.slice(0, 20000), projectHash: dirHash, messages: [] };
  const msgs = rec.messages.map(recordedCliMessage);
  const stamps = msgs.map((m) => Date.parse(m.timestamp)).filter(Number.isFinite);
  return {
    id: String(rec.sessionId || rec.id || base),
    projectHash: rec.projectHash || dirHash,
    // GigaCode repeats the folder on every line
    cwd: rec.cwd || rec.projectRoot || msgs.find((m) => typeof m.cwd === 'string')?.cwd || null,
    startedAt: Date.parse(rec.startTime) || stamps[0] || null,
    updatedAt: Date.parse(rec.lastUpdated) || stamps.at(-1) || null,
    model: rec.model || msgs.findLast?.((m) => m.model)?.model || null,
    messages: msgs,
  };
}

/** Recorded messages -> transcript Message shapes (user / thought / assistant / tool), read-only. */
export function historyMessages(rec, agent, page = null) {
  const out = [];
  let total = 0;
  const add = row => {
    if (!page || total >= page.offset && out.length < page.limit) out.push(row);
    total++;
  };
  if (rec.raw) {
    add({ id: 'h_raw', kind: 'system', text: redactHistory(`Нераспознанный формат истории (${rec.id}):\n${rec.text}`), at: null, imported: true });
    return page ? { items: out, total } : out;
  }
  // A resumed CLI can reuse a tool id. Bind the response to the pending
  // occurrence under its immediate parent, not to all calls with that id.
  const results = new Map(), pending = new Map();
  for (const m of rec.messages) {
    for (const p of partsOf(m) || []) {
      const call = p?.functionCall, reply = p?.functionResponse;
      const key = call?.id ?? reply?.id;
      if (!key) continue;
      const id = JSON.stringify([m.parentToolId ?? null, key]);
      if (call) pending.set(id, call);
      else if (reply && pending.has(id)) {
        const done = resultOf(reply.response);
        if (done) results.set(pending.get(id), done);
        pending.delete(id);
      }
    }
  }
  rec.messages.forEach((m, i) => {
    const at = Date.parse(m.timestamp) || null;
    const id = (k) => `h_${i}_${k}`;
    const parent = typeof m.parentToolId === 'string' && m.parentToolId ? { parentToolId: m.parentToolId } : {};
    const type = String(m.type || m.role || m.message?.role || '').toLowerCase();
    const parts = partsOf(m);
    if (type === 'user' && m.provenance !== 'tool_result') {
      const text = withoutFolderLine(textOf(parts ? parts.map((p) => p?.text ?? '').join('') : m.content));
      if (!text.trim()) return; // the harness's own tool results and reminders are not what the person wrote
      add({ ...parent, id: id('u'), kind: 'user', text, from: 'user', at, imported: true });
      return;
    }
    if (!['gemini', 'assistant', 'model', 'system'].includes(type)) return; // info/error events of the CLI are skipped
    if (type === 'system' && !parts?.some((p) => p?.text?.trim())) return; // attribution snapshots and the like
    for (const t of m.thoughts || []) {
      const text = typeof t === 'string' ? t : [t.subject, t.description].filter(Boolean).join(': ');
      if (text) add({ ...parent, id: id(`t${total}`), kind: 'thought', text, at, imported: true });
    }
    const said = textOf(parts ? parts.filter((p) => p?.text && !p.thought).map((p) => p.text).join('') : m.content);
    if (said.trim()) add({ ...parent, id: id('a'), kind: 'assistant', text: said, at, imported: true });
    if (parts) {
      // newer records: the call is a part, its result is a separate tool_result line
      for (const c of parts.filter((p) => p?.functionCall).map((p) => p.functionCall)) {
        const done = results.get(c);
        add({ ...parent,
          id: id(`c${total}`), kind: 'tool', text: c.name, at, imported: true,
          tool: { id: c.id || id('c'), name: c.name, ...(c.provenance && { provenance: c.provenance }), input: c.args ?? null, output: done?.text ?? null, status: done ? (done.error ? 'error' : 'ok') : 'running' },
        });
      }
      return;
    }
    for (const c of m.toolCalls || []) {
      const output = c.resultDisplay ?? c.result ?? null;
      add({ ...parent,
        id: id(`c${total}`), kind: 'tool', text: c.name, at, imported: true,
        tool: { id: c.id || id('c'), name: /^(agent|fork)$/i.test(c.name) ? c.name : c.displayName || c.name,
          ...(c.provenance && { provenance: c.provenance }), input: c.args ?? null, output, status:
          /error|fail|cancel/i.test(c.status || '') ? 'error' : /pending|running|starting|executing/i.test(c.status || '') ? 'running' : 'ok' },
      });
    }
  });
  const rows = out.map((m) => {
    const row = { ...m, text: redactHistory(m.text), agent };
    if (m.tool) {
      row.tool = redactHistoryValue(m.tool);
      if (row.tool.output != null && typeof row.tool.output !== 'string') row.tool.output = JSON.stringify(row.tool.output);
    }
    return row;
  });
  return page ? { items: rows, total } : rows;
}

/** Where the record itself says the CLI ran: its field, else the first line of the first user message (older writes). */
export function historyFolder(rec) {
  const first = rec.messages?.find((m) => String(m.type || m.role || '').toLowerCase() === 'user');
  const own = first && [first.cwd, first.projectRoot].find((v) => typeof v === 'string' && v.trim());
  if (own) return own.trim();
  const parts = first && partsOf(first);
  const text = first ? textOf(parts ? parts.map((p) => p?.text ?? '').join('') : first.content) : '';
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line && path.isAbsolute(line) ? line : null;
}

const IO_LIMIT = 12;
const POLL_LIMIT = 256;

// Both cardinality and payload matter: one CLI file may contain an entire long-running chat.
function historyCache(limit, byteLimit = Infinity) {
  const entries = new Map();
  let total = 0;
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes) {
      const previous = entries.get(key);
      if (previous) { total -= previous.bytes; entries.delete(key); }
      if (bytes > byteLimit) return;
      entries.set(key, { value, bytes });
      total += bytes;
      while (entries.size > limit || total > byteLimit) {
        const oldest = entries.keys().next().value;
        total -= entries.get(oldest).bytes;
        entries.delete(oldest);
      }
    },
  };
}

/** Directory listings retain summaries. Full transcripts are cached only for readers that requested their contents. */
export function createHistory(config) {
  const summaries = historyCache(8192, 4 * 1024 * 1024);
  const bodies = historyCache(16, 8 * 1024 * 1024);
  const dirIndex = historyCache(512, 1024 * 1024);
  const loading = new Map();
  const waiting = [];
  let active = 0;
  let pollCursor = null;

  async function limited(fn) {
    if (active < IO_LIMIT) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try { return await fn(); }
    finally { if (waiting.length) waiting.shift()(); else active--; }
  }

  function missing(error) {
    if (error.code === 'EMFILE' || error.code === 'ENFILE') {
      throw Object.assign(new Error('Недостаточно файловых дескрипторов для чтения истории CLI. Повторите запрос.'), { status: 503, cause: error });
    }
    return null; // a removed or inaccessible recording
  }

  async function load(file, stamp, mtimeMs) {
    let text;
    try { text = await fs.promises.readFile(file, 'utf8'); } catch (e) { return missing(e); }
    let rec;
    try { rec = parseHistoryFile(file, text); } catch { return null; }
    rec.file = file;
    rec.recordStamp = stamp;
    rec.updatedAt ||= mtimeMs;
    const user = rec.messages.find(m => String(m.type || m.role).toLowerCase() === 'user');
    const summary = { id: rec.id, projectHash: rec.projectHash, cwd: rec.cwd, file, model: rec.model,
      title: redactHistory(user ? textOf(partsOf(user) ?? user.content) : path.basename(file)).replace(/\s+/g, ' ').trim().slice(0, 80),
      startedAt: rec.startedAt ?? null, updatedAt: rec.updatedAt, messages: rec.messages.length, ...(rec.raw && { raw: true }) };
    // A sliced title or parsed field can keep the entire source string alive in V8.
    const encoded = JSON.stringify(summary);
    const detached = JSON.parse(encoded);
    summaries.set(file, { stamp, summary: detached }, Buffer.byteLength(encoded));
    return { summary: detached, rec, bytes: Buffer.byteLength(text) };
  }

  async function read(file, needsBody, cacheBody = true) {
    let st;
    try { st = await fs.promises.stat(file); } catch (e) { return missing(e); }
    const stamp = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
    const meta = summaries.get(file);
    if (meta?.stamp === stamp) {
      const summary = meta.summary;
      if (!needsBody?.(summary, stamp)) return { summary };
      const body = bodies.get(file);
      if (body?.stamp === stamp) return { summary, rec: body.rec };
    }
    const key = file + '\0' + stamp;
    let pending = loading.get(key);
    if (!pending) {
      pending = load(file, stamp, st.mtimeMs).finally(() => loading.delete(key));
      loading.set(key, pending);
    }
    const loaded = await pending;
    if (!loaded || !needsBody?.(loaded.summary, stamp)) return loaded && { summary: loaded.summary };
    if (cacheBody) bodies.set(file, { stamp, rec: loaded.rec }, loaded.bytes);
    return { summary: loaded.summary, rec: loaded.rec };
  }

  async function folderStat(dir) {
    try { return await limited(() => fs.promises.stat(dir)); } catch (e) { return missing(e); }
  }

  async function historyFiles(dir) {
    try {
      const files = await limited(() => fs.promises.readdir(dir));
      return files.filter(f => /\.(jsonl?|ndjson)$/i.test(f));
    } catch (e) { return missing(e); }
  }

  const readBatch = (dir, names, needsBody, cacheBody) =>
    Promise.all(names.map(name => limited(() => read(path.join(dir, name), needsBody, cacheBody))));

  async function* batches(dir, needsBody, folder) {
    const files = await historyFiles(dir);
    if (!files) { dirIndex.set(dir, { cwds: null }, 0); return; }
    const cwds = new Set();
    let complete = true, cwdBytes = 0;
    for (let i = 0; i < files.length; i += IO_LIMIT) {
      const batch = await readBatch(dir, files.slice(i, i + IO_LIMIT), needsBody);
      if (folder) for (const row of batch) {
        if (!row) { complete = false; continue; }
        const cwd = row.summary.cwd;
        if (typeof cwd === 'string' && !cwds.has(cwd) && cwdBytes < 32768) {
          cwds.add(cwd);
          cwdBytes += Buffer.byteLength(cwd);
        }
      }
      yield batch;
    }
    // A partial scan or an oversized set cannot prove that a project is absent.
    if (folder) dirIndex.set(dir, { mtimeMs: folder.mtimeMs, cwds: complete && cwdBytes < 32768 ? [...cwds] : null }, Math.min(cwdBytes, 32768));
  }

  /** The record's own idea of its folder: its fields, else the last line of the first user message. */
  const folderOf = (m) => historyFolder({ messages: [m] });

  /**
   * Where the folder is: GigaCode repeats `cwd` on every line (older builds carried it on the first user message and
   * named the chats folder by its sha256), Gemini names it in the record. A named folder that does not hash to the path
   * name is taken for what it says only when it exists; otherwise the record belongs to no known folder.
   */
  async function resolveFolder(rec) {
    const first = rec.messages.find((m) => String(m.type || m.role || '').toLowerCase() === 'user');
    const value = rec.cwd || (first && folderOf(first));
    if (!value) return rec;
    for (const candidate of [value, value.replace(/\\\\/g, '\\')]) {
      if (sha256(candidate) !== rec.projectHash) continue;
      if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return { ...rec, cwd: candidate };
      break; // a relative folder: the only place it can be is the session's cwd
    }
    if (rec.cwd && path.isAbsolute(rec.cwd) && fs.existsSync(rec.cwd)) return rec;
    return { ...rec, cwd: null, projectHash: null };
  }

  const agentDirs = (agent) => (config.agents[agent]?.history?.dirs || []).flatMap(globDirs);

  /** sha256 of the cwd and its main-worktree root (Windows: both drive-letter cases, as CLIs differ). */
  function hashesFor(paths) {
    const set = new Set();
    for (const p of paths.filter(Boolean)) {
      const abs = path.resolve(p);
      set.add(sha256(abs));
      if (/^[a-z]:/i.test(abs)) {
        set.add(sha256(abs[0].toLowerCase() + abs.slice(1)));
        set.add(sha256(abs[0].toUpperCase() + abs.slice(1)));
      }
    }
    return set;
  }

  const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
  const agentsWithHistory = () => Object.keys(config.agents).filter((id) => config.agents[id]?.history?.dirs?.length && config.agents[id].enabled !== false);

  async function* recentRecords(sinceMs, include = () => true) {
    for (const agent of agentsWithHistory()) {
      for (const dir of agentDirs(agent)) {
        const st = await folderStat(dir);
        if (!st) continue;
        for await (const batch of batches(dir, (r, stamp) => r.updatedAt >= sinceMs && include(agent, r.id, stamp), st)) {
          for (const row of batch) if (row?.rec) yield { agent, rec: await resolveFolder(row.rec) };
        }
      }
    }
  }

  // A filename boundary survives deletion and insertion. Each sweep lists current
  // names and stats visited files again to notice replacements and in-place edits.
  async function* pollRecords(sinceMs, include = () => true) {
    let remaining = POLL_LIMIT;
    const start = pollCursor;
    for (const agent of agentsWithHistory().sort()) {
      if (start && agent < start.agent) continue;
      const needsBody = (row, stamp) => row.updatedAt >= sinceMs && include(agent, row.id, stamp);
      for (const dir of [...new Set(agentDirs(agent))].sort()) {
        if (start && agent === start.agent && dir < start.dir) continue;
        const after = agent === start?.agent && dir === start.dir ? start.name : '';
        const files = (await historyFiles(dir) ?? []).filter(name => name > after).sort();
        for (let i = 0; i < files.length;) {
          if (!remaining) return;
          const names = files.slice(i, i + Math.min(IO_LIMIT, remaining));
          const batch = await readBatch(dir, names, needsBody, false);
          for (const [index, row] of batch.entries()) {
            if (row?.rec) yield { agent, rec: await resolveFolder(row.rec) };
            pollCursor = { agent, dir, name: names[index] };
          }
          i += names.length;
          remaining -= names.length;
        }
      }
    }
    pollCursor = null;
  }

  return {
    pollRecords,
    matches(rec, cwd) {
      const recorded = rec.cwd || historyFolder(rec);
      if (!recorded) return hashesFor([cwd]).has(rec.projectHash);
      try { return same(fs.realpathSync(recorded), fs.realpathSync(cwd)); }
      catch { return false; }
    },
    /** Recorded sessions of `paths` (the cwd and its main worktree), newest first. */
    async list(paths, linkedFor) {
      const hashes = hashesFor(paths);
      const ours = (cwd) => paths.some((p) => p && same(p, cwd));
      const out = [];
      for (const agent of agentsWithHistory()) {
        for (const dir of agentDirs(agent)) {
          const st = await folderStat(dir);
          if (!st) continue;
          const hashMatches = hashes.has(path.basename(path.dirname(dir)));
          const previous = dirIndex.get(dir);
          if (!hashMatches && previous?.mtimeMs === st.mtimeMs && previous.cwds && !previous.cwds.some(ours)) continue;
          const matches = [];
          let explicit = false;
          for await (const batch of batches(dir, null, st)) {
            for (const row of batch) {
              if (!row) continue;
              const { projectHash, ...summary } = row.summary;
              if (summary.cwd ? !ours(summary.cwd) : !hashes.has(projectHash)) continue;
              if (summary.cwd) explicit = true;
              matches.push({ ...summary, agent, cwd: summary.cwd || paths[0], linkedSessionId: linkedFor(agent, summary.id) });
            }
          }
          if (hashMatches || explicit) for (const match of matches) out.push(match);
        }
      }
      return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },
    recentRecords,
    async recent(sinceMs) { return Array.fromAsync(recentRecords(sinceMs)); },
    async get(agent, id, cwd = null) {
      if (!config.agents[agent]) fail(404, `агент ${agent} не найден`);
      const dirs = agentDirs(agent);
      const searched = new Set();
      let fallback;
      let fallbackDir;
      const find = async (dir, inFolder) => {
        for await (const batch of batches(dir, r => r.id === id)) {
          for (const row of batch) {
            if (!row?.rec) continue;
            if (!inFolder || inFolder(row.summary)) return resolveFolder(row.rec);
            if (!fallback) { fallback = row.rec; fallbackDir = dir; }
          }
        }
      };
      if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
        const hashes = hashesFor([cwd]);
        for (const dir of dirs) {
          if (!hashes.has(path.basename(path.dirname(dir))) && !dirIndex.get(dir)?.cwds?.some(p => same(p, cwd))) continue;
          searched.add(dir);
          const rec = await find(dir, r => r.cwd ? same(r.cwd, cwd) : hashes.has(r.projectHash));
          if (rec) return rec;
        }
      }
      for (const dir of dirs) {
        if (dir === fallbackDir) return resolveFolder(fallback);
        if (searched.has(dir)) continue;
        const rec = await find(dir);
        if (rec) return rec;
      }
      fail(404, `сессия истории ${id} не найдена`);
    },
  };
}
