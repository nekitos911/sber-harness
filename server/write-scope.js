import fs from 'node:fs';
import path from 'node:path';
import { resolveInside } from './fs.js';

// Compare in the most restrictive filesystem namespace shared by supported hosts.
export function portableKey(file) {
  const segments = file.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\ufffd<>:"\\|?*]|[ .]$/.test(part)
    || /^\.(?:git)(?:~\d+)?$/i.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw Object.assign(new Error('Снимок содержит непереносимый путь'), { status: 409 });
  }
  return segments.map((part) => part.normalize('NFC').toLowerCase()).join('/');
}

export const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
export const sameTarget = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();

export function claimPath(tree, cwd, input) {
  const file = input.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '');
  const invalid = () => Object.assign(new Error('Нужен переносимый относительный путь внутри дерева'), { status: 400 });
  try { portableKey(file); } catch { throw invalid(); }
  const { real, abs } = resolveInside(cwd, file);
  const stat = fs.statSync(real, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.nlink > 1) throw invalid();
  for (let entry = abs; entry !== path.dirname(entry); entry = path.dirname(entry)) {
    if (fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(entry)) throw invalid();
  }
  const relative = path.relative(tree, real).split(path.sep).join('/');
  try { portableKey(relative); } catch { throw invalid(); }
  return relative;
}

export function uniqueClaimPaths(paths) {
  const keys = new Map();
  for (const file of paths) {
    const key = portableKey(file);
    if (!keys.has(key)) keys.set(key, file.normalize('NFC'));
  }
  return [...keys.values()];
}

export function pathRelation(left, right) {
  if (left.planId && left.planId === right.planId && left.base && left.base === right.base &&
      left.integrationNodes.some(id => right.integrationNodes.includes(id))) return 'common_integration';
  if (!left.targets.length || !right.targets.length) return 'unknown';
  return left.targets.some(target => right.targets.some(other => sameTarget(target, other))) ? 'common_target' : 'independent_targets';
}
