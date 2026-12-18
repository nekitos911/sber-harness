import test from 'node:test';
import assert from 'node:assert/strict';
import { attributeProcesses, createResourceMonitor } from '../server/resource-monitor.js';
import { desktopResourceMetrics } from '../scripts/desktop-lifecycle.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { makeRepo, startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';
import { createRuntimeControl } from '../server/runtime-control.js';

const row = (pid, parent, startedAt, bytes = 10, cpuMs = 0) => ({ pid, parent, startedAt, bytes, cpuMs });
const root = (pid, worktree) => ({ pid, handle: {}, project: 'demo', worktree });
const state = processes => ({ processes, workers: { used: 2, limit: 3 }, checks: { used: 1, limit: 2 },
  acp: [{ provider: 'one', loaded: 2, limit: 4, warm: 1 }], waiting: 7, executionQueued: 1 });

test('nearest confirmed root owns children once; no ancestor, reused parent, later PID or unrelated node', () => {
  const rows = [row(1,0,10), row(2,1,20), row(3,2,30), row(4,3,40), row(5,4,50),
    row(6,5,60), row(7,3,15), row(8,1,80), row(9,8,90), row(10,1,101), row(11,10,110), row(12,2,120)];
  const roots = [root(3,'a'), root(5,'b'), {pid:8, startedAt:80, worktree:'c'}, {pid:10, startedAt:100, worktree:'wrong'}];
  assert.deepEqual(attributeProcesses(rows.toReversed(),roots,2).map(({row:p,owner})=>[p.pid,owner.worktree ?? owner]).sort((a,b)=>a[0]-b[0]), [
    [2,'runtime'],[3,'a'],[4,'a'],[5,'b'],[6,'b'],[8,'c'],[9,'c'],[12,'runtime'],
  ]);
});

test('one demand-driven sample for concurrent windows, CPU deltas across four seconds over all cores', async () => {
  let time = 0, calls = 0;
  const roots = [root(3,'a'),root(5,'b')];
  const monitor = createResourceMonitor(()=>state(roots),{runtimePid:2,cpuCount:()=>4,now:()=>time,table:async()=>{
    calls++;
    return [row(2,1,20,20,time/2),row(3,2,30,30,time),row(4,3,40,40,time/2),row(5,4,50,50,time/4)];
  }});
  const [a,b]=await Promise.all([monitor(),monitor()]);
  assert.equal(calls,1);assert.equal(a,b);
  assert.deepEqual(a.harness,{bytes:20,cpu:null});assert.deepEqual(a.agents,{bytes:120,cpu:null});
  time=3999;assert.equal(await monitor(),a);time=4000;
  const c=await monitor();assert.equal(calls,2);
  assert.deepEqual(c.harness,{bytes:20,cpu:12.5});assert.deepEqual(c.agents,{bytes:120,cpu:43.75});
  assert.deepEqual(c.groups.map(g=>[g.worktree,g.bytes,g.cpu]),[['a',70,37.5],['b',50,6.25]]);
  assert.equal(c.accounted.length,4);assert.equal(c.waiting,7);assert.equal(c.executionQueued,1);
  time+=12001;const reopened=await monitor();assert.equal(reopened.agents.cpu,null);assert.equal(reopened.harness.cpu,null);
});

test('replacement during OS scan cannot turn an agent or its subtree into runtime usage', async()=>{
  const first=root(3,'a'),next=root(3,'b');
  let generation=first;
  const monitor=createResourceMonitor(()=>state([generation]),{runtimePid:2,table:async()=>{
    generation=next;return [row(2,1,20),row(3,2,30),row(4,3,40)];
  }});
  const s=await monitor();
  assert.equal(s.harness.bytes,10);assert.equal(s.agents.bytes,null);
  assert.deepEqual(s.accounted,[{pid:2,startedAt:20}]);
  const missing=await createResourceMonitor(()=>state([first]),{table:async()=>{throw Error('no OS counters')}})();
  assert.deepEqual(missing.harness,{bytes:null,cpu:null});assert.deepEqual(missing.agents,{bytes:null,cpu:null});
});

