import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { createCommitScope, recordGitWrite } from '../server/commit-scope.js';
import * as git from '../server/git.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const put = (root, file, text) => fs.writeFileSync(path.join(root, file), text);
const hash = text => createHash('sha256').update(text).digest('hex');
const indexBytes = root => fs.readFileSync(gitIn(root, 'rev-parse', '--path-format=absolute', '--git-path', 'index'));

function work(t) {
  const temp = tmpDir('commit-scope-');
  t.after(() => rmrf(temp));
  const root = makeRepo(path.join(temp, 'repo'));
  const other = path.join(temp, 'other');
  gitIn(root, 'worktree', 'add', '-q', '-b', 'independent', other);
  const store = { db: { sessions: [], writeClaims: {} }, save() {} };
  const ctx = createCommitScope({ store, config: { git: { excludeFromCommit: [] } }, sessions: { cliLive: () => false } });
  async function commit(cwd, snapshot, paths, staged) {
    const s = await ctx.approve({ cwd, snapshot, paths, staged });
    return git.commit(s.cwd, 'selected', s.paths, [], { approved: s.approved });
  }
  return { root, other, store, ctx, commit };
}

test('reader binds editor and agent versions, claims, background activity and temporary artifacts to the physical checkout', async t => {
  const { root, other, ctx, store, commit } = work(t);
  const physical = git.localWorktree(root);
  for (const [file, text] of [['user.log','keep'],['agent.js','work'],['busy.txt','pending'],['scratch.md','temp']]) put(root,file,text);
  recordGitWrite(store, path.join(root,'user.log'), hash('keep'));
  recordGitWrite(store, path.join(root,'agent.js'), hash('work'), 'actor');
  const st = fs.statSync(path.join(root,'scratch.md'), { bigint:true });
  store.db.sessions.push({ id:'actor', kind:'chat', cwd:root, status:'idle', bgShells:['job'],
    claimedFiles:[path.join(root,'busy.txt')], workspaceArtifacts:{ 'attempt/workspace/scratch.md':{
      version:hash('temp'), identity:st.dev+':'+st.ino, kept:false,
    } } });
  store.db.writeClaims.actor = { tree:physical.root, repo:physical.commonDir, paths:['busy.txt'], attemptId:'attempt' };
  const preview = await ctx.preview(root);
  assert.equal(preview.requiresSelection,true);
  const rows = new Map(preview.files.map(f=>[f.path,f]));
  assert.equal(rows.get('user.log').source,'Сохранено в редакторе');
  assert.equal(rows.get('agent.js').source,'Запись агента');
  assert.match(rows.get('scratch.md').blocked,/Артефакт/);
  assert.match(rows.get('busy.txt').blocked,/зарезервирован/);
  assert.deepEqual([rows.get('user.log').group, rows.get('user.log').ownerIds], ['available', []]);
  assert.deepEqual([rows.get('agent.js').group, rows.get('agent.js').ownerIds], ['available', ['actor']]);
  assert.deepEqual([rows.get('scratch.md').group, rows.get('scratch.md').ownerIds], ['artifact', ['actor']]);
  assert.deepEqual([rows.get('busy.txt').group, rows.get('busy.txt').ownerIds], ['reserved', ['actor']]);
  await assert.rejects(commit(root,preview.snapshot,['busy.txt']), {status:409});
  await assert.rejects(commit(root,preview.snapshot,['scratch.md']), {status:409});
  await assert.rejects(ctx.indexPaths({cwd:root,all:true},true),{status:409});
  assert.equal(gitIn(root,'diff','--cached','--name-only'),'');
  await commit(root,preview.snapshot,['user.log']);
  assert.equal(gitIn(root,'show','--format=','--name-only','HEAD'),'user.log');
  assert.equal(fs.readFileSync(path.join(root,'busy.txt'),'utf8'),'pending');
  assert.equal(fs.readFileSync(path.join(root,'scratch.md'),'utf8'),'temp');
  put(other,'busy.txt','independent');
  const independent=await ctx.preview(other);
  assert.equal(independent.requiresSelection,true, 'one unknown file still needs an explicit choice');
  assert.equal(independent.files[0].blocked,null);
  await commit(other,independent.snapshot,['busy.txt']);
  assert.equal(gitIn(other,'show','HEAD:busy.txt'),'independent');
  put(root,'scratch.md','replacement');
  assert.equal((await ctx.preview(root)).files.find(f=>f.path==='scratch.md').blocked,null);
});

