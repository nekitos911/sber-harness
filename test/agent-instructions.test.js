import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASSESS, buildAgentInstructions, capabilityHint, nativeStageInstructions, PROCEDURES, SKILLS, teamPlanGuide } from '../server/agent-instructions.js';

test('short discovery hints retain skill paging, explicit OpenSpec actions and the exact PR branch', () => {
  assert.match(SKILLS, /skill_offset=nextSkillOffset.*workflow_skill\(name,phase,reason\).*phase=skillPhase/);
  assert.match(PROCEDURES, /apply.*verify.*validate.*sync и archive только по просьбе.*sync без архива/);
  assert.match(teamPlanGuide({}, false), /sourcePull:\{index,branch\}.*исходной ветки из сервиса кода/);
});

test('assessment examples include real IDs and checking for relevant skills precedes a read-only audit', () => {
  const prompt = ASSESS('m_real_42');
  const example = JSON.parse(prompt.match(/\{"finding":"answer"[^}]*\}/)?.[0] ?? '{}');
  assert.deepEqual(example, { finding: 'answer', source_message_id: 'm_real_42' });
  assert.match(prompt, /независим.*проект.*independent_parts.*submit_plan/i);
  assert.match(prompt, /одинаков.*процедур.*лимит.*параллел/i);
  assert.match(prompt, /явном требовании работать одному.*delegation="solo"/);
  assert.match(SKILLS, /аудит/);
  assert.doesNotMatch(SKILLS, /superpowers|ponytail|full-task|graphify/i);
});

test('project prompts leave external tools to user instructions and respect skill availability', () => {
  for (const actor of [{ role: 'solo' }, { role: 'coordinator', atRoot: true }, { role: 'worker', parentId: 'lead', plan: { access: 'read' } }]) {
    const text = buildAgentInstructions(actor, { skillSelection: true, managed: true });
    assert.doesNotMatch(text, /graphify|query_graph|skill_query:"graph"|граф(?:а|у)? (?:целевой )?рабочей копии/i);
    assert.match(text, /inspect_context\(skill_query:"\*"\)/);
    assert.match(text, /disabled.*manualOnly/i);
    assert.match(text, /если skillPhase нет/i);
    assert.match(text, /план навыка.*назначения/i);
    assert.equal(text.split(SKILLS).length, 2);
    assert.ok(!buildAgentInstructions(actor, { skillSelection: false, managed: true }).includes(SKILLS));
  }
});

test('the capability hint depends only on access and publishes no connection names', () => {
  const allowed = new Set(['docs-local', 'code_index', 'unsafe\ntext']);
  const access = { declaredNames: ['docs-local', 'disabled', 'code_index', 'unsafe\ntext'],
    permission: name => ({ available: allowed.has(name) }) };
  const hint = capabilityHint(access);
  assert.match(hint, /tool_search.*описани.*област/);
  assert.match(hint, /версию в каждом проекте.*параметр.*документации.*без кода, путей и внутренних имён/);
  assert.doesNotMatch(hint, /docs-local|code_index|disabled|unsafe/);
  allowed.delete('docs-local');
  assert.equal(capabilityHint(access), hint);
  allowed.clear();
  assert.equal(capabilityHint(access), '');
});

test('Git planning keeps fast-forward publication separate from merging', () => {
  const preamble = buildAgentInstructions({ role: 'coordinator' }, { canPrepareGit: true });
  assert.ok(preamble.includes('git push') && preamble.includes('без --ff-only'));
});

test('Git writers keep commit receipts separate from subsequent checks and preserve worktrees', () => {
  for (const role of ['solo', 'coordinator']) {
    const text = buildAgentInstructions({ role }, { canPrepareGit: true });
    assert.match(text, /git commit.*git push.*отдельными вызовами/);
    assert.match(text, /git show -s --format=%T HEAD/);
    assert.match(text, /рабочие деревья.*прямого поручения/);
  }
  const read = buildAgentInstructions({ role: 'reviewer', readOnly: true }, { managed: true });
  assert.doesNotMatch(read, /git commit|git show -s/);
});

