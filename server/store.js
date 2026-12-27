// JSON persistence under <dataDir>: db.json, transcripts/<sid>.json, terms/<sid>.log, runs/<sid>/, token.
// Writes are debounced and atomic (tmp + rename); flush() writes everything synchronously (exit, signals).
// db.json and transcripts keep the previous good copy in <file>.bak; an unreadable file is restored from it on load.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Transcript } from './transcript.js';
import { resumeRequirements } from './work-resume.js';

const DEBOUNCE_MS = 200; // contract: <= 250 ms (a journal append; whole files at the turn end)
const DB_EVERY_MS = 1000; // db.json changes with every agent event: rewritten at most once a second
const JOURNAL_MAX = 4 * 1024 * 1024; // a journal bigger than this is folded into its transcript
const RETRY_MS = 1000; // a failed write (file held by another process) is retried
const MAX_LOADED = 50; // transcripts kept in memory (LRU); one with a running turn always stays
export const TERM_LOG_MAX = 2 * 1024 * 1024;

const BAK_EVERY_MS = 10000; // the .bak is the last good copy, refreshed at most this often (big transcripts stream)
const bakAt = new Map(); // file -> last backup time

export function writeAtomic(file, data, backup = false, strict = false) {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let owned = false;
  try {
    const fd = fs.openSync(tmp, 'wx');
    owned = true;
    try {
      fs.writeFileSync(fd, data);
      if (strict) fs.fsyncSync(fd);
    } catch (error) {
      try { fs.closeSync(fd); } catch {}
      throw error;
    }
    fs.closeSync(fd);
    if (backup && Date.now() - (bakAt.get(file) || 0) >= BAK_EVERY_MS) {
      const stagedBackup = tmp + '.bak';
      try {
        if (fs.existsSync(file)) {
          fs.copyFileSync(file, stagedBackup, fs.constants.COPYFILE_EXCL);
          let destination = file + '.bak';
          if (typeof backup === 'function') {
            try {
              if (!backup(JSON.parse(fs.readFileSync(stagedBackup, 'utf8')))) throw new SyntaxError();
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
              destination = corruptCopyName(file);
            }
          }
          fs.renameSync(stagedBackup, destination);
          if (destination === file + '.bak') bakAt.set(file, Date.now());
        }
      } finally { fs.rmSync(stagedBackup, { force: true }); }
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    if (owned) try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export function atomicContentChanged(file, data) {
  try { return fs.readFileSync(file, 'utf8') !== data; }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return true;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rows = value => Array.isArray(value) && value.every(object);
const corruptCopyName = file => `${file}.corrupt-${Date.now()}-${randomBytes(4).toString('hex')}`;

function validDb(db) {
  const lists = ['tasks', 'workspaces', 'sessions', 'notifications'];
  const maps = ['seq', 'agentMeta', 'deliveryBySession'];
  return object(db) && [...lists, ...maps].some(key => key in db)
    && lists.every(key => !(key in db) || rows(db[key]))
    && (!('deletedTokenUsage' in db) || rows(db.deletedTokenUsage))
    && (!('tokenResetHistory' in db) || rows(db.tokenResetHistory))
    && maps.every(key => !(key in db) || object(db[key]))
    && (db.sessions ?? []).every(s => !('queue' in s) || rows(s.queue))
    && Object.values(db.deliveryBySession ?? {}).every(receipts => object(receipts) && Object.values(receipts).every(object));
}

function readJson(file, fallback, valid, onRestore) {
  function read(name) {
    const raw = fs.readFileSync(name, 'utf8');
    const value = JSON.parse(raw);
    if (!valid(value)) throw new SyntaxError('Некорректная структура данных');
    return { value, raw };
  }
  try { return read(file).value; }
  catch (primary) {
    if (primary.code !== 'ENOENT' && !(primary instanceof SyntaxError)) throw primary;
    let backup;
    try { backup = read(file + '.bak'); }
    catch (error) {
      if (primary.code === 'ENOENT' && error.code === 'ENOENT') return fallback();
      throw new Error(`Не удалось восстановить ${file} из .bak (${primary.code ?? primary.name}, ${error.code ?? error.name})`, { cause: error });
    }
    if (primary.code !== 'ENOENT') {
      fs.copyFileSync(file, corruptCopyName(file), fs.constants.COPYFILE_EXCL);
    }
    writeAtomic(file, backup.raw, false, true);
    onRestore(file);
    return backup.value;
  }
}

// A nonempty directory cannot replace another nonempty directory. A dead owner's unique
// tombstone stays nonempty so two concurrent recoveries cannot rename the successor away.
const localClaims = new Set();
function claimWriter(dataDir, staleClaim) {
  fs.mkdirSync(dataDir, { recursive: true });
  const active = path.join(dataDir, '.store-writer');
  const id = `${process.pid}-${Date.now()}-${randomBytes(12).toString('hex')}`;
  const candidate = path.join(dataDir, '.store-claim-' + id);
  fs.mkdirSync(candidate);
  function cleanup() {
    fs.rmSync(path.join(candidate, id), { force: true });
    fs.rmdirSync(candidate);
  }
  try {
    fs.writeFileSync(path.join(candidate, id), '', { flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(candidate, active); break; }
      catch (error) {
        if (attempt >= 8 || !['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        let entries;
        try { entries = fs.readdirSync(active); }
        catch (readError) { if (readError.code === 'ENOENT') continue; throw readError; }
        const [owner] = entries;
        const match = /^(\d+)-(\d+)-[0-9a-f]{24}$/.exec(owner);
        if (entries.length !== 1 || !match) throw error;
        const pid = Number(match[1]);
        let alive = localClaims.has(owner);
        if (pid !== process.pid) {
          try { process.kill(pid, 0); alive = true; }
          catch (probe) {
            // A protected process may have reused the PID. startServer verifies its birth before reclaiming this exact marker.
            if (probe.code === 'EPERM') alive = true;
            else if (probe.code !== 'ESRCH') throw probe;
          }
        }
        if (alive && owner !== staleClaim) throw Object.assign(new Error(`Каталог данных занят процессом ${pid}: ${dataDir}`),
          { code: 'ELOCKED', claim: owner, ownerPid: pid, claimedAt: Number(match[2]) });
        const tombstone = path.join(dataDir, '.store-dead-' + owner);
        try { fs.renameSync(active, tombstone); }
        catch (move) {
          if (move.code !== 'ENOENT' && !fs.existsSync(tombstone)) throw move;
        }
      }
    }
  } catch (error) { cleanup(); throw error; }
  localClaims.add(id);
  return () => {
    fs.renameSync(active, candidate);
    localClaims.delete(id);
    cleanup();
  };
}

export function createStore(dataDir, staleClaim) {
  const release = claimWriter(dataDir, staleClaim);
  try { return openStore(dataDir, release); }
  catch (error) { release(); throw error; }
}

function openStore(dataDir, release) {
  for (const d of ['transcripts', 'terms', 'runs']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
  const dbFile = path.join(dataDir, 'db.json');
  const tokenFile = path.join(dataDir, 'token');
  function newDb() {
    const remnants = fs.readdirSync(dataDir).some(name => name.startsWith('db.json.'));
    const history = fs.existsSync(tokenFile) && ['transcripts', 'runs', 'terms'].some(dir => fs.readdirSync(path.join(dataDir, dir)).length);
    if (remnants || history) throw new Error(`Отсутствуют ${dbFile} и .bak, но остались файлы хранилища`);
    return {};
  }
  const restored = [];
  const db = { seq: { task: 0 }, tasks: [], workspaces: [], sessions: [], notifications: [], agentMeta: {}, ...readJson(dbFile, newDb, validDb, (f) => restored.push(f)) };
  let onNotice = null;
  /** A notification about a restored file (db.notifications + the live channel once index.js connects it). */
  function restoredNotice(file) {
    const n = { id: `n_${randomBytes(4).toString('hex')}`, at: Date.now(), read: false, kind: 'error', sessionId: null, taskId: null, text: `${path.basename(file)} — восстановлено из резервной копии` };
    db.notifications.push(n);
    mark('db');
    onNotice?.(n);
  }

  let token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '';
  if (!token) {
    token = randomBytes(24).toString('hex');
    writeAtomic(tokenFile, token);
  }

  const transcripts = new Map();
  const resumeIndex = new Map();
  const termLogs = new Map(); // sid -> string (ring)
  const dirty = new Set(); // 'db' | 't:<sid>' | 'term:<sid>'
  let timer = null;
  let closed = false;

  const fileFor = (key) => {
    if (key === 'db') return [dbFile, () => JSON.stringify(db)]; // compact: rewritten often while agents stream
    const [kind, sid] = key.split(':');
    if (kind === 't') return [path.join(dataDir, 'transcripts', `${sid}.json`), () => transcripts.get(sid).snapshot()];
    return [path.join(dataDir, 'terms', `${sid}.log`), () => termLogs.get(sid) || ''];
  };

  // While agents stream, a whole 8 MB transcript rewritten 5 times a second (× every running chat, each a new file the
  // antivirus scans) loaded the CPU to 100%: between full writes, only what changed is appended to a journal.
  const journalOf = (sid) => path.join(dataDir, 'transcripts', `${sid}.jsonl`); // changed messages, one per line
  const changed = new Map(); // sid -> Map(message id -> message) since the last write
  const journalSize = new Map(); // sid -> bytes in its journal
  const termTail = new Map(); // sid -> output since the last write of its log
  const termSize = new Map(); // sid -> chars in the log file
  let dbAt = 0;

  function finishSnapshot(sid) {
    const transcript = transcripts.get(sid);
    const journal = journalOf(sid);
    if (transcript.needsSnapshot && fs.existsSync(journal)) fs.renameSync(journal, corruptCopyName(journal));
    else fs.rmSync(journal, { force: true });
    transcript.needsSeparator = false;
    transcript.needsSnapshot = false;
    journalSize.delete(sid);
  }

  /** A turn flush saves metadata and folds its own journal. A full checkpoint folds all loaded journals. */
  function flush(full = true, durable = false, turnId = null) {
    if (closed) return;
    clearTimeout(timer);
    timer = null;
    let failed = false;
    let later = false;
    const keys = new Set(dirty);
    if (full) {
      keys.add('db'); // a turn end, close or signal always writes the current metadata
      dirty.add('db');
    }
    if (turnId !== null) {
      if (journalSize.has(turnId) && transcripts.has(turnId)) keys.add(`t:${turnId}`);
    } else if (full) {
      for (const sid of journalSize.keys()) if (transcripts.has(sid)) keys.add(`t:${sid}`); // an evicted one stays journaled
    }
    for (const key of keys) {
      const [file, data] = fileFor(key);
      const [kind, sid] = key.split(':');
      try {
        if (key === 'db' && !full && Date.now() - dbAt < DB_EVERY_MS) {
          later = true;
          continue;
        }
        const journaled = turnId !== null ? sid !== turnId : !full && (journalSize.get(sid) || 0) < JOURNAL_MAX;
        if (kind === 't' && journaled && !transcripts.get(sid).needsSnapshot && fs.existsSync(file)) {
          const transcript = transcripts.get(sid);
          const separator = transcript.needsSeparator ? '\n' : '';
          const lines = separator + [...(changed.get(sid)?.values() ?? [])].map((m) => `${transcript.record(m)}\n`).join('');
          transcript.needsSnapshot = true; // a partial append on failure must be compacted before the next append
          fs.appendFileSync(journalOf(sid), lines);
          transcript.needsSnapshot = false;
          transcript.needsSeparator = false;
          journalSize.set(sid, (journalSize.get(sid) || 0) + Buffer.byteLength(lines));
        } else if (kind === 'term' && !full && fs.existsSync(file) && (termSize.get(sid) || 0) + (termTail.get(sid) || '').length < TERM_LOG_MAX * 2) {
          fs.appendFileSync(file, termTail.get(sid) || '');
          termSize.set(sid, (termSize.get(sid) || 0) + (termTail.get(sid) || '').length);
        } else {
          const text = data();
          const backup = key === 'db' ? validDb : kind === 't' && Transcript.validSnapshot;
          writeAtomic(file, text, backup, durable);
          if (kind === 't') finishSnapshot(sid);
          if (kind === 'term') termSize.set(sid, text.length);
          if (key === 'db') dbAt = Date.now();
        }
        if (kind === 't') changed.delete(sid);
        if (kind === 'term') termTail.delete(sid);
        dirty.delete(key);
      } catch (e) {
        dirty.add(key);
        failed = true; // stays dirty (e.g. an antivirus holds the file): written on the retry
        console.error(`[store] write ${file} failed: ${e.message}`);
      }
    }
    if ((failed || later) && !closed) timer = setTimeout(() => flush(false), failed ? RETRY_MS : DEBOUNCE_MS);
    evict();
  }

  function mark(key) {
    if (closed) return;
    dirty.add(key);
    timer ||= setTimeout(() => flush(false), DEBOUNCE_MS);
  }

  function checkpoint() {
    flush(true, true);
    if (dirty.size) throw new Error('Не удалось сохранить данные: ' + [...dirty].join(', '));
  }

  let keepLoaded = () => false; // sessions.js: a transcript with a running turn is never evicted
  function getTranscript(sid) {
    if (closed) return transcripts.get(sid) ?? new Transcript([], '');
    let transcript = transcripts.get(sid);
    if (transcript) {
      transcripts.delete(sid); // Map order = least recently used first
    } else {
      const file = path.join(dataDir, 'transcripts', `${sid}.json`);
      const snapshot = readJson(file, () => {
        if (fs.existsSync(journalOf(sid))) throw new Error(`Отсутствуют ${file} и .bak, но остался журнал`);
        return [];
      }, Transcript.validSnapshot, restoredNotice);
      let journal = '';
      try { journal = fs.readFileSync(journalOf(sid), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      transcript = new Transcript(snapshot, journal);
      if (journal) journalSize.set(sid, Buffer.byteLength(journal));
      setTimeout(evict, 0).unref?.(); // not now: the caller holds this list
    }
    transcripts.set(sid, transcript);
    return transcript;
  }

  /** At most MAX_LOADED transcripts stay in memory: the least recently used, saved and idle ones go. */
  function evict(limit = MAX_LOADED, protectedIds) {
    const before = transcripts.size;
    for (const sid of transcripts.keys()) {
      if (transcripts.size <= limit) break;
      if (dirty.has(`t:${sid}`) || keepLoaded(sid) || protectedIds?.has(sid)) continue;
      transcripts.delete(sid);
      if (protectedIds) resumeIndex.delete(sid);
    }
    return before - transcripts.size;
  }

  const onExit = () => { flush(true); closed = true; release(); };
  process.on('exit', onExit);
  for (const f of restored) restoredNotice(f);

  function discard() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    timer = null;
    process.off('exit', onExit);
    release();
  }

  return {
    db,
    token,
    dataDir,
    hasPendingWrites: () => closed || dirty.size > 0,
    save: () => mark('db'),
    commitDb() {
      if (closed) return;
      writeAtomic(dbFile, JSON.stringify(db), validDb, true);
      dbAt = Date.now();
      dirty.delete('db');
    },
    commitTranscript(sid, compare) {
      if (closed) return;
      const transcript = getTranscript(sid);
      if (compare) transcript.sort(compare);
      const file = path.join(dataDir, 'transcripts', `${sid}.json`);
      writeAtomic(file, transcript.snapshot(), Transcript.validSnapshot, true);
      finishSnapshot(sid);
      changed.delete(sid);
      dirty.delete(`t:${sid}`);
    },
    set onNotice(fn) { onNotice = fn; },
    set keepLoaded(fn) { keepLoaded = fn; },
    loadedTranscripts: () => transcripts.size,
    reclaimTranscripts: protectedIds => evict(0, protectedIds),
    flush: () => flush(true),
    flushTurn: (sid) => flush(true, false, sid),
    checkpoint,
    discard,
    messages: (sid) => getTranscript(sid).messages,
    // Search must not restore a damaged cold transcript, evict active chats
    // or load an unbounded collection of large tool logs.
    lookupMessages(sid, budget) {
      const hot = transcripts.get(sid);
      if (hot) return hot.messages;
      if (!/^s_[a-z0-9]+$/i.test(sid)) return null;
      const file = path.join(dataDir, 'transcripts', sid + '.json');
      const journal = journalOf(sid);
      const base = fs.lstatSync(file, { throwIfNoEntry: false });
      const tail = fs.lstatSync(journal, { throwIfNoEntry: false });
      if (!base?.isFile() || tail && !tail.isFile()) return null;
      const bytes = base.size + (tail?.size ?? 0);
      if (bytes > budget.remaining) return null;
      budget.remaining -= bytes;
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Transcript.validSnapshot(rows)) return null;
      return tail ? new Transcript(rows, fs.readFileSync(journal, 'utf8')).messages : rows;
    },
    resumeTerms(sid) {
      const terms = resumeIndex.get(sid) ?? resumeRequirements(getTranscript(sid).messages);
      resumeIndex.delete(sid);
      resumeIndex.set(sid, terms);
      if (resumeIndex.size > 512) resumeIndex.delete(resumeIndex.keys().next().value);
      return terms;
    },
    messageIndex: (sid, id) => getTranscript(sid).entries.get(id)?.index ?? -1,
    putMessage(sid, msg) {
      if (closed) return msg;
      if (msg.kind === 'user' || msg.kind === 'question') resumeIndex.delete(sid);
      getTranscript(sid).put(msg);
      if (!changed.has(sid)) changed.set(sid, new Map());
      changed.get(sid).set(msg.id, msg);
      mark(`t:${sid}`);
      return msg;
    },
    termLog(sid) {
      if (!termLogs.has(sid)) {
        let text = '';
        try { text = fs.readFileSync(path.join(dataDir, 'terms', `${sid}.log`), 'utf8'); } catch {}
        termSize.set(sid, text.length);
        termLogs.set(sid, text.length > TERM_LOG_MAX ? text.slice(text.length - TERM_LOG_MAX) : text); // appended past the ring
      }
      return termLogs.get(sid);
    },
    appendTermLog(sid, data) {
      let text = this.termLog(sid) + data;
      if (text.length > TERM_LOG_MAX) text = text.slice(text.length - TERM_LOG_MAX);
      termLogs.set(sid, text);
      termTail.set(sid, (termTail.get(sid) || '') + data);
      mark(`term:${sid}`);
    },
    runDir(sid) {
      const dir = path.join(dataDir, 'runs', sid);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    removeSessionFiles(sid) {
      if (closed) return;
      resumeIndex.delete(sid);
      transcripts.delete(sid);
      termLogs.delete(sid);
      dirty.delete(`t:${sid}`);
      dirty.delete(`term:${sid}`);
      changed.delete(sid);
      journalSize.delete(sid);
      termTail.delete(sid);
      termSize.delete(sid);
      fs.rmSync(journalOf(sid), { force: true });
      fs.rmSync(path.join(dataDir, 'transcripts', `${sid}.json`), { force: true });
      fs.rmSync(path.join(dataDir, 'transcripts', `${sid}.json.bak`), { force: true });
      fs.rmSync(path.join(dataDir, 'terms', `${sid}.log`), { force: true });
    },
    close() {
      if (closed) return;
      checkpoint();
      discard();
    },
  };
}