test('both routes commit only the chosen index blob, including partial staging; the real index is byte-identical', async t => {
  const temp=tmpDir('partial-commit-');
  const root=makeRepo(path.join(temp,'repo'));
  t.mock.method(os, 'tmpdir', () => temp);
  const h=await startTestServer({git:{excludeFromCommit:[]}, agents: { mock: { env: { MOCK_GIT_TEST_ROOT: temp } } }});
  t.after(async()=>{ await h.close(); rmrf(temp); });
  const api=(endpoint, body={})=>h.api('POST','/api/git/'+endpoint,{cwd:root,...body});
  for (const via of ['harness','agent']) {
    const selected=via+'.txt';
    put(root,selected,'accepted\n');
    put(root,'foreign.txt','foreign index\n');
    gitIn(root,'add','--',selected,'foreign.txt');
    put(root,selected,'pending\n');
    put(root,'foreign.txt','foreign worktree\n');
    const before=gitIn(root,'rev-parse','HEAD');
    const bytes=indexBytes(root);
    const preview=(await api('commit-preview')).body;
    assert.equal(preview.requiresSelection,true);
    assert.equal((await api('commit',{message:'ambiguous',via,staged:true})).status,409);
    assert.equal((await api('commit',{message:'mixed',via,snapshot:preview.snapshot,paths:[selected]})).status,409);
    const request={via,snapshot:preview.snapshot,message:'only selected',paths:[selected],staged:true};
    const result=await api('commit',request);
    assert.equal(result.status,200,JSON.stringify(result.body));
    if(via==='agent') {
      const session=(await h.api('GET','/api/state')).body.sessions.find(s=>s.id===result.body.sessionId);
      assert.notEqual(session.cwd,root);
      await new Promise((resolve,reject)=>{
        const until=Date.now()+15000;
        const check=()=>gitIn(root,'rev-parse','HEAD')!==before ? resolve() :
          Date.now()>until ? reject(Error('agent commit did not publish')) : setTimeout(check,40);
        check();
      });
    }
    assert.deepEqual(indexBytes(root),bytes);
    assert.equal(gitIn(root,'rev-parse','HEAD^'),before);
    assert.equal(gitIn(root,'show','--format=','--name-only','HEAD'),selected);
    assert.equal(gitIn(root,'show','HEAD:'+selected),'accepted');
    assert.equal(gitIn(root,'show',':foreign.txt'),'foreign index');
    assert.equal(fs.readFileSync(path.join(root,selected),'utf8'),'pending\n');
    assert.equal(fs.readFileSync(path.join(root,'foreign.txt'),'utf8'),'foreign worktree\n');
    assert.equal((await api('commit',{...request,via:'harness'})).status,409);
  }
});

test('changed bytes, switched checkout, new claim, project hook edits and a stale retry all fail before publication', async t => {
  const {root,other,ctx,store,commit}=work(t);
  put(root,'change.txt','old'); put(other,'change.txt','old');
  const before=gitIn(root,'rev-parse','HEAD');
  const preview=await ctx.preview(root);
  await assert.rejects(commit(other,preview.snapshot,['change.txt']),{status:409});
  put(root,'change.txt','new');
  await assert.rejects(commit(root,preview.snapshot,['change.txt']),{status:409});
  put(root,'change.txt','old');
  store.db.writeClaims.pending={tree:root, paths:['change.txt']};
  await assert.rejects(commit(root,preview.snapshot,['change.txt']),{status:409});
  delete store.db.writeClaims.pending;
  const hook=path.join(root,'.git','hooks','pre-commit');
  fs.writeFileSync(hook,'#!/bin/sh\nprintf newer > change.txt\n',{mode:0o755});
  const bytes=indexBytes(root);
  await assert.rejects(commit(root,preview.snapshot,['change.txt']),{status:409});
  assert.equal(gitIn(root,'rev-parse','HEAD'),before);
  assert.deepEqual(indexBytes(root),bytes);
  assert.equal(fs.readFileSync(path.join(root,'change.txt'),'utf8'),'newer');
  fs.unlinkSync(hook);
  const fresh=await ctx.preview(root);
  const first=await commit(root,fresh.snapshot,['change.txt']);
  await assert.rejects(commit(root,fresh.snapshot,['change.txt']),{status:409});
  assert.equal(gitIn(root,'rev-parse','HEAD'),first.hash);
});