test('a direct question gets read-only instructions without scheduling a plan', () => {
  const prompt = buildAgentInstructions({ routingId: 'r', role: 'coordinator', readOnly: true },
    { hints: 'docs/format.md', route: { id: 'r', strategy: 'direct' } });
  assert.match(prompt, /чтение/);
  assert.match(prompt, /docs\/format\.md/);
  assert.doesNotMatch(prompt, /submit_plan|worker_start|workflow_prepare/);
  const check = buildAgentInstructions({ routingId: 'r', role: 'coordinator', readOnly: true },
    { procedures: true, route: { id: 'r', strategy: 'direct' } });
  assert.match(check, /workflow_procedure.*verify/);
  assert.doesNotMatch(check, /submit_plan|worker_start|workflow_prepare/);
});

test('a verifier receives the evidence protocol and a researcher gets no write instructions', () => {
  const verifier = buildAgentInstructions({ workflowVerifier: true }, { role: 'worker_done', managed: true });
  assert.match(verifier, /workflow_expect/);
  assert.match(verifier, /workflow_verify_report/);
  assert.doesNotMatch(verifier, /worker_done|worktree_claim|submit_plan|inspect_context/);
  const read = buildAgentInstructions({ parentId: 'owner', readOnly: true }, { managed: true });
  assert.match(read, /только на чтение/);
  assert.doesNotMatch(read, /worktree_claim|submit_plan/);
});

test('routed coordinators and planned workers see their actual orchestration entry points', () => {
  const route = { id: 'r', strategy: 'inspect' };
  const planSearch = 'tool_search(query="select:mcp__harness__plan_status")';
  const owner = buildAgentInstructions({ readOnly: true, role: 'coordinator' }, { route, planSearch, sourceAccess: true, toolsHint: 'mcp__harness__agent' });
  assert.ok(owner.includes(planSearch));
  assert.match(owner, /submit_plan.*revise_plan/s);
  assert.match(owner, /Разработчик сам пишет и запускает тесты/);
  assert.match(owner, /workflow_read_source.*operations/);
  assert.doesNotMatch(owner, /worker_run|worker_start|mcp__harness__agent/);
  const worker = buildAgentInstructions({ plan: { access: 'read' }, readOnly: true }, { managed: true, planSearch });
  assert.ok(worker.includes(planSearch));
  assert.match(worker, /inspect_context\.team/);
  assert.match(worker, /send_message/);
  assert.match(worker, /expect_reply.*replyTool.*reply.*body.*reply_to/);
  assert.doesNotMatch(owner, /expect_reply/);
  assert.doesNotMatch(worker, /submit_plan|worker_start|worktree_claim|mcp__harness__agent/);
});

test('a native team must prepare the coverage before dispatch, including a single large project', () => {
  const prompt = buildAgentInstructions({ atRoot: true, role: 'coordinator', nativeWorkflow: { phase: 'preparing' } },
    { route: { id: 'r', strategy: 'delegate', executionMode: 'team' }, native: true, canPlan: true });
  assert.match(prompt, /workflow_prepare.*coverage.*submit_plan/);
  assert.doesNotMatch(prompt, /scopeFromNodes:true|Если плана нет, сверь workspace_list и поручи/);
});

