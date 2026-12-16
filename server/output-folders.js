import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FULL_ACCESS_MODES, routedCoordinator } from './launchers.js';
import { fail } from './orchestration-common.js';
import { insidePath, samePath } from './workspace-paths.js';
import { portableKey } from './write-scope.js';

// The optional binding is a default destination. The owner's full-access
// profile already covers ordinary result files without selecting a folder.
export function createOutputFolders({ store, sessions, config, teamMembership, teamMayMessage, openWorkConflict }) {
  const { db } = store;
  function eligible(owner) {
    return owner && routedCoordinator(owner) && owner.atRoot && !owner.parentId && !owner.plan && !owner.virtual &&
      !owner.system && !owner.origin && !owner.archived && !owner.investigationOnly && !owner.blindReview && !owner.workflow &&
      !owner.acpRecovery && !owner.reconciliation && !owner.continuedTo && !owner.continuityRootId &&
      owner.workRoute?.state === 'ready' && owner.workRoute.executionMode !== 'plan' && config.orchestration?.strategy !== 'plan' &&
      owner.approvalMode !== 'plan' && owner.delegatedApprovalMode !== 'plan' && sessions.chatTrusted(owner) &&
      !sessions.peerTurn(owner.id) && db.workspaces.some(w => w.kind === 'root' && owner.workspaceId === w.id && samePath(w.path, owner.cwd));
  }

  function folder(owner, input) {
    if (!eligible(owner) || typeof input !== 'string' || !input || input.length > 1024) fail(403, 'Выберите папку результатов в общей папке ведущего чата.');
    const root = path.resolve(owner.cwd);
    const target = path.resolve(root, input);
    if (!samePath(path.dirname(target), root) || !insidePath(root, target) || samePath(target, root) ||
        insidePath(target, store.dataDir) || insidePath(store.dataDir, target) || path.basename(target).startsWith('.') ||
        db.workspaces.some(w => w.kind !== 'root' && w.path && (insidePath(w.path, target) || insidePath(target, w.path)))) {
      fail(403, 'Выберите отдельную папку для результатов рядом с проектами, вне репозиториев и данных Harness.');
    }
    portableKey(path.basename(target));
    const st = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!st?.isDirectory() || st.isSymbolicLink() || !samePath(fs.realpathSync.native(target), target)) {
      fail(409, 'Нужна существующая папка без ссылок в общей папке.');
    }
    for (let d = target; ; d = path.dirname(d)) {
      if (fs.lstatSync(path.join(d, '.git'), { throwIfNoEntry: false })) fail(403, 'Для репозитория используйте его рабочее дерево.');
      if (d === path.dirname(d)) break;
    }
    return { path: target, identity: [st.dev, st.ino, st.birthtimeNs].join(':'), routingId: owner.routingId };
  }

  function change(owner, next) {
    const saved = { outputFolder: owner.outputFolder, outputProposal: owner.outputProposal };
    Object.assign(owner, next);
    try { store.commitDb(); } catch (e) { Object.assign(owner, saved); throw e; }
    sessions.update(owner.id, {});
  }

  function decide(owner, body) {
    const previous = owner.outputFolder?.id ?? null;
    if (previous !== (body.expectedId ?? null)) fail(409, 'Папка результатов уже изменилась.');
    if (body.proposalId) {
      const offer = owner.outputProposal;
      if (!offer || offer.id !== body.proposalId) fail(409, 'Запрос папки уже закрыт.');
      if (body.decision === 'cancel') {
        change(owner, { outputProposal: null });
        return { outputFolder: owner.outputFolder ?? null };
      }
      if (body.decision !== 'approve' || body.path !== offer.path) fail(400, 'Подтвердите показанную папку.');
      if (folder(owner, offer.path).identity !== offer.identity || owner.routingId !== offer.routingId) fail(409, 'Предложенная папка изменилась.');
    }
    if (!['approve', 'revoke'].includes(body.decision) || body.decision === 'revoke' && body.path) fail(400, 'Неверное действие с папкой.');
    const outputFolder = body.decision === 'revoke' ? null : { ...folder(owner, body.path), id: randomUUID() };
    change(owner, { outputFolder, outputProposal: null });
    return { outputFolder };
  }

  function request(owner, input) {
    if (!sessions.activeUserRequest(owner.id)) fail(409, 'Предложить папку может ведущий чат в ходе по запросу пользователя.');
    const free = direct(owner, false, input);
    if (free) {
      const target = path.resolve(owner.cwd, input);
      if (!free.permits(target)) fail(403, 'Этот путь относится к защищённой рабочей области.');
      return { state: 'ready', path: target, zone: 'workspace',
        next: 'Используйте абсолютный путь к файлу. Отдельное подтверждение папки не требуется.' };
    }
    const selected = folder(owner, input);
    if (owner.outputFolder) {
      if (samePath(owner.outputFolder.path, selected.path) && owner.outputFolder.identity === selected.identity) return { state: 'ready', zone: 'output', path: selected.path };
      fail(409, 'Папка уже выбрана. Сменить её можно через меню чата.');
    }
    const previous = owner.outputProposal;
    if (!previous || !samePath(previous.path, selected.path) || previous.identity !== selected.identity) {
      change(owner, { outputProposal: { id: randomUUID(), ...selected } });
    }
    return { state: 'pending', next: 'Дождись выбора в карточке. Пока сохраняй материалы в temp. Не опрашивай карточку и не запрашивай shell.' };
  }

  function direct(actor, write, input) {
    const owner = actor.parentId ? sessions.find(actor.parentId) : actor;
    if (!owner || !eligible(owner) || !sessions.fullTeamAccess?.(actor) ||
        owner.status === 'stopped' || owner.stopping || owner.interrupted || owner.startBlocked || openWorkConflict(owner)) return null;
    const member = actor.plan && teamMembership(actor);
    if (actor !== owner && (!member?.node || member.plan !== teamMembership(owner)?.plan ||
        !teamMayMessage(actor, member) || member.node.state !== 'running' || member.node.clarification ||
        !sessions.chatTrusted(actor) || actor.blindReview || actor.workflowVerifier || actor.independentReview ||
        actor.role !== 'worker' || member.node.access !== 'read' &&
          (!write || actor.readOnly || !FULL_ACCESS_MODES.includes(actor.approvalMode)))) return null;

    const absolute = typeof input === 'string' && path.isAbsolute(input);
    if (absolute && /^[\\/]{2}/u.test(input)) fail(403, 'Укажите путь на локальном диске.');
    const external = absolute && !insidePath(owner.cwd, input);
    const root = external ? path.parse(input).root : owner.cwd;
    // Managed worktrees retain their project checks. Sibling output paths
    // can be written directly without creating a shadow copy in the tree.
    const profiles = config.agents[owner.agent]?.agentsDir;
    const permits = target => !insidePath(store.dataDir, target) && !(profiles && insidePath(profiles, target)) && !db.workspaces.some(w =>
      w.kind !== 'root' && w.path && insidePath(w.path, target)) &&
      !db.sessions.some(s => s.inWorktree && s.cwd && insidePath(s.cwd, target));
    const reservations = new Set((member?.plan ?? teamMembership(owner)?.plan)?.nodes
      .filter(n => n !== member?.node && ['dispatching', 'running', 'verifying', 'recovering'].includes(n.state))
      .flatMap(n => n.writePaths ?? []).map(portableKey) ?? []);
    const writePaths = member ? member.node.writePaths ?? [] : null;
    return { id: 'direct/' + owner.id, direct: true, external, path: root, writePaths, permits,
      allows(file) {
        const target = path.resolve(root, file);
        return permits(target) && (external || !reservations.has(portableKey(file)));
      } };
  }

  function access(actor, write) {
    const owner = actor.plan ? sessions.find(actor.parentId) : actor;
    const member = actor.plan && teamMembership(actor);
    if (member?.node?.access === 'read' && ['reviewer', 'auditor'].includes(member.node.teamRole)) {
      if (!owner || member.plan !== teamMembership(owner)?.plan || !teamMayMessage(actor, member) ||
          member.node.state !== 'running' || member.node.clarification || !sessions.chatTrusted(actor)) return null;
      const source = access(owner, false);
      if (!source) return null;
      const evidence = new Map();
      for (const n of member.plan.nodes) {
        const outputs = n.evidence?.outputs;
        if (!member.node.dependencies.includes(n.id) || n.state !== 'accepted' || n.unknown ||
            outputs?.binding !== source.id) continue;
        for (const file of outputs.files) evidence.set(file.path, file.version);
      }
      return evidence.size ? { ...source, evidence, writePaths: [], write: false, allows: () => false } : null;
    }
    if (!owner?.outputFolder) return direct(actor, write);
    if (!eligible(owner) || owner.interrupted || owner.stopping || owner.startBlocked ||
        owner.status === 'stopped' || openWorkConflict(owner)) return null;
    const binding = owner.outputFolder;
    const current = folder(owner, binding.path);
    if (current.identity !== binding.identity || current.routingId !== binding.routingId) fail(409, 'Папка результатов изменилась. Выберите её заново.');
    const name = path.basename(binding.path);
    const reader = member?.node?.access === 'read' && actor.readOnly && sessions.fullTeamAccess?.(actor);
    if (actor.plan && (!member?.node || member.plan !== teamMembership(owner)?.plan ||
        !teamMayMessage(actor, member) || member.node.state !== 'running' || member.node.clarification ||
        !sessions.chatTrusted(actor) || actor.blindReview || actor.workflowVerifier || actor.independentReview ||
        actor.role !== 'worker' || !reader && (!write || actor.readOnly) || actor.approvalMode === 'plan')) return null;
    const names = n => (n.writePaths ?? []).filter(f => samePath(path.join(owner.cwd, f.split('/')[0]), binding.path))
      .map(f => f.split('/').slice(1).join('/')).filter(Boolean);
    const own = member ? names(member.node) : null;
    const full = reader || sessions.fullTeamAccess?.(actor) && (actor === owner || FULL_ACCESS_MODES.includes(actor.approvalMode));
    if (member && !own.length && !full) return null;
    const plan = member?.plan ?? teamMembership(owner)?.plan;
    const reservations = new Set((plan?.nodes ?? []).filter(n => n !== member?.node &&
      ['dispatching', 'running', 'verifying', 'recovering'].includes(n.state)).flatMap(names).map(portableKey));
    return { path: current.path, name, id: binding.id, writePaths: own, full,
      allows(file) {
        const key = portableKey(file);
        return (full || !own || own.some(f => portableKey(f) === key)) && !reservations.has(key);
      } };
  }
  return { access, direct, request, decide, eligible };
}