test('agent with a valid RESULT for another tree cannot publish; pending approval is revoked when the selected bytes change', async t => {
  const temp = tmpDir('commit-agent-candidate-');
  const root = makeRepo(path.join(temp, 'source'));
  const ready = path.join(temp, 'ready');
  const gate = path.join(temp, 'go');
  const peer = path.join(temp, 'peer.mjs');
  fs.writeFileSync(peer, `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { setTimeout as sleep } from 'node:timers/promises';
    const run = (...args) => execFileSync('git', args, { windowsHide: true, encoding:'utf8' }).trim();
    fs.writeFileSync(process.env.READY, JSON.stringify({ cwd:process.cwd(), remote:run('remote'), indexed:run('diff','--cached','--name-only') }));
    while (!fs.existsSync(process.env.GATE)) await sleep(20);
    const action = fs.readFileSync(process.env.GATE,'utf8');
    if (action === 'wrong tree') { fs.writeFileSync('intruder','private copy only'); run('add','--','intruder'); }
    run('commit','-qm',action);
    const text='RESULT: '+run('rev-parse','HEAD');
    console.log(JSON.stringify({type:'message',role:'assistant',content:text,delta:true}));
    console.log(JSON.stringify({type:'result',status:'success',result:text,stats:{input_tokens:1,output_tokens:1}}));
  `);
  const h = await startTestServer({ agents:{ mock:{command:[process.execPath,peer], env:{READY:ready,GATE:gate,GIT_DIR:path.join(root,'.git'),GIT_WORK_TREE:root,GIT_INDEX_FILE:path.join(root,'.git','index')}} } });
  const socket = new WebSocket(h.srv.url.replace('http','ws') + '/ws?token=' + h.srv.token);
  t.after(async()=>{ socket.close(); await h.close(); rmrf(temp); });
  await new Promise(resolve=>socket.once('open',resolve));
  const jobs = [];
  socket.on('message', data=>{ const event=JSON.parse(data); if(event.t==='job' && event.done) jobs.push(event); });
  const before = gitIn(root,'rev-parse','HEAD');
  put(root,'foreign.txt','index'); gitIn(root,'add','foreign.txt'); put(root,'foreign.txt','ongoing');
  put(root,'selected','approved');
  const bytes=indexBytes(root);
  for (const [i,action] of ['wrong tree','changed while pending'].entries()) {
    const preview=(await h.api('POST','/api/git/commit-preview',{cwd:root})).body;
    const job='scope-candidate-job-'+i;
    const res=await h.api('POST','/api/git/commit',{cwd:root,snapshot:preview.snapshot,paths:['selected'],via:'agent',message:action},{'x-job-id':job});
    assert.equal(res.status,200,JSON.stringify(res.body));
    const seen=await waitFor(()=>fs.existsSync(ready) && JSON.parse(fs.readFileSync(ready,'utf8')));
    assert.notEqual(seen.cwd,root); assert.equal(seen.remote,''); assert.equal(seen.indexed,'selected');
    if(i===1) put(root,'selected','changed');
    fs.writeFileSync(gate,action);
    const done=await waitFor(()=>jobs.find(f=>f.id===job),{timeout:20000});
    assert.match(done.error,i ? /изменил/ : /снимка/);
    assert.equal(gitIn(root,'rev-parse','HEAD'),before); assert.deepEqual(indexBytes(root),bytes);
    assert.equal(fs.existsSync(path.join(root,'intruder')),false);
    assert.equal(fs.readFileSync(path.join(root,'foreign.txt'),'utf8'),'ongoing');
    fs.unlinkSync(gate); fs.unlinkSync(ready);
  }
});

