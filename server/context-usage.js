import { stripVTControlCharacters } from 'node:util';
import { redactHistory } from './acp-recovery.js';

const NUMBER = String.raw`(\d{1,3}(?:[.,_'’ \u00a0\u202f]\d{3})+|\d+(?:[.,]\d+)?)\s*([kKкКmMмМ]?)`;
const TOKENS = String.raw`(?:tokens?|токен(?:ов|а|ы)?)`;
const MODEL = String.raw`(?:Model|Current model|Модель|Текущая модель)\s*:\s*([\w./-]+)`;
const TOTAL_RE = new RegExp(String.raw`^(?:${MODEL}\s+)?(?:Context window|Контекстное окно|Окно контекста|Размер контекстного окна)\s*:\s*${NUMBER}(?:\s*${TOKENS})?\s*$`, 'iu');
const MODEL_RE = new RegExp(String.raw`^${MODEL}\s*$`, 'iu');
const SIZE_RE = new RegExp(String.raw`^${NUMBER}$`, 'u');
const COUNT_RE = new RegExp(String.raw`^${NUMBER}(?:\s*${TOKENS})?(?:\s*\((\d+(?:[.,]\d+)?)\s*%\))?\s*$`, 'iu');
const WINDOW_RESERVE_RE = new RegExp(String.raw`\(window\s*[−-]\s*${NUMBER}\s+reserve\)$`, 'iu');
const ROW_RE = new RegExp(String.raw`^(.+?)(?:\s{2,}|\s*[.…]{2,}\s*|\s*:\s*(?=\d)|\s+(?=${NUMBER}\s*${TOKENS}))(.+)$`, 'iu');
const METRICS = {
  nominal: /^(?:nominal (?:context )?window|nominal context limit|номинальное (?:контекстное )?окно|номинальный (?:размер|лимит))$/iu,
  effective: /^(?:effective (?:context )?window|effective (?:context )?limit|usable (?:context|window)|эффективное (?:контекстное )?окно|эффективный лимит)$/iu,
  reserve: /^(?:reserve|reserved(?: tokens)?|output reserve|context reserve|резерв(?: токенов)?|зарезервировано)$/iu,
  warn: /^(?:warn(?:ing)? threshold|warn(?:ing)? limit|порог предупреждения)$/iu,
  auto: /^(?:auto[- ]?compact(?:ion)? threshold|auto threshold|порог авто(?:компакции|сжатия)|порог автоматического сжатия)$/iu,
  hard: /^(?:hard (?:limit|threshold)|ж[её]сткий (?:предел|лимит))$/iu,
  used: /^(?:used(?: tokens| space)?|total (?:used|usage)|context usage|занято(?: токенов)?|использовано(?: токенов)?|итого расход)$/iu,
  cachedPrefix: /^cached prefix$/iu,
  free: /^(?:free(?: space| tokens)?|available(?: tokens)?|remaining (?:space|tokens)|свободно(?: токенов)?|свободное место|доступно(?: токенов)?)$/iu,
};
const TIER_RE = /^(?:tier|(?:current|context|model) tier|(?:текущий )?уровень(?: контекста| модели)?)$/iu;
const AUTO_SWITCH_RE = /^(?:auto[- ]?compact(?:ion)?|auto(?:matic)? (?:compaction|compression)|автосжатие|автокомпакция|автоматическое сжатие)$/iu;
const AUTO_OFF_RE = /^(?:disabled|off|отключено?|выключено?|не включено)$/iu;
const AUTO_ON_RE = /^(?:enabled|on|включено?)$/iu;
const AUTO_UNKNOWN_RE = /^(?:unknown|unavailable|n\/a|неизвестно|нет данных)$/iu;
const AUTO_SUFFIX_RE = /\s+\((disabled|off|enabled|on|отключено?|выключено?|включено?)\)\s*$/iu;
const HEADING_RE = /^(?:#{1,6}\s+|\*\*)(.+?)\*{0,2}\s*$/u;
const cleanLabel = (label) => redactHistory(label.replace(/[*`]/g, '').trim()).slice(0, 240);
const normalizedLabel = (label) => label.toLowerCase().replace(/\s*(?:details?|подробности|разбивка)\s*$/iu, '').trim();

/** "5.2k" | "262,1k" | "1.2M" -> tokens; plain digits count as tokens. */
export function parseTokenCount(value, unit = '') {
  const u = String(unit ?? '').toLowerCase();
  const raw = String(value).trim();
  const grouped = /^\d{1,3}(?:[.,_'’ \u00a0\u202f]\d{3})+$/u.test(raw);
  const n = Number(grouped && (!u || /[_'’\s]/u.test(raw) || /[.,].*[.,]/u.test(raw))
    ? raw.replace(/\D/g, '') : raw.replace(',', '.'));
  const count = u ? Math.round(n * ({ k: 1000, к: 1000, m: 1000000, м: 1000000 }[u] ?? NaN)) : n;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export function parseContextWindow(value) {
  const match = SIZE_RE.exec(String(value ?? '').trim());
  const limit = match && parseTokenCount(match[1], match[2]);
  return limit > 0 ? { limit, precision: match[2] ? 'approximate' : 'exact' } : null;
}

export function parseContextUsage(text) {
  const plainText = stripVTControlCharacters(String(text ?? ''));
  const lines = plainText.split(/\r?\n/u);
  const metrics = {};
  let model = null;
  let tier = null;
  let autoSwitch;
  let hasInlineReserve = false;
  let group = null;
  let partial = false;
  let count = 0;
  const items = [];
  const stack = [];

  function autoMode(value) {
    if (AUTO_OFF_RE.test(value)) autoSwitch = false;
    else if (AUTO_ON_RE.test(value) && autoSwitch !== false) autoSwitch = true;
    else if (AUTO_UNKNOWN_RE.test(value) && autoSwitch !== false) autoSwitch = null;
  }

  function metric(key, value) {
    const inlineReserve = key === 'effective' && WINDOW_RESERVE_RE.exec(value);
    if (inlineReserve) value = value.slice(0, inlineReserve.index).trimEnd();
    if (key === 'auto') {
      autoMode(value);
      const state = AUTO_SUFFIX_RE.exec(value);
      if (state) {
        autoMode(state[1]);
        value = value.slice(0, state.index);
      }
    }
    const parsed = COUNT_RE.exec(value);
    if (!parsed) return;
    const tokens = parseTokenCount(parsed[1], parsed[2]);
    if (tokens == null || !tokens && (key === 'nominal' || key === 'effective')) return;
    const precision = parsed[2] ? 'approximate' : 'exact';
    const previous = metrics[key];
    if (previous && (previous.tokens !== tokens || previous.precision !== precision)) {
      if (key === 'nominal' || key === 'effective') return false;
      metrics[key] = { conflict: true };
      partial = true;
      return;
    }
    metrics[key] = { tokens, precision, display: parsed[1] + parsed[2] };
    if (inlineReserve) {
      hasInlineReserve = true;
      if (!metric('reserve', inlineReserve[1] + inlineReserve[2])) partial = true;
    }
    return true;
  }

  function readField(label, value) {
    if (AUTO_SWITCH_RE.test(label)) {
      autoMode(value);
      return true;
    }
    const key = Object.keys(METRICS).find(name => METRICS[name].test(label));
    if (key) return metric(key, value) !== false;
    if (!TIER_RE.test(label)) return null;
    tier = cleanLabel(value).slice(0, 80) || null;
    return true;
  }

  for (const [index, line] of lines.entries()) {
    const plain = line.replace(/[*`]/g, '').trim();
    const total = TOTAL_RE.exec(plain);
    const identifier = total?.[1] ?? MODEL_RE.exec(plain)?.[1];
    if (identifier) {
      if (model && model.toLowerCase() !== identifier.toLowerCase()) return null;
      model = identifier;
    }
    if (total) {
      if (metric('nominal', total[2] + total[3]) === false) return null;
      // A repeated report can follow a detail section in the same response.
      group = null;
      stack.length = 0;
      continue;
    }
    const field = /^([^:]+):\s*(.+)$/u.exec(plain.replace(/^[-•]\s+/u, ''));
    if (field) {
      const read = readField(field[1].trim(), field[2]);
      if (read === false) return null;
      if (read === true) continue;
    }
    const table = plain.startsWith('|') && plain.endsWith('|') ? plain.slice(1, -1).split('|').map(cell => cell.trim()) : null;
    const body = line.replace(/^(?:[\s│┃├└┬─┼]+|[-+•]\s+)+/u, '');
    const row = table?.length >= 2 ? [null, table[0], table[1] + (table[2]?.endsWith('%') ? ' (' + table[2] + ')' : '')] : ROW_RE.exec(body);
    const label = row ? cleanLabel(row[1]) : null;
    if (label) {
      const read = readField(label, row.at(-1).trim());
      if (read === false) return null;
      if (read === true) continue;
    }
    const value = row && COUNT_RE.exec(row.at(-1).trim());
    if (!value) {
      const heading = HEADING_RE.exec(line.trim());
      const knownGroup = items.find(item => normalizedLabel(item.label) === normalizedLabel(plain));
      const treeHeading = /^\S/u.test(line) && /^\s+[│┃├└]/u.test(lines[index + 1] ?? '');
      if (knownGroup || (heading || treeHeading) && !field || /^compaction thresholds$/iu.test(plain)) {
        stack.length = 0;
        const label = cleanLabel(heading?.[1] ?? plain);
        group = /^(?:context usage|usage by category|estimated usage, including the conversation|estimated pre-conversation overhead|compaction thresholds|оценка расхода|расход контекста|разбивка)$/iu.test(label)
          ? null : knownGroup ?? items.find(item => normalizedLabel(item.label) === normalizedLabel(label))
          ?? { label, tokens: null, share: null, children: [] };
      }
      continue;
    }
    const tokens = parseTokenCount(value[1], value[2]);
    if (tokens == null || !label) continue;
    if (++count > 300) { partial = true; break; }
    const indent = table ? 0 : Math.min(20, line.length - body.length);
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    if (group && !items.includes(group)) items.push(group);
    const parent = stack.at(-1)?.item ?? group;
    const rows = parent?.children ?? items;
    const item = rows.find(entry => normalizedLabel(entry.label) === normalizedLabel(label));
    if (item) {
      if (item.tokens == null) Object.assign(item, { tokens, display: value[1] + value[2] });
      else if (item.tokens !== tokens) partial = true;
      stack.push({ indent, item });
    } else {
      const item = { label, tokens, display: value[1] + value[2], share: value[3] ? Number(value[3].replace(',', '.')) : null, children: [] };
      rows.push(item);
      stack.push({ indent, item });
    }
  }
  const nominal = metrics.nominal?.tokens ?? null;
  const effective = metrics.effective?.tokens ?? null;
  const limit = effective ?? nominal;
  if (!limit) return null;
  const free = metrics.free?.tokens <= limit ? metrics.free.tokens : null;
  // In the inline format Free also excludes a buffer and the nominal window is rounded.
  // Keep the old derivations only for legacy reports without contradictory measurements.
  const used = metrics.used?.tokens ?? (!hasInlineReserve && !metrics.used && free != null ? limit - free : null);
  const reserve = metrics.reserve?.tokens ?? (!hasInlineReserve && !metrics.reserve &&
    nominal != null && effective != null && nominal >= effective ? nominal - effective : null);
  // Cached prefix is a subset of Used. Keep it out of both the category sum and the model policy.
  const cachedPrefix = used != null && metrics.cachedPrefix?.tokens <= used ? metrics.cachedPrefix.tokens : null;
  const thresholds = { warn: metrics.warn?.tokens ?? null, auto: metrics.auto?.tokens ?? null, hard: metrics.hard?.tokens ?? null };
  const limits = [metrics.effective, metrics.reserve, metrics.warn, metrics.auto, metrics.hard,
    reserve != null && !metrics.reserve ? metrics.nominal : null].filter(value => value?.precision);
  const policyPrecision = limits.length ? limits.some(value => value.precision === 'approximate') ? 'approximate' : 'exact' : null;
  function fillGroups(rows) {
    for (const row of rows) {
      fillGroups(row.children);
      if (row.tokens == null) row.tokens = accountedTokens(row.children);
    }
  }
  fillGroups(items);
  const displays = Object.fromEntries(['nominal', 'effective', 'reserve', 'warn', 'auto', 'hard']
    .filter(key => metrics[key]?.display).map(key => [key, metrics[key].display]));
  // Precision of decimal CLI abbreviations, e.g. 17.1k is rounded to hundreds.
  const step = metric => {
    const match = /^(?:\d+)(?:[.,](\d+))?([kкmм])$/iu.exec(metric?.display);
    if (!match) return 1;
    return Math.max(1, (/[kк]/iu.test(match[2]) ? 1000 : 1000000) / 10 ** (match[1]?.length ?? 0));
  };
  return { model, limit, precision: (metrics.effective ?? metrics.nominal).precision,
    nominal, nominalPrecision: metrics.nominal?.precision ?? null, effective, reserve,
    thresholds,
    nativeAuto: autoSwitch !== undefined ? autoSwitch : thresholds.auto > 0 ? true : thresholds.auto === 0 ? false : null,
    nativeAutoReported: autoSwitch !== undefined || !!metrics.auto,
    displays, tier, policyPrecision, used, cachedPrefix, free, items, partial,
    ...(metrics.used?.precision === 'approximate' && { usedStep: step(metrics.used) }),
    ...(metrics.free?.precision === 'approximate' && { freeApproximate: true }),
    ...(metrics.cachedPrefix?.precision === 'approximate' && { cachedPrefixApproximate: true }),
    startup: /no api response yet|no provider usage yet|token usage is estimated|estimated usage, including the conversation|estimated pre-conversation overhead|пока нет ответа от api|оценочные накладные расходы перед беседой/iu.test(plainText) };
}

