import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { proveShellChild } from '../server/background-stop.js';
import { gigaAcpBridge } from '../server/launchers.js';
import { rmrf, startTestServer, tmpDir, waitFor, waitPidGone } from './helpers.js';

const windows = { skip: process.platform !== 'win32', timeout: 45000 };
const testFile = 'test/local sample.test.cjs';
const command = 'node --test --test-concurrency=1 --test-reporter=spec "' + testFile + '"';
const args = ['--test', '--test-concurrency=1', '--test-reporter=spec', testFile];
const packageCommand = 'node --test --test-concurrency=6 --test-force-exit --test-timeout=180000 "test/*.test.js"';

test('Windows requires batch approval even before any child starts', windows, async t => {
  const cwd = tmpDir('local batch approval ');
  const command = '.\\waiting.cmd';
  fs.writeFileSync(path.join(cwd, 'waiting.cmd'), '@echo off\r\necho ready>ready\r\nset /p answer=\r\n');
  const at = Date.now();
  const parent = spawn(process.execPath, ['-e', [
    "const child = require('node:child_process').spawn(process.env.ComSpec, ['/d','/s','/c',process.argv[1]],",
    "{ windowsHide:true, windowsVerbatimArguments:true, stdio:['pipe','ignore','ignore'] });",
    "process.stdin.once('data',()=>child.stdin.end('finish\\n'));",
    "console.log(child.pid);child.once('exit',()=>process.exit(0));",
  ].join('\n'), command], { cwd, windowsHide: true });
  const ended = once(parent, 'exit');
  parent.stdin.on('error', () => {});
  t.after(async () => {
    parent.stdin.end('finish\n');
    await ended;
    rmrf(cwd);
  });
  const [line] = await once(parent.stdout, 'data');
  const shell = { pid: Number(line), command, id: 'bg_batch', startedAt: Date.now() };
  await waitFor(() => fs.existsSync(path.join(cwd, 'ready')));
  const run = { parent, shell, at, cwd };
  let reason;
  assert.equal(await proveShellChild({ ...run, rejected: value => { reason = value; } }), null);
  assert.match(reason, /подтверждения запуска/);
  assert.equal(await proveShellChild({ ...run, approvedBatch: 'true' }), null);
  assert.equal(await proveShellChild({ ...run, nativeMaven: true }), null);
  const proof = await proveShellChild({ ...run, approvedBatch: true });
  assert.ok(proof);
  assert.equal(await proof.stop(), true);
  await waitPidGone(shell.pid);
});

for (const changed of [false, true]) test('Windows stops only a verified local batch, changed=' + changed, windows, async t => {
  const cwd = tmpDir('local batch ');
  const command = 'cd /d "' + cwd + '" && .\\build.cmd';
  fs.writeFileSync(path.join(cwd, 'build.cmd'), '@echo off\r\n"' + process.execPath + '" waiting.cjs\r\n');
  fs.writeFileSync(path.join(cwd, 'waiting.cjs'), [
    'const fs = require("node:fs");',
    'const extra = process.argv[2] === "extra";',
    'fs.writeFileSync(extra ? "grandchild" : "child", String(process.pid));',
    'let child;',
    'const timer = setInterval(() => {',
    '  if (fs.existsSync("finish")) clearInterval(timer);',
    '  else if (!extra && !child && fs.existsSync("grow")) child = require("node:child_process").spawn(',
    '    process.execPath, [__filename, "extra"], { windowsHide: true, stdio: "ignore" });',
    '}, 40);',
    'setTimeout(() => clearInterval(timer), 25000).unref();',
  ].join('\n'));
  const at = Date.now();
  const parent = spawn(process.execPath, ['-e', [
    "const proc = require('node:child_process').spawn(process.env.ComSpec, ['/d','/s','/c',process.argv[1]],",
    "{ windowsHide:true, windowsVerbatimArguments:true, stdio:'ignore' });",
    "console.log(proc.pid);proc.on('exit',()=>process.exit(0));",
  ].join('\n'), command], { cwd, windowsHide: true });
  const ended = once(parent, 'exit');
  t.after(async () => {
    fs.writeFileSync(path.join(cwd, 'finish'), '');
    await ended;
    rmrf(cwd);
  });
  const [line] = await once(parent.stdout, 'data');
  const pid = Number(line);
  const pidFrom = file => waitFor(() => fs.existsSync(path.join(cwd, file)) && Number(fs.readFileSync(path.join(cwd, file))));
  const child = await pidFrom('child');
  const shell = { pid, startedAt: Date.now(), command, id: 'bg_batch' };
  assert.equal(await proveShellChild({ parent, shell, at, cwd }), null);
  assert.equal(await proveShellChild({ parent, shell: { ...shell, command: command + ' && other.cmd' }, at, cwd, approvedBatch: true }), null);
  let reason;
  const proof = await proveShellChild({ parent, shell, at, cwd, approvedBatch: true, rejected: r => { reason = r; } });
  assert.ok(proof, reason);
  if (changed) {
    fs.writeFileSync(path.join(cwd, 'grow'), '');
    const grandchild = await pidFrom('grandchild');
    assert.equal(await proof.stop(), false);
    for (const id of [pid, child, grandchild]) process.kill(id, 0);
    return;
  }
  assert.equal(await proof.stop(), true);
  await waitPidGone(pid);
  await waitPidGone(child);
  assert.equal(await proof.stop(), false);
});

