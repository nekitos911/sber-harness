import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backgroundShell } from '../server/background-agents.js';
import { observeBuildLog } from '../server/background-output.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'background-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  const tmp = path.join(home, '.gigacode', 'tmp');
  const target = path.join(cwd, 'target');
  fs.mkdirSync(tmp, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  const file = path.join(tmp, 'локальный лог.log');
  const startedAt = Date.now() - 1000;
  const command = 'mvn.cmd -o -Dexample.flag=value test > "' + file + '" 2>&1 & findstr /i "BUILD ERROR FAIL" "' +
    file + '" | findstr /v "jacoco instrument"';
  return {
    root, home, cwd, tmp, target, file, startedAt, command,
    poll: (tick, prior, cmd = command) => observeBuildLog(cmd, { cwd, home, startedAt, now: startedAt + tick }, prior),
  };
}

const firstReport = '[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 1, Time elapsed: 0.125 s -- in demo.FirstTest';
const secondReport = '[ERROR] Tests run: 4, Failures: 1, Errors: 1, Skipped: 0, Time elapsed: 0.004 s <<< FAILURE! - in demo.SecondTest';
const cleared = updatedAt => ({ updatedAt, tests: null, failed: null, errors: null, skipped: null, reports: null, partial: true, lines: [] });

test('a project Maven log only exposes recognised progress in the launch directory', t => {
  const { cwd, poll } = fixture(t);
  const file = path.join(cwd, '.mvn-verify.log');
  fs.writeFileSync(file, 'private output\n' + firstReport + '\n');
  const check = name => poll(1500, undefined, 'mvn -o clean verify > ' + name + ' 2>&1');
  const observed = check('.mvn-verify.log');
  assert.equal(observed?.progress.tests, 3);
  assert.doesNotMatch(JSON.stringify(observed.progress), /private output|\.log/);
  assert.equal(check('".mvn-verify.log"')?.progress.reports, 1);
  const logged = args => poll(1500, undefined, 'mvn.cmd -o clean verify ' + args);
  assert.equal(logged('-l .mvn-verify.log')?.progress.tests, 3);
  assert.equal(logged('--log-file ".mvn-verify.log"')?.progress.tests, 3);
  for (const arg of ['-l ../.mvn-verify.log', '-l .mvn-verify.log & echo done',
    '-l .mvn-verify.log -l .mvn-verify.log', '-l .mvn-verify.log > .mvn-verify.log 2>&1']) assert.equal(logged(arg), null);
  for (const name of ['build.log', 'прогон API 77.log', '.custom.log']) {
    fs.writeFileSync(path.join(cwd, name), firstReport + '\n');
    assert.equal(check('"' + name + '"')?.progress.tests, 3, name);
  }
  for (const name of ['.env', 'private.txt', 'dir/../.mvn-verify.log']) {
    if (!name.includes('/')) fs.writeFileSync(path.join(cwd, name), firstReport + '\n');
    assert.equal(check(name), null, name);
  }
  fs.linkSync(file, path.join(cwd, 'other'));
  assert.equal(check('.mvn-verify.log'), null);
  assert.equal(check('NUL.log'), null);
  assert.equal(check('other.log:stream'), null);
  assert.equal(check('build.log & echo changed'), null);
});

test('a Maven file option may precede the goals, but only the owning chat can observe its direct log', t => {
  const { root, cwd, home, startedAt } = fixture(t);
  const sentDir = path.join(root, 'runs', 'chat-a', 'sent');
  const other = path.join(root, 'runs', 'chat-b', 'sent');
  for (const dir of [sentDir, other, path.join(sentDir, 'nested')]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result.log'), firstReport + '\n');
  }
  const log = path.join(sentDir, 'result.log');
  const read = (command, sentDir) => observeBuildLog(command, { cwd, home, startedAt, now: Date.now(), sentDir });
  for (const command of ['mvn -o -l "' + log + '" clean verify', 'mvn -o clean verify --log-file "' + log + '"',
    'mvn -o clean verify > "' + log + '" 2>&1']) {
    assert.equal(read(command, sentDir)?.progress.tests, 3, command);
    assert.equal(read(command), null);
    assert.equal(read(command, other), null);
    assert.equal(read(command.replace(log, path.join(sentDir, 'nested', 'result.log')), sentDir), null);
  }
  for (const tail of ['-l x.log clean verify -l "' + log + '"', '-l "' + log + '" test && echo bad',
    '-l "' + log + '" clean verify > target/another.log', '-l "' + log + '" --log-file x.log test']) {
    assert.equal(read('mvn -o ' + tail, sentDir), null, tail);
  }
});