test('unborn and detached HEADs publish only exact paths', async t => {
  const root=tmpDir('commit-unborn-');
  gitIn(root,'init','-q');
  const api=createCommitScope({store:{db:{sessions:[]},save(){}},sessions:{},config:{git:{excludeFromCommit:[]}}});
  t.after(()=>rmrf(root));
  for (const phase of ['initial','detached']) {
    if(phase==='detached') gitIn(root,'checkout','--detach','-q');
    put(root,'hello.txt',phase);
    const preview=await api.preview(root);
    const scope=await api.approve({cwd:root,snapshot:preview.snapshot,paths:['hello.txt']});
    await git.commit(scope.cwd,phase,scope.paths,[],{approved:scope.approved});
    assert.equal(gitIn(root,'show','HEAD:hello.txt'),phase);
    assert.equal(gitIn(root,'status','--porcelain'),'');
  }
});
test('two active agents reserve independent files through HTTP; explicit human selection preserves both in-flight changes', async t => {
  const temp=tmpDir('commit-live-claims-'), root=makeRepo(path.join(temp,'repo'));
  const h=await startTestServer({git:{excludeFromCommit:[]}});
  t.after(async()=>{ await h.close(); rmrf(temp); });
  const call=(method, route, body, headers)=>h.api(method,'/api/'+route,body,headers);
  const owners=[];
  for(const name of ['left.txt','right.txt']) {
    const {body:s}=await call('POST','sessions',{cwd:root,agent:'mock',kind:'chat',prompt:'#silent 60000'});
    owners.push(s.id);
    await waitFor(async()=>(await call('GET','state')).body.sessions.find(v=>v.id===s.id)?.pid);
    const claim=await call('POST','agent/worktree_claim',{paths:[name]},{'x-harness-session':s.id});
    assert.equal(claim.body.ok,true,JSON.stringify(claim.body));
    put(root,name,'still editing');
  }
  const edit=await call('PUT','fs/file',{cwd:root,path:'normal.log',content:'human'});
  assert.equal(edit.status,200);
  const preview=(await call('POST','git/commit-preview',{cwd:root})).body;
  assert.equal(preview.requiresSelection,true);
  assert.match(preview.files.find(f=>f.path==='left.txt').blocked,/зарезервирован/);
  assert.equal(preview.files.find(f=>f.path==='normal.log').source,'Сохранено в редакторе');
  const commit=body=>call('POST','git/commit',{cwd:root,message:'human selection',snapshot:preview.snapshot,...body});
  assert.equal((await commit({})).status,409);
  assert.equal((await commit({paths:['right.txt']})).status,409);
  assert.equal((await commit({paths:['normal.log']})).status,200);
  assert.equal(gitIn(root,'show','--format=','--name-only','HEAD'),'normal.log');
  assert.equal(gitIn(root,'ls-files','--others','--exclude-standard'),'left.txt\nright.txt');
  for(const id of owners) await call('POST','sessions/'+id+'/stop');
});

