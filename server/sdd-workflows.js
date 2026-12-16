import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { commandDirs, launchers, SKILL_PROMPT_BYTES } from './launchers.js';

const stages = {
  explore: 'explore',
  propose: 'propose',
  update: 'update-change',
  continue: 'continue-change',
  apply: 'apply-change',
  validate: 'validate-change',
  verify: 'verify-change',
};

const MAX_BYTES = 64 * 1024;
const operations = { ...stages, new: 'new-change', ff: 'ff-change', sync: 'sync-specs',
  archive: 'archive-change', 'bulk-archive': 'bulk-archive-change', onboard: 'onboard' };
const procedureNames = new Set(Object.entries(operations).flatMap(([stage, suffix]) =>
  ['opsx-' + stage, 'openspec-' + suffix, 'openspec-' + stage]));
export const isSddProcedureName = name => typeof name === 'string' && procedureNames.has(name.toLowerCase().replace(':', '-'));
const codeOrLifecycleSkill = /^(?:openspec|opsx)[-:](?:apply|(?:bulk-)?archive|sync|onboard|ff)(?:$|-)/iu;
const snapshots = new WeakMap();
const gigacode = launchers.gigacode;
const cliHome = gigacode.defaults.commandsHome;

function realDir(dir) {
  try {
    const real = fs.realpathSync.native(dir);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function projectScopes(cwd, projectDirs) {
  if (!cwd) return [];
  const boundary = projectDirs.map(realDir).filter((dir) => dir && inside(dir, cwd))
    .sort((a, b) => b.length - a.length)[0];
  const candidates = commandDirs(cwd, cliHome).slice(0, -1).map((dir) => path.dirname(path.dirname(dir)));
  if (boundary) return candidates.filter((dir) => inside(boundary, dir));
  // Outside a checkout the CLI walk can reach the filesystem root. Only the exact cwd is a project source there.
  const root = candidates.at(-1);
  return root && fs.existsSync(path.join(root, '.git')) ? candidates : [cwd];
}

function source(dir, boundary) {
  const root = realDir(dir);
  return root && (!boundary || inside(boundary, root)) ? { dir, root, boundary } : null;
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function candidate(location, relative) {
  try {
    const file = fs.realpathSync.native(path.join(location.dir, relative));
    // A link to another entry in the same root must not relabel a procedure or a disabled skill.
    if (!inside(location.root, file) || path.relative(path.join(location.root, relative), file)) return null;
    const stat = fs.statSync(file, { bigint: true });
    return stat.isFile() ? { file, stamp: fingerprint(stat), size: stat.size } : null;
  } catch { return null; }
}

function* resourcesIn(group, stage, suffix, disabledSkills) {
  const skills = stage === 'validate' ? ['opsx-validate', 'openspec-validate-change'] : ['openspec-' + suffix, 'opsx-' + stage];
  const commands = ['opsx-' + stage, 'opsx:' + stage, 'openspec-' + suffix, 'openspec:' + suffix];
  if (stage === 'verify') {
    skills.push('openspec-verify');
    commands.push('openspec-verify', 'openspec:verify');
  }
  for (const [kind, locations, names] of [['skill', group.skills, skills], ['command', group.commands, commands]]) {
    for (const location of locations) {
      if (!location) continue;
      for (const name of names) {
        const base = name.split(':').join(path.sep);
        const files = kind === 'skill' ? [path.join(base, 'SKILL.md')] : [base + '.md', base + '.toml'];
        for (const relative of files) {
          const selected = candidate(location, relative);
          if (!selected) continue;
          const resource = Object.freeze({ kind, name, file: selected.file });
          snapshots.set(resource, { location, relative, selected, stage, disabledSkills });
          yield resource;
          break;
        }
      }
    }
  }
}

function resourceGroups({ cwd, agentCfg, projectDirs = [], homeDir = os.homedir(), composer = false } = {}) {
  const root = realDir(cwd);
  const scope = projectScopes(root, projectDirs);
  const home = realDir(homeDir);
  const configured = (dir) => {
    if (typeof dir !== 'string' || !dir) return null;
    if (/^~(?=[\\/]|$)/u.test(dir)) return home ? source(path.join(home, dir.slice(1))) : null;
    if (path.isAbsolute(dir)) return source(dir);
    return root ? source(path.resolve(root, dir), scope.at(-1)) : null;
  };
  const directories = (dir) => {
    const nativeSkills = (!composer || launchers[agentCfg?.launcher]?.defaults.commandsHome === cliHome)
      && source(path.join(dir, cliHome, 'skills'), dir);
    if (nativeSkills) nativeSkills.native = true;
    return {
      skills: [nativeSkills, source(path.join(dir, '.agents', 'skills'), dir)],
      commands: [source(path.join(dir, cliHome, 'commands'), dir)],
    };
  };
  return [
    ...scope.map(directories),
    { skills: [configured(agentCfg?.skillsDir)], commands: [configured(agentCfg?.commandsDir)] },
    ...(home ? [directories(home)] : []),
  ];
}

export function discoverSddWorkflows(options) {
  const groups = resourceGroups(options);
  const resources = {};
  const catalog = options?.includeCatalog ? new Map() : null;
  for (const [stage, suffix] of Object.entries(catalog ? operations : { ...stages, ff: operations.ff })) {
    if (!catalog && stage === 'ff' && resources.propose) continue;
    if (Object.hasOwn(stages, stage)) resources[stage] = null;
    for (const group of groups) {
      for (const hit of resourcesIn(group, stage, suffix, options?.agentCfg?.disabledSkills)) {
        const required = stage === 'verify' ? options?.verifyName : stage === 'validate' ? options?.validateName : null;
        if (required && hit.name !== required) continue;
        if (Object.hasOwn(stages, stage)) resources[stage] ??= hit;
        if (stage === 'ff') resources.propose ??= hit;
        if (!catalog) break;
        const key = hit.kind + '/' + hit.name;
        if (!catalog.has(key)) {
          const entry = Object.freeze({ ...hit, stage });
          snapshots.set(entry, snapshots.get(hit));
          catalog.set(key, entry);
        }
      }
      if (!catalog && (resources[stage] || (stage === 'ff' && resources.propose))) break;
    }
  }
  return catalog ? { resources, catalog: [...catalog.values()] } : { resources };
}

/** Re-resolve the exact selection in the caller's scope. Never accept a path from the selector. */
export function resolveSddWorkflow(options, selection) {
  const { stage, kind, name } = selection ?? {};
  if (!stage || !kind || !name) return null;
  const { catalog } = discoverSddWorkflows({ ...options, includeCatalog: true });
  const matches = catalog.filter(entry => entry.stage === stage && entry.kind === kind && entry.name === name);
  return matches.length === 1 ? matches[0] : null;
}

/** Match only the skills requested by the current task stage. */
export function discoverTaskSkills(names, options) {
  const requested = [...new Set(names)].filter((name) =>
    typeof name === 'string' && /^[a-z0-9][a-z0-9_-]*(?::[a-z0-9][a-z0-9_-]*)?$/i.test(name));
  if (!requested.length) return [];
  const locations = resourceGroups(options).flatMap((group) => group.skills).filter(Boolean);
  const found = [];
  for (const name of requested) {
    const relative = path.join(...name.split(':'), 'SKILL.md');
    for (const location of locations) {
      const selected = candidate(location, relative);
      if (!selected || selected.size > BigInt(MAX_BYTES)) continue;
      const resource = Object.freeze({ kind: 'skill', name, file: selected.file });
      snapshots.set(resource, { location, relative, selected, disabledSkills: options?.agentCfg?.disabledSkills });
      found.push(resource);
      break;
    }
  }
  return found;
}

const taskCatalogCache = new Map();
const headerLimit = 4096;
const catalogLimit = 128;
const safeSkillDir = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;

function skillHeader(location, relative, selected) {
  let fd;
  try {
    fd = fs.openSync(selected.file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (fingerprint(fs.fstatSync(fd, { bigint: true })) !== selected.stamp) return null;
    const bytes = Buffer.alloc(headerLimit);
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, null));
    if (fingerprint(fs.fstatSync(fd, { bigint: true })) !== selected.stamp ||
        candidate(location, relative)?.stamp !== selected.stamp) return null;
    if (!/^\uFEFF?---[ \t]*\r?\n/.test(text)) return {};
    const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text)?.[1];
    if (front === undefined) return null;
    const allowed = new Set(['name', 'description', 'enabled', 'disabled', 'stage', 'role', 'purpose', 'disable-model-invocation']);
    const metadata = {};
    let folded = false;
    for (const line of front.split(/\r?\n/)) {
      if (folded && /^\s+\S/.test(line)) { metadata.description += ' ' + line.trim(); continue; }
      const field = /^([\w-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
      folded = false;
      if (!field || !allowed.has(field[1])) continue;
      const [, key, raw] = field;
      if (Object.hasOwn(metadata, key)) return null;
      const value = key === 'description' ? raw : raw.replace(/\s+#.*$/, '');
      folded = key === 'description' && /^[>|][-+]?\s*$/.test(value);
      metadata[key] = folded ? '' : value.trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    return metadata;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Reuse the OpenSpec resolver's roots, precedence and file identity checks. Read only bounded local metadata. */
export function taskSkillCatalog(options, { refresh = false } = {}) {
  const disabledSkills = options.disabledSkills ?? options.agentCfg?.disabledSkills;
  const packs = Array.isArray(options.agentCfg?.localSkillPacks) ? options.agentCfg.localSkillPacks : [];
  const key = JSON.stringify([options.cwd, options.agentCfg?.skillsDir, options.projectDirs, options.homeDir, disabledSkills,
    options.composer && options.agentCfg?.launcher, packs]);
  const cached = taskCatalogCache.get(key);
  if (!refresh && cached?.until > Date.now()) return cached.items;
  const items = new Map();
  const ambiguous = new Set();
  const locations = resourceGroups(options).flatMap((group) => group.skills).filter(Boolean);
  // Only explicitly selected user extensions contribute Markdown. Never
  // load their commands, hooks, scripts or MCP definitions here.
  const home = packs.length && realDir(options.homeDir ?? os.homedir());
  if (home) for (const pack of new Set(packs)) {
    if (typeof pack !== 'string' || !safeSkillDir.test(pack)) continue;
    const dir = path.join(home, cliHome, 'extensions', pack, 'skills');
    const location = source(dir, home);
    if (location && !path.relative(dir, location.root)) locations.push(location);
  }
  for (const location of locations) {
    const roots = [''];
    let remaining = 1024;
    for (const prefix of roots) {
      if (items.size >= catalogLimit || remaining <= 0) break;
      let entries;
      try { entries = fs.readdirSync(path.join(location.root, prefix), { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (items.size >= catalogLimit || --remaining < 0) break;
        if (!entry.isDirectory() || !safeSkillDir.test(entry.name)) continue;
        const name = prefix ? prefix + ':' + entry.name : entry.name;
        if (items.has(name)) { ambiguous.add(name); continue; }
        const relative = path.join(prefix, entry.name, 'SKILL.md');
        const selected = candidate(location, relative);
        if (!selected) {
          // A plugin namespace shown by the composer must also be resolvable
          // through the agent's catalogue. Never descend past this one level.
          if (!prefix && roots.length < 65) roots.push(entry.name);
          continue;
        }
        if (selected.size > BigInt(MAX_BYTES)) continue;
        const metadata = skillHeader(location, relative, selected);
        const resource = Object.freeze({ kind: 'skill', name, file: selected.file });
        snapshots.set(resource, { location, relative, selected, metadata, disabledSkills });
        const alias = metadata?.name && metadata.name !== name;
        if (alias) ambiguous.add(metadata.name);
        items.set(name, { resource, metadata, native: location.native === true && !alias && !prefix });
      }
    }
  }
  if (taskCatalogCache.size >= 32 && !cached) taskCatalogCache.delete(taskCatalogCache.keys().next().value);
  const result = [...items.values()];
  // A native call only carries a name. On collision deliver the selected file inline.
  for (const name of ambiguous) if (items.has(name)) items.get(name).native = false;
  taskCatalogCache.set(key, { until: Date.now() + 30000, items: result });
  return result;
}

export function skillDisabledReason(resource, metadata, disabled) {
  if (!metadata) return 'Не удалось однозначно прочитать заголовок SKILL.md';
  if (disabled != null && !Array.isArray(disabled)) return 'Проверьте список disabledSkills в профиле CLI';
  if (disabled?.some(name => typeof name === 'string' && (name === resource.name || name === metadata?.name))) return 'Выключен в профиле CLI';
  if (metadata?.disabled?.toLowerCase() === 'true' || metadata?.enabled?.toLowerCase() === 'false') return 'Выключен в SKILL.md';
  return null;
}

// Read an exact profile choice from the user's directories only. A project
// cannot shadow it, and its length need not fit the regular skill catalogue.
export function startupSkillPage(agentCfg, { name, offset = 0, digest }, homeDir, budget = SKILL_PROMPT_BYTES, trace) {
  if (typeof name !== 'string' || !safeSkillDir.test(name) || isSddProcedureName(name) ||
      !Array.isArray(agentCfg?.startupSkills) || !agentCfg.startupSkills.includes(name) ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(budget) || budget < 0 || budget > MAX_BYTES) return null;
  const relative = path.join(name, 'SKILL.md');
  const locations = resourceGroups({ agentCfg: { launcher: agentCfg.launcher }, homeDir }).flatMap(group => group.skills);
  for (const location of locations.filter(Boolean)) {
    const selected = candidate(location, relative);
    if (!selected) continue;
    const metadata = skillHeader(location, relative, selected);
    if (!metadata || metadata.name && metadata.name !== name) return null;
    const skipped = skillDisabledReason({ name }, metadata, agentCfg.disabledSkills) ? 'disabled'
      : metadata['disable-model-invocation']?.toLowerCase() === 'true' ? 'manual'
        : metadata.role || metadata.stage ? 'scoped' : null;
    if (skipped) {
      if (trace) trace.state = skipped;
      return null;
    }
    const revision = createHash('sha256').update(selected.file).update(selected.stamp).digest('hex');
    const totalBytes = Number(selected.size);
    if (!Number.isSafeInteger(totalBytes) || offset > totalBytes || (offset || digest) && digest !== revision) return null;
    let fd;
    try {
      fd = fs.openSync(selected.file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
      if (fingerprint(fs.fstatSync(fd, { bigint: true })) !== selected.stamp) return null;
      const bytes = Buffer.alloc(Math.min(budget + 1, totalBytes - offset));
      if (fs.readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length ||
          fingerprint(fs.fstatSync(fd, { bigint: true })) !== selected.stamp ||
          candidate(location, relative)?.stamp !== selected.stamp) return null;
      let end = Math.min(bytes.length, budget);
      while (end && end < bytes.length && (bytes[end] & 0xC0) === 0x80) end--;
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, end));
      return { available: true, name, text, offset, totalBytes, digest: revision, nextOffset: offset + end < totalBytes ? offset + end : null };
    } catch { return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return null;
}

export function startupSkillPrompt(agentCfg, homeDir, events) {
  if (!Array.isArray(agentCfg?.startupSkills)) return '';
  const parts = [];
  let room = SKILL_PROMPT_BYTES;
  for (const name of new Set(agentCfg.startupSkills)) {
    const trace = { name, source: 'profile', state: 'unavailable' };
    const page = startupSkillPage(agentCfg, { name }, homeDir, room, trace);
    if (typeof name === 'string' && safeSkillDir.test(name) && events && events.length < 50) events.push(trace);
    if (!page) continue;
    const text = page.text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m, '').trim();
    trace.state = !text ? 'reference' : page.nextOffset != null ? 'partial' : 'inline';
    const entry = '[harness] Методика профиля ' + name + (text ? '\n' + text : '');
    room = Math.max(0, room - Buffer.byteLength(entry) - 2);
    parts.push(entry);
    if (page.nextOffset != null) {
      const cursor = { phase: 'profile', name, offset: page.nextOffset, digest: page.digest };
      parts.push('Дочитай инструкцию через workflow_skill(' + JSON.stringify(cursor) + '), затем по nextOffset до конца.');
    }
  }
  return parts.join('\n\n');
}

/** Explicit mentions are resolved in the sending chat. Quotes, replies and tool output supply no authority. */
export function selectedSkills(items, options) {
  const names = new Set();
  for (const item of items) {
    if (item.from !== 'user' || item.answerTo || item.agentMessage || item.planUserInput) continue;
    const text = item.displayText ?? item.text;
    if (!text?.includes('$') || text.trimStart().startsWith('/')) continue;
    let fence;
    for (const line of text.split(/\r?\n/)) {
      if (line === 'Вложения:') break;
      const marker = /^\s*(```|~~~)/.exec(line)?.[1];
      if (marker) { if (!fence || fence === marker) fence = fence ? null : marker; continue; }
      if (fence || /^\s*>/.test(line)) continue;
      for (const match of line.replace(/`[^`]*`/g, ' ').matchAll(/(?:^|\s)\$([a-z0-9][\w.-]{0,79}(?::[a-z0-9][\w.-]{0,79})?)(?=[\s,;!?)]|$)/gi)) {
        names.add(match[1]);
      }
    }
  }
  if (!names.size) return [];
  const index = new Map(taskSkillCatalog({ ...options, composer: true }, { refresh: true }).map(row => [row.resource.name, row]));
  const selected = [];
  for (const name of names) {
    const row = index.get(name);
    if (!row || skillDisabledReason(row.resource, row.metadata, options.agentCfg.disabledSkills)) continue;
    const procedure = isSddProcedureName(name);
    const material = !procedure && readSddWorkflow(row.resource, { strictUtf8: true });
    if (material || procedure) selected.push({ name, native: row.native, procedure, material });
    if (selected.length >= 8) break;
  }
  return selected;
}

/** Only metadata from the selected OpenSpec entry, never the general skill library. */
export function sddProcedureAccess(resource, agentCfg) {
  const snapshot = snapshots.get(resource);
  if (!snapshot || snapshot.selected.size > BigInt(MAX_BYTES)) return null;
  if (resource.kind === 'command') return { native: true };
  const { location, relative, selected } = snapshot;
  const metadata = snapshot.metadata ??= skillHeader(location, relative, selected);
  if (skillDisabledReason(resource, metadata, agentCfg?.disabledSkills ?? snapshot.disabledSkills) ||
      (metadata.name !== resource.name && isSddProcedureName(metadata.name))) return null;
  return { native: !!location.native && (!metadata.name || metadata.name === resource.name) };
}

/** Read one discovery result. Rediscover before reading a serialized or stale selection. */
export function readSddWorkflow(resource, { maxBytes = MAX_BYTES, documentationOnly = false, strictUtf8 = false } = {}) {
  const snapshot = snapshots.get(resource);
  if (!snapshot || (documentationOnly && (snapshot.stage === 'apply' ||
      (snapshot.stage !== 'ff' && codeOrLifecycleSkill.test(resource.name)))) ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 1) return null;
  const limit = Math.min(maxBytes, MAX_BYTES);
  if (resource.kind === 'skill' && !sddProcedureAccess(resource)) return null;
  const { location, relative, selected } = snapshot;
  const current = () => {
    if (source(location.dir, location.boundary)?.root !== location.root) return false;
    const found = candidate(location, relative);
    return found?.file === selected.file && found.stamp === selected.stamp && found.size <= BigInt(limit);
  };
  let fd;
  try {
    if (!current()) return null;
    fd = fs.openSync(selected.file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const statMatches = () => {
      const stat = fs.fstatSync(fd, { bigint: true });
      return stat.isFile() && fingerprint(stat) === selected.stamp;
    };
    if (!statMatches()) return null;
    const bytes = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > limit || !statMatches() || !current()) return null;
    const text = strictUtf8 ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used)) : bytes.toString('utf8', 0, used);
    // Keep command interpolation and native slash execution in the launcher.
    const invocation = resource.kind === 'skill'
      ? { tool: 'skill', args: { skill: resource.name } }
      : { command: '/' + resource.name, hint: gigacode.defaults.commandHint(resource.name) };
    return { ...resource, text, invocation };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
