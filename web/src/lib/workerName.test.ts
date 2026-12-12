import test from 'node:test'
import assert from 'node:assert/strict'
import { planCaption } from './planCaption.ts'
import { planRole, workerName } from './workerName.ts'
import type { Session, SessionPlan } from '../types'

const first = { id:'step-0', goal:'Проверить API', sessionId:'worker', workspaceId:'a', workspace:'Contracts', state:'running' as const }
const plan: SessionPlan = { id:'p', revision:1, nodes:[first,{...first,id:'step-1',sessionId:undefined,workspaceId:'b',workspace:'Ledger'}] }
const worker = {id:'worker',title:'Задание step-0: Проверить API',plan:{planId:'p',nodeId:'step-0'}} as Session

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
