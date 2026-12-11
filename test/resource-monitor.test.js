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
  for(const [remoteAddress,harnessActor] of [['192.0.2.1',null],['127.0.0.1','worker']]){
    assert.throws(()=>read({req:{socket:{remoteAddress},harnessActor}}),e=>e.status===403);
  }
});


test('owner HTTP sample includes a warm ACP and a live headless in their main copy, with separate provider limits',
  { skip: !['win32','linux'].includes(process.platform) }, async t => {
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
  const route='/api/runtime/resources';
  assert.equal((await fetch(h.srv.url+route)).status,401);
  const {status,body:r}=await h.api('GET',route);
  assert.equal(status,200);
  assert.ok(r.totalBytes>0 && r.freeBytes>=0 && r.harness.bytes>0);
  assert.ok([acpPid,pid,process.pid].every(p=>r.accounted.some(a=>a.pid===p)));
  assert.equal(r.accounted.some(p=>p.pid===process.ppid),false);
  assert.equal(r.accounted.length,new Set(r.accounted.map(p=>p.pid)).size);
  assert.deepEqual(r.acp.filter(p=>['alpha','beta'].includes(p.provider)),[
    {provider:'alpha',loaded:1,limit:1,warm:1},{provider:'beta',loaded:0,limit:3,warm:0}]);
  assert.ok(r.agents.bytes>0);
  assert.equal(r.groups.find(g=>g.project==='catalog'&&g.worktree===repo)?.bytes,r.agents.bytes);
  assert.deepEqual((await h.api('GET',route)).body,r);
});