test('Git filters are part of the approval even when the working file bytes are identical', async t => {
  const {root,ctx,commit}=work(t);
  put(root,'.gitattributes','*.txt text\n');
  gitIn(root,'add','.gitattributes'); gitIn(root,'commit','-qm','initial policy');
  put(root,'new.txt','line\r\n');
  const preview=await ctx.preview(root);
  put(root,'.gitattributes','*.txt -text\n');
  const before=gitIn(root,'rev-parse','HEAD');
  await assert.rejects(commit(root,preview.snapshot,['new.txt']),{status:409});
  assert.equal(gitIn(root,'rev-parse','HEAD'),before);
  assert.equal(gitIn(root,'diff','--cached','--name-only'),'');
});
test('HTTP preview separates HEAD/index/working diffs and reports default exclusions, binary and new files', async t => {
  const temp = tmpDir('preview-http-');
  const root = makeRepo(path.join(temp, 'project'));
  const checkout = path.join(temp, 'linked');
  gitIn(root, 'worktree', 'add', '-q', '-b', 'topic', checkout);
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(temp); });
  put(checkout, 'README.md', 'line 1\nstaged value\nline 3\n');
  gitIn(checkout, 'add', '--', 'README.md');
  put(checkout, 'README.md', 'line 1\nstaged value\nline 3\npending value\n');
  put(checkout, 'new.txt', 'one\ntwo');
  put(checkout, 'binary', Buffer.from([0, 1, 2]));
  put(checkout, 'private.log', 'policy-blocked\n');
  const post = (route, body) => h.api('POST', '/api/git/commit-preview' + route, { cwd: checkout, ...body });
  const before = indexBytes(checkout);
  const count = gitIn(root, 'count-objects', '-v');
  const response = await post('', {});
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const { snapshot, repository, worktreeLabel, branch, files } = response.body;
  assert.deepEqual([repository, worktreeLabel, branch], ['project', 'linked', 'topic']);
  const rows = new Map(files.map(f => [f.path, f]));
  const partial = rows.get('README.md');
  assert.deepEqual([partial.x, partial.y, partial.group, partial.ownerIds], ['M', 'M', 'unknown', []]);
  assert.deepEqual([partial.indexStat, partial.worktreeStat], [{ added: 1, removed: 1 }, { added: 1, removed: 0 }]);
  assert.deepEqual([rows.get('new.txt').x, rows.get('new.txt').y, rows.get('new.txt').indexStat, rows.get('new.txt').worktreeStat],
    ['?', '?', { added: 0, removed: 0 }, { added: 2, removed: 0 }]);
  assert.equal(rows.get('binary').worktreeStat, null);
  const excluded = rows.get('private.log');
  assert.deepEqual([excluded.group, excluded.ownerIds, excluded.indexStat, excluded.worktreeStat], ['artifact', [], null, null]);
  const diff = (file, staged) => post('/diff', { snapshot, path: file, staged });
  const cached = await diff('README.md', true), working = await diff('README.md', false);
  assert.equal(cached.status, 200); assert.equal(working.status, 200);
  assert.match(cached.body.diff, /\+staged value/); assert.doesNotMatch(cached.body.diff, /pending value/);
  assert.match(working.body.diff, /\+pending value/); assert.doesNotMatch(working.body.diff, /\+staged value/);
  assert.match((await diff('new.txt', false)).body.diff, /\+one\n\+two/);
  assert.equal((await diff('new.txt', true)).body.diff, '');
  assert.equal((await diff('private.log', false)).status, 409);
  assert.equal((await diff('../project/README.md', true)).status, 409);
  assert.equal((await post('/diff', { cwd: root, snapshot, path: 'README.md', staged: true })).status, 409);
  assert.deepEqual(indexBytes(checkout), before);
  assert.equal(gitIn(root, 'count-objects', '-v'), count, 'preview and diff leave no objects in the real repo');
  put(checkout, 'README.md', 'changed after approval');
  assert.equal((await diff('README.md', false)).status, 409);
  gitIn(checkout, 'add', 'README.md');
  assert.equal((await diff('README.md', true)).status, 409);
});

test('one unknown needs a choice; explicit paths remain valid with and without a prior preview', async t => {
  const { root, other, ctx, commit } = work(t);
  for (const [cwd, useSnapshot] of [[root,true],[other,false]]) {
    put(cwd, 'example.log', 'permitted in this fixture\n');
    const p = await ctx.preview(cwd);
    assert.equal(p.requiresSelection, true);
    assert.equal(p.files[0].group, 'unknown');
    assert.equal(p.files[0].blocked, null);
    await assert.rejects(commit(cwd, p.snapshot), { status: 409 });
    if (!useSnapshot) put(cwd, 'unselected.txt', 'separate change');
    await commit(cwd, useSnapshot ? p.snapshot : undefined, ['example.log']);
    if (!useSnapshot) assert.equal(gitIn(cwd, 'ls-files', '--others', '--exclude-standard'), 'unselected.txt');
    assert.equal(gitIn(cwd, 'show', 'HEAD:example.log'), 'permitted in this fixture');
  }
});

