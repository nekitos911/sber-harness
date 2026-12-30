import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { selectedSkillPrompt } from '../server/launchers.js';
import { startupSkillPage, startupSkillPrompt } from '../server/sdd-workflows.js';
import { nativeScratchRoot, workspaceAreas, workspaceAttempt } from '../server/workspace-operations.js';

test('only approved user-level startup methods enter the bounded initial prompt', t => {
  const home = tmpDir();
  t.after(() => rmrf(home));
  const settings = { launcher: 'gigacode', startupSkills: ['personal', 'restricted', 'big', 'manual', 'off'], disabledSkills: ['off'] };
  for (const [name, header, body] of [
    ['personal', '', 'personal defaults'], ['restricted', 'role: reviewer\n', 'private'],
    ['big', '', 'x'.repeat(5000)], ['manual', 'disable-model-invocation: true\n', 'only on request'], ['off', '', 'disabled'],
  ]) {
    const dir = path.join(home, '.gigacode', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\n' + header + '---\n' + body);
  }
  const prompt = startupSkillPrompt(settings, home);
  assert.ok(prompt.includes('personal defaults') && prompt.endsWith('x'.repeat(5000)));
  assert.doesNotMatch(prompt, /private|only on request|disabled/);
  assert.equal(startupSkillPrompt({}, home), '');
  const large = path.join(home, '.gigacode', 'skills', 'big', 'SKILL.md');
  const content = '---\nname: big\n---\n' + 'Открытый текст 🔍'.repeat(4400) + '\nКонец';
  fs.writeFileSync(large, content);
  assert.match(startupSkillPrompt(settings, home), /workflow_skill\(.+"nextOffset"|workflow_skill\(.+"offset"/);
  let page = startupSkillPage(settings, { name: 'big' }, home);
  let collected = page.text;
  while (page.nextOffset != null) {
    page = startupSkillPage(settings, { name: 'big', offset: page.nextOffset, digest: page.digest }, home);
    collected += page.text;
  }
  assert.equal(collected, content);
  fs.appendFileSync(large, ' changed');
  assert.equal(startupSkillPage(settings, { name: 'big', digest: page.digest, offset: 10 }, home), null);
});

test('each configured startup method gets a truthful trace without copying its body to diagnostics', t => {
  const home = tmpDir();
  t.after(() => rmrf(home));
  const options = { launcher: 'gigacode', startupSkills: ['regular', 'manual', 'disabled', 'absent', 'big', 'extra', 'regular'] };
  for (const [name, header, text] of [
    ['regular', '', 'personal note'], ['manual', 'disable-model-invocation: true\n', 'manual instructions'],
    ['disabled', 'enabled: false\n', 'disabled instructions'], ['big', '', 'content '.repeat(5700)],
    ['extra', '', 'later method'],
  ]) {
    const dir = path.join(home, '.gigacode', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\n' + header + '---\n' + text);
  }
  const events = [];
  const prompt = startupSkillPrompt(options, home, events);
  assert.match(prompt, /personal note/);
  assert.doesNotMatch(prompt, /manual instructions|disabled instructions/);
  assert.match(prompt, /later method/);
  assert.deepEqual(events, [
    { name: 'regular', source: 'profile', state: 'inline' },
    { name: 'manual', source: 'profile', state: 'manual' },
    { name: 'disabled', source: 'profile', state: 'disabled' },
    { name: 'absent', source: 'profile', state: 'unavailable' },
    { name: 'big', source: 'profile', state: 'partial' },
    { name: 'extra', source: 'profile', state: 'inline' },
  ]);
  assert.equal(prompt, startupSkillPrompt(options, home));
  assert.doesNotMatch(JSON.stringify(events), /personal note|\.gigacode|content /);
});

test('explicit skill traces distinguish embedded text, native instructions and long references', () => {
  const make = (name, text, native = false) => ({ name, native,
    material: { text, file: 'private/' + name, invocation: { args: { name } } } });
  const selected = [make('one', 'tiny'), make('two', 'native', true), make('three', 'long'.repeat(14000)), { name: 'proc', procedure: true }];
  const events = [];
  const prompt = selectedSkillPrompt(selected, { providerTools: { skill: true } }, events);
  assert.deepEqual(events.map(x => [x.name, x.source, x.state]), [
    ['one', 'selection', 'inline'], ['two', 'selection', 'native'], ['three', 'selection', 'reference'], ['proc', 'selection', 'procedure'],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private|tiny/);
  assert.match(prompt, /tiny/);
});

test('temporary helpers do not extend to an adjacent attempt, runtime, registry entry or another session', t => {
  const data = tmpDir();
  t.after(() => rmrf(data));
  const actor = { id: 'alice' }, other = { id: 'bob' };
  const own = workspaceAreas(data, actor);
  const helper = path.join(own.temp, 'file.txt');
  assert.equal(nativeScratchRoot(data, actor, helper), own.temp);
  for (const dir of [data, own.runtime, workspaceAreas(data, other).temp, path.dirname(own.temp)]) {
    assert.equal(nativeScratchRoot(data, actor, path.join(dir,'file.txt')), null);
  }
  actor.workspaceArtifacts = { [workspaceAttempt(actor) + '/temp/file.txt']: { kept: true } };
  assert.equal(nativeScratchRoot(data, actor, helper), null);
  actor.plan = { attemptId: 'other' };
  assert.equal(nativeScratchRoot(data, actor, helper), null);
});

test('поиск навыков для модели учитывает видимость, доступ и роль', async t => {
  const cwd = tmpDir();
  const skillsDir = path.join(cwd, 'skills');
  for (const [name, header] of [
    ['model', 'user-invocable: false\nrole: implementer\nstage: requirements\n'],
    ['manual', 'disable-model-invocation: true\n'],
    ['hidden-secret', 'user-invocable: false\ndisable-model-invocation: true\n'],
    ['file-off-secret', 'disabled: true\n'],
    ['profile-off-secret', 'name: blocked-alias\n'],
    ['path-secret', 'paths: ["src/**/*.tsx"]\n'],
    ['manual-path-secret', 'disable-model-invocation: true\npaths: ["src/**/*.tsx"]\n'],
    ['other-role-secret', 'role: coordinator\n'],
    ['other-stage-secret', 'stage: profile\n'],
  ]) {
    const dir = path.join(skillsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: scope-probe ' + name + '\n' + header + '---\nPRIVATE-BODY');
  }
  const h = await startTestServer({ agents: { fixture: { launcher: 'gigacode', isolatedHome: true,
    skillsDir, disabledSkills: ['blocked-alias'], modelsDiscovery: null, userHooks: false, approvalModes: ['default', 'plan'] } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const search = async (approvalMode, skill_query = 'scope-probe') => {
    const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, approvalMode });
    assert.equal(opened.status, 200, opened.body.error);
    const result = await h.api('POST', '/api/agent/inspect_context', { skill_query },
      { 'x-harness-session': opened.body.id });
    assert.equal(result.status, 200, result.body.error);
    return result.body.matchingSkills;
  };
  const visible = await search('default');
  assert.deepEqual(visible.map(item => item.name), ['model']);
  assert.deepEqual(await search('default', 'manual'), [{ name: 'manual', disabled: false, manualOnly: true }]);
  assert.equal(visible[0].source, path.join(skillsDir, 'model', 'SKILL.md'));
  assert.equal(visible[0].disabled, false);
  assert.doesNotMatch(JSON.stringify(visible), /secret|PRIVATE-BODY/);
  assert.deepEqual(await search('plan'), []);
  fs.writeFileSync(visible[0].source, '---\ndescription: scope-probe model\ndisabled: true\n---\nPRIVATE-BODY');
  assert.deepEqual(await search('default'), []);
});

async function exercise(t, area, finish = 'cancelled') {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  for (const repo of ['one', 'two']) makeRepo(path.join(root, repo));
  const log = path.join(temp, 'steps.jsonl');
  const skillsDir = path.join(temp, 'skills');
  for (const [name, extra] of [['troubleshoot', ''], ['manual', 'disable-model-invocation: true\n']]) {
    const dir = path.join(skillsDir, 'local-suite', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\n' + extra + '---\nLocal method ' + name);
  }
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  if (area === 'excluded') fs.writeFileSync(path.join(temp, 'settings.json'), JSON.stringify({ tools: { exclude: ['write_file'] } }));
  const h = await startTestServer({ defaultAgent: 'fixture', workspaces: { root, repos: ['one', 'two'] },
    // Measure exactly one paid turn here. The delegation scenario checks the separately scheduled reminder.
    orchestration: { strategy: 'adaptive', ...(area === 'live' && { smartFeatures: { followThrough: false } }) },
    recovery: { autoResume: false },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, isolatedHome: true,
      cliEntry: fileURLToPath(new URL('./fixtures/acp-scratch-flow.mjs', import.meta.url)), modelsDiscovery: null,
      transport: 'acp', acpClientFs: true, approvalMode: 'auto', approvalModes: ['auto', 'default', 'plan'],
      skillsDir, userHooks: false, userSettingsPath: path.join(temp, 'settings.json'),
      env: { MOCK_FLOW_LOG: log, MOCK_FLOW_AREA: area, MOCK_FLOW_FINISH: finish } } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root });
  const route = '/api/sessions/' + chat.id;
  if (area === 'neighbors') {
    const settled = (id, turn) => waitFor(async () => {
      const s = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
      return s.turnCount === turn && !s.turnClosing && s.status === 'idle' && s;
    }, { what: 'neighbor ACP turn ' + turn, timeout: 24000 });
    const { body: neighbor } = await h.api('POST', '/api/sessions', {
      kind: 'chat', agent: 'fixture', cwd: root, prompt: 'Сверь контракт Cranberry',
    });
    const before = await settled(neighbor.id, 1);
    const sent = await h.api('POST', route + '/messages', {
      text: 'Спроси у ' + neighbor.id + ': сколько операций проверено?', clientMessageId: 'owner-peer-ask', manualSend: true,
    });
    assert.equal(sent.status, 200);
    await settled(chat.id, 1);
    const records = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const source = records.find(r => r.prompt?.includes('Спроси у '));
    assert.match(source.prompt, /ask_chat.*session_id=s_/);
    const reply = records.find(r => r.peerTools);
    assert.deepEqual(reply?.peerTools, ['read_chat_history', 'whoami'], JSON.stringify(records.map(r => [r.state, r.peerTools, r.peer])));
    assert.equal(reply.recalled, true);
    assert.equal(records.at(-1).state, 'answered');
    assert.equal(records.at(-1).received, true);
    const after = await settled(neighbor.id, 2);
    assert.equal(before.externalSessionId, after.externalSessionId);
    assert.equal(before.approvalMode, after.approvalMode);
    assert.equal(records.filter(r => r.prompt).length, 3);
    return;
  }
  const text = area === 'assessment' ? 'Обнови пример.' : area === 'live'
    ? 'Собери отчёты по сервисам. Распредели работу между агентами. Код менять не надо.'
    : 'Собери отчёты по двум проектам. Сначала уточни, какие части независимы.';
  const frames = [];
  if (area === 'live' || area === 'assessment') {
    const ws = new WebSocket(h.srv.url.replace('http', 'ws') + '/ws?token=' + h.srv.token);
    t.after(() => ws.close());
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.t === 'session' && frame.session.id === chat.id) frames.push(frame.session);
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  }
  const clientMessageId = 'initial-flow';
  const sent = await h.api('POST', route + '/messages', { text, clientMessageId, manualSend: true });
  assert.equal(sent.status, 200);
  if (area === 'assessment') {
    const prompts = [text, 'Уточни пример для следующего случая. Работай один.', 'Что уже сделано?'];
    const settled = turn => waitFor(async () => {
      const session = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
      return session.turnCount === turn && !session.turnClosing && session.status === 'idle' && session;
    }, { what: 'assessment ACP turn ' + turn });
    for (const [index, input] of prompts.entries()) {
      const turn = index + 1;
      if (index) {
        const response = await h.api('POST', route + '/messages', { text: input, clientMessageId: 'assessment-' + turn, manualSend: true });
        assert.equal(response.status, 200, response.body.error);
      }
      const session = await settled(turn);
      const messages = (await h.api('GET', route + '/messages')).body.filter(message => message.turn === turn);
      const source = messages.find(message => message.kind === 'user');
      const capture = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.prompt);
      assert.equal(capture.length, turn);
      assert.equal(capture.at(-1).pid, capture[0].pid);
      assert.equal(capture.at(-1).sessionId, capture[0].sessionId);
      const prompt = capture.at(-1).prompt;
      assert.equal(prompt.split(input).length, 2);
      assert.equal(messages.some(message => message.kind === 'question'), false);
      const tools = messages.flatMap(message => message.tool ? [message.tool.name] : []);
      if (turn < 3) {
        assert.equal(prompt.split('Оценка поручения.').length, 2);
        const instruction = 'Оценка поручения. source_message_id="' + source.id + '"';
        assert.ok(prompt.includes(instruction) && prompt.indexOf(instruction) < prompt.indexOf(input));
        assert.equal(fs.readFileSync(path.join(root, 'example-' + turn + '.txt'), 'utf8'), 'fixture ' + turn);
        assert.ok(messages.some(message => message.tool?.name === 'write_file' && message.tool.autoApproved));
        assert.equal(session.workRoute.executionMode, 'solo');
        assert.equal(session.workRoute.assessmentPending, false);
        assert.equal(session.orchestrationPlan, undefined);
      }
      if (turn === 1) {
        assert.ok(frames.some(frame => frame.turnCount === 1 && frame.status === 'running' &&
          frame.planProgress?.steps.filter(step => step.status === 'completed').length === 3 &&
          frame.workRoute.assessmentStatus === 'working'));
        assert.equal(session.workRoute.assessmentStatus, 'ended');
        assert.match(session.workRoute.reason, /Подтверждённая оценка.*не получена/);
        assert.deepEqual(tools, ['write_file']);
      } else if (turn === 2) {
        assert.equal(session.workRoute.assessmentStatus, undefined);
        assert.match(session.workRoute.reason, /подтвердил одну связанную правку/);
        assert.deepEqual(tools, ['mcp__harness__assess_work', 'write_file']);
      } else {
        assert.deepEqual(tools, []);
      }
    }
    return;
  }
  if (area === 'delegation') {
    const settled = turn => waitFor(async () => {
      const s = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
      return s.turnCount === turn && !s.turnClosing && s.status === 'idle' && s;
    }, { what: 'ACP turn ' + turn });
    const previous = await settled(1);
    assert.equal(previous.workRoute.executionMode, 'solo');
    const send = async (text, turn, finalTurn = turn) => {
      const response = await h.api('POST', route + '/messages', { text, clientMessageId: 'flow-followup-' + turn, manualSend: true });
      assert.equal(response.status, 200, response.body.error);
      return settled(finalTurn);
    };
    const quoted = await send('Изучи фразу «Распредели отчёты между агентами»', 2);
    assert.equal(quoted.workRoute.executionMode, 'solo');
    const next = await send('Продолжи. Распредели оставшуюся работу между агентами. Код менять не надо.', 3, 4);
    assert.equal(next.workRoute.executionMode, 'team');
    assert.equal(next.workRoute.id, previous.workRoute.id);
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const prompts = lines.filter(r => r.prompt);
    assert.equal(prompts.length, 4);
    assert.equal(prompts[0].sessionId, prompts[2].sessionId);
    assert.equal(prompts[2].sessionId, prompts[3].sessionId);
    assert.doesNotMatch(prompts[1].prompt, /Распределение уже выбрано/);
    assert.match(prompts[2].prompt, /assess_work.*submit_plan/s);
    assert.match(prompts[3].prompt, /plan_status.*submit_plan/s);
    assert.doesNotMatch(prompts[3].prompt, /Распредели оставшуюся работу между агентами/);
    const choices = lines.filter(r => r.assessed);
    assert.equal(choices.length, 1);
    const messages = (await h.api('GET', route + '/messages')).body;
    const source = messages.find(m => m.clientMessageId === 'flow-followup-3');
    assert.ok(source);
    const [choice] = choices;
    assert.equal(choice.sourceId, source.id);
    assert.match(choice.reason, /независим/);
    assert.equal(choice.hasPlan, false);
    assert.equal(choice.nextAction, 'submit_plan');
    assert.match(choice.planHint, /workspace_list.*submit_plan/);
    assert.match(choice.planTool, /writePaths/);
    assert.match(choice.planTool, /acceptance/);
    return;
  }
  if (area === 'answered') {
    const q = await waitFor(async () => {
      const s = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
      return s.waitingFor === 'answer' && (await h.api('GET', route + '/messages')).body.find(m => m.kind === 'question');
    }, { timeout: 5000, what: 'native question' });
    const answer = await h.api('POST', route + '/answer', { questionId: q.id, expectedTurn: q.turn, answer: 'Здесь #owner-answer' });
    assert.equal(answer.status, 200);
  }
  if (area === 'live') {
    const seen = await waitFor(() => frames.find(s => Object.values(s.liveTokenDays ?? {}).some(day => day.input === 30 && day.output === 5)),
      { timeout: 8500, what: 'live step charges while waiting for MCP' });
    assert.equal(seen.status, 'running');
    assert.equal(seen.workRoute.executionMode, 'team');
    assert.equal(seen.workRoute.strategy, 'delegate');
    assert.equal(seen.tokensIn, 0);
    assert.equal(seen.tokenDays, undefined);
    const current = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
    assert.deepEqual(current.liveTokenDays, seen.liveTokenDays);
    fs.writeFileSync(log + '.release', '');
  }
  const state = await waitFor(async () => {
    const s = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
    return s.turnCount >= (area === 'answered' ? 2 : 1) && !s.turnClosing && !s.executionQueued && s.status !== 'running' && s;
  }, { timeout: 12500 });
  const records = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  if (area === 'answered') {
    const logRows = (await h.api('GET', route + '/messages')).body;
    const first = logRows.find(m => m.clientMessageId === clientMessageId);
    assert.equal(records.at(-1).sourceId, first.id, JSON.stringify(logRows.filter(m => ['question','user'].includes(m.kind))
      .map(m => [m.kind, m.turn, m.deliveryState, m.question?.answerDelivery, !!m.answerTo])));
    assert.deepEqual(records.at(-1).omitted, ['checks']);
    assert.equal(records.at(-1).assessed, true);
    return;
  }
  if (area === 'live') {
    assert.deepEqual([state.tokensIn, state.tokensOut], [24, 4]);
    assert.deepEqual(Object.values(state.tokenDays), [{ input: 24, output: 4, activity: state.tokenActivity }]);
    assert.equal(state.liveTokenDays, undefined);
    assert.equal(state.context.tokens, 20);
    assert.ok(!frames.some(s => s.liveTokenDays && s.tokensIn > 0));
    assert.match(records[0].prompt, /assess_work/);
    const [{ assessed, sourceId, nextAction }] = records.filter(r => r.assessed);
    const history = (await h.api('GET', route + '/messages')).body;
    assert.equal(assessed, true);
    assert.equal(sourceId, history.find(m => m.clientMessageId === clientMessageId)?.id);
    assert.equal(nextAction, 'submit_plan');
    return;
  }
  const messages = (await h.api('GET', route + '/messages')).body;
  const users = messages.filter(m => m.kind === 'user' && m.from === 'user');
  assert.equal(users.length, 1);
  assert.equal(users[0].text, text);
  assert.equal(users[0].deliveryState, 'completed');
  assert.equal(users[0].runInfo?.hooksDisabled, true);
  assert.equal(state.status, 'idle', messages.filter(m => m.kind === 'error').map(m => m.text).join(' '));
  assert.equal(records.filter(row => row.invalid && row.pending).length, 1);
  assert.match(records.find(row => row.pending)?.advice ?? '', /independent_parts.+submit_plan/);
  const prompts = records.filter(row => row.prompt);
  assert.equal(new Set(prompts.map(row => row.pid)).size, 1);
  assert.equal(new Set(prompts.map(row => row.sessionId)).size, 1);
  const attempt = records.find(row => Object.hasOwn(row, 'granted'));
  if (area === 'own' || area === 'outside') {
    assert.equal(attempt.granted, true, 'full access permits ordinary files and the current scratch directory');
    assert.equal(prompts.length, 1);
    assert.equal(fs.readFileSync(attempt.target, 'utf8'), 'temporary result');
  } else {
    if (area !== 'silent') {
      assert.equal(attempt.granted, false);
      if (area === 'runtime') {
        assert.equal(path.basename(path.dirname(path.dirname(attempt.target))), 'runtime');
        assert.equal(fs.readFileSync(attempt.target, 'utf8'), 'def triple(n): return n * 2');
        assert.match(prompts[0].prompt, /TEMP.*TMPDIR.*runtime/);
        assert.match(prompts[0].prompt, /temporary/);
        assert.match(prompts[1].prompt, /runtime/);
        assert.match(prompts[1].prompt, /Не повторяй отклонённый вызов/);
        assert.equal(messages.filter(m => m.tool?.name === 'edit').length, 1);
        assert.ok(!prompts[1].prompt.includes(attempt.target));
      } else assert.equal(fs.existsSync(attempt.target), false);
    }
    assert.equal(prompts.length, 2, 'one continuation in the same session');
    assert.ok(!prompts[1].prompt.includes(text));
    assert.match(prompts[1].prompt, area === 'silent' ? /нет итога/ : /workspace_ops/);
    const fallback = records.find(row => row.fallback);
    assert.ok(fallback);
    assert.equal(fs.readFileSync(fallback.target, 'utf8'), 'result');
  }
  assert.equal(records.at(-1).sourceId, users[0].id, 'assessment must still refer to the original request');
  assert.equal(records.at(-1).assessed, true);
  assert.equal(records.at(-1).discovered, true, 'the same active turn gets its work source, skill metadata and permitted MCP facts');
  assert.equal(records.at(-1).method, true, 'the chat can load a selected local plugin method without a separate workflow');
  assert.equal(records.at(-1).manualBlocked, true);
  assert.equal(messages.filter(m => m.tool?.id === 'git').length, 1);
}

test('direct edit in the current scratch area after MCP argument correction', t => exercise(t, 'own'));
test('a shared chat distinguishes the editor scratch folder from the process runtime', t => exercise(t, 'runtime'));
test('a full-access coordinator can edit outside its project with no folder prompt', t => exercise(t, 'outside'));
test('after denial, a coordinator continues via MCP and can assess the original work', t => exercise(t, 'excluded'));
test('a provider turn limit after a rejected edit must not look like a completed task', t => exercise(t, 'excluded', 'max_turn_requests'));
test('a progress message followed by tools alone does not close an unfinished assessment', t => exercise(t, 'silent'));
test('root ACP shows unassessed local progress and gives each cold or warm request its exact assessment source', t => exercise(t, 'assessment'));
test('a shared-folder coordinator streams provisional spend until a single final receipt replaces it', t => exercise(t, 'live'));
test('a held ACP question continues the original work assessment with a fresh prompt', t => exercise(t, 'answered'));
test('an existing ACP coordinator receives team instructions on explicit delegation', t => exercise(t, 'delegation'));
test('a shared-folder ACP chat can ask a neighbor once and only read its own history while answering', t => exercise(t, 'neighbors'));
