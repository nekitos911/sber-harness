import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseContextUsage, contextBreakdown, contextGauge } from '../server/context-usage.js';

// GigaCode's own «/context» before any API response: a window line and the start-up sections only
const STARTUP = `## Context Usage\x20\x20
\x20\x20
*No API response yet. Send a message to see actual usage.*\x20\x20
\x20\x20
**Estimated pre-conversation overhead**\x20\x20
Model: DeepSeek-V4.1-Flash-1017  Context window: 262.1k tokens\x20\x20
\x20\x20
  System prompt                       5.2k tokens (2.0%)\x20\x20
  Built-in tools                     14.2k tokens (5.4%)\x20\x20
  Memory files                       17.6k tokens (6.7%)\x20\x20
  Skills                             13.6k tokens (5.2%)\x20\x20
  Startup context                     1.2k tokens (0.4%)\x20\x20
\x20\x20
*Run /context detail for per-item breakdown.*`;

test('the window and the sections of a /context answer', () => {
  const r = parseContextUsage(STARTUP);
  assert.equal(r.limit, 262100);
  assert.equal(r.model, 'DeepSeek-V4.1-Flash-1017');
  assert.equal(r.precision, 'approximate');
  assert.equal(r.used, null); // no spent total in this answer
  assert.deepEqual(r.items.map((x) => [x.label, x.tokens]), [
    ['System prompt', 5200], ['Built-in tools', 14200], ['Memory files', 17600], ['Skills', 13600], ['Startup context', 1200],
  ]);
});

test('a spent total and unknown sections still parse; no window line means no report', () => {
  const r = parseContextUsage(`${STARTUP.replace('*No API response yet. Send a message to see actual usage.*', '**Free space**: 200.0k tokens (76.3%)')}
  Conversation                        40k tokens (15.3%)  `);
  assert.equal(r.used, 62100); // the window (262.1k) minus the free space
  assert.equal(r.items.at(-1).label, 'Conversation');
  assert.equal(parseContextUsage('Готово, ничего про контекст'), null);
  assert.deepEqual(parseContextUsage('Context window: 262.1k tokens').items, []);
});

test('точное окно сохраняется без разбивки и без округления', () => {
  for (const size of ['262144', '262 144', '262\u00a0144', '262\u202f144', '262,144', '262.144', '262_144']) {
    const report = parseContextUsage(`**Модель:** Qwen4-35B\n**Контекстное окно:** ${size} токенов`);
    assert.equal(report.model, 'Qwen4-35B');
    assert.equal(report.limit, 262144);
    assert.equal(report.precision, 'exact');
    assert.deepEqual(report.items, []);
    assert.equal(contextBreakdown(report, null).used, null);
  }
  assert.equal(parseContextUsage('Context window: 1.2M tokens').limit, 1200000);
  assert.equal(parseContextUsage('Context window: 262 14 tokens'), null);
  assert.equal(parseContextUsage('Model: Qwen4-35B  Context window: 262144 tokens\nModel: GLM-5.3-Flash'), null);
  assert.equal(parseContextUsage('Model: Qwen4-35B  Context window: 262144 tokens\nContext window: 262000'), null);
});

