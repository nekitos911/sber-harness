import { agentProfileText, canRequestMcp, resolveMcpAccess, routedCoordinator } from './launchers.js';
import { isDeepStrictEqual } from 'node:util';
import { profileGrade, resolveSubagentModel } from './models.js';
import { executionPolicy } from './orchestration-policy.js';
import { validationOperation } from './integrations/bound-source.js';
import { installedProfiles } from './extension-catalog.js';

/** Agent profile (~/.gigacode/agents/<name>.md): YAML frontmatter with scalar keys and a `tools` list, then the role prompt. */
export function parseProfile(text) {
  const m = String(text).replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(text).trim() };
  const meta = {};
  let list = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && list) {
      meta[list].push(item[1].trim().replace(/^["']|["']$/g, ''));
      continue;
    }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const [, key, raw] = kv;
    list = null;
    if (raw === '') {
      meta[key] = [];
      list = key;
    } else if (/^\[.*\]$/.test(raw)) meta[key] = raw.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    else meta[key] = raw.trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2].trim() };
}

export function createWorkerProfiles({ config, routing, mcp, sessions, tasks, findWs }) {
  function loadProfile(agentCfg, cwd, name) {
    const text = agentProfileText(agentCfg, cwd, name);
    if (text == null) return null;
    const profile = parseProfile(text);
    return { ...profile, meta: { name, ...profile.meta } };
  }

  function profileChoices(owner, node, cwd, agent, profiles) {
    const ws = findWs(node.workspaceId);
    if (!ws?.isGit) return [];
    const write = node.access === 'write';
    if (write && (config.orchestration?.strategy === 'plan' || routedCoordinator(owner) && !routing?.writerApproval(owner, ws.id))) return [];
    return profiles.filter(p => {
      if (p.source === 'provider' || p.role && p.role !== 'worker' || write && p.approvalMode === 'plan') return false;
      const selected = loadProfile(config.agents[agent], cwd, p.name);
      if (!selected) return false;
      let actor;
      try { actor = assignmentActor(owner, { ...node, profile: p.name }, cwd, agent, selected); }
      catch { return false; }
      if (write && actor.readOnly) return false;
      return (node.requiredMcp ?? []).every(req => {
        const { server, tool } = req;
        if (req.artifactPath) return !!validationOperation(config, mcp, actor, req);
        return canRequestMcp(config, actor, server) &&
          (!p.tools?.length || p.tools.some(t => t === 'mcp__' + server || (tool ? t === 'mcp__' + server + '__' + tool : t.startsWith('mcp__' + server + '__'))));
      });
    }).slice(0, 12).map(p => p.name);
  }

  function assignmentActor(owner, node, cwd, agent, profile = node.profile && loadProfile(config.agents[agent], cwd, node.profile)) {
    const write = node.access === 'write';
    const delegated = write && routedCoordinator(owner) && routing?.writerApproval(owner, node.workspaceId);
    const policy = executionPolicy(config, { caller: owner, agent, requested: write ? profile?.meta.approvalMode : 'default', preset: write && !!profile,
      readOnly: !write, delegatedMode: delegated && (agent === owner.agent ? delegated : owner.approvalMode || 'default') || null });
    const actor = { agent, role: 'worker', kind: 'chat', parentId: owner.id, cwd, workspaceId: node.workspaceId, profile: node.profile,
      approvalMode: policy.mode, readOnly: policy.readOnly, plan: { access: node.access } };
    const agentCfg = config.agents[agent];
    // requiredMcp describes evidence. The full-access parent's existing
    // connections determine which other operations the worker can call.
    const review = ['reviewer', 'auditor', 'tester'].includes(node.teamRole) && !node.read_only &&
      profile?.meta.approvalMode !== 'plan' && !!findWs(node.workspaceId)?.isGit;
    if (node.access === 'read' && !node.read_only && (review || !profile && !node.profile) && agent === owner.agent &&
        agentCfg?.launcher === 'gigacode' && agentCfg.transport === 'acp' && config.orchestration?.strategy !== 'plan' &&
        sessions.fullTeamAccess(owner, review) && sessions.chatTrusted(actor)) {
      if (review) {
        actor.plan.reviewChecks = true;
        actor.approvalMode = owner.delegatedApprovalMode ?? owner.approvalMode ?? agentCfg.approvalMode;
      }
      const parent = resolveMcpAccess(config, { session: owner, agentCfg });
      const project = resolveMcpAccess(config, { session: actor, agentCfg });
      const servers = parent.declaredNames.filter(server => parent.permission(server).available && project.definitionOf(server) &&
        !node.requiredMcp?.some(req => req.server === server && req.artifactPath) &&
        isDeepStrictEqual(parent.definitionOf(server), project.definitionOf(server)));
      if (servers.length) actor.plan.sharedMcp = servers;
      actor.plan.requiredMcp = node.requiredMcp;
    }
    return actor;
  }

  function permittedAlternative(owner, node, cwd, agent) {
    if (!routedCoordinator(owner) || !node.requiredMcp?.length || !Object.hasOwn(config.agents, agent) ||
        config.agents[agent].enabled === false || !routing?.writerApproval(owner, node.workspaceId) || node.access !== 'write') return false;
    let target, primaryActor;
    try {
      sessions.resolveAgent(agent);
      primaryActor = assignmentActor(owner, node, cwd, owner.agent);
      target = assignmentActor(owner, node, cwd, agent);
    } catch { return false; }
    const primary = resolveMcpAccess(config, { session: primaryActor, agentCfg: config.agents[owner.agent], cwd });
    if (target.readOnly || node.profile && !profileChoices(owner, node, cwd, agent,
        installedProfiles({ agentCfg: config.agents[agent], cwd, projectDirs: [cwd] }).filter(p => p.name === node.profile)).length) return false;
    const candidate = resolveMcpAccess(config, { session: target, agentCfg: config.agents[agent], cwd });
    return node.requiredMcp.every(req => {
      if (req.artifactPath) return !!validationOperation(config, mcp, target, req);
      const { server } = req;
      const def = primary.definitionOf(server);
      return def && typeof def === 'object' && isDeepStrictEqual(def, candidate.definitionOf(server)) &&
        ['available', 'profile_excluded'].includes(primary.permission(server, { request: true }).permissionReason) &&
        candidate.permission(server, { request: true }).available;
    });
  }

  function planProfileIssue(owner, node, cwd = findWs(node.workspaceId)?.path) {
    if (!node.profile || !owner || !cwd) return null;
    const agent = node.agent ?? owner.agent;
    const agentCfg = config.agents[agent];
    const profile = loadProfile(agentCfg, cwd, node.profile);
    if (profile && (node.access !== 'write' || profile.meta.approvalMode !== 'plan')) return null;
    const alternatives = profileChoices(owner, node, cwd, agent, installedProfiles({ agentCfg, cwd, projectDirs: [cwd] }));
    const reason = profile ? `Профиль ${node.profile} подходит только для чтения` : `Профиль ${node.profile} не найден в выбранном репозитории`;
    return { profile: node.profile, alternatives,
      reason: `${reason}. ${alternatives.length ? 'Доступны: ' + alternatives.join(', ') + '. ' : ''}Уточните профиль в revise_plan или опустите его, если он необязателен.` };
  }

  /** Refreshes the catalogue of an agent before a sub-agent gets a model by grade (fresh = no extra CLI run). */
  async function freshKnown(agent) {
    const catalog = sessions.modelsFor(agent);
    let timer;
    try {
      await Promise.race([catalog.ensureFresh(agent), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    } catch {
      // Если каталог недоступен, используем последнее известное состояние.
    } finally {
      clearTimeout(timer);
    }
    return catalog.known(agent);
  }

  /** The grade of a sub-agent type: reviewers `review`, explorers `explore`, file workers `fast` (null = no role). */
  const profileRoleGrade = (profile) => profileGrade(profile?.meta || {});

  /**
   * The model a sub-agent runs with (models.js resolveSubagentModel): `wanted` is empty, a grade or an id; empty takes
   * the role grade, else `fallback` — the session's own model, i.e. the orchestrator's.
   * `known` empty = no fresh catalogue: nothing is checked, grades resolve by their config.
   */
  function pickModel(agent, { wanted = null, grade = null, fallback = null, profileModel = null } = {}) {
    const cfg = config.agents[agent] || {};
    return resolveSubagentModel({ agentCfg: cfg, wanted, grade, known: knownCache.get(agent) ?? new Set(), fallback, profileModel });
  }
  /** worker_run / worker_start talk to the server synchronously: the freshest catalogue a previous run already fetched. */
  const knownCache = new Map();
  async function loadKnown(agent) {
    const known = await freshKnown(agent);
    knownCache.set(agent, known);
    return known;
  }
  /** «Модель уровня «review» (X) не найдена в каталоге — запуск с моделью по умолчанию»: chat note and, with a task, its log. */
  function modelNote(sessionId, task, note, grade) {
    if (!note) return;
    if (sessionId) sessions.note(sessionId, note);
    if (task) tasks.addLog(task.id, 'harness', note, 'model', { grade, warning: true });
  }

  return { loadProfile, profileChoices, assignmentActor, permittedAlternative, planProfileIssue,
    profileRoleGrade, pickModel, loadKnown, modelNote };
}
