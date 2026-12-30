import { launchers } from './launchers.js';
import { catalogueHit } from './models.js';
import { parseContextUsage, contextBreakdown, contextGauge } from './context-usage.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export function createSessionContext({ config, store, catalog, followupScope }) {
  const db = store.db;
  const contextReports = new Map();
  const contextReportMaxAge = 5 * 60000;
  const freshReport = (at, now = Date.now()) => at <= now && now - at < contextReportMaxAge;

  /** The model's context size: the model the CLI reported runs the chat; else, before the first word from the agent,
   *  the one it starts on (the chat's choice or the configured default). */
  function contextModel(s) { return s.cliModel ?? s.model ?? catalog?.running(s.agent, null) ?? null; }
  function contextWindow(s, model = contextModel(s), batch = {}) {
    if (!model) return null;
    const models = batch.models ??= catalog?.merged(s.agent) ?? [];
    const ids = models.filter(e => e.available === true).map(e => e.id);
    const actual = catalogueHit(ids, model) || model;
    const match = catalogueHit(models.filter(e => e.available !== false).map(e => e.id), actual);
    const listed = models.find(e => e.id === match);
    const window = listed?.contextWindow ?? catalog?.fallbackWindow(s.agent);
    return window ? { ...window, model: listed?.id ?? model } : null;
  }
  function compatibleContextLimit(window) {
    // ACP reports the CLI's nominal size, which may be a built-in default.
    if (window?.source === 'acp') return null;
    return window && !window.stale && (window.precision === 'exact' || window.source === 'configured') ? window.limit : null;
  }
  function contextLimit(s) { return compatibleContextLimit(contextWindow(s)); }
  function matchingContextUsage(s, profile) {
    const usage = s.context;
    return !!s.cliModel && usage?.model === s.cliModel && !!usage.profile && usage.profile === profile &&
      Number.isSafeInteger(usage.tokens) && usage.tokens >= 0 && (usage.at == null || usage.at <= Date.now());
  }

  function contextReportScope(s, model, profile) {
    const actor = config.agents[s.agent];
    return {
      turn: s.turnCount ?? 0,
      identity: JSON.stringify([model, profile]),
      environment: JSON.stringify([followupScope(s),
        s.mcpStatus, s.mcpInclude, s.providerTools, s.allowedTools, s.grantsOnce, s.includeDirs, s.readOnly,
        s.investigationOnly, s.workflow?.intent, s.role, s.acpRecovery?.state, s.interrupted?.reason,
        actor?.mcpExclude, actor?.settings?.tools, actor?.settings?.mcpServers, config.agentMcpServers,
        db.prefs?.allowedToolsByWorkspace?.[s.workspaceId], actor?.contextCommand]),
      state: JSON.stringify([s.turnCount, s.context?.at, s.status, s.compression?.turn, s.compression?.state]),
    };
  }

  function cachedContextReport(records, scope, detail, running = false) {
    if (!records) return { cached: null, stale: false };
    const candidates = detail === undefined ? [...records.values()].sort((a, b) => b.at - a.at)
      : detail ? [records.get(true), records.get(false)] : [records.get(false)];
    const sameModel = candidates.filter(item => item?.identity === scope.identity);
    const matching = sameModel.filter(item => item.environment === scope.environment);
    // Previous-turn rows are display-only. Never feed their usage back into the live gauge.
    const cached = matching.find(item => item.state === scope.state)
      ?? (running ? matching.find(item => item.turn === scope.turn - 1) : null);
    return { cached, stale: !!sameModel.length && (!cached || cached.state !== scope.state || !freshReport(cached.at)) };
  }

  function nativePolicyKey(s, profile) {
    return s.cliModel && profile ? JSON.stringify([s.cliModel.toLowerCase(), profile]) : null;
  }

  function nativeContextPolicy(s, profile) {
    const key = nativePolicyKey(s, profile);
    const policy = key ? db.agentMeta[s.agent]?.nativeContextPolicies?.[key] ?? null : null;
    return policy && policy.policyAt > Date.now() ? { ...policy, policyStale: true } : policy;
  }

  function rememberNativeContextPolicy(s, report, profile) {
    const { effective, reserve, thresholds, nativeAuto, nativeAutoReported, displays, policyPrecision } = report;
    if (effective == null && !nativeAutoReported && !Object.values(thresholds).some(value => value != null)) return;
    const key = nativePolicyKey(s, profile);
    if (!key) return;
    const actor = db.agentMeta[s.agent] ??= {};
    const policies = new Map(Object.entries(actor.nativeContextPolicies ?? {}));
    const saved = policies.get(key);
    const previous = saved?.policyAt > Date.now() ? null : saved;
    const effectiveChanged = effective != null && previous?.effective != null && effective !== previous.effective;
    const next = {
      effective: effective ?? previous?.effective ?? null,
      reserve: reserve ?? (effectiveChanged ? null : previous?.reserve) ?? null,
      thresholds: {
        warn: thresholds.warn ?? (effectiveChanged ? null : previous?.thresholds?.warn) ?? null,
        auto: thresholds.auto ?? (effectiveChanged || nativeAutoReported && nativeAuto !== true ? null : previous?.thresholds?.auto) ?? null,
        hard: thresholds.hard ?? (effectiveChanged ? null : previous?.thresholds?.hard) ?? null,
      },
      nativeAuto: nativeAutoReported ? nativeAuto : previous?.nativeAuto ?? null,
      displays: { ...(effectiveChanged ? {} : previous?.displays), ...displays },
      policyScope: 'active', policyAt: Date.now(), policyStale: false, policyPrecision: policyPrecision ?? previous?.policyPrecision ?? null,
    };
    for (const [field, value] of Object.entries({ effective: next.effective, reserve: next.reserve, ...next.thresholds })) {
      if (value == null || !displays[field] && value !== (previous?.thresholds?.[field] ?? previous?.[field])) delete next.displays[field];
    }
    policies.delete(key);
    policies.set(key, next);
    actor.nativeContextPolicies = Object.fromEntries([...policies].slice(-64));
    store.save();
  }

  function contextPolicy(native, snapshot) {
    const report = !snapshot.stale ? snapshot.cached?.report : null;
    if (native) return { ...native, tier: snapshot.cached?.source === 'cli-session' ? report?.tier ?? null : null };
    if (!report) return {};
    const { effective, reserve, thresholds, tier, policyPrecision, nativeAuto, displays } = report;
    return { effective, reserve, thresholds, tier, policyScope: 'estimate', policyAt: snapshot.cached.at,
      policyPrecision, policyStale: false, nativeAuto, displays };
  }

  function sessionContextGauge(live, policy, snapshot) {
    const report = !snapshot.stale ? snapshot.cached?.report : null;
    const active = snapshot.cached?.source === 'cli-session' && report && !report.startup;
    const used = live ? live.tokens : active ? report.used : null;
    const estimatedUsed = !active && report ? snapshot.cached.breakdown.estimatedUsed : null;
    const gauge = contextGauge({ used, estimatedUsed, policy });
    if (active && !live && used != null && report.usedStep > 1) gauge.rounded = true;
    return gauge;
  }

  // Один снимок на чтение. Между запросами профиль и состав инструментов могут измениться.
  function snapshotFor(s, batch = {}) {
    if (s.cliModel == null && s.model == null && !Object.hasOwn(batch, 'defaultModel')) batch.defaultModel = contextModel(s);
    const model = s.cliModel ?? s.model ?? batch.defaultModel;
    const window = contextWindow(s, model, batch);
    const records = contextReports.get(s.id);
    const profile = s.cliModel || records ? catalog?.windowProfile(s.agent) : null;
    const live = matchingContextUsage(s, profile) ? s.context : null;
    const scope = records && contextReportScope(s, model, profile);
    const snapshot = cachedContextReport(records, scope);
    const native = nativeContextPolicy(s, profile);
    let policy = contextPolicy(native, snapshot);
    if (live && !native && records && !policy.nativeAuto) {
      // Reuse only the threshold for this session and tool configuration, never the helper's usage.
      const detail = records.get(true);
      if (detail?.identity === scope.identity && detail.environment === scope.environment && detail.report.nativeAuto &&
          freshReport(detail.at) && policy.nativeAuto !== false) {
        policy = contextPolicy(null, { cached: detail });
      }
    }
    const gauge = sessionContextGauge(live, policy, snapshot);
    return { model, window, live, policy, gauge, records, scope };
  }

  function contextView(s, batch) {
    const { window, live, policy, gauge } = snapshotFor(s, batch);
    const { profile: _profile, ...usage } = s.context ?? {};
    return {
      contextWindow: window && { ...window, nominal: window.limit, ...policy },
      contextLimit: compatibleContextLimit(window),
      ...(s.context ? { context: usage } : {}),
      contextMatchesWindow: !!live, contextGauge: gauge,
    };
  }

  function contextReport(s, detail) {
    const { model, window, live, policy, gauge, records, scope } = snapshotFor(s);
    const { cached, stale } = cachedContextReport(records, scope, detail, s.status === 'running');
    const report = cached?.report;
    const nominalFromAcp = window?.source === 'acp' && !window.stale && report?.nominalPrecision !== 'exact';
    const active = cached?.source === 'cli-session' && !report.startup;
    const breakdown = report ? { ...cached.breakdown, used: (!stale ? live?.tokens : null) ?? (active ? report.used ?? null : null) }
      : { limit: window?.limit ?? null, used: live?.tokens ?? null, free: null, estimatedUsed: null, estimatedFree: null, items: [], partial: true, unaccounted: null };
    if (active) Object.assign(breakdown, { estimatedUsed: null, estimatedFree: null, free: report.effective != null ? report.free : null });
    return {
      model, detail: cached ? cached.detail : detail, source: cached?.source ?? (window ? 'catalogue' : null),
      at: cached?.at ?? window?.at ?? null, stale: !!stale || !cached && !!window?.stale,
      scope: active ? 'active' : report ? 'estimate' : 'unknown', precision: report?.precision ?? window?.precision ?? null,
      nominal: nominalFromAcp ? window.limit : report?.nominal ?? window?.limit ?? null,
      nominalPrecision: nominalFromAcp ? window.precision : report?.nominalPrecision ?? window?.precision ?? null,
      effective: report?.effective ?? policy.effective ?? null, policyPrecision: report?.policyPrecision ?? policy.policyPrecision ?? null,
      reserve: report?.reserve ?? policy.reserve ?? null, thresholds: report?.thresholds ?? policy.thresholds ?? { warn: null, auto: null, hard: null },
      displays: report?.displays ?? policy.displays ?? {},
      gauge,
      ...(report?.freeApproximate && { freeApproximate: true }),
      ...(report?.cachedPrefixApproximate && { cachedPrefixApproximate: true }),
      tier: report?.tier ?? null, usageAt: (cached && stale ? null : live?.at) ?? (active && report.used != null ? cached.at : null),
      ...breakdown,
    };
  }

  function rememberContextReport(s, detail, scope, report, source) {
    const records = contextReports.get(s.id) ?? new Map();
    // Сумма по дереву элементов постоянна для отчёта, текущий расход берём при чтении.
    records.set(detail, { ...scope, detail, at: Date.now(), report, source, breakdown: contextBreakdown(report, null) });
    contextReports.delete(s.id);
    contextReports.set(s.id, records);
    while (contextReports.size > 128) contextReports.delete(contextReports.keys().next().value);
  }

  function nativeContextOutput(s, r) {
    const command = config.agents[s.agent]?.contextCommand ?? launchers[s.launcherId]?.defaults.contextCommand;
    const item = r.lastItems?.length === 1 && r.lastItems[0];
    const text = item?.text?.trim();
    const defaults = launchers[s.launcherId]?.defaults;
    const detail = !!text && (text === `${command} detail` || command === defaults?.contextCommand && text === defaults?.contextDetailCommand);
    if (!command || item?.from !== 'user' || text !== command && !detail ||
        !s.cliModel || r.compressing || r.recoveringAcp ||
        s.context?.turn === r.turn || r.cur?.tools?.size) return;
    const textOutput = r.cur?.assistant?.text ?? store.messages(s.id).findLast(m => m.kind === 'assistant' && m.turn === r.turn)?.text;
    const report = parseContextUsage(textOutput);
    if (report?.model?.toLowerCase() !== s.cliModel.toLowerCase()) return;
    return { command, detail, report };
  }

  // A local /context response contains no model inference. Only a parsed,
  // same-model report can explain the absent usage receipt. A real receipt wins.
  function measurementOnly(s, r, event) {
    if (!r.cur?.acpUsage || s.launcherId !== 'gigacode' || event.type !== 'result' ||
        event.deliveryCompleted !== true || event.isError || event.turnLimit || event.workspaceDenied ||
        event.tokensIn || event.tokensOut || event.tokenSteps?.length) return false;
    const output = nativeContextOutput(s, r);
    if (!output) return false;
    r.cur.localMeasurement = output;
    const { report } = output;
    const prior = r.cur.previousMeasurement;
    const step = report.usedStep ?? 1;
    if (!report.startup && report.used != null && prior?.stepMeasured && prior.turn < r.turn &&
        prior.model === s.cliModel && prior.profile && prior.profile === catalog?.windowProfile(s.agent) &&
        prior.tokens === prior.lastTurn?.input && Math.round(prior.tokens / step) * step === report.used) {
      s.context = prior;
    }
    return true;
  }

  function captureNativeContext(s, r, res) {
    if (res.error || res.stopped || !res.sawResult) return;
    const output = r.cur?.localMeasurement ?? nativeContextOutput(s, r);
    if (!output) return;
    const { detail, command, report } = output;
    const profile = catalog?.windowProfile(s.agent);
    rememberContextReport(s, detail, contextReportScope(s, s.cliModel, profile), report, 'cli-session');
    if (command === '/context') rememberNativeContextPolicy(s, report, profile);
    if (report.nominal) catalog?.rememberWindow(s.agent, s.cliModel, {
      limit: report.nominal, precision: report.nominalPrecision, detail,
      effective: report.effective, reserve: report.reserve, thresholds: report.thresholds, tier: report.tier, policyPrecision: report.policyPrecision,
    }, profile);
  }

  // Сохраняем результат только для того же чата, модели и набора инструментов.
  function prepareMeasurement(s, detail, command) {
    const model = contextModel(s);
    if (!model) fail(409, 'CLI ещё не подтвердил модель чата');
    const profile = catalog?.windowProfile(s.agent, true);
    const ids = catalog?.known(s.agent);
    const actual = ids?.size ? catalogueHit(ids, model) : s.cliModel;
    if (!actual) fail(409, 'Модель не определена однозначно в каталоге');
    const prompt = detail ? `${command.trim()} detail` : command;
    const capability = JSON.stringify([profile, db.agentMeta[s.agent]?.version ?? null, prompt]);
    const unavailable = 'Headless-команда подтверждает выполнение, но не возвращает чисел. Разбивку можно получить командой /context detail в CLI.';
    if (db.contextProbeUnsupported?.[capability] > Date.now()) fail(502, unavailable);
    const scope = contextReportScope(s, model, profile);
    const key = JSON.stringify([s.id, scope.identity, scope.environment, scope.state, detail]);

    function accept(output) {
      const report = parseContextUsage(output);
      if (!report && /^Command executed successfully\.$/u.test(output.trim())) {
        const current = Object.entries(db.contextProbeUnsupported ?? {}).filter(([, until]) => until > Date.now());
        db.contextProbeUnsupported = Object.fromEntries([...current.slice(-127), [capability, Date.now() + 3600000]]);
        store.save();
        fail(502, unavailable);
      }
      if (!report?.model) fail(502, 'CLI не сообщил окно с именем модели');
      const observed = ids?.size ? catalogueHit(ids, report.model) : report.model;
      if (observed?.toLowerCase() !== actual.toLowerCase()) fail(409, 'CLI сообщил окно другой модели');
      const latest = contextReportScope(s, contextModel(s), catalog?.windowProfile(s.agent, true));
      if (!db.sessions.includes(s) || latest.identity !== scope.identity || latest.environment !== scope.environment || latest.state !== scope.state)
        fail(409, 'Модель, инструменты или контекст чата изменились во время замера');
      if (report.nominal && !catalog?.rememberWindow(s.agent, actual, {
        limit: report.nominal, precision: report.nominalPrecision, detail,
        effective: report.effective, reserve: report.reserve, thresholds: report.thresholds, tier: report.tier, policyPrecision: report.policyPrecision,
      }, profile)) fail(409, 'Профиль CLI изменился во время проверки окна');
      rememberContextReport(s, detail, scope, report, 'cli-helper');
      s.contextLimit = contextLimit(s);
    }
    return { key, prompt, actual, accept };
  }

  function compactionContext(s, acp) {
    const { window, live, policy } = snapshotFor(s);
    const limit = compatibleContextLimit(window);
    const measured = !!live && (!acp || live.stepMeasured === true) && window?.precision === 'exact' &&
      limit > 0 && ['catalogue', 'context-command'].includes(window.source) &&
      (!s.model || catalogueHit([s.cliModel], s.model));
    // A helper's auto signal guards against duplicate compression. Only the active CLI sets numeric thresholds.
    const nativeAuto = policy.nativeAuto === true;
    const active = policy.policyScope === 'active' && !policy.policyStale;
    const usable = active && policy.effective > 0 ? Math.min(limit, policy.effective) : limit;
    const boundary = active && nativeAuto && policy.thresholds?.auto > 0 ? Math.min(usable, policy.thresholds.auto) : usable;
    return { limit, nativeAuto, checkpoint: !!measured && live.tokens >= 0.75 * boundary,
      high: !!measured && live.tokens >= 0.85 * usable };
  }

  return { contextView, contextReport, contextLimit,
    compactionContext, captureNativeContext, measurementOnly, prepareMeasurement };
}
