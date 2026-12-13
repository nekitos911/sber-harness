// Read command metadata as syntax, never by importing the provider's code.
// Only names leave the worker. Descriptions can contain prompts or paths.
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { parser } from '@lezer/javascript';

const word = /^[\w-][\w.-]{0,95}$/;
const limit = 512;

export function literalCommandPaths(source) {
  const tree = parser.parse(source);
  const raw = node => source.slice(node.from, node.to);
  const objects = new Map(), bindings = new Map();
  const invalid = new Set();
  tree.iterate({ enter(node) {
    if (node.type.isError) {
      // One unsupported construct in a large bundle need not affect unrelated
      // declarations. Never trust a command object with a recovered subtree.
      for (let p = node.node.parent; p; p = p.parent) {
        if (p.name !== 'ObjectExpression') continue;
        if (invalid.has(p.from)) break;
        invalid.add(p.from);
      }
      return;
    }
    if (node.name === 'VariableDefinition') {
      const def = node.node;
      const name = raw(def);
      const value = def.nextSibling?.nextSibling;
      // Resolve only a unique, direct const binding in this lexical scope.
      const scope = def.parent?.parent;
      const literal = !bindings.has(name) && def.parent?.firstChild?.name === 'const' &&
        def.nextSibling?.name === 'Equals' && value?.name === 'ObjectExpression' &&
        (scope?.name === 'Script' || scope?.name === 'Block');
      bindings.set(name, literal ? { at: value.from, from: scope.from, to: scope.to } : null);
    }
    if (node.name !== 'ObjectExpression') return;
    const fields = new Map();
    for (const prop of node.node.getChildren('Property')) {
      const key = prop.firstChild;
      if (key?.name !== 'PropertyDefinition' && key?.name !== 'String') continue;
      const tag = key.name === 'String' ? raw(key).slice(1, -1) : raw(key);
      if (fields.has(tag)) return;
      fields.set(tag, prop.lastChild);
    }
    const field = fields.get('name');
    if (field?.name !== 'String') return;
    const name = raw(field).slice(1, -1);
    if (!word.test(name)) return;
    const children = fields.get('subCommands') ?? fields.get('subcommands');
    const refs = [];
    if (children?.name === 'ArrayExpression') {
      for (let child = children.firstChild; child; child = child.nextSibling) {
        if (child.prevSibling?.name === 'Spread') continue;
        if (child.name === 'ObjectExpression') refs.push({ at: child.from });
        if (child.name === 'VariableName') refs.push({ name: raw(child), pos: child.from });
      }
    }
    objects.set(node.from, { name, refs, root: fields.has('kind') || fields.has('action') });
  } });
  const nested = new Set();
  for (const [at, item] of objects) {
    item.children = [];
    for (const ref of item.refs) {
      const binding = ref.name && bindings.get(ref.name);
      const target = ref.at ?? (binding && binding.from <= ref.pos && binding.to >= ref.pos ? binding.at : null);
      if (target === at || !objects.has(target)) continue;
      nested.add(target);
      if (!invalid.has(target)) item.children.push(target);
    }
  }
  const paths = new Set();
  let remaining = 4096;
  function visit(at, prefix, depth) {
    if (--remaining < 0 || depth > 8 || paths.size >= limit) return;
    const item = objects.get(at);
    const name = prefix ? prefix + ' ' + item.name : item.name;
    if (name.length > 160 || paths.has(name)) return;
    if (prefix) paths.add(name);
    for (const child of item.children) visit(child, name, depth + 1);
  }
  for (const [at, item] of objects) {
    if (item.root && item.children.length && !invalid.has(at) && !nested.has(at)) visit(at, '', 0);
  }
  return [...paths];
}

function scan({ entry, folder }) {
  const files = [entry];
  if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of fs.readdirSync(folder).sort().slice(0, 2048)) {
      if (/^[\w.-]+\.[cm]?js$/i.test(name)) files.push(path.join(folder, name));
    }
  }
  const names = new Set(), watched = [];
  let bytesLeft = 64 * 1024 * 1024, parseLeft = 8 * 1024 * 1024;
  const candidates = [];
  for (const file of files) {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && info.size <= 2 * 1024 * 1024) candidates.push({ file, size: info.size, mtimeMs: info.mtimeMs });
  }
  for (const row of candidates.sort((a, b) => a.size - b.size)) {
    if (row.size > bytesLeft || row.size > parseLeft || names.size >= limit) break;
    bytesLeft -= row.size;
    const source = fs.readFileSync(row.file, 'utf8');
    if (!/\bsub[Cc]ommands["']?\s*:\s*\[/.test(source)) continue;
    parseLeft -= row.size;
    const paths = literalCommandPaths(source);
    if (paths.length) watched.push(row);
    for (const name of paths) if (names.size < limit) names.add(name);
  }
  return { names: [...names], watched };
}

if (parentPort && workerData?.entry) parentPort.postMessage(scan(workerData));