for (const language of ['node', 'java']) {
  test('Windows native background ownership follows a plain ' + language + ' process without guessing by executable', windows, async t => {
    const cwd = tmpDir('local background ');
    const java = language === 'java';
    const file = java ? 'Waiter.java' : 'waiter.cjs';
    const command = language + ' ' + file;
    if (java) {
      try { execFileSync('java', ['--version'], { cwd, windowsHide: true, stdio: 'ignore' }); }
      catch { rmrf(cwd); t.skip('A local JDK is required'); return; }
    }
    fs.writeFileSync(path.join(cwd, file), java ? [
      'import java.nio.file.*;',
      'class Waiter { public static void main(String[] args) throws Exception {',
      '  Files.writeString(Path.of("child"), Long.toString(ProcessHandle.current().pid()));',
      '  for(int n = 0; n < 800 && !Files.exists(Path.of("finish")); n++) Thread.sleep(40);',
      '} }',
    ].join('\n') : [
      'const fs = require("node:fs");',
      'fs.writeFileSync("child", String(process.pid));',
      'const loop = setInterval(() => { if(fs.existsSync("finish")) clearInterval(loop) }, 50);',
      'setTimeout(() => clearInterval(loop), 32000).unref();',
    ].join('\n'));
    const at = Date.now();
    const parent = spawn(process.execPath, ['-e', [
      "const proc = require('node:child_process').spawn(process.env.ComSpec, ['/d','/s','/c',process.argv[1]],",
      "{ windowsHide:true, windowsVerbatimArguments:true, stdio:'ignore' });",
      "console.log(proc.pid);proc.on('exit',()=>process.exit(0));",
    ].join('\n'), command], { cwd, windowsHide: true });
    const ended = once(parent, 'exit');
    t.after(async () => { fs.writeFileSync(path.join(cwd, 'finish'), ''); await ended; rmrf(cwd); });
    const [line] = await once(parent.stdout, 'data');
    const shell = { pid: Number(line), command, id: 'bg_plain', startedAt: Date.now() };
    const child = await waitFor(() => fs.existsSync(path.join(cwd, 'child')) && Number(fs.readFileSync(path.join(cwd, 'child'))));
    let reason;
    const request = { parent, shell, at, cwd, nativeLaunch: true, rejected: r => { reason = r; } };
    assert.equal(await proveShellChild({ ...request, nativeLaunch: false }), null);
    assert.equal(await proveShellChild({ ...request, shell: { ...shell, command: command + ' another' } }), null);
    const proof = await proveShellChild(request);
    assert.ok(proof, reason);
    assert.equal(await proof.stop(), true);
    await waitPidGone(child);
    await waitPidGone(shell.pid);
  });
}

