import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';
import { steerInput } from '../server/steer.js';

test('a selected reply uses only the requested passage, even past the whole-message preview', async t => {
  const cwd = tmpDir('excerpt-');
  const log = path.join(cwd, 'argv.jsonl');
  const h = await startTestServer({ agents: { mock: { env: { MOCK_AGENT_ARGV_FILE: log } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body;
  const url = '/api/sessions/' + chat.id + '/messages';
  const post = data => h.api('POST', url, data);
  const messages = async () => (await h.api('GET', url)).body;
  const source = 'Справка '.repeat(130) + 'Первый вариант. **Второй** _вариант_ с `API` и [данными](docs/info.md). Конец. token=hide_this_value';
  await post({ text: source });
  await waitFor(async () => (await messages()).some(m => m.kind === 'assistant'));
  const { id } = (await messages()).find(m => m.kind === 'user');
  const request = { text: 'Уточни этот пункт', clientMessageId: 'reply-excerpt-1', replyTo: id, replyQuote: 'Второй вариант с API и данными.' };
  const sent = await post(request);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const item = await waitFor(async () => (await messages()).find(m => m.reply));
  assert.equal(item.reply.text, 'Второй вариант с API и данными.');
  assert.equal(item.reply.excerpt, true);
  assert.equal(item.reply.id, id);
  assert.equal(item.text, request.text);
  assert.equal(steerInput(item).replyTo.text, item.reply.text);
  assert.equal((await post(request)).body.receipt.id, sent.body.receipt.id);
  assert.equal((await post({ ...request, replyQuote: 'Первый вариант' })).status, 409);
  assert.equal((await post({ ...request, replyQuote: undefined })).status, 409);
  for (const replyQuote of ['Придуманная фраза', 'hide_this_value']) {
    assert.equal((await post({ ...request, clientMessageId: 'other-reply', replyQuote })).status, 409);
  }
  for (const invalid of [{ replyTo: undefined }, { replyQuote: ' ' }, { replyQuote: 'x'.repeat(961) }, { replyQuote: {} }]) {
    assert.equal((await post({ ...request, ...invalid })).status, 400);
  }
  const prompts = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l).argv).map(argv => argv[argv.indexOf('-p') + 1]);
  const prompt = await waitFor(() => prompts().find(p => p.includes(request.text)));
  assert.ok(prompt.includes(request.replyQuote));
  assert.ok(!prompt.includes('Первый вариант') && !prompt.includes('hide_this_value'));
});

test('a selection across inline attachments quotes visible prose without copying attachment paths', async t => {
  const cwd = tmpDir('reply-inline-');
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const text = 'Сравни версии. [Файл №2] [Изображение №1] Уточни, пожалуйста. До [Файл №9] после.\n\nВложения:\n1. image.png\n2. note.txt';
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: text })).body;
  const url = '/api/sessions/' + id + '/messages';
  const messages = async () => (await h.api('GET', url)).body;
  const source = await waitFor(async () => (await messages()).find(m => m.kind === 'user'));
  const reply = replyQuote => h.api('POST', url, { text: 'Поясни', replyTo: source.id, replyQuote });
  assert.equal((await reply('До после.')).status, 409);
  assert.equal((await reply('image.png')).status, 409);
  const quote = 'Сравни версии. Уточни, пожалуйста.';
  assert.equal((await reply(quote)).status, 200);
  const sent = await waitFor(async () => (await messages()).find(m => m.reply));
  assert.equal(sent.reply.text, quote);
  assert.doesNotMatch(JSON.stringify(sent.reply), /image\.png|note\.txt/);
});

test('thread reply quotes the chosen message in the same chat and preserves the original user request', async t => {
  const cwd = tmpDir('reply-');
  const log = path.join(cwd, 'argv.jsonl');
  const h = await startTestServer({ agents: { mock: { env: { MOCK_AGENT_ARGV_FILE: log } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const create = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body.id;
  const id = await create();
  const url = '/api/sessions/' + id + '/messages';
  const post = data => h.api('POST', url, data);
  const idle = async n => waitFor(async () => {
    const s = (await h.api('GET', '/api/state')).body.sessions.find(x => x.id === id);
    return s.turnCount === n && s.status === 'idle' && !s.turnClosing;
  });
  await post({ text: 'Прочитай проект' });
  await idle(1);
  const history = (await h.api('GET', url)).body;
  const source = history.find(m => m.kind === 'assistant' && m.text);
  const input = { text: 'Поясни этот вариант', clientMessageId: 'reply-0001', replyTo: source.id };
  assert.equal((await h.api('POST', '/api/sessions/' + await create() + '/messages', input)).status, 409);
  const own = history.find(m => m.kind === 'user');
  assert.equal((await post({ ...input, text: '/compress' })).status, 400);
  const sent = await post(input);
  assert.equal(sent.status, 200);
  await idle(2);
  assert.equal((await post(input)).body.receipt.id, sent.body.receipt.id);
  assert.equal((await post({ ...input, replyTo: undefined })).status, 409);
  const replies = (await h.api('GET', url)).body.filter(m => m.reply);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, input.text);
  assert.equal(replies[0].reply.id, source.id);
  assert.deepEqual(steerInput(replies[0]).replyTo, replies[0].reply);
  assert.equal(replies[0].reply.author, 'assistant');
  assert.equal((await post({ ...input, replyTo: own.id, clientMessageId: 'reply-0002' })).status, 200);
  await idle(3);
  const ownReply = (await h.api('GET', url)).body.find(m => m.reply?.id === own.id);
  assert.equal(ownReply.reply.author, 'user');
  assert.equal(ownReply.reply.text, own.text);
  const runs = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l).argv).map(argv => argv[argv.indexOf('-p') + 1]);
  assert.equal(runs.filter(prompt => prompt.includes(input.text) && prompt.includes(source.id)).length, 1);
});
