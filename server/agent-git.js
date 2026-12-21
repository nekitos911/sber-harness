import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as git from './git.js';

export function createAgentGit({ config, sessions, tasks, gitSuggest, notify, samePath }) {
  // ---- commit / push / PR through the agent (its hooks and skills run) ----

  const gitWaits = new Map(); // session ID → callbacks keyed by the delivered instruction ID
  /** The instruction for the agent (Russian; ends with the RESULT line the harness reads). */
  function gitInstruction(op, o) {
    const keep = 'Больше ничего не меняй и не правь код.';
    if (op === 'commit') return [
      'Пользователь явно просит закоммитить изменения этого рабочего дерева. Сообщение коммита (утверждено пользователем, не меняй):',
      o.message.trim(),
      'Выполни: закоммить только проиндексированные файлы (git commit без git add). Это отдельная копия без remote. ' + keep,
      'В конце ответь строкой RESULT: <хэш коммита> или RESULT: ERROR <причина>.',
    ].join('\n');
    if (op === 'push') return `Пользователь явно просит отправить ветку этого рабочего дерева в origin. Выполни: git push -u origin HEAD. ${keep} В конце ответь строкой RESULT: OK <ветка> или RESULT: ERROR <причина>.`;
    return [
      `Пользователь явно просит создать pull request. Создай PR через MCP ${config.integrations.pr?.server || 'sourcecontrol'}: head ${o.branch}, base ${o.base}; если открытый PR из ${o.branch} в ${o.base} уже есть, второй не создавай — ответь его ссылкой. Заголовок и описание утверждены пользователем, не меняй:`,
      `Заголовок: ${o.title}`,
      `Описание:\n${o.body || ''}`,
      `${keep} В конце ответь строкой RESULT: <ссылка на PR> или RESULT: ERROR <причина>.`,
    ].join('\n');
  }

  /**
   * POST /api/git/commit|push|pr with via "agent": the task's worker of that folder (queued if it runs) or a reusable
   * «Коммит · <KEY|branch>» chat gets the instruction; the job stays open until that turn ends, then the harness checks
   * the effect itself. → { via: 'agent', sessionId, job }
   */
  async function gitViaAgent(op, o, job) {
    const cwd = path.resolve(o.cwd);
    const sug = await gitSuggest(cwd).catch(() => ({ taskId: null, key: null, branch: null, base: config.git.defaultBase }));
    if (op === 'commit' && !o.candidate) throw Object.assign(new Error('Не подготовлен отдельный снимок коммита'), { status: 409 });
    const task = sug.taskId && tasks.find(sug.taskId);
    const worker = task?.assigneeSessionId && sessions.find(task.assigneeSessionId);
    let target = worker && worker.kind === 'chat' && !worker.archived && !worker.virtual && samePath(worker.cwd, cwd) ? worker : null;
    target ||= sessions.list().find((s) => s.gitChat && !s.archived && s.kind === 'chat' && samePath(s.cwd, cwd)) || null;
    if (!target || o.candidate) {
      target = await sessions.create({ kind: 'chat', agent: target?.agent || config.defaultAgent, cwd: o.candidate?.checkout || cwd, title: `Коммит · ${sug.key || sug.branch || path.basename(cwd)}` });
      sessions.update(target.id, { gitChat: true, ...(o.candidate && { gitCandidate: true }) });
    }
    const branch = o.branch || sug.branch || (await git.currentBranch(cwd));
    const text = gitInstruction(op, { ...o, branch, base: o.base || sug.base || config.git.defaultBase });
    const before = o.head;
    job?.step(`${config.agents[target.agent]?.label || target.agent} выполняет ${{ commit: 'коммит', push: 'push', pr: 'создание PR' }[op]}`);
    const finish = async (s, stopped, turn) => {
      const said = sessions.messages(s.id).filter((m) => m.kind === 'assistant' && m.turn === turn).map((m) => m.text).join('\n');
      const result = [...said.matchAll(/RESULT:\s*(.+)/g)].at(-1)?.[1].trim() ?? null;
      let out;
      try {
        out = stopped ? { ok: false, error: 'ход агента остановлен' } : await verifyGit(op, o.candidate?.checkout || cwd, { before, result, branch, prLookup: o.prLookup });
        if (out.ok && op === 'push') await o.pushed?.(cwd);
        if (out.ok && o.candidate) {
          const dir = o.candidate.checkout;
          const parents = await git.commitParents(dir, out.hash);
          if (result !== out.hash || await git.commitTree(dir, out.hash) !== o.candidate.tree ||
              parents.join(' ') !== (before || '') || await git.commitMessage(dir, out.hash) !== o.message.trim()) {
            throw new Error('Созданный агентом коммит отличается от проверенного снимка, родителя или сообщения');
          }
          const published = await o.publish();
          out = { ok: true, hash: published.hash, ...(published.push && { branch: published.push.branch }) };
        }
      } catch (e) {
        out = { ok: false, error: e.message, ...(e.details?.commitCreated && { hash: e.details.hash, commitCreated: true }) };
      } finally {
        if (o.candidate) await o.candidate.close().catch(error => notify({ kind: 'error', sessionId: s.id, text: 'Не удалось убрать копию коммита: ' + error.message }));
      }
      if (out.ok) return job?.done(out);
      job?.fail(out.error, out);
      notify({ kind: 'error', sessionId: s.id, taskId: s.taskId ?? null, text: `${{ commit: 'Коммит', push: 'Push', pr: 'PR' }[op]} через агента не выполнен: ${out.error}` });
    };
    const clientMessageId = randomUUID();
    const waits = gitWaits.get(target.id) ?? new Map();
    gitWaits.set(target.id, waits);
    waits.set(clientMessageId, finish);
    try { sessions.deliver(target.id, { from: 'user', text, clientMessageId }); }
    catch (error) {
      waits.delete(clientMessageId);
      if (!waits.size) gitWaits.delete(target.id);
      throw error;
    }
    return { via: 'agent', sessionId: target.id, job: job?.id ?? null };
  }

  /** The turn that carried a git request ended: check what really happened. */
  function settleGitRequests(s, stopped) {
    const waits = gitWaits.get(s.id);
    if (!waits?.size) return;
    const turn = sessions.find(s.id)?.turnCount ?? 0;
    for (const message of sessions.messages(s.id)) {
      if (message.kind !== 'user' || message.turn > turn) continue;
      const finish = waits.get(message.clientMessageId);
      if (!finish) continue;
      waits.delete(message.clientMessageId);
      finish(s, stopped, message.turn).catch((e) => console.error('[git via agent]', e));
    }
    if (!waits.size) gitWaits.delete(s.id);
  }

  /** The effect of a git request, checked by the harness (never trusted from the RESULT line alone). */
  async function verifyGit(op, cwd, { before, result, branch, prLookup }) {
    if (result && /^ERROR\b/i.test(result)) return { ok: false, error: result.replace(/^ERROR\s*/i, '') || 'агент сообщил об ошибке' };
    if (op === 'commit') {
      const hash = (await git.git(cwd, ['rev-parse', '-q', '--verify', 'HEAD'], { ok: [0, 1, 128] })).stdout.trim();
      if (!hash || hash === before) return { ok: false, error: 'коммит не создан' };
      const claimed = result?.split(/\s+/)[0];
      if (claimed && /^[0-9a-f]{7,40}$/i.test(claimed) && !hash.startsWith(claimed.toLowerCase())) return { ok: false, hash, error: `агент назвал коммит ${claimed}, а HEAD = ${hash.slice(0, 12)}` };
      return { ok: true, hash };
    }
    if (op === 'push') {
      const st = await git.status(cwd);
      if (!st.upstream || st.ahead > 0) return { ok: false, branch: st.branch, error: st.upstream ? `в origin не отправлено коммитов: ${st.ahead}` : 'у ветки нет upstream — push не выполнен' };
      return { ok: true, branch: st.upstream };
    }
    const found = branch && prLookup ? await prLookup(branch) : null;
    return found ? { ok: true, url: found } : { ok: false, error: 'Сервис кода не подтвердил открытый PR для выбранных веток' };
  }
  return { gitViaAgent, settleGitRequests };
}