test('экранированный подробный отчёт сохраняет вложенность, неизвестные категории и политику окна', () => {
  const report = parseContextUsage([
    '\x1b[32mМодель: Qwen4-35B\x1b[0m',
    'Номинальное окно: 262 144 токенов',
    'Эффективное окно: 258 048 токенов',
    'Резерв: 4 096 токенов',
    'Порог предупреждения: 200 000 токенов',
    'Порог автосжатия: 225 000 токенов',
    'Жёсткий предел: 258 048 токенов',
    'Уровень контекста: extended',
    '**Свободное место:** 248 048 токенов',
    '  Инструменты   7 000 токенов (2,7%)',
    '    mcp__harness__inspect_context   120 токенов',
    '    Навыки   2 000 токенов',
    '      superpowers:review   400 токенов',
    '  Файлы памяти   2 000 токенов',
    '    AGENTS.md   1 800 токенов',
    '  Новая категория   1 000 токенов',
  ].join('\n'));
  assert.equal(report.nominal, 262144);
  assert.equal(report.effective, 258048);
  assert.equal(report.reserve, 4096);
  assert.deepEqual(report.thresholds, { warn: 200000, auto: 225000, hard: 258048 });
  assert.equal(report.tier, 'extended');
  assert.equal(report.items[0].children[1].children[0].tokens, 400);
  assert.equal(report.items[1].children[0].label, 'AGENTS.md');
  assert.equal(report.items[2].label, 'Новая категория');
  const view = contextBreakdown(report, 84000);
  assert.equal(view.estimatedUsed, 10000);
  assert.equal(view.estimatedFree, 248048);
  assert.equal(view.used, 84000);
  assert.equal(view.free, null);
  assert.equal(view.unaccounted, 0);
});

test('обычный и подробный живые отчёты GLM 26.11.141 сохраняют категории и пороги', () => {
  const load = (name) => parseContextUsage(fs.readFileSync(new URL(`./fixtures/gigacode-${name}-glm-26.11.141.live.txt`, import.meta.url), 'utf8'));
  const normal = load('context');
  const detail = load('context-detail');
  for (const report of [normal, detail]) {
    assert.equal(report.model, 'GLM-5.3-Flash');
    assert.equal(report.nominal, 262100);
    assert.equal(report.effective, 242100);
    assert.equal(report.reserve, 20000);
    assert.deepEqual(report.displays, { nominal: '262.1k', effective: '242.1k', warn: '163.5k', auto: '183.5k', hard: '239.1k' });
    assert.equal(report.tier, 'safe');
    assert.deepEqual(report.thresholds, { warn: 163500, auto: 183500, hard: 239100 });
    assert.equal(report.items.length, 5);
    assert.equal(contextBreakdown(report, null).estimatedUsed, 20333);
  }
  assert.equal(normal.items[1].children.length, 0);
  assert.equal(detail.items[1].children.length, 21);
  assert.equal(detail.items[1].children[0].tokens, 2700);
  assert.equal(detail.items[1].children.find(row => row.label === 'ask_user_question').display, '751');
  assert.equal(detail.items[3].children.length, 15);
  assert.equal(detail.items[3].children.at(-1).tokens, 0);
});

// Совпадающие проекции строк ACP /context и /context -d после ответа CodeAgent.
const contextAcp = fs.readFileSync(new URL('./fixtures/gigacode-context-acp-26.11.141.live.txt', import.meta.url), 'utf8');

test('GigaCode 26.11.141 отделяет округлённый номинал от точного эффективного окна с резервом', () => {
  const report = parseContextUsage(contextAcp);
  assert.equal(report.model, 'GigaCode');
  assert.deepEqual([report.nominal, report.nominalPrecision], [262100, 'approximate']);
  assert.deepEqual([report.limit, report.effective, report.reserve], [242144, 242144, 20000]);
  assert.deepEqual([report.precision, report.policyPrecision], ['exact', 'exact']);
  assert.deepEqual(report.displays, { nominal: '262.1k', effective: '242,144', reserve: '20,000' });
  assert.deepEqual([report.used, report.free, report.tier, report.startup], [17100, 205700, 'safe', false]);
  assert.equal(report.nativeAuto, null);
  assert.equal(report.items.length, 6);
  assert.deepEqual(parseContextUsage(contextAcp + '\n' + contextAcp), report);
  assert.deepEqual(parseContextUsage(contextAcp.replace('−', '-')), report);
  assert.equal(parseContextUsage(contextAcp + '\nEffective window: 245000'), null);
  const conflict = parseContextUsage(contextAcp + '\nReserve: 19956');
  assert.equal(conflict.reserve, null);
  assert.equal(conflict.partial, true);
  const invalid = parseContextUsage(contextAcp.replace('20,000 reserve', '1.5 reserve'));
  assert.equal(invalid.reserve, null);
  assert.equal(invalid.partial, true);
  // Free already excludes a buffer. Its complement cannot recover a missing Used.
  assert.equal(parseContextUsage(contextAcp.replace(/^Used.*$/mu, '')).used, null);
});