const accountedTokens = (items) => items.reduce((sum, item) => sum + (item.tokens ?? accountedTokens(item.children)), 0);

export function contextBreakdown(report, total) {
  const accounted = accountedTokens(report.items);
  const unaccounted = !report.partial && report.used != null && report.used >= accounted ? report.used - accounted : null;
  return { limit: report.limit, used: total ?? null, free: null, items: report.items,
    cachedPrefix: report.cachedPrefix,
    estimatedUsed: report.used ?? (report.items.length ? accounted : null), estimatedFree: report.free,
    partial: unaccounted !== 0, unaccounted };
}

export function contextGauge({ used = null, estimatedUsed = null, policy = null } = {}) {
  const validUsage = value => Number.isSafeInteger(value) && value >= 0;
  const validLimit = value => validUsage(value) && value > 0;
  const live = validUsage(used);
  const current = live ? used : validUsage(estimatedUsed) ? estimatedUsed : null;
  const knownAuto = policy?.nativeAuto === true && validLimit(policy.thresholds?.auto);
  const applicable = policy && !policy.policyStale &&
    (policy.policyScope === 'active' || policy.policyScope === 'estimate' && (!live || knownAuto));
  const thresholds = applicable ? policy.thresholds ?? {} : {};
  const auto = applicable && knownAuto;
  const basis = auto ? 'auto' : 'effective';
  const limit = auto ? thresholds.auto : applicable && validLimit(policy.effective) ? policy.effective : null;
  let level = 'unknown';
  if (limit != null && current != null) {
    level = validLimit(thresholds.hard) && current >= thresholds.hard ? 'hard'
      : auto && current >= thresholds.auto ? 'auto'
        : validLimit(thresholds.warn) && current >= thresholds.warn ? 'warn' : 'safe';
  }
  const limitDisplay = limit != null ? policy.displays?.[basis] : null;
  return {
    used: current, limit, basis, remaining: limit != null && current != null ? Math.max(0, limit - current) : null,
    percent: limit != null && current != null ? Math.round((current / limit) * 1000) / 10 : null,
    level, estimated: !live && current != null,
    ...(limitDisplay ? { limitDisplay } : {}),
  };
}
