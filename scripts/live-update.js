// Local release runner. Never served as an installer endpoint. A trusted pack must
// already have checked the base receipt, merge, stage digest and package versions.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const index = 'web/dist/index.html';
const stamp = 'web/dist/build.json';
const chunk = /^web\/dist\/assets\/[\w.-]+-[a-zA-Z0-9_-]{8,}\.(?:css|js|mjs|woff2?|ttf|svg|png|webp)$/;
const product = /^(?:(?:scripts|server|mcp|test|docs|skills|commands|build|web\/src|web\/public)\/.+|(?:package(?:-lock)?\.json|vite\.config\.js|web\/(?:index\.html|tsconfig\.json)|README\.md|AGENTS\.md|start-harness\.(?:cmd|sh)|run-harness\.cmd))$/;
const digest = value => value == null ? null : createHash('sha256').update(value).digest('hex');
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const version = /^(\d{1,8})\.(\d{1,8})\.(\d{1,8})$/;
function safeRelative(name) {
  return typeof name === 'string' && name.split('/').every(part =>
    /^[\w-][\w.-]*$/.test(part) && !part.endsWith('.') &&
    !/^(?:node_modules|data|credentials|secrets|graphify-out|logs)$/i.test(part) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
}

function stableReceipt(r) {
  assert.equal(r.format, 1);
  assert.match(r.version, version);
  for (const field of ['lockRootVersion', 'lockVersion', 'buildVersion']) assert.equal(r[field], r.version);
  for (const digestOfFile of Object.values(r.product)) assert.ok(validHash(digestOfFile));
  for (const [file, hash] of Object.entries(r.dist)) {
    assert.ok(validHash(hash) && safeRelative(file) && (file === index || file === stamp || chunk.test(file)),
      'Live install requires fingerprinted assets: ' + file);
  }
  assert.ok(r.dist[index] && r.dist[stamp]);
}

/** A window can still import code from its old bundle after the server changes. */
export function livePlan(old, next) {
  stableReceipt(old);
  stableReceipt(next);
  const a = old.version.split('.').map(Number), b = next.version.split('.').map(Number);
  assert.ok(a[0] === b[0] && a[1] === b[1] && a[2] + 1 === b[2], 'Expected next patch build');
  const files = new Set([...Object.keys(old.product), ...Object.keys(next.product),
    ...Object.keys(old.dist), ...Object.keys(next.dist)]);
  assert.equal(new Set([...files].map(name => name.toLowerCase())).size, files.size, 'Path collision');
  const program = [], assets = [];
  for (const name of files) {
    if (name.startsWith('web/dist/')) {
      assert.ok(!Object.hasOwn(old.product, name) && !Object.hasOwn(next.product, name));
      if (name === index || name === stamp || !next.dist[name]) continue;
      assert.ok(!old.dist[name] || old.dist[name] === next.dist[name], 'Asset collision: ' + name);
      assets.push(name);
    } else if (old.product[name] !== next.product[name]) {
      const renamed = name === 'start-harness.cmd' && !Object.hasOwn(old.product, 'run-harness.cmd') &&
        Object.hasOwn(next.product, 'run-harness.cmd');
      assert.ok(safeRelative(name) && product.test(name) && (Object.hasOwn(next.product, name) || renamed),
        'Removal or out-of-scope change: ' + name);
      program.push(name);
    }
  }
  assert.ok(assets.length > 0 && old.dist[index] !== next.dist[index], 'Missing new UI');
  const dist = { ...old.dist, ...next.dist };
  return {
    old, next, assets, program: [...program, stamp],
    preview: { ...old, dist: { ...dist, [stamp]: old.dist[stamp] } },
    installed: { ...next, dist },
  };
}

function resolve(root, name) {
  assert.ok(path.isAbsolute(root) && (safeRelative(name) || name === '.gitignore' || name === '.gitattributes'));
  const parts = name.split('/');
  const dir = path.resolve(root);
  for (let p = dir; ; p = path.dirname(p)) {
    assert.ok(fs.lstatSync(p).isDirectory(), 'Expected real directory');
    if (p === path.dirname(p)) break;
  }
  let file = dir;
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st) assert.ok(i === parts.length - 1 ? st.isFile() : st.isDirectory(), 'Unexpected path type: ' + name);
  }
  return file;
}