// Дополнительные строки из formatContextUsageText 26.11.141, числа для границ синтетические.
test('Cached prefix входит в Used, заголовок разбивки и повторные строки не расходуют токены', () => {
  const text = [
    '## Context Usage', 'Model: GigaCode  Context window: 262.1k tokens',
    'Used    900 tokens (0.3%)', '  └ Cached prefix    500 tokens (0.2%)', 'Free    220.0k tokens (83.9%)',
    '**Usage by category**', 'Built-in tools    600 tokens (0.2%)', 'Messages    200 tokens (0.1%)',
    '**Built-in tools**', '  └ read_file    123 tokens (0.0%)',
  ].join('\n');
  const report = parseContextUsage(text);
  assert.deepEqual(report.items.map(row => row.label), ['Built-in tools', 'Messages']);
  assert.equal(report.items[0].children[0].tokens, 123);
  assert.equal(report.cachedPrefix, 500);
  const view = contextBreakdown(report, null);
  assert.equal(view.cachedPrefix, 500);
  assert.equal(view.unaccounted, 100);
  assert.deepEqual(parseContextUsage(text + '\n' + text), report);
  assert.equal(parseContextUsage(text.replace('500 tokens', '901 tokens')).cachedPrefix, null);
  assert.equal(parseContextUsage(text.replace('500 tokens', '0 tokens')).cachedPrefix, 0);
  const conflict = parseContextUsage(text + '\nCached prefix: 501\nUsed: 901');
  assert.equal(conflict.partial, true);
  assert.equal(conflict.cachedPrefix, null);
  assert.equal(conflict.used, null);
});

test('оценка CLI возможна и с перепиской, и при наличии строки Used', () => {
  const estimate = parseContextUsage([
    '*No provider usage yet. These are local estimates, including the conversation.*',
    '**Estimated usage, including the conversation**',
    'Model: GigaCode  Context window: 262.1k tokens', 'Messages    312 tokens (0.1%)',
  ].join('\n'));
  assert.equal(estimate.startup, true);
  assert.equal(estimate.items[0].label, 'Messages');
  assert.equal(contextBreakdown(estimate, null).estimatedUsed, 312);
  const pending = parseContextUsage('*Token usage is estimated until provider usage is received.*\n' + contextAcp);
  assert.equal(pending.startup, true);
  assert.equal(contextBreakdown(pending, null).estimatedUsed, 17100);
});

test('в живых карточках моделей точное число отделено от округлённого суффикса', () => {
  const projection = fs.readFileSync(new URL('./fixtures/gigacode-model-cards-26.11.141.live.txt', import.meta.url), 'utf8');
  const displayed = [...projection.matchAll(/^\d+\. ([\w.-]+-262k) \(([\w.-]+)\)$/gmu)];
  const windows = projection.split(/^\d+\.\s*$/mu).slice(1).map(parseContextUsage);
  assert.equal(new Set(displayed.map((entry) => entry[2])).size, 6);
  assert.deepEqual(windows.map(window => [window.nominal, window.precision]), Array.from({ length: 6 }, () => [262144, 'exact']));
});

test('живой headless-ответ подтверждает команду, но не содержит измерения', () => {
  const capture = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode-context-detail-headless-26.11.141.live.json', import.meta.url), 'utf8'));
  const result = capture.at(-1);
  assert.equal(result.duration_api_ms, 0);
  assert.equal(result.stats.tools.totalCalls, 0);
  assert.equal(parseContextUsage(result.result), null);
});

