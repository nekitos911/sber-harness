import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '../types'
import { followupAction, followupKey, visibleFollowup } from './followup.ts'

const proposal = { turn: 2, promptId: 'draft-2', text: 'Покажи результаты проверки', model: null }
const session = { id: 'chat', status: 'idle', turnCount: 2, promptSuggestion: proposal, warm: true } as Session
const options = { active: true, connected: true, model: null, text: '', attached: false, composing: false, dismissed: null }

test('a follow-up belongs to the current, idle chat and an entirely empty composer', () => {
  assert.equal(visibleFollowup(session, options), proposal)
  for (const blocked of [
    { active: false }, { connected: false }, { model: 'новая модель' }, { text: ' ' }, { text: '@' }, { text: '/' }, { attached: true },
    { composing: true }, { dismissed: followupKey(session.id, proposal) },
  ]) assert.equal(visibleFollowup(session, { ...options, ...blocked }), null)
  for (const blocked of [
    { turnCount: 3 }, { status: 'running' }, { status: 'error' }, { warm: false }, { queued: 1 },
    { waitingFor: 'answer' }, { openQuestionCount: 1 }, { approvalMode: 'plan' }, { turnClosing: true },
  ]) assert.equal(visibleFollowup({ ...session, ...blocked } as Session, options), null)
})

test('Tab and Right accept only a visible suggestion; Enter never accepts it', () => {
  const event = (key: string) => ({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false })
  assert.equal(followupAction(event('Tab'), false), null)
  assert.equal(followupAction({ ...event('Tab'), shiftKey: true }, true), null)
  assert.equal(followupAction({ ...event('ArrowRight'), ctrlKey: true }, true), null)
  assert.equal(followupAction(event('Tab'), true), 'accept')
  assert.equal(followupAction(event('ArrowRight'), true), 'accept')
  assert.equal(followupAction(event('Escape'), true), 'dismiss')
  assert.equal(followupAction(event('Enter'), true), null)
})
