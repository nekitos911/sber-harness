import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createSessionContext } from '../server/session-context.js';
import { createSessionPlacement } from '../server/session-placement.js';
import { createSessions } from '../server/sessions.js';

test('один профиль и одна сериализация состояния на чтение отчёта, без кэша между запросами', () => {
  const model = 'GLM-5.3-Flash';
  const chat = { id: 's', agent: 'mock', cliModel: model, context: { model, profile: 'a', tokens: 42, turn: 1 } };
  let profile = 'a';
  let profiles = 0;
  let scopes = 0;
  const context = createSessionContext({
    config: { agents: { mock: { contextCommand: '/context' } } },
    store: { db: { agentMeta: {} }, save() {} },
    catalog: {
      windowProfile() { profiles++; return profile; },
      merged: () => [{ id: model, available: true, contextWindow: { limit: 262144, precision: 'exact' } }],
      rememberWindow() {},
    },
    followupScope() { scopes++; return 'scope'; },
  });
  const text = fs.readFileSync(new URL('./fixtures/gigacode-context-detail-glm-26.11.141.live.txt', import.meta.url), 'utf8');
  context.captureNativeContext(chat, {
    turn: 2, lastItems: [{ from: 'user', text: '/context detail' }], cur: { assistant: { text } },
  }, { sawResult: true });

  profiles = scopes = 0;
  for (let i = 0; i < 100; i++) {
    const report = context.contextReport(chat, true);
    assert.equal(report.source, 'cli-session');
    assert.equal(report.used, 42);
  }
  assert.deepEqual({ profiles, scopes }, { profiles: 100, scopes: 100 });
  assert.equal(context.contextView(chat).contextMatchesWindow, true);
  assert.equal(profiles, 101);
  profile = 'b';
  assert.equal(context.contextView(chat).contextMatchesWindow, false);
  assert.equal(context.contextReport(chat, true).source, 'catalogue');
});

test('100 чатов в одном каталоге требуют одного обхода списка рабочих деревьев за проход', async () => {
  const repo = path.resolve('project');
  const cwd = path.join(repo, 'src');
  const sessions = Array.from({ length: 100 }, (_, id) => ({ id, cwd, kind: 'chat' }));
  const child = { id: 'child', virtual: true, parentId: 1 };
  let scans = 0;
  const trees = [{ path: repo, main: true }];
  trees[Symbol.iterator] = function () { scans++; return this.values(); };
  const placement = createSessionPlacement({
    db: { sessions: [...sessions, child], workspaces: [{ id: 'repo', path: repo, isGit: true }] },
    dataDir: path.resolve('data'), save() {},
  }, { worktrees: async () => trees });
  assert.equal(await placement.reresolveWorkspaces(), 100);
  assert.equal(scans, 1);
  assert.equal(child.workspaceId, 'repo');
  assert.equal(child.worktreePath, repo);
  assert.equal(await placement.reresolveWorkspaces(), 0);
  assert.equal(scans, 2);
});

test('восстановление завершается при цикле родительских чатов', async t => {
  const db = { sessions: [], tasks: [], agentMeta: {} };
  const sessions = createSessions({ config: { agents: {} }, store: { db, dataDir: process.cwd(), save() {} }, bus: { send() {} } });
  t.after(() => sessions.close());
  let reads = 0;
  db.sessions.push({
    id: 'a', interrupted: { at: 1 },
    get parentId() {
      assert.ok(++reads < 30, 'зациклился обход родителей');
      return 'b';
    },
  }, { id: 'b', parentId: 'a' });
  const rows = sessions.recoveryList().sessions;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].at, 1);
});
