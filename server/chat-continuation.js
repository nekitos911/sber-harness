import * as git from './git.js';
import { acpRecoveryContext } from './acp-recovery.js';

export async function inspectContinuationTree(cwd) {
  try {
    const root = (await git.git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim();
    const [status, head] = await Promise.all([
      git.status(root),
      git.git(root, ['rev-parse', '--verify', 'HEAD'], { ok: [0, 1, 128] }),
    ]);
    return {
      cwd, root, branch: status.branch, head: head.code === 0 ? head.stdout.trim() : null,
      observedAt: Date.now(), changedCount: status.files.length,
      changes: status.files.slice(0, 30).map(({ path, status, staged }) => ({ path, status, staged })),
    };
  } catch {
    return { cwd, observedAt: Date.now(), root: null, branch: null, head: null, changedCount: null, changes: [] };
  }
}

export function continuationCheckpoint(session, messages, tree) {
  const user = messages.filter((m) => m.kind === 'user' && (!m.from || m.from === 'user') && !m.answerTo);
  const inherited = session.continuation;
  const noted = messages.findLast((m) => m.kind === 'assistant' || (m.kind === 'tool' && m.tool?.status === 'ok'));
  return {
    sourceSessionId: session.id,
    sourceTurn: session.turnCount ?? 0,
    taskId: session.taskId ?? null,
    goalMessageId: inherited?.goalMessageId ?? user[0]?.id ?? null,
    goalSessionId: inherited?.goalSessionId ?? session.id,
    goalExcerpt: inherited?.goalExcerpt ?? user[0]?.text.slice(0, 1700) ?? null,
    revisionMessageIds: [...(inherited?.revisionMessageIds || []), ...user.slice(inherited?.goalMessageId ? 0 : 1).map((m) => m.id)],
    checkpointMessageId: noted?.id ?? null,
    queuedMessageIds: (session.queue || []).map((q) => q.id),
    tree,
  };
}

export function continuationEvidence(checkpoint, session, messages) {
  const tree = checkpoint.tree;
  const changed = tree.changes.slice(0, 14).map(({ path, status, staged }) => `${status} ${String(path).slice(0, 170)}${staged ? ' (индекс)' : ''}`);
  const queued = (session.queue || []).slice(0, 4).map((q) =>
    `Записанное сообщение из очереди (${q.id}, ещё не перенесено в новый запуск): ${String(q.text).slice(0, 450)}`);
  return [
    `[harness] Источник: чат ${checkpoint.sourceSessionId}, ход ${checkpoint.sourceTurn}${checkpoint.taskId ? `, задача ${checkpoint.taskId}` : ''}.`,
    `Рабочая папка: ${tree.cwd}`,
    tree.root ? `Наблюдение Git: ${new Date(tree.observedAt).toISOString()}, ветка ${tree.branch ?? 'без ветки'}, HEAD ${tree.head ?? 'без коммита'}, изменено путей ${tree.changedCount}.\n${changed.join('\n')}` : 'Состояние Git для этой папки при переносе определить не удалось.',
    session.continuation && checkpoint.goalExcerpt && `Исходная цель из чата ${checkpoint.goalSessionId} (${checkpoint.goalMessageId}): ${checkpoint.goalExcerpt}`,
    checkpoint.checkpointMessageId && `Последнее наблюдаемое свидетельство работы: ${checkpoint.checkpointMessageId}.`,
    acpRecoveryContext(messages, checkpoint.sourceTurn),
    ...queued,
  ].filter(Boolean).join('\n\n').slice(0, 11000);
}
