import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { startTestServer, waitFor, tmpDir, rmrf } from './helpers.js';
import { startServer } from '../server/index.js';
import { installOpenSpecFixture, initializeOpenSpecFixtureProject } from './fixtures/synthetic-openspec.js';

async function lab(t, { projects = false, agent = {}, mock = {} } = {}) {
  const temp = tmpDir('autonomy-');
  const agentsDir = path.join(temp, 'agents');
  const root = path.join(temp, 'projects');
  const cwd = path.join(root, 'plain');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, 'audit.md'), '---\napprovalMode: plan\nmodel: review\ntools:\n  - read_file\n---\nRead only.');
  fs.writeFileSync(path.join(agentsDir, 'helper.md'), '---\nname: helper\n---\nHelper.');
  fs.writeFileSync(path.join(agentsDir, 'confirm.md'), '---\napprovalMode: default\n---\nHelper.');
  const log = path.join(temp, 'invocations.jsonl');
  const common = { launcher: 'mock', userHooks: false, modelsDiscovery: null, agentsDir, approvalMode: 'auto',
    approvalModes: ['auto','auto-edit','default','plan'], env: { MOCK_AGENT_ARGV_FILE: log } };
  const configOverrides = {
    defaultAgent: 'mock', history: { adopt: false }, mcpServersFrom: null, mcpSecretsFile: path.join(temp,'absent.json'),
    workspaces: projects ? { root, repos: [cwd] } : { root: null, repos: [] },
    chat: { steerAfterMs: 800 }, integrations: { tasks: { enabled: false } },
    agents: { gigacode: { enabled: false }, mock: { ...common, ...mock },
      localAcp: { ...common, transport: 'acp', command: [process.execPath, path.resolve('scripts/mock-acp-agent.js')] }, ...agent },
    agentMcpServers: { fixture: { command: process.execPath, args: ['--version'] } },
  };
  const h = await startTestServer(configOverrides);
  let srv = h.srv;
  const api = async (method, endpoint, data, id) => {
    const res = await fetch(srv.url + endpoint, { method, headers: { 'x-harness-token': srv.token, 'content-type':'application/json',
      ...(id && { 'x-harness-session': id }) }, body: JSON.stringify(data), signal: AbortSignal.timeout(20000) });
    return { status: res.status, body: await res.json() };
  };
  const sessions = async () => (await api('GET','/api/state')).body.sessions;
  const session = async id => (await sessions()).find(s => s.id === id);
  const messages = async id => (await api('GET','/api/sessions/'+id+'/messages')).body;
  const call = (id,name,args={}) => api('POST','/api/agent/'+name,args,id);
  const send = (id,text,clientMessageId,deliveryMode) => api('POST','/api/sessions/'+id+'/messages',{text,clientMessageId,deliveryMode});
  const open = async (fields={}) => {
    const r = await api('POST','/api/sessions',{ kind:'chat', agent:'mock', approvalMode:'auto', ...fields });
    assert.equal(r.status,200,r.body.error);
    return r.body;
  };
  const restart = async () => {
    await srv.close();
    srv = await startServer({ port:0, dataDir:h.dataDir, configFile:h.configFile, configOverrides });
  };
  t.after(async () => {
    if (srv !== h.srv) {
      for (const s of await sessions()) if (s.pid) await api('POST','/api/sessions/'+s.id+'/stop');
      await srv.close();
    }
    await h.close();
    rmrf(temp);
  });
  const argv = id => fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).find(x => x.env.HARNESS_SESSION_ID === id).argv;
  return { api, call, open, session, sessions, messages, send, temp, root, cwd, restart, argv, dataDir:h.dataDir };
}