test('one session can own several roots, but a nested terminal owns its own subtree', async () => {
  const chat = { ...root(3, 'main'), sid: 'a', kind: 'chat' };
  const host = { ...root(4, 'main'), sid: 'a', kind: 'chat' };
  const terminal = { ...root(5, 'main'), sid: 't', kind: 'terminal' };
  const other = { ...root(7, 'linked'), sid: 'b', kind: 'chat', handle: null, startedAt: 70 };
  let time = 0;
  const monitor = createResourceMonitor(() => state([chat, host, terminal, other, chat, { ...terminal }]), {
    runtimePid: 2, cpuCount: () => 2, now: () => time, table: async () => [
      row(6,5,60,6,time/4), row(5,3,50,5,time/4), row(4,2,40,4,time/8),
      row(3,2,30,3,time/8), row(2,1,20,2,time/8), row(7,1,70,7,time/4),
      row(8,3,80,8,time/4), row(9,1,90,9,time),
    ],
  });
  const first = await monitor();
  assert.ok(first.groups.flatMap(g => g.sessions).every(s => s.cpu === null));
  time = 4000;
  const r = await monitor();
  assert.deepEqual(r.harness, { bytes: 2, cpu: 6.25 });
  assert.deepEqual(r.agents, { bytes: 22, cpu: 37.5 });
  assert.deepEqual(r.terminals, { bytes: 11, cpu: 25 });
  assert.deepEqual(r.groups, [
    { project: 'demo', worktree: 'main', bytes: 26, cpu: 50, sessions: [
      { id: 'a', kind: 'chat', bytes: 15, cpu: 25 },
      { id: 't', kind: 'terminal', bytes: 11, cpu: 25 },
    ] },
    { project: 'demo', worktree: 'linked', bytes: 7, cpu: 12.5, sessions: [
      { id: 'b', kind: 'chat', bytes: 7, cpu: 12.5 },
    ] },
  ]);
  assert.equal(r.accounted.length, 7);
});

test('missing or conflicting owners stay unknown without erasing measured siblings', async () => {
  const chat = { ...root(3, 'main'), sid: 'a', kind: 'chat' };
  const terminal = { ...root(4, 'main'), sid: 't', kind: 'terminal' };
  const options = { runtimePid: 2, table: async () => [row(2,1,20), row(3,2,30), row(4,2,40), row(5,4,50)] };
  const missing = await createResourceMonitor(() => state([chat, { ...terminal, pid: 99 }]), options)();
  assert.deepEqual(missing.terminals, { bytes: null, cpu: null });
  assert.equal(missing.agents.bytes, 10);
  assert.equal(missing.groups[0].bytes, null);
  assert.deepEqual(missing.groups[0].sessions, [
    { id: 'a', kind: 'chat', bytes: 10, cpu: null },
    { id: 't', kind: 'terminal', bytes: null, cpu: null },
  ]);
  const conflict = await createResourceMonitor(() => state([chat, terminal, { ...chat, pid: 4 }]), options)();
  assert.deepEqual(conflict.accounted.map(p => p.pid), [2,3]);
  assert.equal(conflict.terminals.bytes, null);
  assert.equal(conflict.agents.bytes, null);
  assert.ok(conflict.groups[0].sessions.every(s => s.bytes === null));
  let current = terminal;
  const replaced = await createResourceMonitor(() => state([current]), { ...options, table: async () => {
    current = { ...terminal, sid: 'different' };
    return options.table();
  } })();
  assert.deepEqual(replaced.groups[0].sessions, [{ id: 'different', kind: 'terminal', bytes: null, cpu: null }]);
  assert.deepEqual(replaced.agents, { bytes: 0, cpu: 0 });
  assert.deepEqual(replaced.accounted.map(p => p.pid), [2,3]);
});

test('a pending PTY and a reused PID never get invented usage or session identifiers', async () => {
  const pending = { ...root(0, 'main'), sid: 'starting', kind: 'terminal' };
  const stale = { ...root(4, 'main'), sid: 'old', kind: 'chat', handle: null, startedAt: 39 };
  const unnamed = root(6, 'elsewhere');
  const monitor = createResourceMonitor(() => state([pending, stale, unnamed]), {
    runtimePid: 2, table: async () => [row(2,1,20), row(4,2,40), row(5,4,50), row(6,2,60)],
  });
  const r = await monitor();
  assert.deepEqual(r.accounted.map(p => p.pid), [2,6]);
  assert.deepEqual(r.groups[0].sessions, [
    { id: 'starting', kind: 'terminal', bytes: null, cpu: null },
    { id: 'old', kind: 'chat', bytes: null, cpu: null },
  ]);
  assert.deepEqual(r.groups[1].sessions, []);
  assert.equal(r.groups[1].bytes, 10);
  assert.equal(r.harness.bytes, 10);
});

