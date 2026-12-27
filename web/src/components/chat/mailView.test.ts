import test from 'node:test'
import assert from 'node:assert/strict'
import { deliveryStatus, hasReply, mailBody, mailPreview, queuedMailCount, receivedState, resolvedDelivery, safeMailDetails, sentMail, waitDeadline } from './mailView.ts'

const target = 's_aaaaaaaa'
const id = 'agent-' + 'b'.repeat(40)
const input = { to: target, body: 'Проверь старого клиента', subtype: 'requirements_clarification', expected_turn: 3 }
const receipt = (state: string) => ({ accepted: true, target, receipt: { state, clientMessageId: id } })
const send = (output: unknown, status = 'ok', fields = {}) => sentMail({
  name: 'mcp__harness__send_message', input, output: typeof output === 'string' ? output : JSON.stringify(output),
  id: 'tool', status, ...fields,
}, target, false)

function wrapped(data: unknown, args = input) {
  return "MCP tool 'send_message' reported tool error for function call: " + JSON.stringify({ name: 'send_message', args }) +
    ' with response: ' + JSON.stringify([{ functionResponse: { name: 'send_message',
      response: { error: { content: [{ type: 'text', text: JSON.stringify(data) }], isError: true } } } }])
}

test('old and new clarification refusals are distinct from an unrelated conflict or an unconfirmed send', () => {
  const stale = { error: 'Поручение изменилось. Вызови plan_status и возьми clarification нужного узла целиком.',
    code: 'STATE_CONFLICT', execution: 'unconfirmed' }
  const fresh = { code: 'STATE_CONFLICT', execution: 'not_executed', reason: 'stale_turn', error: 'Ход сменился.' }
  for (const data of [stale, fresh]) {
    for (const result of [data, wrapped(data)]) {
      const mail = send(result, 'error')
      assert.equal(mail.status.label, 'Уточнение устарело')
      assert.doesNotMatch(mail.status.detail!, /plan_status|STATE_CONFLICT/)
      assert.doesNotMatch(safeMailDetails(mail.response), /Проверь старого клиента/)
    }
  }
  assert.notEqual(send(wrapped(stale, { ...input, to: 's_other' }), 'error').status.priority, 'stale')
  assert.equal(send({ ...fresh, reason: 'other' }, 'error').status.priority, 'error')
  assert.equal(send(wrapped(stale), 'error', { outputTruncated: true }).status.priority, 'unknown')
  assert.equal(send(wrapped({ code: 'ACCESS_DENIED', error: 'Адресат вне действующего плана' }), 'error').status.priority, 'error')
})

test('queued, delivered, cancelled and unknown are not interchangeable, valid manual checks survive uncertainty', () => {
  assert.equal(send(receipt('queued')).status.label, 'В очереди')
  assert.equal(send(receipt('dispatching')).status.priority, 'pending')
  for (const state of ['cli_activity', 'completed', 'delivered']) assert.equal(send(receipt(state)).status.label, 'Доставлено')
  assert.equal(send(receipt('not_received')).status.priority, 'error')
  assert.equal(send({ ...receipt('completed'), receipt: { state: 'completed', planDelivery: 'not_received' } }).status.label, 'Не доставлено')
  assert.equal(deliveryStatus('cancelled').label, 'Отменено до передачи')
  for (const mail of [send(receipt('unknown_delivery')), send(receipt('completed'), 'error', { unconfirmed: true }),
    send(receipt('completed'), 'ok', { outputTruncated: true })]) {
    assert.equal(mail.status.priority, 'unknown')
    assert.equal(mail.receiptId, id)
  }
  for (const mail of [send('{"receipt":'), send('Request timed out', 'error'), send('legacy output'),
    send(wrapped({ code: 'UNKNOWN_OUTCOME', error: 'Итог не подтверждён' }), 'error'),
    send({ ...receipt('completed'), target: 's_other' })]) {
    assert.equal(mail.status.priority, 'unknown')
    assert.equal(mail.receiptId, undefined)
  }
})

test('a folded group counts only distinct messages still queued from this sender to this recipient', () => {
  const row = { sessionId: 'sender', tool: { output: JSON.stringify(receipt('queued')) } }
  const pending = { clientMessageId: id, from: 'sender' }
  assert.equal(queuedMailCount([row, row], target, [pending]), 1)
  assert.equal(queuedMailCount([row], target, []), 0)
  assert.equal(queuedMailCount([row], 's_other', [pending]), 0)
  assert.equal(queuedMailCount([row], target, [{ ...pending, from: 'another' }]), 0)
  assert.equal(queuedMailCount([row], target, [{ ...pending, clientMessageId: 'other' }]), 0)
})

test('outgoing receipts follow only a matching incoming delivery in the recipient chat', () => {
  const row = { kind: 'user', sessionId: target, clientMessageId: id, from: 'sender',
    agentMessage: { senderSessionId: 'sender' }, deliveryState: 'completed' }
  const observed = (patch: object) => receivedState([{ ...row, ...patch }], 'sender', target, id)
  assert.equal(observed({}), 'completed')
  assert.equal(observed({ planDelivery: 'not_received' }), 'not_received')
  for (const patch of [{ sessionId: 'else' }, { clientMessageId: 'else' }, { from: 'else' },
    { agentMessage: { senderSessionId: 'else' } }, { kind: 'assistant' }]) assert.equal(observed(patch), undefined)
})

