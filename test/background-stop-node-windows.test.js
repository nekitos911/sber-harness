import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { proveShellChild } from '../server/background-stop.js';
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