test('a concurrent claim or content write invalidates a diff while Git is reading it', async t => {
  const { root, ctx, store } = work(t);
  const dir = tmpDir('preview-filter-');
  t.after(() => rmrf(dir));
  const filter = path.join(dir,'wait.cjs');
  fs.writeFileSync(filter, `
    const fs = require('node:fs'), path = require('node:path');
    (async () => {
      const bytes = fs.readFileSync(0);
      if (fs.existsSync(path.join(__dirname,'arm'))) {
        fs.writeFileSync(path.join(__dirname,'ready'),'ready');
        while (fs.existsSync(path.join(__dirname,'arm'))) await new Promise(r=>setTimeout(r,10));
      }
      process.stdout.write(bytes);
    })();
  `);
  gitIn(root, 'config', 'filter.wait.clean', '"' + process.execPath.replaceAll('\\','/') + '" "' + filter.replaceAll('\\','/') + '"');
  put(root, '.gitattributes', 'guard.txt filter=wait\n');
  gitIn(root, 'add', '.gitattributes'); gitIn(root, 'commit', '-qm', 'filter');
  put(root, 'guard.txt', 'reviewed\n');
  for (const race of ['claim', 'content']) {
    const p = await ctx.preview(root);
    fs.writeFileSync(path.join(dir,'arm'), '');
    const pending = ctx.diff({ cwd: root, snapshot: p.snapshot, path:'guard.txt', staged:false });
    try {
      await waitFor(() => fs.existsSync(path.join(dir,'ready')));
      if (race === 'claim') store.db.writeClaims.owner = { tree:root, paths:['guard.txt'] };
      else put(root, 'guard.txt', 'unapproved bytes\n');
    } finally { fs.rmSync(path.join(dir,'arm'), { force:true }); }
    await assert.rejects(pending, { status:409 });
    delete store.db.writeClaims.owner;
    fs.rmSync(path.join(dir,'ready'), { force:true });
  }
});

test('preview diffs omit excessive output and mask credential text and terminal control characters', async t => {
  const { root, ctx } = work(t);
  put(root, 'small.txt', 'Authorization: Bearer synthetic-only\n\u001b[31mred\u001b[0m\n');
  put(root, 'large.txt', 'a'.repeat(100000));
  const p = await ctx.preview(root);
  const diff = file => ctx.diff({cwd:root,snapshot:p.snapshot,path:file,staged:false});
  const small = (await diff('small.txt')).diff;
  assert.match(small, /скрыто/); assert.doesNotMatch(small, /synthetic-only|\u001b/);
  const large = (await diff('large.txt')).diff;
  assert.match(large, /64 КиБ/); assert.ok(Buffer.byteLength(large) <= 65536);
});
test('stat limits are independent for the two sides, and merge conflicts are identified without exposing a patch', async t => {
  const { root, ctx } = work(t);
  put(root, 'README.md', 'staged\n');
  gitIn(root, 'add', '--', 'README.md');
  put(root, 'README.md', 'z'.repeat(4 * 1024 * 1024 + 1));
  const large = await ctx.preview(root);
  const row = large.files.find(f => f.path === 'README.md');
  assert.deepEqual(row.indexStat, { added: 1, removed: 3 });
  assert.equal(row.worktreeStat, null);
  const request = { cwd: root, snapshot: large.snapshot, path: row.path };
  assert.match((await ctx.diff({ ...request, staged: true })).diff, /\+staged/);
  assert.match((await ctx.diff({ ...request, staged: false })).diff, /4 МиБ/);

  const branch = gitIn(root, 'branch', '--show-current');
  gitIn(root, 'commit', '-qm', 'staged');
  gitIn(root, 'switch', '-qc', 'conflicting');
  put(root, 'README.md', 'side\n'); gitIn(root, 'commit', '-qam', 'side');
  gitIn(root, 'switch', '-q', branch);
  put(root, 'README.md', 'main\n'); gitIn(root, 'commit', '-qam', 'main');
  assert.throws(() => gitIn(root, 'merge', 'conflicting'));
  const conflict = await ctx.preview(root);
  const entry = conflict.files.find(f => f.path === 'README.md');
  assert.deepEqual([entry.group, entry.x, entry.y, entry.indexStat, entry.worktreeStat], ['conflict', 'U', 'U', null, null]);
  await assert.rejects(ctx.diff({ cwd: root, snapshot: conflict.snapshot, path: entry.path, staged: true }), { status: 409 });
});
test('REST refuses omitted paths for a one-unknown receipt and leaves HEAD unchanged', async t => {
  const temp = tmpDir('preview-choice-');
  const cwd = makeRepo(path.join(temp, 'repo'));
  const h = await startTestServer({ git: { excludeFromCommit: [] } });
  t.after(async () => { await h.close(); rmrf(temp); });
  put(cwd, 'only.log', 'manually selected\n');
  const preview = (await h.api('POST', '/api/git/commit-preview', { cwd })).body;
  assert.equal(preview.requiresSelection, true);
  assert.deepEqual(preview.files.map(f => [f.path, f.group, f.blocked]), [['only.log', 'unknown', null]]);
  const before = gitIn(cwd, 'rev-parse', 'HEAD');
  const request = { cwd, snapshot: preview.snapshot, via: 'harness', message: 'selected' };
  const rejected = await h.api('POST', '/api/git/commit', request);
  assert.equal(rejected.status, 409);
  assert.equal(gitIn(cwd, 'rev-parse', 'HEAD'), before);
  const approved = await h.api('POST', '/api/git/commit', { ...request, paths: ['only.log'] });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(gitIn(cwd, 'show', 'HEAD:only.log'), 'manually selected');
});