test('a verified Maven redirect reads one fresh log below TEMP, never an arbitrary variable or nested file', t => {
  const { cwd, home, root, startedAt } = fixture(t);
  fs.writeFileSync(path.join(root, 'build.log'), firstReport + '\n');
  const read = (file, temp = root, goal = 'test') => observeBuildLog(
    'mvn -o -f "' + path.join(cwd, 'pom.xml') + '" -pl module -am -Dtest="SampleTest" ' + goal + ' > ' + file + ' 2>&1',
    { cwd, home, startedAt, now: Date.now(), temp });
  assert.equal(read('%TEMP%\\build.log')?.progress.tests, 3);
  const logged = cmd => observeBuildLog(cmd, { cwd, home, startedAt, now: Date.now(), temp: root });
  assert.equal(logged('mvn clean verify -l "' + path.join(root, 'build.log') + '"')?.progress.tests, 3);
  assert.equal(logged('mvn clean verify -l "' + path.join(root, 'nested', 'build.log') + '"'), null);
  assert.equal(read('"%TEMP%\\build.log"', root, 'install')?.progress.tests, 3);
  for (const file of ['%USERPROFILE%\\build.log', '%TEMP%\\..\\build.log', '%TEMP%\\folder\\build.log', '%TEMP%\\build.log:stream',
    '"' + path.join(root, 'build.log') + '"']) assert.equal(read(file), null);
});

test('empty ACP output, growing Maven log and a report split across polls', t => {
  const { file, tmp, startedAt, poll } = fixture(t);
  const output = path.join(tmp, 'shell-synthetic.output');
  const receipt = backgroundShell('Background shell started.\nid: synthetic\npid: 123\noutput file: ' + output +
    '\nstatus file: ' + path.join(tmp, 'shell-synthetic.status'));
  fs.writeFileSync(output, '');
  fs.writeFileSync(file, '[INFO] --- surefire:3.5.2:test (default-test) @ synthetic ---\r\n' +
    '\x1b[34m[INFO]\x1b[m Running demo.FirstTest\r\n' + firstReport.slice(0, -4));
  assert.equal(fs.readFileSync(receipt.outputFile, 'utf8'), '');
  const started = poll(2000);
  assert.deepEqual(started.progress, {
    updatedAt: startedAt + 2000, tests: null, failed: null, errors: null, skipped: null, reports: null,
    partial: false, lines: ['surefire:test', 'Running demo.FirstTest'],
  });
  assert.equal(poll(2100, started.cursor).cursor, started.cursor);
  fs.appendFileSync(file, firstReport.slice(-4) + '\r\n' + secondReport + '\r\n' +
    '[INFO] Results:\r\n[ERROR] Tests run: 7, Failures: 1, Errors: 1, Skipped: 1\r\n' +
    '[INFO] Total time:  2.013 s\r\n[INFO] BUILD FAILURE\r\n');
  const ended = poll(2200, started.cursor);
  assert.deepEqual(ended.progress, {
    updatedAt: startedAt + 2200, tests: 7, failed: 1, errors: 1, skipped: 1, reports: 2, partial: false,
    lines: [
      'surefire:test', 'Running demo.FirstTest', firstReport.slice(7),
      'Tests run: 4, Failures: 1, Errors: 1, Skipped: 0, Time elapsed: 0.004 s -- in demo.SecondTest',
      'Total time: 2.013 s', 'BUILD FAILURE',
    ],
  });
  assert.equal(fs.readFileSync(receipt.outputFile, 'utf8'), '');
});