test('only final receipts can stop checking when the recipient finishes', () => {
  for (const state of ['queued', 'dispatching', 'cli_activity', 'unknown_delivery', undefined] as const) {
    assert.equal(resolvedDelivery(state), false)
  }
  for (const state of ['completed', 'not_received', 'cancelled'] as const) assert.equal(resolvedDelivery(state), true)
})

test('an accepted question, an exact repeat and a blocked second question preserve different outcomes', () => {
  const question = { ...receipt('queued'), state: 'awaiting_reply', requestId: id }
  assert.equal(send(question).status.label, 'Вопрос отправлен')
  assert.equal(send(question).status.questionId, id)
  assert.equal(send({ ...question, requestId: 'other' }).status.priority, 'unknown')
  assert.match(send({ ...question, duplicate: true }).status.detail!, /Повторно/)
  assert.equal(send({ ...receipt('completed'), requestId: id }, 'ok', { input: { ...input, expect_reply: true } }).status.label, 'Вопрос отправлен')
  const blocked = { code: 'STATE_CONFLICT', reason: 'peer_reply_pending', execution: 'not_executed', error: 'Нет ответа' }
  for (const data of [blocked, wrapped(blocked)]) {
    const mail = send(data, 'error')
    assert.equal(mail.status.priority, 'stale')
    assert.match(mail.status.detail!, /Новый вопрос не отправлен/)
  }
  assert.equal(send({ ...question, receipt: { state: 'unknown_delivery' } }).status.priority, 'unknown')
})

test('only the current wait or a confirmed answer in the same chat can update a historical question', () => {
  const plan = { attemptId: 'attempt', planId: 'plan', revision: 1 }
  const wait = { ...plan, required: true, requestId: id, peerId: target, deadlineAt: 12345 }
  const session = { plan, peerWait: wait }
  assert.equal(waitDeadline(session, target, id), wait.deadlineAt)
  for (const patch of [{ requestId: 'someone-else' }, { required: false }, { peerId: 's_other' }, { revision: 2 },
    { attemptId: 'new-attempt' }, { planId: 'old-plan' }]) {
    assert.equal(waitDeadline({ ...session, peerWait: { ...wait, ...patch } }, target, id), undefined)
  }
  const mail = { kind: 'message', direct: true, senderSessionId: target, replyTo: id }
  const answer = { kind: 'user', sessionId: 's_author', from: target, agentMessage: mail, deliveryState: 'completed' }
  const matched = (patch: object) => hasReply([{ ...answer, ...patch }], 's_author', target, id)
  assert.ok(matched({}))
  assert.ok(matched({ deliveryState: 'cli_activity' }))
  for (const patch of [{ sessionId: 's_else' }, { from: 's_else' }, { agentMessage: { ...mail, senderSessionId: 's_else' } },
    { agentMessage: { ...mail, replyTo: 'other' } }, { agentMessage: { ...mail, replyTo: undefined } },
    { planDelivery: 'not_received' }, ...['queued', 'dispatching', 'unknown_delivery', 'cancelled', 'not_received', undefined].map(deliveryState => ({ deliveryState }))]) {
    assert.equal(matched(patch), false)
  }
})

test('preview retains the point of older mail, with commands and internal ids confined to the full message', () => {
  const lines = [
    'Личный вопрос от spec-reader (s_aaaaaaaa), q_bbbbbbbb, уже в вашей очереди: проверьте код.',
    'Если ожидание expect_reply завершилось без ответа, заверши ход без worker_done и опиши состояние.',
    'code-reader теперь доступен в контактах как s_cccccccc. Задай ему вопрос через send_message с to="s_cccccccc".',
    'Контакты теперь содержат code-reader=s_cccccccc. Отправь ему вопрос с to="s_cccccccc" и expect_reply:true.',
  ]
  for (const text of lines) {
    assert.doesNotMatch(mailPreview(text), /[sq]_[a-f0-9]+|send_message|expect_reply|worker_done|to=|true/)
    assert.equal(mailBody(text).body, text)
  }
  assert.equal(mailPreview(lines[0]), 'Личный вопрос от spec-reader уже в вашей очереди: проверьте код.')
  assert.equal(mailPreview('[harness] Message from s_aaaaaaaa: **Принято**\nподробности'), 'Принято')
  assert.equal(mailPreview('Преамбула\n## Задание\nПроверь запуск'), 'Проверь запуск')
  assert.equal(mailPreview('s_archived'), '')
  assert.equal(mailPreview('~~~sh\nworker_done\n~~~\n---\nПроверка завершена'), 'Проверка завершена')
})

test('technical dumps are behind a separate disclosure and credentials are masked', () => {
  const secret = 'do-not-show'
  for (const dump of ['{"token":"do-not-show"}', 'Traceback (most recent call last):\nAuthorization: Bearer do-not-show',
    'Error: password=do-not-show\n   at main (file:1)']) {
    const mail = mailBody('Нет результата\n' + dump)
    assert.equal(mail.body, 'Нет результата')
    assert.ok(mail.details)
    assert.ok(!safeMailDetails(mail.details).includes(secret))
  }
  const error = wrapped({ code: 'ACCESS_DENIED', error: 'Нет доступа', token: secret })
  assert.ok(!safeMailDetails(error).includes(secret))
  assert.ok(!safeMailDetails(send(error, 'error').response).includes(secret))
  assert.ok(!mailPreview('Проверь token=' + secret).includes(secret))
})