test('panel status consumes both names of an unstaged rename; the reviewed commit preserves other staged paths', async t => {
  const dir = tmpDir('rename-preview-');
  const cwd = makeRepo(path.join(dir, 'переименование'));
  const h = await startTestServer({ integrations: { pr: { enabled: false } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const post = (route, body = {}) => h.api('POST', '/api/git/' + route, { cwd, ...body });
  const from = 'README.md', to = 'новое имя [я].md';
  fs.renameSync(path.join(cwd, from), path.join(cwd, to));
  gitIn(cwd, 'add', '-N', '--', to);
  const status = await h.api('GET', '/api/git/status?cwd=' + encodeURIComponent(cwd));
  assert.deepEqual(status.body.files.map(f => [f.path, f.x, f.y]), [[to, ' ', 'R']]);
  const { snapshot, files } = (await post('commit-preview')).body;
  assert.deepEqual(files.map(f => f.path).sort(), [from, to]);
  put(cwd, 'foreign', 'other staged');
  gitIn(cwd, 'add', 'foreign');
  put(cwd, 'foreign', 'other pending');
  const request = { snapshot, paths: [from, to], message: 'переименовать', staged: false };
  const lock = path.join(cwd, '.git', 'index.lock');
  const before = indexBytes(cwd);
  fs.writeFileSync(lock, 'busy');
  assert.equal((await post('commit', request)).status, 409);
  assert.deepEqual(indexBytes(cwd), before);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'busy');
  fs.unlinkSync(lock);
  const result = await post('commit', request);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(gitIn(cwd, 'diff-tree', '--no-commit-id', '-r', '-M', '--name-status', '-z', 'HEAD'), 'R100\0' + from + '\0' + to + '\0');
  assert.equal(gitIn(cwd, 'show', ':foreign'), 'other staged');
  assert.equal(fs.readFileSync(path.join(cwd, 'foreign'), 'utf8'), 'other pending');
  assert.equal((await post('commit', request)).status, 409);
});

test('panel can review the first partial commit in a SHA-256 repository before and after submission', async t => {
  const cwd = tmpDir('commit-sha256-');
  const h = await startTestServer({ integrations: { pr: { enabled: false } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  gitIn(cwd, 'init', '-q', '--object-format=sha256');
  const file = 'первая версия.txt';
  put(cwd, file, 'selected\n');
  put(cwd, 'other', 'staged\n');
  gitIn(cwd, 'add', '-A');
  put(cwd, file, 'pending\nline two\n');
  const bytes = indexBytes(cwd);
  const query = '?cwd=' + encodeURIComponent(cwd);
  const status = await h.api('GET', '/api/git/status' + query);
  const preview = await h.api('POST', '/api/git/commit-preview', { cwd });
  const result = await h.api('POST', '/api/git/commit', {
    cwd, snapshot: preview.body.snapshot, paths: [file], message: 'первый', staged: true,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.hash.length, 64);
  const diff = await h.api('GET', '/api/git/diff' + query + '&rev=' + result.body.hash);
  assert.deepEqual([status.status, diff.status], [200, 200], JSON.stringify([status.body, diff.body]));
  assert.deepEqual(status.body.totals, { added: 3, removed: 0 });
  assert.match(diff.body.diff, /\+selected/);
  assert.doesNotMatch(diff.body.diff, /pending|staged/);
  assert.deepEqual(indexBytes(cwd), bytes);
});