test('general chat without Git runs two profiled helpers and receives both reports', async t => {
  const h = await lab(t);
  const s = await h.open({ model:'Qwen-Demo-4', prompt:'#run helper проверь данные #done DATA_OK\n#run audit прочитай данные #done REVIEW_OK' });
  assert.equal(path.dirname(s.cwd),path.join(h.dataDir,'chats'));
  await waitFor(async () => (await h.messages(s.id)).some(m => m.kind==='assistant' && m.text.includes('worker_run result: REVIEW_OK')), {what:'review returned'});
  const helpers = (await h.sessions()).filter(x => x.parentId===s.id && !x.virtual);
  assert.equal(helpers.length,2);
  const byResult = name => helpers.find(x => x.report?.summary===name && x.report.status==='done');
  const a = byResult('DATA_OK'), b = byResult('REVIEW_OK');
  assert.equal(a.approvalMode,'auto');
  assert.equal(!!a.readOnly,false);
  assert.equal(b.readOnly,true);
  assert.equal(b.approvalMode,'default');
  assert.equal(b.model,'GLM-5.3-Flash-262k');
  for (const [id,flag,value] of [[s.id,'--model','Qwen-Demo-4'],[a.id,'--approval-mode','auto'],[b.id,'--approval-mode','default']]) {
    const argv = h.argv(id);
    assert.ok(argv.includes(flag));
    assert.equal(argv[argv.indexOf(flag)+1],value);
  }
  assert.ok((await h.messages(s.id)).some(m=>m.kind==='assistant' && m.text.includes('worker_run result: DATA_OK')));
  assert.equal(fs.existsSync(path.join(s.cwd,'.git')),false);
});

test('auto ACP worker inherits write access and completes the permission round trip', async t => {
  const h = await lab(t);
  const s = await h.open();
  const r = await h.call(s.id,'worker_start',{agent:'localAcp',worktree:'current',spec:'#perm'});
  assert.equal(r.status,200,r.body.error);
  const w = await waitFor(async () => {
    const x = await h.session(r.body.id);
    return x.turnCount && x.status!=='running' && x;
  });
  assert.equal(w.approvalMode,'auto');
  assert.equal(fs.readFileSync(path.join(w.cwd,'out.txt'),'utf8'),'ok\n');
  assert.ok((await h.messages(w.id)).some(m=>m.tool?.id==='t1' && m.tool.status==='ok'));
});

test('steer and queue across restart preserve one file effect and exact delivery', async t => {
  const h = await lab(t);
  const {id,cwd} = await h.open();
  const sent = await h.send(id,'#effecttool','initial-qa');
  assert.equal(sent.status,200,sent.body.error);
  await waitFor(async () => (await h.messages(id)).some(m=>m.tool?.id==='effect_1' && m.tool.status==='running'));
  await h.send(id,'Позже','later-qa','queue');
  const text = 'Сначала  проверь\nданные';
  const steer = () => h.send(id,text,'correct-qa','steer');
  const first = (await steer()).body.receipt;
  assert.equal(first.state,'queued');
  assert.equal((await steer()).body.receipt.id,first.id);
  assert.equal((await h.session(id)).queue[0].clientMessageId,'correct-qa');
  await h.restart();
  for (const key of ['initial-qa','correct-qa','later-qa']) {
    await waitFor(async () => (await h.api('GET','/api/sessions/'+id+'/delivery/'+key)).body.receipt?.state==='completed',{what:key,timeout:25000});
  }
  assert.equal(fs.readFileSync(path.join(cwd,'effect-tool.log'),'utf8'),'once\n');
  const msgs = await h.messages(id);
  assert.deepEqual(msgs.filter(m=>m.clientMessageId==='correct-qa').map(m=>m.text),[text]);
  assert.equal(msgs.find(m=>m.tool?.id==='effect_1').tool.status,'ok');
  assert.equal((await h.session(id)).queue.length,0);
});

test('explicit default request under auto uses ACP confirmation', async t => {
  const h = await lab(t);
  const s = await h.open({agent:'localAcp'});
  const r = await h.call(s.id,'worker_run',{profile:'confirm',approvalMode:'default',spec:'#perm',background:true});
  assert.equal(r.status,200,r.body.error);
  const id = r.body.sessionId;
  const w = await waitFor(async () => {
    const x = await h.session(id);
    return (x.waitingFor==='permission' || x.turnCount && x.status==='idle') && x;
  },{what:'ACP outcome',timeout:6000});
  const prompt = (await h.messages(id)).some(m=>m.kind==='permission' && !m.permission.resolved);
  t.diagnostic(JSON.stringify({parent:s.approvalMode,child:w.approvalMode,waiting:w.waitingFor,prompt}));
  assert.equal(w.approvalMode,'default');
  assert.equal(prompt,true);
  assert.equal(fs.existsSync(path.join(w.cwd,'out.txt')),false);
});

