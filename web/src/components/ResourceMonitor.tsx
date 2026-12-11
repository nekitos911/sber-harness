import { useEffect, useRef, useState } from 'react'
import { Activity, Settings2, X } from 'lucide-react'
import { api } from '../api'
import { getState, openScreen, setState } from '../store'
import { basename } from '../lib/format'
import type { RuntimeResources, ResourceUsage } from '../types'
import { Button, Popover } from './ui'

const fmt = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const ram = (n: number | null) => n == null ? '—' : n >= 1024 ** 3 ? fmt.format(n / 1024 ** 3) + ' ГиБ' : fmt.format(n / 1024 ** 2) + ' МиБ'
const cpu = (n: number | null) => n == null ? '—' : fmt.format(n) + '%'

function Readings({ r }: { r: RuntimeResources }) {
  const usageRow = (title: string, value: ResourceUsage, key = title, hint = title) => <tr key={key}>
    <th scope="row" title={hint}>{title}</th><td>{cpu(value.cpu)}</td><td>{ram(value.bytes)}</td></tr>
  return <>
    <div className="resource-memory"><span>Память компьютера</span><strong>{ram(r.totalBytes - r.freeBytes)} / {ram(r.totalBytes)}</strong></div>
    <meter aria-label="Использованная память компьютера" min={0} max={r.totalBytes} value={r.totalBytes - r.freeBytes} />
    <small className="muted">Свободно {ram(r.freeBytes)}</small>
    <table><thead><tr><th>Процессы</th><th>CPU</th><th>Память</th></tr></thead><tbody>
      {usageRow('Harness', r.harness)}{usageRow('Агенты', r.agents)}
    </tbody></table>
    <dl><dt>Активные исполнители</dt><dd>{r.workers.used} / {r.workers.limit}</dd>
      {r.acp.map(a => <div key={a.provider} className="resource-acp"><dt>ACP · {a.provider}</dt><dd>{a.loaded} / {a.limit} · тёплых {a.warm}</dd></div>)}
      <dt>Слоты тяжёлых проверок</dt><dd>{r.checks.used} / {r.checks.limit}</dd>
      <dt>Ожидающие задачи плана</dt><dd>{r.waiting}</dd>
      {r.executionQueued > 0 && <><dt>В очереди допуска</dt><dd>{r.executionQueued}</dd></>}</dl>
    {r.groups.length > 0 && <table><thead><tr><th>Проект и рабочая копия</th><th>CPU</th><th>Память</th></tr></thead><tbody>
      {r.groups.map(g => {
        const tree = g.worktree && basename(g.worktree)
        const title = [g.project, tree !== g.project && tree].filter(Boolean).join(' / ') || 'Неизвестно'
        return usageRow(title, g, JSON.stringify([g.project, g.worktree]), g.worktree || title)
      })}
    </tbody></table>}
  </>
}

export function ResourceMonitor() {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<RuntimeResources | null>(null)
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
        if (!request.signal.aborted) { setData(next); setFailed(false) }
      } catch {
        if (!request.signal.aborted) { setData(null); setFailed(true) }
      } finally {
        if (!request.signal.aborted) timer = window.setTimeout(read, 4000)
      }
    }
    void read()
    return () => { request.abort(); clearTimeout(timer) }
  }, [open])
  const close = () => { setOpen(false); setData(null); setFailed(false) }
  return <>
    <button ref={anchor} type="button" className="sb-mcp end resource-trigger" aria-label="Ресурсы" data-tip="Ресурсы компьютера и Harness"
      aria-expanded={open} aria-haspopup="dialog" onClick={() => open ? close() : setOpen(true)}><Activity aria-hidden /><span>Ресурсы</span></button>
    <Popover anchor={anchor} open={open} onClose={close} placement="top-end" label="Ресурсы" className="sb-mcp-pop resource-pop">
      <div className="sb-mcp-head"><strong>Ресурсы</strong><button className="icon-btn icon-btn-sm" type="button" aria-label="Закрыть" onClick={() => { close(); anchor.current?.focus() }}><X /></button></div>
      {data ? <Readings r={data} /> : <p role="status">{failed ? 'Не удалось получить показатели' : 'Измеряем нагрузку…'}</p>}
      <div className="sb-status-actions"><Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => {
        close(); setState({ settingsCategory: 'Субагенты', settingsModelAgent: null }); openScreen('settings')
      }}>Настройки ограничений</Button></div>
    </Popover>
  </>
}