test('a quoted installation path can launch a single local Maven command', t => {
  const { command, file, poll, root } = fixture(t);
  fs.writeFileSync(file, firstReport + '\n');
  const mvn = path.join(root, 'Program Files (x86)', 'apache-maven-3.9.6', 'bin', 'mvn.cmd');
  const run = name => command.replace('mvn.cmd', '"' + name + '"');
  assert.equal(poll(2000, null, run(mvn))?.progress.tests, 3);
  assert.equal(poll(2000, null, run(mvn + '.ps1')), null);
  assert.equal(poll(2000, null, run('\\\\server\\share\\bin\\mvn.cmd')), null);
  assert.equal(poll(2000, null, run(mvn.replace('bin', '..'))), null);
  assert.equal(poll(2000, null, run('prefix & ' + mvn)), null);
});

test('emits only complete allowlisted records and never stores unknown rows in the cursor', t => {
  const { file, poll } = fixture(t);
  fs.writeFileSync(file, [
    '[INFO] Password: sentinel-value',
    '[ERROR] Failed to execute goal with path C:\\private\\secret',
    '[INFO] Running https://example.invalid/sentinel-value',
    '[INFO] Running synthetic.payload.signature',
    '[INFO] Running demo.FirstTest with sentinel-value',
    '[INFO] --- surefire:3.5.2:test (sentinel-value) @ synthetic ---',
    '[INFO] ' + firstReport.slice(7) + ' sentinel-value',
    '[INFO] Total time:  3 s sentinel-value',
    '[INFO] BUILD SUCCESS sentinel-value',
    '[INFO] BUILD SUCCESS',
    '',
  ].join('\n'));
  const before = poll(2000);
  assert.deepEqual(before.progress.lines, ['surefire:test', 'BUILD SUCCESS']);
  assert.equal(before.progress.tests, null);
  fs.appendFileSync(file, 'sentinel-value without a newline');
  const after = poll(2100, before.cursor);
  assert.equal(after.progress, before.progress);
  assert.doesNotMatch(JSON.stringify(after, (_, value) => typeof value === 'bigint' ? String(value) : value), /sentinel-value/);
});

test('requires a single unambiguous redirect to a fresh direct log in an allowed directory', t => {
  const { file, cwd, tmp, target, poll } = fixture(t);
  const accepted = path.join(target, 'build.txt');
  const denied = [path.join(cwd, 'build.log'), path.join(tmp, 'build.env'), path.join(tmp, 'nested', 'build.log')];
  fs.mkdirSync(path.join(tmp, 'nested'));
  for (const name of [accepted, file, ...denied]) fs.writeFileSync(name, firstReport + '\n');
  const run = name => 'mvn -o test > "' + name + '"';
  for (const name of denied) assert.equal(poll(2000, null, run(name)), null);
  assert.equal(poll(2000, null, 'mvnw -o -pl module -am clean verify > "target/build.txt"').progress.tests, 3);
  for (const invocation of [
    run(file).replace('mvn -o test', 'npm test'),
    run(file).replace('mvn -o test', 'mvn verify'),
    run(file).replace('mvn -o test', 'set FLAG=1 & mvn test'),
    run(file).replace('mvn -o test', 'mvn -f test'),
    run(file).replace(' > ', ' >> '),
    run(file).replace(' > ', ' 2> '),
    run(file) + ' > target/another.log',
    run(file) + ' & type target/another.log',
    run(file) + ' 2>&1 & findstr /i "BUILD ERROR FAIL" "other.log"',
    'mvn test > target/../target/build.txt',
    'mvn test > target/build.txt:stream',
  ]) assert.equal(poll(2000, null, invocation), null, invocation);
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal(poll(2000, null, run(file)), null);
});