test('direct, adaptive and forced plan routing in the projects folder', async t => {
  const h = await lab(t,{projects:true});
  const start = prompt => h.open({cwd:h.root,prompt});
  const q = await start('Как работает кеш?');
  assert.equal(q.workRoute?.strategy,'direct');
  const owner = await start('Evaluate the service workload');
  assert.equal(owner.workRoute.assessmentPending,true);
  const assess = finding=>h.call(owner.id,'assess_work',{finding});
  assert.equal((await assess('independent_parts')).body.executionMode,'team');
  assert.equal((await assess('answer')).status,409);
  assert.equal((await h.api('PUT','/api/settings',{orchestration:{strategy:'plan'}})).status,200);
  const p = await start('Prepare the rollout');
  assert.equal(p.workRoute.executionMode,'plan');
  assert.equal((await h.call(p.id,'worker_start',{spec:'edit'})).status,403);
});

test('ACP domain outcomes veto false completion and warning requires review', async t => {
  const h = await lab(t);
  const s = await h.open();
  for (const [mode,code] of [['negative',409],['missing',409],['positive',200],['warning',409]]) {
    const r = await h.call(s.id,'worker_start',{agent:'localAcp',worktree:'current',spec:'#mcp-'+mode,
      requiredMcp:[{server:'fixture',tool:'validate',expect:{path:['valid'],op:'equals',value:true}}]});
    assert.equal(r.status,200,r.body.error);
    const id = r.body.id;
    const receipt = await waitFor(async ()=>(await h.messages(id)).find(m=>m.tool?.mcpReceipt)?.tool.mcpReceipt);
    const report = warningReview => h.call(id,'worker_done',{status:'done',summary:'QA '+mode,warningReview});
    const result = await report();
    t.diagnostic(JSON.stringify({mode,state:receipt.state,assertion:Object.values(receipt.assertions??{}),warnings:!!receipt.warnings,http:result.status}));
    assert.equal(result.status,code,result.body.error);
    if (mode==='warning') {
      assert.match(result.body.error,/warningReview/);
      assert.equal((await report('   ')).status,409);
      assert.equal((await report('Устаревший API не участвует в текущем сценарии.')).status,200);
      assert.match((await h.session(id)).report.summary,/Устаревший API/);
    } else if (code===409) {
      assert.equal((await report('Не влияет')).status,409);
      await h.call(id,'worker_done',{status:'failed',summary:'No evidence'});
    }
  }
});
for (const mode of ['missing','procedure','strict-ok','strict-fail']) test('SDD in plain folder: '+mode, async t => {
  const temp = tmpDir('local-opsx-');
  const key = Object.keys(process.env).find(k=>k.toUpperCase()==='PATH');
  const saved = process.env[key];
  t.after(()=>{ process.env[key]=saved; rmrf(temp); });
  const strict = mode.startsWith('strict');
  const cli = strict && installOpenSpecFixture(path.join(temp,'cli'),{validate:mode==='strict-ok'});
  const { locate } = await import('../server/runner.js');
  process.env[key]=[cli?.bin,path.dirname(locate('git')),path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);
  const skillsDir = path.join(temp,'skills');
  const procedure = 'Read local facts. Write requirements and evidence separately.\n';
  if(mode==='procedure'){
    fs.mkdirSync(path.join(skillsDir,'openspec-propose'),{recursive:true});
    fs.writeFileSync(path.join(skillsDir,'openspec-propose','SKILL.md'),procedure);
  }
  const mock = { skillsDir };
  if (mode === 'strict-ok') {
    // Тест сам посылает sdd_read и sdd_report. Завершение хода раньше отчёта
    // блокирует ревью. Держим mock до остановки участника самим циклом SDD.
    const entry = path.join(temp, 'review.cjs');
    fs.writeFileSync(entry, `
      console.log(JSON.stringify({ type: 'init', session_id: process.env.HARNESS_SESSION_ID }));
      if (process.env.HARNESS_PARENT_SESSION_ID) {
        setTimeout(() => process.exit(1), 120000);
      } else {
        console.log(JSON.stringify({ type: 'result', status: 'success' }));
      }
    `);
    mock.command = [process.execPath, entry];
  }
  const h = await lab(t,{projects:true,mock});
  if(strict) initializeOpenSpecFixtureProject(h.cwd);
  const prompt = strict ? 'Сгенерируй SDD для change cache с обязательной валидацией OpenSpec, затем реализуй его.'
    : 'Подготовь SDD для change cache.';
  const s = await h.open({ cwd: h.cwd, prompt: mode === 'strict-ok' ? prompt : prompt + ' #hang 5000' });
  const outputs = ['requirements.md','evidence.md'];
  const options = mode==='procedure'?{outputs}:{};
  const call = (name,args)=>h.call(s.id,name,args);
  const scope = await call('sdd_scope',options);
  t.diagnostic(JSON.stringify({mode,http:scope.status,source:scope.body.source,error:scope.body.error}));
  if(mode==='missing'){
    assert.equal(scope.status,409);
    assert.equal(scope.body.alternative.kind,'markdown');
    assert.equal((await h.session(s.id)).nativeWorkflow.phase,'blocked');
    assert.equal((await call('write_sdd_document',{path:'docs/sdd.md',content:'# Forbidden'})).status,409);
    assert.equal((await h.send(s.id,scope.body.alternative.prompt,'use-markdown')).status,200);
    await waitFor(async ()=>(await h.session(s.id)).workflow?.documentFormat==='markdown');
    assert.equal((await call('sdd_scope')).status,200);
    assert.equal((await call('write_sdd_document',{path:'docs/sdd.md',content:'# Fallback'})).status,200);
    assert.equal((await call('sdd_finish')).body.phase,'done');
    assert.equal(fs.readFileSync(path.join(h.cwd,'docs','sdd.md'),'utf8'),'# Fallback');
    return;
  }
  assert.equal(scope.status,200,scope.body.error);
  if(!strict){
    assert.equal(scope.body.source,'opsx-procedure');
    await waitFor(async ()=>(await h.messages(s.id)).some(m=>m.command?.text===procedure && m.runInfo));
  }
  const files = strict ? {'proposal.md':'# Proposal\n## Capabilities\n- cache: TTL','specs/cache/spec.md':'# Cache\n## ADDED Requirements\n### Requirement: TTL\nThe cache SHALL expire.','design.md':'# Design\nUse TTL.','tasks.md':'# Tasks\n- [ ] 1. Check TTL.'} : Object.fromEntries(outputs.map(f=>[f,'# '+f]));
  for(const [file,content] of Object.entries(files)){
    const r = await call('write_sdd_document',{path:'openspec/changes/cache/'+file,content});
    assert.equal(r.status,200,r.body.error);
  }
  const done = await call('sdd_finish',options);
  if(strict){
    const calls = fs.readFileSync(cli.calls,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.filter(a=>a[0]==='validate'),[['validate','cache','--type','change','--strict','--json']]);
  }
  if(mode==='strict-fail'){
    assert.equal(done.status,409);
    assert.equal((await h.session(s.id)).nativeWorkflow.phase,'blocked');
    assert.ok(!(await h.sessions()).some(x=>x.parentId===s.id || x.sddImplementationOwner===s.id));
    return;
  }
  assert.equal(done.status,200,done.body.error);
  const reviewer = await waitFor(async ()=>(await h.sessions()).find(x=>x.parentId===s.id &&
    x.sddParticipant?.stage==='review' && x.sddParticipant.attempt===done.body.attempt &&
    (!strict || x.externalSessionId === x.id)), {what:'SDD reviewer initialized'});
  const attempt = reviewer.sddParticipant.attempt;
  const approve = ()=>h.call(reviewer.id,'sdd_report',{attempt,summary:'Все артефакты сверены',verdict:'APPROVED',findings:[]});
  const premature = await approve();
  assert.equal(premature.status,409);
  assert.match(premature.body.error,/прочитанные артефакты/);
  for(const [file,content] of Object.entries(files)){
    const read = await h.call(reviewer.id,'sdd_read',{attempt,path:file});
    assert.equal(read.status,200,read.body.error);
    assert.equal(read.body.content,content);
  }
  const accepted = await approve();
  t.diagnostic(JSON.stringify({mode,review:accepted.status,error:accepted.body.error,phase:(await h.session(s.id)).nativeWorkflow?.phase}));
  assert.equal(accepted.status,strict?409:200,accepted.body.error);
  if(strict) {
    assert.match(accepted.body.error,/снимке Git/);
    const workflow = (await h.session(s.id)).nativeWorkflow;
    assert.equal(workflow.documentationValidated,true);
    assert.equal(workflow.phase,'blocked');
    assert.equal(workflow.reason,accepted.body.error);
  }
  assert.equal((await h.sessions()).filter(x=>x.sddImplementationOwner===s.id).length,0);
});
test('coordinator without Git creates a task and consumes a worker report', async t=>{
  const h = await lab(t);
  const c = await h.open({role:'coordinator',prompt:'#spawn check #done CHECK_OK'});
  await waitFor(async ()=> (await h.messages(c.id)).some(m=>m.tool?.name?.includes('worker_start') && m.tool.status!=='running'),{what:'worker_start result',timeout:6500});
  const child = (await h.sessions()).find(x=>x.parentId===c.id);
  if(!child) t.diagnostic(JSON.stringify((await h.messages(c.id)).map(m=>[m.kind,m.tool?.status,m.tool?.output?.slice?.(0,160),m.kind==='error'?m.text:undefined])));
  assert.ok(child?.taskId);
  await waitFor(async ()=> (await h.messages(c.id)).some(m=>m.kind==='assistant' && m.turn===2),{what:'owner followup',timeout:8500});
  const state = (await h.api('GET','/api/state')).body;
  const task = state.tasks.find(x=>x.id===child.taskId);
  assert.equal(task.agentState,'done');
  assert.equal((await h.session(child.id)).status,'done');
  const reports = (await h.messages(c.id)).filter(m=>m.from===child.id && m.agentMessage?.kind==='report');
  assert.equal(reports.length,1);
  assert.match(reports[0].text,/CHECK_OK/);
});

