import type { State } from '../store'

export type UiAvailable = { t: 'ui.available'; version: unknown }

const release = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/
const isRelease = (value: unknown): value is string => typeof value === 'string' && release.test(value)

let available: string | null = null
const listeners = new Set<() => void>()

export function publishUiVersion(version: unknown) {
  if (!isRelease(version) || available === version) return
  available = version
  for (const listener of listeners) listener()
}

export const availableUiVersion = () => available
export function subscribeUiVersion(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function loadedUiVersion(doc: Document) {
  const version = doc.querySelector<HTMLMetaElement>('meta[name="harness-ui-version"]')?.content
  return isRelease(version) ? version : null
}

export function nextUiVersion(loaded: string | null, offered: string | null) {
  if (!isRelease(loaded) || !isRelease(offered)) return null
  const current = loaded.split('.').map(Number)
  const firstDifference = offered.split('.').map(Number).map((part, i) => part - current[i]).find(Boolean)
  return firstDifference && firstDifference > 0 ? offered : null
}

type ReloadState = Pick<State, 'conn' | 'loaded' | 'connectionAttempt' | 'authExpired' | 'dirty' | 'drafts' |
  'view' | 'wt' | 'closedTabs' | 'dialog' | 'jobs'> & {
    draftContents?: State['draftContents']
    sessions?: readonly Pick<State['sessions'][number], 'id' | 'kind'>[]
  }

export function reloadBlock(state: ReloadState, online: boolean, pending: boolean | string, editing: boolean) {
  if (!online || state.conn !== 'open' || !state.loaded || state.connectionAttempt || state.authExpired) {
    return 'Дождитесь восстановления связи.'
  }
  if (Object.values(state.dirty).some(Boolean)) return 'Сохраните изменения в файлах.'
  if (pending) return typeof pending === 'string' ? pending : 'Дождитесь отправки сообщений.'
  const job = state.jobs.find(job => !job.error || job.acknowledge)
  if (job) return job.error ? 'Проверьте результат операции «' + job.label + '».' : 'Ещё выполняется «' + job.label + '».'
  const hasAttachments = Object.values(state.draftContents ?? {}).some(draft => draft?.reply || draft?.files?.length)
  if (editing || hasAttachments || Object.values(state.drafts).some(Boolean)) return 'Завершите ввод и проверьте черновики.'
  // A chat is held by the Runtime, including the current turn. Keep any unsubmitted
  // input in this document. Never assume an unknown session is a reconnectable chat.
  const tabs = [...Object.values(state.wt).flatMap(entry => entry.tabs), ...Object.values(state.closedTabs)]
  const chats = new Set(state.sessions?.filter(session => session.kind === 'chat').map(session => session.id))
  if (state.dialog || (state.view.kind === 'screen' && (state.view.screen !== 'home' || state.view.detail)) ||
    tabs.some(tab => tab.kind === 'file' || tab.kind === 'session' && !chats.has(tab.id))) {
    return 'В окне могут оставаться незавершённый ввод, загрузки или работа во вкладках.'
  }
  return null
}

export function hasUiInput(doc: Document) {
  if (doc.querySelector('[aria-modal="true"], [aria-busy="true"], [data-busy="true"], [data-unsent-input]')) return true
  if (Array.from(doc.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>(
    'textarea:not([readonly]), input:is([type="file"], [type="text"], [type="search"], [type="number"], [type="url"], :not([type])):not([readonly])',
  )).some(input => input.value !== (input.dataset.savedChatTitle ?? input.dataset.suggestedCommit ?? '') || (input as HTMLInputElement).files?.length)) return true
  return Array.from(doc.querySelectorAll('[contenteditable]:not([contenteditable="false"])')).some(node => !!node.textContent)
}