test('rejects hard links and links in the file or directory path', t => {
  const { root, tmp, target, file, poll } = fixture(t);
  const other = path.join(root, 'elsewhere.txt');
  fs.writeFileSync(other, firstReport + '\n');
  fs.linkSync(other, file);
  assert.equal(poll(2000), null);
  fs.unlinkSync(file);
  try {
    fs.symlinkSync(other, file, 'file');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('File symlinks require Windows developer mode or privilege. Directory junction checked below.');
  }
  assert.equal(poll(2100), null);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(path.join(tmp, 'build.txt'), firstReport + '\n');
  fs.rmdirSync(target);
  fs.symlinkSync(tmp, target, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(poll(2200, null, 'mvn test > target/build.txt'), null);
});

test('clears counts and lines after rotation, truncation or growth after a rewrite', async t => {
  for (const [label, replace] of [
    ['new identity', file => { fs.renameSync(file, file + '.old'); fs.writeFileSync(file, secondReport + '\n'); }],
    ['smaller size', file => fs.truncateSync(file, 0)],
    ['same size', file => fs.writeFileSync(file, firstReport.replace('First', 'Other') + '\n')],
    ['larger size', file => fs.writeFileSync(file, secondReport + '\n' + secondReport + '\n')],
  ]) {
    await t.test(label, t => {
      const { file, startedAt, poll } = fixture(t);
      fs.writeFileSync(file, firstReport + '\n');
      const first = poll(2000);
      assert.equal(first.progress.tests, 3);
      replace(file);
      const lost = poll(2100, first.cursor);
      assert.deepEqual(lost.progress, cleared(startedAt + 2100));
      fs.appendFileSync(file, firstReport + '\n');
      assert.equal(poll(2200, lost.cursor).cursor, lost.cursor);
    });
  }
});

test('a bounded read reports incomplete coverage with only recent safe lines', t => {
  const { file, startedAt, poll } = fixture(t);
  fs.writeFileSync(file, firstReport + '\n');
  const initial = poll(2000);
  fs.appendFileSync(file, 'z'.repeat(90 * 1024) + '\n' +
    Array.from({ length: 10 }, (_, n) => '[INFO] Running demo.Test' + n + '\n').join('') + secondReport + '\n');
  const partial = poll(2100, initial.cursor);
  assert.deepEqual({ ...partial.progress, lines: [] }, cleared(startedAt + 2100));
  assert.equal(partial.progress.lines.length, 8);
  assert.equal(partial.progress.lines[0], 'Running demo.Test3');
  assert.match(partial.progress.lines.at(-1), /demo\.SecondTest$/);
  fs.appendFileSync(file, '[INFO] BUILD SUCCESS\n');
  const end = poll(2200, partial.cursor);
  assert.equal(end.progress.partial, true);
  assert.equal(end.progress.tests, null);
  assert.equal(end.progress.lines.at(-1), 'BUILD SUCCESS');
});

test('a missing file is unavailable and observation cannot switch paths mid-run', t => {
  const { file, target, startedAt, poll } = fixture(t);
  assert.equal(poll(2000), null);
  fs.writeFileSync(file, firstReport + '\n');
  const first = poll(2100);
  fs.writeFileSync(path.join(target, 'fresh.log'), secondReport + '\n');
  const switched = poll(2200, first.cursor, 'mvn test > target/fresh.log');
  assert.deepEqual(switched.progress, cleared(startedAt + 2200));
  fs.unlinkSync(file);
  const removed = poll(2300, first.cursor);
  assert.deepEqual(removed.progress, cleared(startedAt + 2300));
});

test('an oversized unfinished line cannot be parsed from an appended suffix', t => {
  const { file, poll } = fixture(t);
  fs.writeFileSync(file, 'z'.repeat(900));
  const first = poll(2000);
  fs.appendFileSync(file, '[INFO] BUILD FAILURE\n' + firstReport + '\n');
  const second = poll(2100, first.cursor);
  assert.deepEqual(second.progress.lines, [firstReport.slice(7)]);
  assert.equal(second.progress.tests, 3);
});