test('новая незнакомая секция дерева не становится дочерней строкой предыдущей', () => {
  const report = parseContextUsage('Model: qwen-test Context window: 262144 tokens\nSkills\n  └ plan   500 tokens\nOther extras\n  └ plug    100 tokens');
  assert.deepEqual(report.items.map(row => [row.label, row.tokens, row.children[0].label]), [
    ['Skills', 500, 'plan'], ['Other extras', 100, 'plug'],
  ]);
});

test('gauge различает нативное авто, выключенный режим и оценку из отдельной сессии', () => {
  const report = parseContextUsage('Model: qwen-test Context window: 262.1k tokens\nEffective window: 242.1k tokens\nWarn threshold: 163.5k tokens\nAuto threshold: 183.5k tokens\nHard threshold: 239.1k tokens');
  const estimate = { ...report, policyScope: 'estimate' };
  assert.deepEqual(contextGauge({ estimatedUsed: 20300, policy: estimate }), {
    used: 20300, limit: 183500, basis: 'auto', remaining: 163200, percent: 11.1, level: 'safe', estimated: true, limitDisplay: '183.5k',
  });
  assert.deepEqual(contextGauge({ used: 85000, estimatedUsed: 20300, policy: estimate }), {
    used: 85000, limit: 183500, basis: 'auto', remaining: 98500, percent: 46.3, level: 'safe', estimated: false, limitDisplay: '183.5k',
  });
  assert.equal(contextGauge({ used: 85000, policy: { ...estimate, nativeAuto: false } }).limit, null);
  assert.equal(contextGauge({ used: 85000, policy: { ...estimate, policyStale: true } }).limit, null);
  const disabled = parseContextUsage('Context window: 262144 tokens\nEffective window: 242144 tokens\nAuto threshold: 183500 tokens\nАвтосжатие: выключено');
  assert.equal(disabled.nativeAuto, false);
  assert.equal(contextGauge({ used: 190000, policy: { ...disabled, policyScope: 'active' } }).limit, 242144);
  assert.equal(parseContextUsage('Context window: 262144 tokens\nAuto threshold  off').nativeAuto, false);
  assert.equal(parseContextUsage('Context window: 262144 tokens\nAuto threshold: 180000 tokens (disabled)').nativeAuto, false);
  assert.equal(parseContextUsage('Context window: 262144 tokens\nAuto threshold: 180000 tokens\nAuto-compaction: unknown').nativeAuto, null);
  const active = { ...report, policyScope: 'active' };
  assert.equal(contextGauge({ used: 163500, policy: active }).level, 'warn');
  assert.equal(contextGauge({ used: 183500, policy: active }).level, 'auto');
  assert.equal(contextGauge({ used: 239100, policy: active }).level, 'hard');
  assert.equal(contextGauge({ used: 0, policy: { ...active, nativeAuto: null } }).limit, 242100);
  assert.equal(contextGauge({ used: 0, policy: { ...active, policyStale: true } }).limit, null);
});

test('helper estimates never account for active conversation tokens', () => {
  const b = contextBreakdown(parseContextUsage(STARTUP), 60000);
  assert.equal(b.limit, 262100);
  assert.equal(b.used, 60000);
  assert.equal(b.estimatedUsed, 51800);
  assert.equal(b.partial, true);
  assert.equal(b.unaccounted, null);
  const withConversation = contextBreakdown(parseContextUsage(STARTUP), 400000);
  assert.equal(withConversation.unaccounted, null);
  const full = contextBreakdown(parseContextUsage(`${STARTUP.replace('*No API response yet. Send a message to see actual usage.*', '**Free space**: 200.0k tokens (76.3%)')}
  Conversation                        40k tokens (15.3%)  `), null);
  assert.equal(full.partial, true);
  assert.equal(full.used, null);
  assert.equal(full.estimatedUsed, 62100);
  assert.equal(full.unaccounted, null);
  assert.deepEqual(full.items.at(-1), { label: 'Conversation', tokens: 40000, display: '40k', share: 15.3, children: [] });
});