async function startMaven(t, { log, fork, wrapper, foreign, acp, shared } = {}) {
  const cwd = tmpDir(shared === 'short' ? 'maven-' : 'local maven ');
  const home = path.join(cwd, 'maven');
  const java = path.join(cwd, 'jdk', 'bin', 'java.exe');
  const mvn = path.join(home, 'bin', 'mvn.cmd');
  const boot = path.join(home, 'boot', 'plexus-classworlds-2.8.0.jar');
  const config = path.join(home, 'bin', 'm2.conf');
  const core = path.join(home, 'lib', 'maven-core-3.9.6.jar');
  const surefire = path.join(cwd, 'module', 'target', 'surefire');
  const jar = path.join(surefire, 'surefirebooter-123.jar');
  const agent = path.join(cwd, 'repo', 'org', 'jacoco', 'org.jacoco.agent', '0.8.12', 'org.jacoco.agent-0.8.12-runtime.jar');
  for (const file of [mvn, boot, core, java, jar, agent]) fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const file of [boot, core, config, jar, agent]) fs.writeFileSync(file, '');
  const stub = path.join(cwd, 'java.cs');
  fs.writeFileSync(stub, [
    'using System; using System.Diagnostics; using System.IO; using System.Threading;',
    'class Fixture {',
    '  public static void Main(string[] args) {',
    '    bool leaf = Array.IndexOf(args, "-jar") >= 0;',
    '    int log = Array.IndexOf(args, "-l");',
    '    if (log >= 0) Console.SetOut(new StreamWriter(args[log+1]) { AutoFlush = true });',
    '    File.WriteAllText(leaf ? "fork-pid" : "launcher-pid", Process.GetCurrentProcess().Id.ToString());',
    '    if (!leaf) Console.WriteLine("[INFO] Running sample.SmokeTest");',
    '    Process child = null;',
    '    bool reported = false;',
    '    for (int i = 0; i < 2500 && !File.Exists("finish"); i++) {',
    '      if (!leaf && !reported && File.Exists("report")) {',
    '        Console.WriteLine("[INFO] Tests run: 6, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.01 s -- in sample.SmokeTest");',
    '        reported = true;',
    '      }',
    '      if (!leaf && child == null && File.Exists("fork")) {',
    '        child = Process.Start(new ProcessStartInfo(File.ReadAllText("fork-exe"), File.ReadAllText("fork-args"))',
    '          { UseShellExecute = false, CreateNoWindow = true });',
    '      }',
    '      Thread.Sleep(20);',
    '    }',
    '    if (child != null) child.WaitForExit(3000);',
    '  }',
    '}',
  ].join('\n'));
  const framework = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(framework, ['/nologo', '/out:' + java, stub], { cwd, windowsHide: true });
  const quote = value => '"' + value + '"';
  const forkArgs = [
    '-ea', quote('-javaagent:' + agent + '=destfile=' + path.join(cwd, 'module', 'target', 'coverage.exec')),
    '-jar', quote(foreign ? jar.replace('surefirebooter-', 'other-') : jar), quote(surefire), '2026-12-16T00-00-00_1',
    'jvmRun1', 'surefire-123.tmp', 'surefire_0-123.tmp',
  ].join(' ');
  fs.writeFileSync(path.join(cwd, 'fork-exe'), wrapper ? process.env.ComSpec : java);
  fs.writeFileSync(path.join(cwd, 'fork-args'), wrapper ? '/d /X /C "' + quote(java) + ' ' + forkArgs + '"' : forkArgs);
  if (fork) fs.writeFileSync(path.join(cwd, 'fork'), '');
  fs.writeFileSync(mvn, ['@echo off', [
    quote(java), '-Xmx1g', '--enable-native-access=ALL-UNNAMED', '-Dmaven.wagon.http.retryHandler.count=2',
    '%FIXTURE_JVM_OPTS%',
    '-classpath', quote(boot), quote('-Dclassworlds.conf=' + config), quote('-Dmaven.home=' + home),
    quote('-Dlibrary.jansi.path=' + path.join(home, 'lib', 'jansi-native')),
    quote('-Dmaven.multiModuleProjectDirectory=' + cwd), 'org.codehaus.plexus.classworlds.launcher.Launcher', '%*',
  ].join(' '), ''].join('\r\n'));
  if (acp) fs.mkdirSync(path.join(cwd, 'target'));
  const logfile = acp ? path.join(cwd, 'target', 'test.log') : path.join(cwd, 'test.log');
  const pom = path.join(cwd, 'pom.xml');
  if (shared) fs.writeFileSync(pom, '<project/>');
  const command = shared ? (shared === 'short' ? 'mvn' : quote(mvn.slice(0, -4))) + ' -o -f ' + quote(pom) +
    ' -pl example -am -Dtest="SampleTest" -Dsurefire.failIfNoSpecifiedTests=false ' + (shared === 'short'
      ? 'test > ' + (/\s/.test(cwd) ? '"%TEMP%\\build.log"' : '%TEMP%\\build.log') + ' 2>&1' : 'install > "%TEMP%\\build.log" 2>&1')
    : quote(mvn) + ' -o -Dexample.flag=value ' + (log ? 'test > ' + quote(logfile) +
      ' 2>&1 & findstr /i "BUILD ERROR FAIL"' + (log === 2 ? ' | findstr /v "jacoco instrument"' : '') : 'clean verify');
  if (acp) return { cwd, command };
  const script = [
    "const child = require('node:child_process').spawn(process.env.ComSpec, ['/d','/s','/c', '\"'+process.argv[1]+'\"'],",
    "{ windowsHide:true, windowsVerbatimArguments:true, stdio:'ignore' });",
    "console.log(child.pid);child.once('exit',()=>process.exit(0));",
  ].join('\n');
  const at = Date.now();
  const env = { ...process.env };
  if (shared) {
    const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'Path';
    env[key] = path.dirname(mvn) + ';' + env[key];
    env.TEMP = cwd;
  }
  const parent = spawn(process.execPath, ['-e', script, command], { cwd, windowsHide: true, env });
  const ended = once(parent, 'exit');
  t.after(async () => { fs.writeFileSync(path.join(cwd, 'finish'), ''); await ended; rmrf(cwd); });
  const [line] = await once(parent.stdout, 'data');
  const shell = { pid: Number(line), command, id: 'bg_maven', startedAt: Date.now() };
  const pidFrom = file => waitFor(() => fs.existsSync(path.join(cwd, file)) && Number(fs.readFileSync(path.join(cwd, file))));
  const launcher = await pidFrom('launcher-pid');
  return { parent, shell, at, cwd, launcher, forkPid: () => pidFrom('fork-pid'), logfile, nativeMaven: true, ...(shared && { temp: cwd }) };
}

