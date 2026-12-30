import test from 'node:test'
import assert from 'node:assert/strict'
import { planCaption, planHeadline } from './planCaption.ts'

test('краткая цель оставляет расширения файлов и отбрасывает техническое имя рабочего дерева', () => {
  assert.equal(planHeadline('Implement a feature according to SDD.md. Save a plan.'), 'Implement a feature according to SDD.md.')
  assert.equal(planHeadline('Check engine.js in worktree plan-0f3017-implement: run all tests.'), 'Check engine.js')
  assert.equal(planHeadline('Review v1.2.3 in a new branch'), 'Review v1.2.3 in a new branch')
  assert.ok(planHeadline('Очень длинная строка '.repeat(15)).length <= 90)
})
import { attemptLabel, participantName, planRole, workerName } from './workerName.ts'
import type { Session, SessionPlan } from '../types'

const first = { id:'step-0', goal:'Проверить API', sessionId:'worker', workspaceId:'a', workspace:'Contracts', state:'running' as const }
const plan: SessionPlan = { id:'p', revision:1, nodes:[first,{...first,id:'step-1',sessionId:undefined,workspaceId:'b',workspace:'Ledger'}] }
const worker = {id:'worker',title:'Задание step-0: Проверить API',plan:{planId:'p',nodeId:'step-0'}} as Session

test('переписка различает одинаковые роли по действующему плану', () => {
  const other = { ...worker, id: 'peer', plan: { ...worker.plan!, nodeId: 'step-1' } }
  const lead = { id: 'owner', orchestrationPlan: { ...plan, nodes: plan.nodes.map((n, i) => ({
    ...n, sessionId: i ? other.id : worker.id, teamRoleLabel: 'Аналитик',
  })) } } as Session
  const team = [lead, other, worker]
  assert.equal(participantName(lead, team), 'Координатор')
  assert.equal(participantName(worker, team), 'Аналитик №1')
  assert.equal(participantName(other, team), 'Аналитик №2')
  assert.equal(participantName({ ...other, id: 'replaced' }, team), other.title)
})

test('заменённый чат отделён от действующего шага даже при одинаковом названии', () => {
  const active = { ...worker, planTitleAuto: true, plan: { ...worker.plan!, revision: 1 } }
  const current = { ...plan, revision: 3, nodes: [{ ...first, teamRoleLabel: 'Разработчик' }] }
  assert.equal(attemptLabel(active, current)?.past, false, 'перенесённый без перезапуска шаг остаётся текущим')
  assert.equal(attemptLabel({ ...active, id: 'old' }, current)?.past, true)
  assert.equal(attemptLabel({ ...active, id: 'old' }, current)?.revision, 1)
  assert.equal(attemptLabel({ ...active, id: 'old' }, { ...current, id: 'another' }), undefined)
  assert.equal(attemptLabel({ ...active, plan: undefined }, current), undefined)
})

test('описание чата дополняет имя без повтора заголовка', () => {
  assert.equal(workerName(worker).description, '')
  assert.equal(workerName(worker, plan).description, `${first.goal}\n${worker.title}`)
  assert.equal(workerName({ ...worker, title: first.goal }, plan).description, first.workspace)
})

test('подпись роли не заменяет название работы', () => {
  const name = workerName(worker, plan, { ...first, teamRoleLabel: 'Аналитик' })
  assert.equal(name.primary, 'Contracts')
  assert.equal(name.teamRole, 'Аналитик')
  assert.equal(workerName(worker, plan, { ...first, teamRoleLabel: 'Contracts' }).teamRole, '')
})

test('одинаковые роли нумеруются в порядке плана, включая ожидающие шаги', () => {
  const nodes = [first, plan.nodes[1], { ...first, id: 'step-2' }].map((node, i) =>
    ({ ...node, teamRoleLabel: i === 1 ? 'Аналитик' : 'Разработчик' }))
  const team = { ...plan, nodes }
  assert.equal(planRole(team, nodes[2]), 'Разработчик №2')
  assert.equal(planRole(team, nodes[1]), 'Аналитик')
  assert.equal(workerName(worker, team).teamRole, 'Разработчик №1')
})

test('one visible name across live and pending workers, preserves user and original technical names', () => {
  assert.equal(workerName(worker, plan).primary, 'Contracts')
  assert.equal(workerName(undefined, plan, plan.nodes[1]).primary, 'Ledger')
  assert.equal(workerName(worker, {...plan,nodes:[first]}).primary, first.goal)
  assert.equal(workerName({...worker,title:'Моя проверка'}, plan).primary, 'Моя проверка')
  assert.equal(workerName({...worker,planTitleAuto:false}, plan).primary, worker.title)
  assert.ok(workerName(worker,plan).details.includes(worker.title))
  assert.equal(workerName({...worker,id:'другая-сессия'}, plan).primary, worker.title)
})

test('secondary caption removes only an exact standalone repository name', () => {
  const clean = (text: string) => planCaption(text, 'api.v2', 'api.v2')
  assert.equal(clean('API.V2 — Проверить схему'), 'Проверить схему')
  assert.equal(clean('Проверить схему · api.v2'), 'Проверить схему')
  assert.equal(clean('Проверить схему для api.v2'), 'Проверить схему')
  assert.equal(clean('Проверить · api.v2 · api.v2-beta'), 'Проверить · api.v2-beta')
  for (const text of ['api.v20', 'api.v2-beta', 'my-api.v2', '/api.v2/routes', 'api.v2.json', 'apiXv2']) assert.equal(clean(text), text)
  assert.equal(planCaption('api.v2 — описание', 'Моя задача', 'api.v2'), 'api.v2 — описание')
})
