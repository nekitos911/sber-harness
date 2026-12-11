// The snapshot stays a JSON array and the journal stays one message per line.
// _storeRev is a disk-only, per-message revision. A late journal line cannot undo a compacted message.
export class Transcript {
  messages = [];
  entries = new Map();
  needsSeparator = false;

  needsSnapshot = false;

  static validSnapshot(value) {
    return Array.isArray(value) && value.every(record => record && typeof record.id === 'string');
  }

  constructor(snapshot, journal) {
    for (const record of snapshot) this.restore(record);
    const lines = journal.split('\n');
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); }
      catch (error) {
        if (index < lines.length - 1) throw new Error(`Повреждена строка журнала ${index + 1}`, { cause: error });
        this.needsSnapshot = true;
        break;
      }
      if (!record || typeof record.id !== 'string') throw new Error(`Некорректная запись журнала в строке ${index + 1}`);
      this.restore(record);
    }
    this.needsSeparator = !!journal && !journal.endsWith('\n');
  }

  restore(record) {
    if (!record || typeof record.id !== 'string') return;
    const { _storeRev, ...message } = record;
    const revision = Number.isSafeInteger(_storeRev) && _storeRev > 0 ? _storeRev : 0;
    const entry = this.entries.get(message.id);
    // Legacy records have no revision; replay those in file order until a versioned record is encountered.
    if (entry?.revision > 0 && entry.revision >= revision) return;
    this.set(message, revision, entry);
  }

  put(message) {
    const entry = this.entries.get(message.id);
    this.set(message, Math.max(1, entry?.revision ?? 0) + 1, entry);
  }

  set(message, revision, entry) {
    if (!entry) {
      entry = { index: this.messages.length, revision: 0, json: null };
      this.entries.set(message.id, entry);
    }
    this.messages[entry.index] = message;
    entry.revision = revision;
    entry.json = null;
  }

  record(message) {
    const entry = this.entries.get(message.id);
    return entry.json ??= JSON.stringify({ ...message, _storeRev: Math.max(1, entry.revision) });
  }

  sort(compare) {
    this.messages.sort(compare);
    for (const [index, message] of this.messages.entries()) this.entries.get(message.id).index = index;
  }

  snapshot() {
    return `[${this.messages.map((m) => this.record(m)).join(',')}]`;
  }
}