for (const mode of ['redirect', 'project', 'idle', 'idle-wrapper', 'idle-log', 'idle-cd', 'idle-sent',
  'idle-wrong-sent', 'idle-wrong-args', 'idle-temp', 'java-home', 'wrong-home', 'java-env', 'wrong-env', 'external-env']) test('Windows native ACP Maven progress and stop: ' + mode, windows, async t => {
  const idle = mode.startsWith('idle');
  const wrapped = mode.startsWith('idle-') || mode.endsWith('-home') || mode.endsWith('-env');
  const flag = mode === 'idle-wrapper' ? 'run_in_background' : 'is_background';
  const { cwd, command: original } = await startMaven(t, { acp: true, log: 2 });
  const shim = path.join(cwd, 'fixture.cmd');
  const peer = path.join(cwd, 'cli.js');
  const entry = path.join(cwd, 'cli-entry.js');
  if (wrapped) fs.writeFileSync(entry, [
    'const args = process.argv.slice(2);',
    mode === 'idle-wrong-args' ? 'args.push("--other");' : '',
    'const child = require("node:child_process").spawn(process.execPath, ["--max-old-space-size=512", "--expose-gc",',
    '  require("node:path").join(__dirname, "cli.js"), ...args], {stdio:"inherit", windowsHide:true});',
    'child.on("exit", () => process.exit(0));',
  ].join('\n'));
  const file = path.join(cwd, '.gigacode', 'sandbox', 'output', 'shell-5b1e7c9a-0d3f-4a52-9f61-2c8e4b7d1a30');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.output', '');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const config = path.join(cwd, 'user.json');
  fs.writeFileSync(config, '{}');
  const h = await startTestServer({ agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
    transport: 'acp', cliEntry: wrapped ? entry : peer, nodeArgs: ['--max-old-space-size=512'],
    isolatedHome: true, modelsDiscovery: null, userSettingsPath: config } } });
  t.after(async () => {
    fs.writeFileSync(path.join(cwd, 'finish'), '');
    await h.close();
    rmrf(cwd);
  });
  const session = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  assert.equal(session.status, 200);
  const base = '/api/sessions/' + session.body.id;
  const sentLog = path.join(h.dataDir, 'runs', mode === 'idle-wrong-sent' ? 'other' : session.body.id, 'sent', 'build.log');
  if (mode === 'idle-wrong-sent') fs.mkdirSync(path.dirname(sentLog), { recursive: true });
  const mvn = '"' + path.join(cwd, 'maven', 'bin', 'mvn.cmd') + '"';
  const javaHome = path.join(cwd, mode === 'wrong-home' ? 'other-jdk' : 'jdk');
  const options = '-Djavax.net.ssl.trustStore=C:\\fixture\\cacerts -Djavax.net.ssl.trustStorePassword=synthetic';
  const tmpLog = path.join(os.tmpdir(), 'test-' + path.basename(cwd) + '.log');
  if (mode === 'idle-temp') {
    assert.equal(fs.existsSync(tmpLog), false);
    t.after(() => fs.rmSync(tmpLog, { force: true }));
  }
  const log = mode === 'external-env' ? path.join(h.dataDir, 'outside.log') : sentLog;
  const command = mode.endsWith('-env') ? 'set "JAVA_HOME=' + javaHome + '" && set "MAVEN_OPTS=' + options + '" && ' + mvn +
    ' -B -Dorg.slf4j.simpleLogger.defaultLogLevel=info -Dmaven.resolver.transport=wagon -Dproject.build.sourceEncoding=UTF-8 -Dfile.encoding=UTF-8 clean verify -am > "' + log + '" 2>&1'
    : mode === 'idle-temp' ? mvn + ' clean verify -l "' + tmpLog + '"'
    : mode.endsWith('-home') ? 'set "JAVA_HOME=' + javaHome + '" && ' + mvn + ' -o clean verify > verify.log 2>&1'
    : mode.endsWith('-sent') ? mvn + ' verify -l "' + sentLog + '"'
    : mode === 'idle-cd' ? 'cd /d "' + cwd + '" && ' + mvn + ' -o clean verify > "' + sentLog + '" 2>&1'
    : idle ? mvn + ' -o clean verify ' + (mode === 'idle-log' ? '-l verify-user-recovery-4.log' : '> verify-candidate.log 2>&1')
    : mode === 'project' ? 'mvn -o clean verify > .mvn-verify.log 2>&1' : original;
  fs.writeFileSync(peer, [
    'const fs=require("node:fs"), cp=require("node:child_process");',
    'const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));',
    'let sent = false;',
    'require("node:readline").createInterface({input:process.stdin}).on("line", line=>{',
    '  const {id,method,params} = JSON.parse(line); if(id==null)return;',
    '  const reply = result => send({id,result});',
    '  if(method==="initialize")return reply({protocolVersion:1,agentCapabilities:{loadSession:true}});',
    '  if(method==="session/new")return reply({sessionId:"local-test-peer"});',
    '  if(method!=="session/prompt")return reply({});',
    '  if(sent)return reply({stopReason:"end_turn"}); sent=true;',
    idle ? '  reply({stopReason:"end_turn"}); setTimeout(()=>{' : '',
    '  const command=' + JSON.stringify(command) + ', file=' + JSON.stringify(file) + ';',
    '  process.env.FIXTURE_JVM_OPTS=' + JSON.stringify(['java-env', 'external-env'].includes(mode) ? options : '') + ';',
    '  process.env.PATH = require("node:path").join(process.cwd(),"maven","bin")+";"+process.env.PATH;',
    '  const event = data => send({method:"session/update",params:{sessionId:params.sessionId,update:{toolCallId:"cmd",',
    '    _meta:{toolName:"run_shell_command",provenance:"builtin"}, ...data}}});',
    '  event({sessionUpdate:"tool_call",status:"pending",title:"Shell",rawInput:{}});',
    '  event({sessionUpdate:"tool_call_update",status:"in_progress",rawInput:{command,' + flag + ':true,directory:process.cwd(),timeout:60000,description:"test"}});',
    '  const child=cp.spawn(process.env.ComSpec,["/d","/s","/c",String.fromCharCode(34)+command+String.fromCharCode(34)],',
    '    {windowsHide:true,windowsVerbatimArguments:true,stdio:"ignore"});',
    '  const pid=child.pid;',
    '  fs.writeFileSync(file+".status",JSON.stringify({id:"bg_fixture",status:"running",pid,cwd:process.cwd(),command}));',
    '  event({sessionUpdate:"tool_call_update",status:"completed",content:[{type:"content",content:{type:"text",',
    '    text:["Background shell started.","id: bg_fixture","pid: "+pid,"output file: "+file+".output","status file: "+file+".status"].join("\\n")}}]});',
    idle ? '  },400);' : '  reply({stopReason:"end_turn"});',
    '});',
  ].join('\n'));
  assert.equal((await h.api('POST', base + '/messages', { text: 'Run the local check' })).status, 200);
  const card = async () => (await h.api('GET', base + '/messages')).body.find(m => m.tool?.bgShell);
  const initial = await waitFor(async () => {
    const row = await card();
    return row?.tool.bgShell.checkingStop === false && row;
  }, { timeout: 18000 });
  const shell = initial.tool.bgShell;
  if (idle) assert.ok((await h.api('GET', base + '/messages')).body.some(m => m.kind === 'system' && m.text.includes('Агент продолжил сам')));
  if (mode.startsWith('idle-wrong-') || mode.startsWith('wrong-')) {
    assert.equal(shell.canStop, false);
    if (mode === 'wrong-home') assert.match(shell.stopReason, /JAVA_HOME/);
    if (mode === 'wrong-env') assert.match(shell.stopReason, /MAVEN_OPTS/);
    if (mode === 'idle-wrong-sent') assert.match(shell.stopReason, /форма локальной команды Maven/);
    assert.equal((await h.api('POST', base + '/background/' + initial.id + '/stop', {})).status, 409);
    return;
  }
  assert.equal(shell.canStop, true, shell.stopReason);
  assert.equal(shell.command, command);
  fs.writeFileSync(path.join(cwd, 'report'), '');
  if (mode === 'external-env') {
    await waitFor(async () => (await card()).tool.bgShell.verifiedAt > shell.verifiedAt, { timeout: 14000 });
    assert.equal((await card()).tool.bgShell.buildProgress, undefined);
    assert.equal((await h.api('POST', base + '/background/' + initial.id + '/stop', {})).status, 200);
    await waitPidGone(shell.pid);
    return;
  }
  const state = await waitFor(async () => {
    const current = (await card()).tool.bgShell;
    return current.buildProgress?.tests === 6 && current;
  }, { timeout: 18000 });
  assert.equal(state.buildProgress.reports, 1);
  assert.equal(state.state, 'running');
  assert.equal(state.tail, '');
  assert.doesNotMatch(JSON.stringify(state.buildProgress), /cursor|fingerprint|launcher-pid|\\.log/);
  assert.equal((await h.api('POST', base + '/background/' + initial.id + '/stop', {})).status, 200);
  await waitPidGone(shell.pid);
});

