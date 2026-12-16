import path from 'node:path';
import * as git from './git.js';
import { createAdopter } from './adopt.js';
import { createHistory, historyMessages } from './history.js';
import { check, fail, cwdOf } from './route-validation.js';

export function registerHistoryRoutes({ route, config, store, sessions, wss }) {
  const { db } = store;

  // ---- the agent CLI's own recorded chats (sessions started outside the harness) ----
  const history = createHistory(config);
  // CLI chats are ordinary chats: adopted on start, every 60 s while the UI is open, and on demand (`adoptDays` = the
  // window, 0 = every record ever written; history keeps records older than `adoptDays` away from the default pass)
  const adopter = createAdopter({ config, store, sessions, history });
  route('POST', '/api/history/adopt', ({ body }) => {
    const days = body?.adoptDays;
    return adopter.adopt(days == null ? undefined : Number(days));
  });
  let startupAdoption = setImmediate(() => {
    startupAdoption = null;
    adopter.adopt().catch((e) => console.error('[adopt]', e.message));
  });
  const adoptTimer = setInterval(() => { if (wss.clients.size > 0) adopter.poll().catch(() => {}); }, 60000);
  adoptTimer.unref?.();
  const linkedFor = (agent, id) => db.sessions.find((s) => s.kind === 'chat' && !s.virtual && s.agent === agent && s.externalSessionId === id)?.id ?? null;
  const historyPaths = async (cwd) => [path.resolve(cwd), (await git.worktrees(cwd).catch(() => []))[0]?.path ?? null];
  route('GET', '/api/history', async ({ query }) => history.list(await historyPaths(cwdOf(query)), linkedFor));
  route('GET', '/api/history/:agent/:id/messages', async ({ params, query }) => {
    const page = query.limit == null && query.offset == null ? null : { limit: Number(query.limit ?? 80), offset: Number(query.offset ?? 0) };
    if (page && (!Number.isSafeInteger(page.offset) || page.offset < 0 ||
        !Number.isInteger(page.limit) || page.limit < 1 || page.limit > 200)) fail(400, 'Укажите начало списка и размер страницы от 1 до 200 сообщений');
    return historyMessages(await history.get(params.agent, params.id, query.cwd), params.agent, page);
  });
  route('POST', '/api/history/:agent/:id/continue', async ({ params, body }) => {
    const { cwd } = check(body, { cwd: 'string' });
    const rec = await history.get(params.agent, params.id, cwd);
    if (rec.raw) fail(409, 'Формат записи CLI поддерживает только просмотр');
    if (!history.matches(rec, cwd)) fail(409, 'Запись CLI не относится к выбранному проекту');
    const msgs = historyMessages(rec, params.agent);
    const title = msgs.find((m) => m.kind === 'user')?.text.replace(/\s+/g, ' ').trim().slice(0, 80) || `История ${rec.id}`;
    return (await sessions.importCliRecord(params.agent, cwd, rec, msgs, title)).session;
  });
  route('POST', '/api/sessions/:id/release-to-cli', ({ params }) => sessions.releaseToCli(params.id, async (session, nativeId) => {
    const rec = await history.get(session.agent, nativeId).catch(() => null);
    return rec && history.matches(rec, session.cwd) ? rec : null;
  }));

  function closeHistory() {
    clearImmediate(startupAdoption);
    startupAdoption = null;
    clearInterval(adoptTimer);
    adopter.close();
  }
  closeHistory.hasUpdateActivity = () => (startupAdoption !== null && config.history?.adopt !== false) || adopter.hasUpdateActivity();
  return closeHistory;
}
