// Run with node test/browser/questions.mjs. HARNESS_TEST_CHROME selects Chromium and HARNESS_ASK_SHOTS saves screenshots.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { CODE_ROOT } from '../../server/config.js';
import { makeRepo, startTestServer } from '../helpers.js';

delete process.env.CONSOLE_MCP_SETTINGS;
delete process.env.CONSOLE_MCP_SECRETS;
delete process.env.HARNESS_MCP_SECRETS;
process.env.HARNESS_USER_SETTINGS = path.join(os.tmpdir(), 'harness-questions-unconfigured.json');
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-questions-browser-'));
const chromePath = process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const app = await startTestServer({
  user: { setupDone: true },
  agents: {
    mock: { firstEventTimeoutMs: 60000 },
    acpmock: { launcher: 'mock', transport: 'acp', taskPromptPresets: ['/review'], command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] },
  },
}, { dev: true });
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-extensions', '--no-default-browser-check', '--no-first-run', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore', windowsHide: true });
let chromeError;
chrome.on('error', (error) => { chromeError = error; });

async function until(label, probe) {
  for (let tryNumber = 0; tryNumber < 100; tryNumber++) {
    if (chromeError) throw chromeError;
    const value = await probe().catch(() => null);
    if (value) return value;
    await pause(100);
  }
  throw new Error('Timed out: ' + label);
}