for (const shared of ['short', 'absolute']) {
  test('Windows shared folder validates Maven ' + shared + ' with an explicit project POM before stopping', windows, async t => {
    const run = await startMaven(t, { shared });
    const cwd = path.dirname(run.cwd);
    let reason;
    const rejected = value => { reason = value; };
    const check = command => proveShellChild({ ...run, cwd, shell: { ...run.shell, command }, rejected });
    for (const command of [run.shell.command.replace('pom.xml', '..\\pom.xml'), run.shell.command + ' & echo extra',
      run.shell.command.replace('pom.xml', 'config.txt'), run.shell.command.replace('SampleTest', 'OtherTest')]) {
      assert.equal(await check(command), null);
    }
    const proof = await check(run.shell.command);
    assert.ok(proof, reason);
    assert.equal(await proof.stop(rejected), true, reason);
    await waitPidGone(run.launcher);
  });
}

for (const options of [{ log: 2, fork: true, wrapper: true }, { log: 1, fork: true }, {}]) {
  test('Windows stops only the verified native Maven chain ' + JSON.stringify(options), windows, async t => {
    const run = await startMaven(t, options);
    const fork = options.fork && await run.forkPid();
    let reason;
    const rejected = value => { reason = value; };
    assert.equal(await proveShellChild({ ...run, nativeMaven: false, rejected }), null);
    assert.match(reason, options.log ? /сопоставить/ : /подтверждения запуска/);
    assert.equal(await proveShellChild({ ...run, nativeMaven: 'true' }), null);
    assert.equal(await proveShellChild({ ...run, cwd: path.dirname(run.cwd), rejected }), null);
    assert.match(reason, /аргументами/);
    assert.equal(await proveShellChild({ ...run, parent: { pid: process.pid, exitCode: null, signalCode: null }, rejected }), null);
    assert.match(reason, /владелец/);
    if (options.log === 2) {
      for (const command of [
        'cd /d "' + path.dirname(run.cwd) + '" && ' + run.shell.command,
        'cd /d "' + run.cwd + '" && ' + run.shell.command + ' && echo skip',
        run.shell.command + ' & echo unexpected',
        run.shell.command.replace('findstr /v', 'more /v'),
        run.shell.command.replace(' -o ', ' '),
        run.shell.command.replace(run.logfile, '\\\\server\\share\\test.log'),
        run.shell.command.replace(run.logfile, 'C:\\local\\..\\test.log'),
        run.shell.command.replace(run.logfile, '..\\.mvn-verify.log'),
        run.shell.command.replace(run.logfile, 'NUL.log'),
        run.shell.command.replace(run.logfile, '.mvn-test.log:stream'),
      ]) {
        assert.equal(await proveShellChild({ ...run, shell: { ...run.shell, command }, rejected }), null);
        assert.match(reason, /форма локальной команды Maven/);
      }
      assert.equal(await proveShellChild({ ...run, shell: { ...run.shell, command: run.shell.command.replace('value', 'other') }, rejected }), null);
      assert.match(reason, /точно сопоставить/);
    }
    const proof = await proveShellChild({ ...run, rejected });
    assert.ok(proof, reason);
    assert.equal(await proof.stop(rejected), true, reason);
    for (const pid of [run.shell.pid, run.launcher, fork].filter(Boolean)) await waitPidGone(pid);
  });
}