test('Electron excludes runtime identities and converts KiB; CPU is already normalized by Electron',()=>{
  let t=0,calls=0;
  const m=desktopResourceMetrics(()=>{calls++;return [2,3].map(pid=>({pid,creationTime:1000+pid,memory:{workingSetSize:10},cpu:{cumulativeCPUUsage:2,percentCPUUsage:3.5}}))},()=>t);
  const known=[{pid:2,startedAt:1002}];
  assert.deepEqual(m(known),{bytes:10240,cpu:null});
  t=4000;assert.deepEqual(m(known),{bytes:10240,cpu:3.5});
  assert.deepEqual(m([{pid:2,startedAt:-1000}]),{bytes:20480,cpu:7});
  assert.equal(calls,2);
  t+=12001;assert.deepEqual(m(known),{bytes:10240,cpu:null});
});

test('monitor refuses remote or agent principals before collecting process data', async()=>{
  const routes=new Map();
  createRuntimeControl({store:{db:{}},config:{},sessions:{resourceState(){throw Error('collected')}}})
    .register((method,path,fn)=>routes.set(method+' '+path,fn));
  const read=routes.get('GET /api/runtime/resources');
  const stop=routes.get('POST /api/runtime/terminals/stop');
  for(const [remoteAddress,harnessActor] of [['192.0.2.1',null],['127.0.0.1','worker']]){
    assert.throws(()=>read({req:{socket:{remoteAddress},harnessActor}}),e=>e.status===403);
    assert.throws(()=>stop({req:{socket:{remoteAddress},harnessActor},body:{terminals:[]}}),e=>e.status===403);
  }
});

test('resource actions are bound to the exact PTY and validate the whole selection before signalling', async () => {
  const { terminalStopToken, requestTerminalStops } = await import('../server/session-terminals.js');
  const calls = [];
  const terminal = id => ({ pid: 123, kill() { calls.push(id); } });
  const handles = new Map(['first', 'second', 'lost', 'chat'].map(id => [id, { pty: terminal(id) }]));
  const sessions = new Map([['first', { kind: 'terminal', status: 'idle' }], ['second', { kind: 'terminal', status: 'idle' }], ['chat', { kind: 'chat' }]]);
  const stop = (terminals, lost) => requestTerminalStops({ terminals, lost }, handles, id => sessions.get(id));
  const item = id => ({ id, stopToken: terminalStopToken(handles.get(id).pty) });
  const first = item('first'), old = item('second'), orphan = item('lost');
  handles.set('second', { pty: terminal('replacement') });
  for (const bad of [[], [first, first], [null], [{ id: 'first', pid: 123 }]]) {
    assert.throws(() => stop(bad), { status: 400 });
  }
  for (const bad of [old, item('chat'), orphan, { ...first, id: 'missing' }]) {
    assert.throws(() => stop([first, bad]), { status: 409 });
  }
  assert.throws(() => stop([item('second')], true), { status: 409 });
  sessions.get('second').archived = true;
  assert.throws(() => stop([first, item('second')]), { status: 409 });
  assert.throws(() => stop([item('second')], true), { status: 409 });
  sessions.get('second').archived = false;
  assert.deepEqual(calls, []);
  assert.deepEqual(stop([orphan], true), { requested: 1 });
  assert.throws(() => stop([orphan], true), { status: 409 });
  assert.deepEqual(stop([first, item('second')]), { requested: 2 });
  assert.deepEqual(calls, ['lost', 'first', 'replacement']);
  const stuck = { kill() { throw Error('unavailable'); } };
  handles.set('first', { pty: stuck });
  const selection = item('first');
  assert.throws(() => stop([selection]), { status: 503 });
  assert.equal(terminalStopToken(stuck), selection.stopToken);
});