test('stderr warning, empty success, crash and recovery have distinct outcomes',async t=>{
  const h = await lab(t);
  for(const [prompt,expected,pattern] of [['#crash','error',/simulated crash/],['#nooutput','error',/identities do not match/],['#warn','idle',/java-lsp/]]){
    const s = await h.open({prompt});
    const m = await waitFor(async ()=>(await h.messages(s.id)).find(m=>m.kind===(expected==='error'?'error':'system') && pattern.test(m.text)),{what:prompt,timeout:5000});
    assert.ok(m);
    assert.equal((await h.session(s.id)).status,expected);
    if(expected==='error'){
      assert.equal((await h.send(s.id,'#say recovered','retry-input')).status,200);
      await waitFor(async ()=>(await h.session(s.id)).status==='idle');
      assert.ok((await h.messages(s.id)).some(m=>m.kind==='assistant' && m.text.includes('recovered')));
    }
  }
});
test('structured MCP flags block worker_done with HTTP 409 despite valid=true', async t=>{
  const cases = [
    {valid:true,hasWarnings:true},
    {valid:true,issues:[{level:'ERROR',message:'required check failed'}]},
    {valid:true,issues:[{severity:'ERROR',message:'required check failed'}]},
    {valid:true,warnings:['review required']},
    {valid:true,status:'warning '},
  ];
  const dir = tmpDir('qa-validation-');
  t.after(()=>rmrf(dir));
  const entry = path.join(dir,'fixture.cjs');
  fs.writeFileSync(entry,[
    'const output = JSON.stringify('+JSON.stringify(cases)+'[Number(process.argv.join(" ").match(/case-([0-9])/)[1])]);',
    'const emit = x=>console.log(JSON.stringify(x));',
    'emit({type:"init",session_id:process.env.HARNESS_SESSION_ID});',
    'emit({type:"tool_use",tool_name:"mcp__fixture__validate",tool_id:"check",parameters:{}});',
    'emit({type:"tool_result",tool_id:"check",status:"success",output});',
    'emit({type:"result",status:"success"});',
  ].join('\n'));
  const config = await lab(t,{agent:{proof:{launcher:'mock',command:[process.execPath,entry],userHooks:false,approvalMode:'auto'}}});
  const owner = await config.open();
  for(const [index,payload] of cases.entries()){
    const r = await config.call(owner.id,'worker_start',{agent:'proof',worktree:'current',spec:'case-'+index,
      requiredMcp:[{server:'fixture',tool:'validate',expect:{path:['valid'],op:'equals',value:true}}]});
    assert.equal(r.status,200,r.body.error);
    const id=r.body.id;
    const receipt = await waitFor(async () => (await config.messages(id))
      .find(m => m.tool?.mcpReceipt?.call === 'mcp__fixture__validate')?.tool.mcpReceipt,
      { what: 'fixture.validate receipt for ' + JSON.stringify(payload) });
    const result=await config.call(id,'worker_done',{status:'done',summary:'QA outcome'});
    const child=await config.session(id);
    const details = JSON.stringify(payload);
    assert.equal(result.status, 409, details);
    assert.notEqual(child.report?.status, 'done', details);
    assert.notEqual(child.status, 'done', details);
    if (payload.issues) {
      assert.equal(receipt.state, 'failed', details);
      assert.match(result.body.error, /failed/, details);
    } else {
      assert.equal(receipt.warnings, true, details);
      assert.match(result.body.error, /warningReview/, details);
    }
    await config.call(id,'worker_done',{status:'failed',summary:'Needs review'});
  }
});
