import { useEffect, useRef, useState } from 'react'
import { Activity, Settings2, X } from 'lucide-react'
import { api } from '../api'
import { getState, openScreen, setState, useStore } from '../store'
import { basename } from '../lib/format'
import type { RuntimeResources, ResourceUsage } from '../types'
import { Button, Popover } from './ui'

const fmt = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const ram = (n: number | null) => n == null ? '—' : n >= 1024 ** 3 ? fmt.format(n / 1024 ** 3) + ' ГиБ' : fmt.format(n / 1024 ** 2) + ' МиБ'
const cpu = (n: number | null) => n == null ? '—' : fmt.format(n) + '%'

function Readings({ r }: { r: RuntimeResources | null }) {
  const budget = useStore(s => s.executionBudget)
  const policy = useStore(s => s.settings?.orchestration)
  const workers = budget?.usedSlots ?? r?.workers.used
  const checks = budget?.activeBuilds ?? r?.checks.used
  const limit = r?.workers.limit ?? policy?.maxActiveWorkers
  const checkLimit = r?.checks.limit ?? policy?.maxConcurrentChecks
  const queued = budget?.executionQueued ?? r?.executionQueued
  const idle = { cpu: null, bytes: null }
  const memory = r ? r.totalBytes - r.freeBytes : 0
  const usageRow = (title: string, value: ResourceUsage, key = title, hint = title) => <tr key={key}>
    <th scope="row" title={hint}>{title}</th><td>{cpu(value.cpu)}</td><td>{ram(value.bytes)}</td></tr>
  return <>
    <dl className="resource-counts">
      <dt>Занято мест</dt><dd>{workers ?? '—'}{limit != null && ' из ' + limit}</dd>
      <dt>Сборки и тесты</dt><dd>{checks ?? '—'}{checkLimit != null && ' из ' + checkLimit}</dd>
      <dt>Ждут запуска</dt><dd>{queued ?? '—'}</dd>
      {!!r?.waiting && <><dt>В плане</dt><dd>{r.waiting}</dd></>}
    </dl>
    <div className="resource-memory"><span>Память компьютера</span><strong>{r ? ram(memory) + ' из ' + ram(r.totalBytes) : '—'}</strong></div>
    <div className="memory-track" aria-hidden><span style={{ width: r?.totalBytes ? (100 * memory / r.totalBytes) + '%' : '0%' }} /></div>
    <table><thead><tr><th>Процессы</th><th>CPU</th><th>Память</th></tr></thead><tbody>
      {usageRow('Harness', r?.harness ?? idle)}{usageRow('Агенты', r?.agents ?? idle)}
    </tbody></table>
    {!!r?.acp.length && <details><summary>Подключения ACP</summary><dl>
      {r.acp.map(a => <div key={a.provider} className="resource-acp"><dt>{a.provider}</dt><dd>{a.loaded} из {a.limit} · в резерве {a.warm}</dd></div>)}
    </dl></details>}
    {!!r?.groups.length && <details><summary>По проектам</summary><table><thead><tr><th>Проект и рабочая копия</th><th>CPU</th><th>Память</th></tr></thead><tbody>
      {r.groups.map(g => {
        const tree = g.worktree && basename(g.worktree)
        const title = [g.project, tree !== g.project && tree].filter(Boolean).join(' / ') || 'Неизвестно'
        return usageRow(title, g, JSON.stringify([g.project, g.worktree]), g.worktree || title)
      })}
    </tbody></table></details>}
  </>
}

export function ResourceMonitor() {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<RuntimeResources | null>(null)
  const [measured, setMeasured] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!open) return
    const request = new AbortController()
    let timer: number
    async function read() {
      try {
        const next = await api<RuntimeResources>('GET', '/runtime/resources', undefined, { signal: request.signal })
        const desktop = getState().desktop
        if (desktop && !request.signal.aborted) {
          const own = await desktop.resourceMetrics?.(next.accounted).catch(() => null)
          next.harness = {
            bytes: own?.bytes != null && next.harness.bytes != null ? next.harness.bytes + own.bytes : null,
            cpu: own?.cpu != null && next.harness.cpu != null ? next.harness.cpu + own.cpu : null,
          }
        }
        if (!request.signal.aborted) { setData(next); setMeasured(new Date().toLocaleTimeString('ru-RU')); setFailed(false) }
      } catch {
        if (!request.signal.aborted) { setFailed(true) }
      } finally {
        if (!request.signal.aborted) timer = window.setTimeout(read, 4000)
      }
    }
    void read()
    return () => { request.abort(); clearTimeout(timer) }
  }, [open])
  const close = () => setOpen(false)
  return <>
    <button ref={anchor} type="button" className="sb-mcp end resource-trigger" aria-label="Ресурсы" data-tip={open ? undefined : 'Ресурсы компьютера и Harness'}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => open ? close() : setOpen(true)}><Activity aria-hidden /><span>Ресурсы</span></button>
    <Popover anchor={anchor} open={open} onClose={close} placement="top-end" label="Ресурсы" className="sb-mcp-pop resource-pop">
      <div className="sb-mcp-head"><strong>Ресурсы</strong><span className="muted num">{measured}</span><button className="icon-btn icon-btn-sm" type="button" aria-label="Закрыть" onClick={() => { close(); anchor.current?.focus() }}><X /></button></div>
      {open && <Readings r={data} />}
      {failed && <small role="status">Данные не обновились. Следующая попытка через 4 с.</small>}
      <div className="sb-status-actions"><Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => {
        close(); setState({ settingsCategory: 'Субагенты', settingsModelAgent: null }); openScreen('settings')
      }}>Настроить нагрузку</Button></div>
    </Popover>
  </>
}