test('owner HTTP sample separates warm ACP, live headless and terminal in their main copy',
  { skip: !['win32','linux','darwin'].includes(process.platform) }, async t => {
  const temp=tmpDir(),repo=makeRepo(path.join(temp,'catalog')),cwd=path.join(repo,'src');
  await fs.mkdir(cwd);
  const profile={launcher:'mock',transport:'acp',command:[process.execPath,path.resolve('scripts/mock-acp-agent.js')],
    approvalMode:'default',modelsDiscovery:null,acpMaxWarm:1};
  const h=await startTestServer({agents:{alpha:{...profile,acpMaxLoaded:1},beta:{...profile,acpMaxLoaded:3}},workspaces:{repos:[repo]}});
  t.after(async()=>{await h.close();rmrf(temp)});
  const create=async(agent,prompt)=>(await h.api('POST','/api/sessions',{agent,cwd,prompt,kind:'chat'})).body.id;
  const session=async id=>(await h.api('GET','/api/state')).body.sessions.find(s=>s.id===id);
  const alpha=await create('alpha','Привет');
  const acpPid=await waitFor(async()=>{const s=await session(alpha);return s.status==='idle'&&s.acpConnection?.pid});
  const head=await create('mock','#hang 20000');
  const pid=await waitFor(async()=>(await session(head)).pid);
  // ConPTY may still report pid 0 when POST returns. Read the actual PID from the live shell.
  const command=process.platform==='win32' ? 'Write-Output ("resource-shell-" + $PID)' : 'echo resource-shell-$$';
  const term=(await h.api('POST','/api/sessions',{kind:'terminal',cwd,command})).body;
  assert.equal(term.status,'idle');
  const terminalPid=await waitFor(async()=>{
    const log=(await h.api('GET','/api/sessions/'+term.id+'/log')).body.text;
    return Number(log.match(/resource-shell-(\d+)/)?.[1]);
  });
  const route='/api/runtime/resources';
  assert.equal((await fetch(h.srv.url+route)).status,401);
  const {status,body:r}=await h.api('GET',route);
  assert.equal(status,200);
  assert.ok(r.totalBytes>0 && r.freeBytes>=0 && r.harness.bytes>0);
  assert.ok([acpPid,pid,terminalPid,process.pid].every(p=>r.accounted.some(a=>a.pid===p)));
  assert.equal(r.accounted.some(p=>p.pid===process.ppid),false);
  assert.equal(r.accounted.length,new Set(r.accounted.map(p=>p.pid)).size);
  assert.deepEqual(r.acp.filter(p=>['alpha','beta'].includes(p.provider)),[
    {provider:'alpha',loaded:1,limit:1,warm:1},{provider:'beta',loaded:0,limit:3,warm:0}]);
  const group=r.groups.find(g=>g.project==='catalog'&&g.worktree===repo);
  assert.equal(group.sessions.length,3);
  const byId=new Map(group.sessions.map(s=>[s.id,s]));
  for (const id of [alpha,head,term.id]) {
    assert.equal(byId.get(id).kind,id===term.id?'terminal':'chat');
    assert.ok(byId.get(id).bytes>0);
    assert.equal(byId.get(id).cpu,null);
  }
  assert.equal(r.agents.bytes,byId.get(alpha).bytes+byId.get(head).bytes);
  assert.equal(r.terminals.bytes,byId.get(term.id).bytes);
  assert.equal(group.bytes,r.agents.bytes+r.terminals.bytes);
  assert.deepEqual((await h.api('GET',route)).body,r);
  assert.deepEqual(r.lostTerminals, []);
  assert.equal(byId.get(head).stopToken, undefined);
  const { id, stopToken } = byId.get(term.id);
  assert.ok(stopToken);
  const stop = terminals => h.api('POST','/api/runtime/terminals/stop',{ terminals });
  assert.equal((await stop([{id, stopToken}, {id:head, stopToken}])).status, 409);
  assert.equal((await session(term.id)).status, 'idle');
  assert.deepEqual((await stop([{ id, stopToken }])).body, { requested: 1 });
  await waitFor(async () => (await session(term.id)).status === 'exited');
  assert.match((await h.api('GET','/api/sessions/'+term.id+'/log')).body.text,/resource-shell-/);
  assert.equal((await stop([{id, stopToken}])).status, 409);
});
