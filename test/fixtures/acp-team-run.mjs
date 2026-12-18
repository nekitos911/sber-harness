import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
// A scripted provider for an end-to-end single-request team run. All files and
// projects are ephemeral fixtures. Interactions go through the normal MCP bridge.
const active = new Map();

export async function teamRun({ text, sessionId, call, update, log }) {
  const scenario = process.env.MOCK_TEAM_CASE;
  const feature = !['batch', 'lost', 'unknown'].includes(scenario);
  const review = 'verify';
  const ids = feature ? ['api', 'ui', 'data'] : Array.from({ length: 8 }, (_, i) => 'service' + i);
  const say = value => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
  const resultPath = (key, part) => 'reports/' + key + '/' + part + '.txt';
  const criteria = id => ['Готов результат ' + id];
  const submit = (id, workspaceId, dependencies = []) => ({
    id, workspaceId, dependencies, access: 'read', goal: 'Подготовь результат ' + id, acceptance: criteria(id),
    ...(id === review && { teamRole: 'reviewer' }),
  });
  const me = await call('whoami', {});
  if (!me?.id) throw Error('missing identity');
  if (!me.parentId) {
    const plan = await call('plan_status', {});
    if (!plan?.nodes?.length) {
      const projects = (await call('workspace_list', {})).filter(p => !p.kind && p.isGit).sort((a, b) => a.name.localeCompare(b.name));
      const nodes = ids.map((key, index) => submit(key, projects[feature ? 0 : index].id));
      if (feature) nodes.push(submit('assemble', projects[0].id, ids));
      nodes.push(submit(review, projects[0].id, feature ? ['assemble'] : ids));
      const admitted = await call('submit_plan', { scopeFromNodes: true, nodes });
      log({ event: 'accepted-plan', count: admitted?.nodes?.length, rev: admitted?.revision });
      const live = await call('plan_status', {});
      if (!live?.nodes?.length) throw Error('plan was not admitted');
      say('Работа распределена.');
    } else {
      const retry = plan.retry?.node_ids.filter(id => id === (scenario === 'stalled' ? 'api' : 'service3'));
      if (retry?.length) {
        const res = await call('retry_plan_nodes', { revision: plan.revision, node_ids: retry });
        log({ event: 'retry', retried: retry, rev: res?.revision });
      }
      if (plan.nodes.every(n => n.state === 'accepted')) say('Результаты сверены и приняты.');
      else say('Состояние сверено.');
    }
    return 'end_turn';
  }

  const id = /Задание ([a-z0-9]+): Подготовь результат/.exec(text)?.[1];
  const attempt = /В worker_done передай attemptId: "([^"]+)"/.exec(text)?.[1];
  if (id && attempt && !active.has(sessionId)) active.set(sessionId, { id, attempt, part: 0 });
  // This fixture advertises session/load. Its checkpoint must outlive the provider process.
  const savedProgress = process.env.MOCK_FLOW_LOG + '.' + encodeURIComponent(sessionId) + '.json';
  if (!active.has(sessionId) && fs.existsSync(savedProgress)) {
    const saved = JSON.parse(fs.readFileSync(savedProgress, 'utf8'));
    const { assignment } = await call('plan_status');
    if (assignment?.state !== 'running' || assignment.nodeId !== saved.id || assignment.attemptId !== saved.attempt) {
      throw Error('stale checkpoint');
    }
    active.set(sessionId, saved);
    log({ event: 'restored', key: saved.id, attempt: saved.attempt, part: saved.part });
  }
  const member = active.get(sessionId);
  if (!member) throw Error('incomplete assignment');
  const key = member.id;
  const complete = async (result, summary) => {
    const ack = await call('worker_done', { status: result, summary, attemptId: member.attempt, criteria: criteria(key) });
    log({ event: 'done', key, result, state: ack?.state });
    if (!ack?.ok) throw Error('worker_done was not accepted');
    say('Выдан результат ' + key);
    return 'end_turn';
  };
  const ops = (action, path, extra = {}) => call('workspace_ops', { action, zone: 'output', path, ...extra });
  if (scenario === 'unknown' && (key === 'service0' || key === 'service3')) {
    if (key === 'service0') {
      // Announce a command without a result. The fixture never executes it.
      update({ sessionUpdate: 'tool_call', toolCallId: 'unsettled', status: 'pending', kind: 'execute',
        _meta: { toolName: 'run_shell_command', provenance: 'builtin' }, rawInput: { command: 'node build.js' } });
    } else {
      await ops('write', resultPath(key, 'part-1'), { text: 'partial' });
    }
    log({ event: 'lost', key, attempt: member.attempt });
    process.exit(23);
  }
  if (key === 'service3' && !member.part && !text.includes('повтор незавершённого шага')) {
    if (scenario === 'lost') {
      // The ACP process disappears after its only call, a completed whoami. No worker_done.
      log({ event: 'lost', key, attempt: member.attempt });
      process.exit(23);
    }
    return complete('failed', 'Остановлен до начала работы.');
  }
  if (key === review || key === 'assemble') {
    const sources = feature && key === review ? ['assemble'] : ids;
    for (const previous of sources) {
      const result = await ops('read', resultPath(previous, 'result'));
      if (result?.content !== 'checked ' + previous) throw Error('missing dependency ' + previous);
    }
    log({ event: 'reviewed', key, sources });
    if (key === review) return complete('done', 'Принятые файлы совмещены и сверены.');
  }
  if (key === 'api' && scenario === 'stalled') {
    const checkpoint = resultPath(key, 'part-1');
    if (!text.includes('повтор незавершённого шага')) {
      const current = member.part++ ? await ops('stat', checkpoint)
        : await ops('write', checkpoint, { text: 'completed part 1' });
      if (!current?.version) throw Error('checkpoint unavailable');
      log({ event: 'stalled', key, attempt: member.attempt, version: current.version });
      say('Уже сохранён один результат.');
      return 'max_turn_requests';
    }
    const previous = await ops('read', checkpoint);
    if (previous?.content !== 'completed part 1') throw Error('lost previous output');
    log({ event: 'resumed', key, version: previous.version });
  }
  if ((key === 'api' && scenario === 'feature' || scenario === 'lost' && ids.includes(key)) && member.part < 3) {
    const part = ++member.part;
    if (part > 1 && !text.includes('worker_done')) throw Error('wrong continuation');
    const saved = await ops('write', resultPath(key, 'part-' + part), { text: 'completed part ' + part });
    if (!saved?.version) throw Error('partial result was not saved');
    fs.writeFileSync(savedProgress, JSON.stringify(member));
    log({ event: 'checkpoint', key, part, attempt: member.attempt });
    if (part === 1 && process.env.MOCK_CHECKPOINT_GATE) {
      for (let i = 0; i < 400 && !fs.existsSync(process.env.MOCK_CHECKPOINT_GATE); i++) await delay(50);
    }
    say('Подготовлен этап ' + part);
    return 'max_turn_requests';
  }
  const saved = await ops('write', resultPath(key, 'result'), { text: 'checked ' + key });
  if (!saved?.version) throw Error('result was not saved ' + key);
  log({ event: 'saved', key, attempt: member.attempt });
  return complete('done', 'Сохранён файл ' + key);
}