for (const foreign of [false, true]) {
  test('Windows refuses a changed or foreign Maven fork, foreign=' + foreign, windows, async t => {
    const run = await startMaven(t, { log: 2, fork: foreign, foreign });
    let reason;
    const rejected = value => { reason = value; };
    if (foreign) {
      await run.forkPid();
      assert.equal(await proveShellChild({ ...run, rejected }), null);
      assert.match(reason, /цепочка запуска Maven/);
    } else {
      const proof = await proveShellChild({ ...run, rejected });
      assert.ok(proof, reason);
      fs.writeFileSync(path.join(run.cwd, 'fork'), '');
      await run.forkPid();
      assert.equal(await proof.stop(rejected), false);
      assert.match(reason, /Состав процессов Maven изменился/);
    }
    for (const pid of [run.shell.pid, run.launcher, await run.forkPid()]) process.kill(pid, 0);
  });
}

function fixture(packageRun = false) {
  const cwd = tmpDir('local shell ');
  fs.mkdirSync(path.join(cwd, 'test'));
  const body = [
    'const fs = require("node:fs");',
    'const second = __filename.endsWith("second sample.test.js");',
    'fs.writeFileSync(second ? "second" : "worker", String(process.pid));',
    'let child;',
    'const timer = setInterval(() => {',
    '  if (fs.existsSync("finish")) clearInterval(timer);',
    '  else if (!second && !child && fs.existsSync("extra")) {',
    '    child = require("node:child_process").spawn(process.execPath, ["extra.cjs"], {windowsHide:true,stdio:"ignore"});',
    '    fs.writeFileSync("extra-pid", String(child.pid));',
    '  }',
    '}, 40);',
    'setTimeout(() => clearInterval(timer), 30000).unref();',
  ].join('\n');
  if (packageRun) {
    fs.writeFileSync(path.join(cwd, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(cwd, 'test/first.test.js'), body);
    fs.writeFileSync(path.join(cwd, 'test/second sample.test.js'), body);
  } else fs.writeFileSync(path.join(cwd, testFile), body);
  return cwd;
}

async function start(t, mode) {
  const cwd = fixture(mode === 'package');
  const script = [
    'delete process.env.NODE_TEST_CONTEXT;',
    'const {spawn}=require("node:child_process");',
    'const [file,args,raw]=JSON.parse(process.argv[1]);',
    'const p=spawn(file,args,{windowsHide:true,windowsVerbatimArguments:raw,stdio:"ignore"});',
    'console.log(p.pid);',
    'p.once("exit",()=>process.exit(0));',
  ].join('\n');
  const launch = mode === 'package' ? packageCommand : mode === 'discover' ? 'node --test' : command;
  const spec = mode === 'cmd' || mode === 'package' ? [process.env.ComSpec, ['/d', '/s', '/c', '"' + launch + '"'], true] :
    [process.execPath, mode === 'discover' ? ['--test'] : args, false];
  const at = Date.now();
  const parent = spawn(process.execPath, ['-e', script, JSON.stringify(spec)], { cwd, windowsHide: true });
  const done = once(parent, 'exit');
  t.after(async () => { fs.writeFileSync(path.join(cwd, 'finish'), ''); await done; rmrf(cwd); });
  const [line] = await once(parent.stdout, 'data');
  const shell = { pid: Number(line), command: launch, id: 'bg_test', startedAt: Date.now() };
  const worker = await waitFor(() => fs.existsSync(path.join(cwd, 'worker')) && Number(fs.readFileSync(path.join(cwd, 'worker'))));
  return { parent, at, shell, cwd, worker };
}

test('Windows verifies a native ACP bridge again before stopping only its Node test', windows, async t => {
  const cwd = fixture();
  const entry = path.join(cwd, 'cli-entry.js');
  const cli = path.join(cwd, 'cli.js');
  fs.writeFileSync(entry, [
    'const {spawn}=require("node:child_process");',
    'const cli=spawn(process.execPath,[require.resolve("./cli.js"),"--acp"],{stdio:"inherit",windowsHide:true});',
    'cli.once("exit",()=>process.exit(0));',
  ].join('\n'));
  fs.writeFileSync(cli, [
    'delete process.env.NODE_TEST_CONTEXT;',
    'const {spawn}=require("node:child_process");',
    'const p=spawn(process.env.ComSpec,["/d","/s","/c",'+JSON.stringify('"'+command+'"')+'],{windowsVerbatimArguments:true,stdio:"ignore",windowsHide:true});',
    'console.log(p.pid);',
    'process.stdin.once("data",()=>process.exit(0));',
  ].join('\n'));
  const at = Date.now();
  const parent = spawn(process.execPath, [entry, '--acp'], { cwd, windowsHide: true });
  const done = once(parent, 'exit');
  t.after(async () => {
    fs.writeFileSync(path.join(cwd, 'finish'), '');
    parent.stdin.end('end');
    await done;
    rmrf(cwd);
  });
  const [line] = await once(parent.stdout, 'data');
  const shell = { pid: Number(line), command, id: 'bg_test', startedAt: Date.now() };
  const worker = await waitFor(() => fs.existsSync(path.join(cwd, 'worker')) && Number(fs.readFileSync(path.join(cwd, 'worker'))));
  const bridge = gigaAcpBridge(parent);
  const run = { parent, at, shell, cwd, nativeLaunch: true, bridge };
  assert.equal(await proveShellChild({ ...run, nativeLaunch: false }), null);
  assert.equal(await proveShellChild({ ...run, bridge: { ...bridge, cli: entry } }), null);
  const proof = await proveShellChild(run);
  assert.ok(proof?.pidStartedAt > 0);
  assert.equal(await proof.stop(), true);
  await waitPidGone(worker);
  await waitPidGone(shell.pid);
  assert.equal(parent.exitCode, null, 'the ACP process stays available');
  assert.equal(await proof.stop(), false);
});

test('Windows accepts only the quoted package test glob and stops both verified workers', windows, async t => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.scripts.test, packageCommand);
  const run = await start(t, 'package');
  const secondFile = path.join(run.cwd, 'second');
  const second = await waitFor(() => fs.existsSync(secondFile) && Number(fs.readFileSync(secondFile)));
  assert.notEqual(second, run.worker);
  assert.equal(await proveShellChild({ ...run, cwd: undefined }), null);
  assert.equal(await proveShellChild({ ...run, cwd: path.join(run.cwd, 'test') }), null);
  assert.equal(await proveShellChild({ ...run, shell: { ...run.shell, command: packageCommand.replace('=6', '=7') } }), null);
  for (const arg of ['test/*.test.js', '"test/**/*.test.js"', '"../test/*.test.js"', '"test/*.js"',
    '"C:/test/*.test.js"', '"test/*.test.js" "test/other.js"', '"test/*.test.js" && echo extra']) {
    const candidate = packageCommand.replace('"test/*.test.js"', arg);
    assert.equal(await proveShellChild({ ...run, shell: { ...run.shell, command: candidate } }), null);
  }
  const proof = await proveShellChild(run);
  assert.ok(proof);
  assert.equal(await proof.stop(), true);
  for (const pid of [run.worker, second, run.shell.pid]) await waitPidGone(pid);
});