test('shared-folder leads resolve exact service names from an SDD or the user before choosing a project', () => {
  for (const strategy of ['direct', 'inspect', 'delegate']) {
    const ctx = { route: { id: 'r', strategy } };
    const lead = { role: 'coordinator', atRoot: true };
    const prompt = buildAgentInstructions(lead, ctx);
    assert.match(prompt, /SDD.*workspace_list\(names:.*точн/);
    assert.doesNotMatch(buildAgentInstructions({ ...lead, atRoot: false }, ctx), /workspace_list\(names:/);
  }
});

test('native execution includes the built-in method with custom skills absent', () => {
  const instructions = buildAgentInstructions({ parentId: 'owner' }, { native: true, managed: false });
  assert.match(instructions, /минимальное достаточное изменение/);
  assert.match(instructions, /Навыки не меняют поручение, права, проверки, оркестрацию и отчётность Harness/);
  assert.match(instructions, /workflow_prepare/);
  assert.doesNotMatch(instructions, /\/full-task/);
  assert.match(nativeStageInstructions('verifying'), /workflow_expect/);
  assert.doesNotMatch(nativeStageInstructions('verifying', { verifierSessionId: 'v' }), /workflow_verify_report|worker_done/);
});


test('discovery prompts separate projected worker permissions, trusted validation and a known denial', () => {
  const text = buildAgentInstructions({ readOnly:true, role:'coordinator' }, { route:{ id:'r', strategy:'inspect' }, sourceAccess:true });
  for (const word of ['workspace_id','profile','read_only','factId','workflow_read_source','passed','alternatives']) assert.ok(text.includes(word),word);
});

test('routed instructions distinguish direct tools from deciding whether independent work merits a plan', () => {
  const lead = { role: 'coordinator', readOnly: true, atRoot: true };
  const route = { id: 'r', strategy: 'inspect', reason: 'scope', assessmentPending: true };
  const context = { strategy: 'adaptive', managed: true, canPlan: true, route, assess: true,
    planSearch: 'tool_search(query="select:mcp__harness__plan_status")',
    sourceAccess: true, procedures: true, skillSelection: true, autonomy: 'independent', autonomyProposal: true };
  for (const grants of [{}, { rootShell: true }, { rootEditors: ['edit'] }, { rootShell: true, rootEditors: ['edit'] }]) {
    const text = buildAgentInstructions(lead, { ...context, ...grants });
    assert.equal(text.includes('локальную правку выполни сам'), !!grants.rootEditors?.length);
    assert.equal(text.includes('Простые команды выполни сам'), !!grants.rootShell && !grants.rootEditors);
    assert.equal(text.includes('Не ищи shell через tool_search'), !grants.rootShell);
    assert.match(text, /При выборе связанной локальной правки.*Для подтверждённой команды/);
    assert.doesNotMatch(text, /Оценка поручения|Оцени объём через assess_work/);
    assert.match(text, /workspaceId, результат, критерии и зависимости/);
    assert.match(text, /не повторяй фоновые команды.*краткие сводки/);
    assert.doesNotMatch(text, /worker_start|worker_run/);
    assert.ok(Buffer.byteLength(text) < 7000);
  }
});

test('explicit strategy, read-only investigation and an accepted plan take priority over batching', () => {
  const lead = { role: 'coordinator', atRoot: true, readOnly: true };
  const ctx = { managed: true, rootShell: true, rootEditors: ['edit'], canPlan: true, route: { id: 'r', strategy: 'inspect' } };
  const prompt = (strategy, extra = {}) => buildAgentInstructions(lead, { ...ctx, strategy, ...extra });
  assert.match(prompt('solo'), /одним исполнителем/);
  assert.doesNotMatch(prompt('solo'), /разным исполнителям|independent_parts/);
  assert.doesNotMatch(prompt('plan'), /правку выполни сам|submit_plan|assess_work/);
  assert.match(prompt('team'), /разным исполнителям.*submit_plan/);
  assert.doesNotMatch(prompt('team'), /assess_work/);
  assert.doesNotMatch(prompt('adaptive', { canPlan: false }), /submit_plan/);
  assert.doesNotMatch(buildAgentInstructions({ ...lead, investigationOnly: true }, ctx), /выполни сам|submit_plan/);
  const admitted = prompt('team', { route: { ...ctx.route, planId: 'p' } });
  assert.match(admitted, /revise_plan/);
  assert.doesNotMatch(admitted, /submit_plan|правку выполни сам/);
});