function read(root, name) {
  const file = resolve(root, name);
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function value(root, name, expected) {
  const bytes = read(root, name);
  assert.ok(bytes && validHash(expected) && digest(bytes) === expected, 'Unexpected source: ' + name);
  return bytes;
}

// A release copy is immutable with respect to the checkout. The profile stays
// in its original location, including its writer lock and Electron identity.
export function installRuntime(root, dest, bytes, sha, offline = false) {
  assert.ok(path.isAbsolute(root) && path.isAbsolute(dest) && validHash(sha) && digest(bytes) === sha, 'Проверьте путь и SHA256 квитанции');
  const release = JSON.parse(bytes.toString());
  stableReceipt(release);
  const configFile = resolve(root, 'harness.config.json');
  assert.ok(fs.existsSync(configFile), 'Запустите установку из исходной папки с настройками');
  const target = path.resolve(dest);
  assert.ok(!fs.lstatSync(target, { throwIfNoEntry: false }), 'Папка назначения уже существует');
  for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
    assert.ok(fs.lstatSync(dir).isDirectory() && !fs.existsSync(path.join(dir, '.git')) &&
      !fs.existsSync(path.join(dir, 'harness.config.json')), 'Выберите папку вне рабочей копии Git и текущей установки');
    if (path.dirname(dir) === dir) break;
  }
  for (const name of ['package.json', 'package-lock.json', 'scripts/desktop.js', 'server/index.js'])
    assert.ok(release.product[name], 'Не хватает файла релиза ' + name);
  const files = [...Object.entries(release.product), ...Object.entries(release.dist)];
  for (const [name, hash] of files) {
    assert.ok(product.test(name) || Object.hasOwn(release.dist, name) || ['.gitignore', '.gitattributes', 'start-harness.sh'].includes(name),
      'Файл вне комплекта установки: ' + name);
    value(root, name, hash);
  }
  fs.mkdirSync(target);
  for (const [name, hash] of files) {
    const file = resolve(target, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value(root, name, hash), { flag: 'wx' });
  }
  if (offline) {
    const deps = fs.realpathSync(path.join(root, 'node_modules'));
    fs.cpSync(deps, path.join(target, 'node_modules'), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  }
  fs.writeFileSync(path.join(target, 'harness.profile.local.json'), JSON.stringify({ configFile }), { flag: 'wx' });
  return release.version;
}

function write(root, name, bytes, prior = null) {
  const dest = resolve(root, name);
  assert.equal(digest(read(root, name)), prior, 'Changed destination: ' + name);
  if (bytes === null) {
    assert.ok(prior && !name.startsWith('web/dist/'));
    fs.unlinkSync(dest);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = dest + '.part-' + randomUUID();
  fs.writeFileSync(temp, bytes, { flag: 'wx', flush: true });
  try {
    assert.equal(digest(read(root, name)), prior, 'Changed before replacement: ' + name);
    if (prior === null) fs.linkSync(temp, dest); // create only, no replacement of concurrent additions
    else fs.renameSync(temp, dest);
    assert.equal(digest(read(root, name)), digest(bytes), 'Write did not verify: ' + name);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

const expected = (receipt, name) => (name.startsWith('web/dist/') ? receipt.dist[name] : receipt.product[name]) ?? null;

export function snapshotFiles({ root, backup, plan }) {
  for (const name of [...plan.program, index]) {
    const hash = expected(plan.old, name);
    if (hash) write(backup, name, value(root, name, hash));
    else assert.equal(read(root, name), null, 'Unexpected addition: ' + name);
  }
}

export async function publishUi({ root, stage, plan, backup }, check) {
  const html = value(stage, index, plan.next.dist[index]);
  assert.ok(html.toString('utf8').includes('name="harness-ui-version" content="' + plan.next.version + '"'),
    'Missing UI release tag');
  const entry = value(backup, index, plan.old.dist[index]);
  value(root, index, plan.old.dist[index]);
  value(root, stamp, plan.old.dist[stamp]);
  for (const name of plan.assets) {
    const bytes = value(stage, name, plan.next.dist[name]);
    const existing = read(root, name);
    if (!existing) write(root, name, bytes);
    else assert.equal(digest(existing), plan.next.dist[name], 'Unrelated asset: ' + name);
  }
  for (const [name, hash] of Object.entries(plan.preview.dist)) {
    if (name !== index && name !== stamp) await check(name, hash);
  }
  // Old clients never lose their chunks, and we don't bump the runtime stamp here.
  write(root, index, html, plan.old.dist[index]);
  try { await check(index, plan.next.dist[index]); }
  catch (error) {
    write(root, index, entry, plan.next.dist[index]);
    throw error;
  }
}

// Use the very same exclusive directory as the store. A non-PID marker deliberately
// cannot be reclaimed as a dead Runtime by a launcher during a partial replacement.
// The exclusive owner of the verified journal can resume an interrupted switch.
export function reserveUpdate(data, proof, resume = false) {
  assert.ok(path.isAbsolute(data) && validHash(proof));
  const active = path.join(data, '.store-writer');
  const tmp = path.join(data, '.update-' + randomUUID());
  const marker = 'update-' + proof;
  const record = path.join(active, marker);
  const check = () => {
    assert.ok(!fs.existsSync(path.join(data, 'server.json')), 'Runtime still present');
    assert.ok(fs.lstatSync(active).isDirectory());
    assert.deepEqual(fs.readdirSync(active), [marker], 'Writer changed during switch');
    assert.ok(fs.lstatSync(record).isFile() && fs.readFileSync(record, 'utf8') === proof);
  };
  if (!resume || !fs.existsSync(active)) {
    assert.ok(!fs.existsSync(path.join(data, 'server.json')), 'Runtime still present');
    fs.mkdirSync(tmp);
    try {
      fs.writeFileSync(path.join(tmp, marker), proof, { flag: 'wx', flush: true });
      fs.renameSync(tmp, active);
    } catch (error) {
      fs.rmSync(path.join(tmp, marker), { force: true });
      fs.rmdirSync(tmp);
      throw error;
    }
  }
  check();
  return {
    check,
    release() {
      check();
      fs.renameSync(active, tmp);
      fs.unlinkSync(path.join(tmp, marker));
      fs.rmdirSync(tmp);
    },
  };
}

/** Stage the backend offline. No live module, executable or store file is touched here
 * until the wrapper has proved release of the original writer, instance and port. */
export function replaceProgram({ root, stage, plan }, assertCold) {
  assertCold();
  value(root, index, plan.next.dist[index]);
  function staged(name) {
    const hash = expected(plan.next, name);
    if (hash) return value(stage, name, hash);
    assert.equal(name, 'start-harness.cmd');
    assert.equal(read(stage, name), null);
    return null;
  }
  for (const name of plan.program) {
    staged(name);
    assert.equal(digest(read(root, name)), expected(plan.old, name), 'Unexpected change: ' + name);
  }
  for (const name of plan.program) {
    assertCold();
    write(root, name, staged(name), expected(plan.old, name));
  }
}

/** Never replace user data or a changed third version of a file. */
export function restoreProgram({ root, backup, plan }, assertCold) {
  assertCold();
  const restore = [];
  for (const name of [index, ...plan.program].reverse()) {
    const current = digest(read(root, name));
    const prior = expected(plan.old, name);
    if (current === prior) continue;
    assert.equal(current, expected(plan.next, name), 'Concurrent change: ' + name);
    restore.push({ name, current, bytes: prior ? value(backup, name, prior) : null });
  }
  for (const { name, bytes, current } of restore) {
    assertCold();
    write(root, name, bytes, current);
  }
}

/** A local command, not a scheduled service. No drain or pause while waiting. A lost
 * response is ambiguous: only an explicit pre-stop busy answer is safe to retry. */
export async function waitForHandoff({ sample, shutdown, wait = () => delay(5000), signal }) {
  let previous;
  for (;;) {
    signal?.throwIfAborted();
    const candidate = await sample();
    if (candidate) assert.ok(candidate.instanceId && candidate.key, 'Missing runtime proof');
    if (candidate && candidate.instanceId === previous?.instanceId && candidate.key === previous.key) {
      signal?.throwIfAborted();
      const outcome = await shutdown(candidate);
      if (outcome === 'stopped' || outcome === 'prepared') return { ...candidate, outcome };
      assert.equal(outcome, 'busy', 'Unknown shutdown result');
      previous = null;
    } else previous = candidate;
    await wait();
  }
}