for (const mode of ['direct', 'discover', 'cmd']) {
  test('Windows stops only a confirmed node --test runner and its fixture worker (' + mode + ')', windows, async t => {
    const run = await start(t, mode);
    const proof = await proveShellChild(run);
    assert.ok(proof?.pidStartedAt > 0);
    assert.equal(await proof.stop(), true);
    await waitPidGone(run.worker);
    await waitPidGone(run.shell.pid);
    assert.equal(await proof.stop(), false);
  });
}

test('Windows refuses substituted args, parent, start window and compound commands', windows, async t => {
  const run = await start(t, 'direct');
  const prove = change => proveShellChild({ ...run, shell: { ...run.shell, ...change } });
  assert.equal(await prove({ command: command.replace('=1', '=2') }), null);
  assert.equal(await prove({ command: command + ' && echo unexpected' }), null);
  assert.equal(await proveShellChild({ ...run, approvedBatch: true,
    shell: { ...run.shell, command: command + ' > local.log 2>&1' } }), null);
  assert.equal(await prove({ command: 'ssh host ' + command }), null);
  assert.equal(await proveShellChild({ ...run, parent: { pid: process.pid, exitCode: null, signalCode: null } }), null);
  assert.equal(await proveShellChild({ ...run, at: run.at - 5000, shell: { ...run.shell, startedAt: run.at - 3000 } }), null);
  process.kill(run.worker, 0);
});

