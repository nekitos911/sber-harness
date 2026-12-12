import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandDirs, launchers } from './launchers.js';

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
    if (!inside(location.root, file)) return null;
    const stat = fs.statSync(file, { bigint: true });
    return stat.isFile() ? { file, stamp: fingerprint(stat), size: stat.size } : null;
  } catch { return null; }
}

function* resourcesIn(group, stage, suffix) {
  const skills = stage === 'validate' ? ['opsx-validate', 'openspec-validate-change'] : ['openspec-' + suffix, 'opsx-' + stage];
  const commands = ['opsx-' + stage, 'opsx:' + stage, 'openspec-' + suffix, 'openspec:' + suffix];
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
          snapshots.set(resource, { location, relative, selected, stage });
          yield resource;
          break;
        }
      }
    }
  }
}

function resourceGroups({ cwd, agentCfg, projectDirs = [], homeDir = os.homedir() } = {}) {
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
    const nativeSkills = source(path.join(dir, cliHome, 'skills'), dir);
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
  const operations = catalog ? { ...stages, new: 'new-change', ff: 'ff-change', sync: 'sync-specs',
    archive: 'archive-change', 'bulk-archive': 'bulk-archive-change', onboard: 'onboard' } : { ...stages, ff: 'ff-change' };
  for (const [stage, suffix] of Object.entries(operations)) {
    if (!catalog && stage === 'ff' && resources.propose) continue;
    if (Object.hasOwn(stages, stage)) resources[stage] = null;
    for (const group of groups) {
      for (const hit of resourcesIn(group, stage, suffix)) {
        const required = stage === 'verify' ? options?.verifyName : stage === 'validate' ? options?.validateName : null;
        if (required && hit.name !== required) continue;
        if (Object.hasOwn(stages, stage)) resources[stage] ??= hit;
        if (stage === 'ff') resources.propose ??= hit;
        if (!catalog) break;
        const key = hit.kind + '/' + hit.name;
        if (!catalog.has(key)) catalog.set(key, { ...hit, stage });
      }
      if (!catalog && (resources[stage] || (stage === 'ff' && resources.propose))) break;
    }
  }
  return catalog ? { resources, catalog: [...catalog.values()] } : { resources };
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
      snapshots.set(resource, { location, relative, selected });
      found.push(resource);
      break;
    }
  }
  return found;
}

const taskCatalogCache = new Map();
const headerLimit = 4096;
const catalogLimit = 128;
const safeSkillDir = /^[a-z0-9][a-z0-9_-]*$/i;

function skillHeader(location, relative, selected) {
  let fd;
  try {
    fd = fs.openSync(selected.file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (fingerprint(fs.fstatSync(fd, { bigint: true })) !== selected.stamp) return null;
    const bytes = Buffer.alloc(headerLimit);
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, null));
    if (fingerprint(fs.fstatSync(fd, { bigint: true })) !== selected.stamp ||
        candidate(location, relative)?.stamp !== selected.stamp) return null;
    const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
    if (!front) return {};
    const allowed = new Set(['name', 'description', 'enabled', 'disabled', 'stage', 'role', 'purpose']);
    const metadata = {};
    let folded = false;
    for (const line of front.split(/\r?\n/)) {
      if (folded && /^\s+\S/.test(line)) { metadata.description += ' ' + line.trim(); continue; }
      const field = /^(\w+):[ \t]*(.*)$/.exec(line);
      folded = false;
      if (!field || !allowed.has(field[1])) continue;
      const [, key, value] = field;
      folded = key === 'description' && /^[>|][-+]?\s*$/.test(value);
      metadata[key] = folded ? '' : value.trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    return metadata;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Reuse the OpenSpec resolver's roots, precedence and file identity checks. Read only bounded local metadata. */
export function taskSkillCatalog(options, { refresh = false } = {}) {
  const key = JSON.stringify([options.cwd, options.agentCfg?.skillsDir, options.projectDirs, options.homeDir]);
  const cached = taskCatalogCache.get(key);
  if (!refresh && cached?.until > Date.now()) return cached.items;
  const items = new Map();
  const locations = resourceGroups(options).flatMap((group) => group.skills).filter(Boolean);
  for (const location of locations) {
    let entries;
    try { entries = fs.readdirSync(location.root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (items.size >= catalogLimit) break;
      if (!entry.isDirectory() || !safeSkillDir.test(entry.name) || items.has(entry.name)) continue;
      const relative = path.join(entry.name, 'SKILL.md');
      const selected = candidate(location, relative);
      if (!selected || selected.size > BigInt(MAX_BYTES)) continue;
      const metadata = skillHeader(location, relative, selected);
      const resource = Object.freeze({ kind: 'skill', name: entry.name, file: selected.file });
      snapshots.set(resource, { location, relative, selected });
      items.set(entry.name, { resource, metadata, native: location.native === true });
    }
  }
  if (taskCatalogCache.size >= 32 && !cached) taskCatalogCache.delete(taskCatalogCache.keys().next().value);
  const result = [...items.values()];
  taskCatalogCache.set(key, { until: Date.now() + 30000, items: result });
  return result;
}

/** Read one discovery result. Rediscover before reading a serialized or stale selection. */
export function readSddWorkflow(resource, { maxBytes = MAX_BYTES, documentationOnly = false, strictUtf8 = false } = {}) {
  const snapshot = snapshots.get(resource);
  if (!snapshot || (documentationOnly && (snapshot.stage === 'apply' ||
      (snapshot.stage !== 'ff' && codeOrLifecycleSkill.test(resource.name)))) ||
    !Number.isSafeInteger(maxBytes) || maxBytes < 1) return null;
  const limit = Math.min(maxBytes, MAX_BYTES);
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