let socket;
try {
  const marker = await until('isolated Chromium', () => fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'));
  const [port] = marker.trim().split(/\r?\n/);
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === 'page').webSocketDebuggerUrl);
  const listeners = new Map();
  const submissions = [];
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    listeners.get(message.id)?.(message);
    if (message.method === 'Network.requestWillBeSent' && /\/answer$/.test(message.params.request.url)) {
      const { url, postData } = message.params.request;
      submissions.push({ pathname: new URL(url).pathname, data: JSON.parse(postData) });
    }
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { listeners.delete(id); reject(new Error(method + ' timed out')); }, 5000);
    listeners.set(id, (reply) => {
      clearTimeout(timeout);
      listeners.delete(id);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  const key = async (name, virtualKey, { text, modifiers = 0, code = name } = {}) => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: virtualKey, modifiers, ...(text !== undefined ? { text } : {}) });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: virtualKey, modifiers });
  };
  const enter = (modifiers = 0) => key('Enter', 13, { text: '\r', modifiers });
  const width = (pixels) => call('Emulation.setDeviceMetricsOverride', { width: pixels, height: 900, deviceScaleFactor: 1, mobile: false });
  const batch = 'document.querySelector("form.ask-wizard[aria-label=\\"Вопросы агента\\"]")';
  const field = batch + '.querySelector("textarea")';
  const at = (text) => evaluate(batch + '?.querySelector(".ask-progress")?.textContent.trim() === ' + JSON.stringify(text));
  const buttons = (container, text) => evaluate('(() => { const el = [...' + container + '.querySelectorAll("button")].find((item) => item.textContent.trim() === ' + JSON.stringify(text) + '); if (!el) return false; el.click(); return true })()');
  const clickAria = (label) => evaluate('(() => { const button = [...document.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === ' + JSON.stringify(label) + '); if (!button || button.disabled) return false; button.click(); return true })()');
  const messages = async (id) => (await app.api('GET', '/api/sessions/' + id + '/messages')).body;
  const open = async (id) => {
    await until('chat state', () => evaluate('import("/src/store.ts").then((store)=>store.getState().sessions.some((x)=>x.id===' + JSON.stringify(id) + '))'));
    await evaluate('import("/src/store.ts").then((store)=>{store.setState({sidebar:false,panel:false});store.openSession(' + JSON.stringify(id) + '); return true})');
  };

  const chat = (await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', prompt: '#ask-batch', title: 'Вопросы ACP' })).body;
  const original = await until('native AskUserQuestion payload', async () => (await messages(chat.id)).find((item) => item.question?.parts?.length === 3));
  assert.deepEqual(original.question.parts.map((part) => [part.text, part.multiSelect]), [['Что проверяем?', false], ['Какие проверки запустить?', true], ['Что учесть?', false]]);
  await call('Network.enable');
  await width(1440);
  await call('Page.navigate', { url: app.srv.url });
  await open(chat.id);
  await until('first step', () => at('1 из 3'));
  assert.equal(await evaluate('document.querySelectorAll(".ask-text").length'), 1);
  assert.equal(await evaluate(batch + '.querySelectorAll("input[type=radio]").length'), 2);
  const takeQuestionShots = async (state) => {
    if (!process.env.HARNESS_ASK_SHOTS) return;
    const dir = path.resolve(process.env.HARNESS_ASK_SHOTS);
    await fs.mkdir(dir, { recursive: true });
    for (const pixels of [390, 1440]) {
      await width(pixels);
      for (const theme of ['dark', 'light']) {
        await evaluate('import("/src/store.ts").then((store)=>store.setState({theme:' + JSON.stringify(theme) + '}))');
        await until('theme ' + theme + ' at ' + pixels, () => evaluate(
          'document.documentElement.dataset.theme === ' + JSON.stringify(theme) + ' && innerWidth === ' + pixels));
        await pause(180);
        const screenshot = await call('Page.captureScreenshot', { format: 'png' });
        await fs.writeFile(path.join(dir, 'ask-' + state + '-' + theme + '-' + pixels + '.png'), Buffer.from(screenshot.data, 'base64'));
      }
    }
  };
  assert.equal(await evaluate(batch + '.querySelector("button[type=submit]") === null'), true);
  assert.equal(await evaluate(batch + '.querySelector("[role=radiogroup]") !== null'), true);
  await evaluate(batch + '.querySelectorAll("input[type=radio]")[0].focus()');
  await key('2', 50, { text: '2', code: 'Digit2' });
  assert.equal(await evaluate(batch + '.querySelectorAll("input[type=radio]")[1].checked'), true);
  await key('ArrowLeft', 37);
  assert.equal(await evaluate(batch + '.querySelectorAll("input[type=radio]")[0].checked'), true);
  await key('ArrowRight', 39);
  assert.equal(await evaluate(batch + '.querySelectorAll("input[type=radio]")[1].checked'), true);
  assert.equal(await evaluate(batch + '.querySelector(".ask-choice[data-selected] kbd").textContent'), '2');
  await takeQuestionShots('selected');
  await enter();
  await until('second step with keyboard', () => at('2 из 3'));
  assert.match(await evaluate(batch + '.querySelector("[aria-live]").textContent'), /Вопрос 2 из 3. Какие проверки запустить/);
  assert.equal(await evaluate('document.activeElement === ' + field), true);
  assert.equal(await evaluate(batch + '.querySelectorAll("input[type=checkbox]").length'), 2);
  for (let i = 0; i < 2; i++) {
    await evaluate(batch + '.querySelectorAll("input[type=checkbox]")[' + i + '].focus()');
    await key(' ', 32, { code: 'Space', text: ' ' });
  }
  assert.equal(await evaluate(batch + '.querySelectorAll("input:checked").length'), 2);
  await evaluate(field + '.focus()');
  await enter();
  await until('third step with keyboard', () => at('3 из 3'));
  await call('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
  await key('Enter', 13);
  assert.equal(await at('3 из 3'), true);
  assert.equal(submissions.length, 0, 'IME Enter must not submit');
  await call('Input.insertText', { text: '日本語' });
  assert.equal(await evaluate(field + '.value'), '日本語');
  const oneLine = await evaluate(field + '.clientHeight');
  await enter(8);
  await call('Input.insertText', { text: 'вторая строка' });
  assert.equal(await evaluate(field + '.value'), '日本語\nвторая строка');
  await until('textarea growth', () => evaluate(field + '.clientHeight > ' + oneLine));
  assert.equal(await evaluate(field + '.closest(".ask-row").dataset.selected'), 'true');
  await takeQuestionShots('written');
  await call('Input.insertText', { text: '\n' + 'много строк\n'.repeat(28) });
  await until('bounded textarea scrolls', () => evaluate('(() => {const e=' + field + '; return e.clientHeight <= 200 && e.scrollHeight > e.clientHeight && getComputedStyle(e).overflowY === "auto"})()'));
  await evaluate(field + '.select()');
  await call('Input.insertText', { text: '日本語\nвторая строка' });

  assert.ok(await buttons(batch, 'Назад'));
  await until('checkbox draft after back', () => evaluate(batch + '.querySelectorAll("input:checked").length === 2'));
  assert.ok(await clickAria('Предыдущий вопрос'));
  await until('radio draft after back', () => evaluate(batch + '.querySelectorAll("input[type=radio]")[1]?.checked'));
  assert.ok(await buttons(batch, 'Дальше'));
  assert.ok(await buttons(batch, 'Дальше'));
  await until('third step again', () => at('3 из 3'));
  assert.equal(await evaluate(field + '.value'), '日本語\nвторая строка');
  assert.equal(await buttons(batch, 'Пропустить'), false, 'native held questions cannot be skipped');
  assert.equal((await app.api('POST', '/api/sessions/' + chat.id + '/answer', {
    questionId: original.id, expectedTurn: original.turn, skip: true,
  })).status, 400);
  assert.ok(await clickAria('Свернуть вопрос'));
  await until('folded dock', () => evaluate('!!document.querySelector(".ask-dock-restore") && !document.querySelector("form.ask-wizard")'));
  await call('Page.reload');
  await open(chat.id);
  await until('folded after reload', () => evaluate('!!document.querySelector(".ask-dock-restore")'));
  assert.ok(await evaluate(`(() => {
    const restore = document.querySelector('.ask-dock button[aria-expanded="false"]');
    if (!restore || !restore.textContent.includes('Развернуть вопрос')) return false;
    restore.click();
    return true;
  })()`));
  await until('draft restored after reload', () => at('3 из 3'));
  assert.equal(await evaluate(field + '.value'), '日本語\nвторая строка');
  assert.equal(submissions.length, 0);

  const started = (await app.api('POST', '/api/agent/worker_start', {
    spec: '#silent 120000', worktree: 'current', title: 'Mock worker',
  }, { 'x-harness-session': chat.id })).body;
  const workerId = started.id || started.sessionId;
  assert.ok(workerId);
  await app.api('POST', '/api/agent/ask', { question: 'Отдельный вопрос субагента', blocking: false }, { 'x-harness-session': workerId });
  const mirrored = await until('question mirrored from worker', async () => (await messages(chat.id)).find((m) =>
    m.question?.originSessionId === workerId && m.question.text === 'Отдельный вопрос субагента'));
  await until('open the question picker', () => clickAria('Открытые вопросы'));
  await until('independent question available in the question picker', () => evaluate(
    '[...document.querySelectorAll(\'.listbox [role="option"]\')].some(option => option.textContent.includes(' + JSON.stringify(mirrored.question.text) + '))'));
  await key('Escape', 27);
  assert.equal(await at('3 из 3'), true);
  assert.equal(await evaluate(field + '.value'), '日本語\nвторая строка');
  assert.equal(await evaluate('document.querySelectorAll("form.ask-wizard").length'), 1);
  const inboxButton = `[...document.querySelectorAll('nav[aria-label="Навигация"] button')]
    .find(button => button.getClientRects().length && button.textContent.trim().startsWith('Входящие'))`;
  if (!await evaluate(`Boolean(${inboxButton})`)) assert.ok(await clickAria('Боковая панель'));
  await until('open Inbox from navigation', () => evaluate(`(() => {
    const button = ${inboxButton};
    if (!button) return false;
    button.click();
    return true;
  })()`));
  await until('Inbox is visible', () => evaluate('Boolean(document.querySelector(".inbox-view")?.getClientRects().length)'));
  await evaluate(`(() => {
    const waiting = document.querySelector('.inbox-view details:has(> summary)');
    if (waiting && !waiting.open && waiting.querySelector('summary').textContent.includes('Ждут вас')) {
      waiting.querySelector('summary').click();
    }
  })()`);
  await until('open the waiting chat from Inbox', () => buttons(
    'document.querySelector(".inbox-view .inbox-waiting[aria-label=\\"Ждут вас\\"]")', chat.title));
  await until('return to batch draft after Inbox', () => at('3 из 3'));
  assert.equal(await evaluate('Boolean(document.querySelector(".inbox-view")?.getClientRects().length)'), false);
  assert.equal(await evaluate(field + '.value'), '日本語\nвторая строка');
  assert.equal(submissions.length, 0);

  await width(390);
  const fits = () => evaluate('(() => {const e=' + batch + '; return e.clientWidth > 200 && e.scrollWidth <= e.clientWidth + 1})()');
  for (const theme of ['dark', 'light']) {
    await evaluate('import("/src/store.ts").then((store)=>store.setState({theme:' + JSON.stringify(theme) + '}))');
    await until(theme + ' narrow view', async () => await evaluate('document.documentElement.dataset.theme') === theme && await fits());
  }
  await evaluate(field + '.focus()');
  await enter();
  const answered = await until('batch accepted by address', async () => (await messages(chat.id)).find((item) => item.id === original.id && item.question.answered));
  assert.equal(answered.question.answer, '1. «Что проверяем?» — Код\n2. «Какие проверки запустить?» — Тесты, Сборка\n3. «Что учесть?» — 日本語\nвторая строка');
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0], { pathname: '/api/sessions/' + chat.id + '/answer', data: {
    questionId: original.id, expectedTurn: original.turn, answer: answered.question.answer,
  } });
  await call('Page.reload');
  await open(chat.id);
  const historical = 'document.querySelector(' + JSON.stringify('[data-mid="' + original.id + '"] .ask-history') + ')';
  await until('closed batch available after reload', () => evaluate('!!' + historical));
  await evaluate(historical + '.querySelector("button[aria-expanded]").focus()');
  await enter();
  assert.match(await evaluate(historical + '.innerText'), /Код · выбрано/);
  assert.match(await evaluate(historical + '.innerText'), /Тесты · выбрано/);
  assert.match(await evaluate(historical + '.innerText'), /日本語[\s\S]*Пользователь/);
  assert.equal(await evaluate(historical + '.querySelector("textarea,button[type=submit]") === null'), true);
  assert.equal(submissions.length, 1, 'opening history must not submit another answer');

  const separate = 'document.querySelector("form.ask-wizard[aria-label=\\"Вопрос агента\\"]")';
  await until('independent question remains open', () => evaluate('!!' + separate));
  await evaluate(separate + '.querySelector("textarea").focus()');
  await call('Input.insertText', { text: 'Ответ субагенту' });
  await enter();
  await until('original worker question answered', async () => (await messages(workerId)).find((item) =>
    item.id === mirrored.question.originQuestionId && item.question?.answer === 'Ответ субагенту'));
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], { pathname: '/api/sessions/' + workerId + '/answer', data: {
    questionId: mirrored.question.originQuestionId, expectedTurn: mirrored.question.originTurn, answer: 'Ответ субагенту',
  } });

  const longQuestion = 'Можно пропустить? ' + 'наблюдение'.repeat(80);
  await app.api('POST', '/api/agent/ask', { question: longQuestion, blocking: false }, { 'x-harness-session': workerId });
  const skip = await until('optional question', async () => (await messages(chat.id)).find((m) =>
    m.question?.optional && m.question.text === longQuestion));
  await until('optional form appears', () => evaluate(separate + '?.textContent.includes("Можно пропустить?")'));
  assert.equal(await evaluate('(() => {const e=' + separate + '.querySelector(".ask-text"); return e.scrollHeight > e.clientHeight && e.scrollWidth <= e.clientWidth + 1})()'), true);
  assert.ok(await buttons(separate, 'Пропустить'));
  await until('skip recorded where asked', async () => (await messages(workerId)).find((item) =>
    item.id === skip.question.originQuestionId && item.question?.resolved === 'skipped'));
  assert.deepEqual(submissions[2], { pathname: '/api/sessions/' + workerId + '/answer', data: {
    questionId: skip.question.originQuestionId, expectedTurn: skip.question.originTurn, skip: true,
  } });

  await width(1440);
  await evaluate('import("/src/store.ts").then((store)=>store.setDraft(' + JSON.stringify(chat.id) + ', "длинный текст ".repeat(45)))');
  const composer = 'document.querySelector(".composer-input")';
  const wideHeight = await until('composer wraps at desktop width', () => evaluate(composer + '?.clientHeight > 30 && ' + composer + '.clientHeight'));
  await width(520);
  await until('composer grows when the chat narrows', () => evaluate(composer + '?.clientHeight > ' + wideHeight));
  await width(1440);
  await until('composer shrinks again', () => evaluate(composer + '?.clientHeight === ' + wideHeight));
  await evaluate(composer + '.focus()');
  await evaluate(composer + '.select()');
  await call('Input.insertText', { text: '/' });
  await until('Composer suggestions open', () => evaluate(`!!document.querySelector('[role=listbox][aria-label="Команды и навыки"] [role=option]')`));
  await evaluate(composer + '.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }))');
  assert.equal(await evaluate(composer + '.value'), '/', 'IME Enter must not select a suggestion');

  await app.api('POST', '/api/agent/ask', {
    question: 'Подтвердить вариант?', options: ['Да', 'Нет'], blocking: false,
  }, { 'x-harness-session': workerId });
  const quick = await until('quick question mirrored', async () => (await messages(chat.id)).find((m) =>
    m.question?.originSessionId === workerId && m.question.text === 'Подтвердить вариант?'));
  await until('quick options', () => evaluate('document.querySelectorAll(".ask-quick-choice").length === 2'));
  await evaluate(separate + '.querySelector(".ask-quick-choice").focus()');
  await enter();
  await until('quick answer recorded immediately', async () => (await messages(workerId)).find((m) =>
    m.id === quick.question.originQuestionId && m.question?.answer === 'Да'));
  assert.deepEqual(submissions[3], { pathname: '/api/sessions/' + workerId + '/answer', data: {
    questionId: quick.question.originQuestionId, expectedTurn: quick.question.originTurn, answer: 'Да',
  } });

  const projects = path.join(profile, 'routing-projects');
  const workspaceIds = [];
  for (const name of ['alpha', 'beta']) {
    const repo = makeRepo(path.join(projects, name));
    const { status, body } = await app.api('POST', '/api/workspaces', { path: repo });
    assert.equal(status, 200);
    workspaceIds.push(body.id);
  }
  for (const input of ['Обнови обработку запросов', 'Проверь обработку запросов']) {
    assert.equal((await app.api('POST', '/api/handoff', { input, workspaceIds: [workspaceIds[0]] })).status, 200);
  }
  const route = (await app.api('POST', '/api/handoff', { input: 'Продолжи обработку запросов', workspaceIds: [workspaceIds[0]] })).body;
  assert.equal(route.routing.state, 'selection_required');
  const routeQuestion = await until('routing question with choices', async () => (await messages(route.session.id)).find((m) =>
    m.question?.source === 'routing' && m.question.options.length === 2));
  await open(route.session.id);
  const routeForm = 'document.querySelector(' + JSON.stringify('form.ask-wizard[aria-label="Выбор работы"]') + ')';
  await until('route choices rendered', () => evaluate(routeForm + '?.querySelectorAll(".ask-route-choice").length === 2'));
  assert.equal(await evaluate(routeForm + '.querySelector("button[type=submit]") === null'), true);
  assert.ok(await evaluate(routeForm + '.querySelector(' + JSON.stringify('[aria-label="Отменить продолжение"]') + ') !== null'));
  await evaluate(routeForm + '.querySelector(".ask-route-choice").click()');
  await until('routing submission', async () => submissions.length === 5);
  assert.deepEqual(submissions[4], { pathname: '/api/sessions/' + route.session.id + '/answer', data: {
    questionId: routeQuestion.id, expectedTurn: routeQuestion.turn, answer: routeQuestion.question.options[0].value,
  } });
  await until('routing answer accepted', async () => (await messages(route.session.id)).find((m) =>
    m.id === routeQuestion.id && m.question.answered));

  // One optional ask, even when it is answered through the coordinator's mirrored card.
  const optionalAsk = async (question, options) => {
    const request = await app.api('POST', '/api/agent/ask', { question, options, blocking: false }, { 'x-harness-session': workerId });
    assert.equal(request.status, 200);
    return until('optional question mirrored', async () => (await messages(chat.id)).find(m =>
      m.question?.originQuestionId === request.body.questionId && m.question.originSessionId === workerId));
  };
  const historyOf = m => 'document.querySelector(' + JSON.stringify('[data-mid="' + m.id + '"] .ask-history') + ')';
  const answerStep = async text => {
    await evaluate(field + '.focus()');
    await call('Input.insertText', { text });
    await enter();
  };
  const intro = 'Нашёл 8 задач. Вопросы по деталям:';
  const prompts = ['На что опираться, генератор или вручную?',
    'Куда класть результат, рядом с репозиториями? Так не придётся писать внутрь.',
    'Проверка уже работает. Оставить контракт без изменений, верно?'];
  const numbered = [intro, ...prompts.map((text, i) => (i + 1) + '. ' + text)].join('\n');
  const count = submissions.length;
  const ask = await optionalAsk(numbered);
  assert.equal(ask.question.parts, undefined);
  await width(390);
  await open(chat.id);
  await until('numbered first question', () => at('1 из 3'));
  const promptText = () => evaluate(batch + '.querySelector(".ask-text").innerText');
  assert.ok((await promptText()).includes(intro) && (await promptText()).includes(prompts[0]));
  assert.ok(!(await promptText()).includes(prompts[1]));
  await answerStep('Вручную');
  await until('explanation on second question', () => at('2 из 3'));
  assert.equal(await promptText(), prompts[1]);
  assert.ok(await buttons(batch, 'Пропустить'));
  await until('skipping one step leaves the ask open', () => at('3 из 3'));
  assert.equal(await promptText(), prompts[2]);
  assert.ok(await buttons(batch, 'Назад'));
  await until('return to skipped question', () => at('2 из 3'));
  await evaluate(field + '.focus()');
  await call('Input.insertText', { text: 'Рядом' });
  await call('Page.reload');
  await open(chat.id);
  await until('numbered draft restored after reload', () => at('2 из 3'));
  assert.equal(await evaluate(field + '.value'), 'Рядом');
  assert.ok(await fits());
  assert.ok(await buttons(batch, 'Дальше'));
  await until('last numbered question', () => at('3 из 3'));
  assert.equal(submissions.length, count);
  await answerStep('Да');
  const combined = prompts.map((text, i) => (i + 1) + '. «' + text + '» — ' + ['Вручную', 'Рядом', 'Да'][i]).join('\n');
  await until('all three answers recorded together', async () => (await messages(workerId)).some(m =>
    m.id === ask.question.originQuestionId && m.question?.answer === combined));
  assert.deepEqual(submissions.slice(count), [{ pathname: '/api/sessions/' + workerId + '/answer', data: {
    questionId: ask.question.originQuestionId, expectedTurn: ask.question.originTurn, answer: combined,
  } }]);
  const history = historyOf(ask);
  await until('numbered history', () => evaluate(history + '?.textContent.includes("3 вопроса")'));
  await evaluate(history + '.querySelector("button[aria-expanded]").click()');
  await until('numbered pairs in history', () => evaluate(history + '.querySelectorAll(".ask-answer-text").length === 3'));
  const shown = await evaluate(history + '.innerText');
  for (const text of [intro, ...prompts, 'Вручную', 'Рядом', 'Да']) assert.ok(shown.includes(text), text);

  const choice = await optionalAsk('Что выбираем?\n(1) Генератор\n(2) Вручную\n(3) Без изменений');
  await until('inline alternatives stay together', () => evaluate(separate + '?.textContent.includes("(3) Без изменений")'));
  assert.equal(await evaluate(separate + '.querySelector(".ask-progress")'), null);
  assert.ok(await buttons(separate, 'Пропустить'));
  await until('single choice skipped', async () => (await messages(workerId)).some(m =>
    m.id === choice.question.originQuestionId && m.question?.resolved === 'skipped'));

  const longOption = 'Проверить ' + 'все подробности. '.repeat(30) + 'КОНЕЦ ВАРИАНТА';
  const otherOption = 'длинное'.repeat(65) + 'КОНЕЦ';
  const listed = await optionalAsk('Какой способ проверки выбрать?', [longOption, 'Другой способ', 'Без проверки', otherOption, 'Позже']);
  await until('long option available', () => evaluate(separate + '?.querySelectorAll(".ask-choice").length === 5'));
  await evaluate(separate + '.querySelector("input[type=radio]").click()');
  assert.ok(await buttons(separate, 'Отправить'));
  const listedHistory = historyOf(listed);
  await until('long option in closed history', () => evaluate('!!' + listedHistory + ' && !' + separate));
  await evaluate(listedHistory + '.querySelector("button[aria-expanded]").click()');
  await until('entire selected label shown', () => evaluate(listedHistory + '?.innerText.includes("КОНЕЦ ВАРИАНТА · выбрано")'));
  assert.equal(await evaluate(listedHistory + '.querySelector("li[data-selected]").textContent'), longOption + ' · выбрано');
  await evaluate(listedHistory + '.querySelector("details > summary").click()');
  await until('all alternatives visible', () => evaluate(listedHistory + '.innerText.includes(' + JSON.stringify(otherOption) + ')'));
  assert.ok(await evaluate('[...' + listedHistory + '.querySelectorAll("li")].every(el => el.clientHeight > 0 && ' +
    'el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)'));

  console.log('Question steps, options, drafts after reload, IME, addressing, routing, themes, narrow layout and composer resize passed.');
} finally {
  socket?.close();
  chrome.kill();
  await app.close();
  if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('harness-questions-browser-')) {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}