for (const mode of ['direct', 'package']) test('Windows refuses a changed test tree before signalling its runner (' + mode + ')', windows, async t => {
  const run = await start(t, mode);
  const proof = await proveShellChild(run);
  assert.ok(proof);
  fs.writeFileSync(path.join(run.cwd, 'extra.cjs'), [
    'const timer = setInterval(() => { if (require("node:fs").existsSync("finish")) clearInterval(timer); }, 40);',
    'setTimeout(() => clearInterval(timer), 15000).unref();',
  ].join('\n'));
  fs.writeFileSync(path.join(run.cwd, 'extra'), '');
  const extra = path.join(run.cwd, 'extra-pid');
  const child = await waitFor(() => fs.existsSync(extra) && Number(fs.readFileSync(extra)));
  assert.equal(await proof.stop(), false);
  for (const pid of [run.shell.pid, run.worker, child]) process.kill(pid, 0);
});

for (const mode of ['direct', 'package']) test('ACP admits a warm local PowerShell runner and rejects remote metadata and stale status (' + mode + ')', windows, async t => {
  const cwd = fixture(mode === 'package');
  const peer = path.join(cwd, 'peer.cjs');
  fs.writeFileSync(peer, [
    'delete process.env.NODE_TEST_CONTEXT;',
    'const fs = require("node:fs"), path = require("node:path");',
    'const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));',
    'let sent = false;',
    'require("node:readline").createInterface({input:process.stdin}).on("line", line=>{',
    '  const {id,method,params} = JSON.parse(line); if(id==null)return;',
    '  const reply = result => send({id,result});',
    '  if(method==="initialize")return reply({protocolVersion:1,agentCapabilities:{loadSession:true}});',
    '  if(method==="session/new")return reply({sessionId:"local-test-peer"});',
    '  if(method!=="session/prompt")return reply({});',
    '  if(sent)return reply({stopReason:"end_turn"}); sent=true;',
    '  const command = ' + JSON.stringify(mode === 'package' ? packageCommand : command) + ';',
    '  const event = update => send({method:"session/update",params:{sessionId:params.sessionId,update}});',
    '  const tool = id => event({sessionUpdate:"tool_call",toolCallId:id,status:"in_progress",',
    '    _meta:{toolName:"run_shell_command",provenance:"builtin"},rawInput:{command,run_in_background:true,...(id==="remote"?{remote:true}:{})}});',
    '  const result = (id,pid)=>event({sessionUpdate:"tool_call_update", toolCallId:id,status:"completed",',
    '    content:[{type:"content",content:{type:"text",text:["Background shell started.","id: bg_"+id,"pid: "+pid,',
    '      "status file: "+path.resolve(id+".status")].join("\\n")}}]});',
    '  fs.writeFileSync("remote.status","status: running");tool("remote");result("remote",process.pid);',
    '  tool("local");fs.writeFileSync("local.status","status: running");',
    '  const ps=path.join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");',
    '  const p=require("node:child_process").spawn(ps,["-NoProfile","-NonInteractive","-Command",command],{windowsHide:true,stdio:"ignore"});',
    '  result("local",p.pid);reply({stopReason:"end_turn"});',
    '});',
  ].join('\n'));
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', command: [process.execPath, peer],
    transport: 'acp', userHooks: false, modelsDiscovery: null } } });
  t.after(async () => { fs.writeFileSync(path.join(cwd, 'finish'), ''); await h.close(); rmrf(cwd); });
  const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, prompt: 'Привет' });
  assert.equal(result.status, 200);
  const base = '/api/sessions/' + result.body.id;
  const card = async id => (await h.api('GET', base + '/messages')).body.find(m => m.tool?.id === id && m.tool.bgShell);
  const stop = row => h.api('POST', base + '/background/' + row.id + '/stop', {});
  const remote = await waitFor(() => card('remote'));
  assert.match(remote.tool.bgShell.stopReason, /локально/);
  assert.equal((await stop(remote)).status, 409);
  fs.writeFileSync(path.join(cwd, 'remote.status'), 'status: completed');
  const local = await waitFor(async () => {
    const row = await card('local');
    return row?.tool.bgShell.canStop && row;
  }, { what: 'live ACP ownership' });
  const status = path.join(cwd, 'local.status');
  const worker = Number(fs.readFileSync(path.join(cwd, 'worker')));
  fs.writeFileSync(status, 'status: completed');
  assert.equal((await stop(local)).status, 409);
  process.kill(worker, 0);
  fs.writeFileSync(status, 'status: running');
  assert.equal((await stop(local)).status, 200);
  await waitPidGone(worker);
  if (mode === 'package') await waitPidGone(Number(fs.readFileSync(path.join(cwd, 'second'))));
  assert.equal((await card('local')).tool.bgShell.state, 'cancelled');
});
