import { useState, type ReactNode } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import type { AgentSettings, ModelEntry } from '../../types'
import { catalogModel } from '../../lib/models'
import { ModelLoadDot } from '../pickers/ModelLoadDot'
import { Input, Select } from '../ui'

const number = new Intl.NumberFormat('ru-RU')
const presets = [128 * 1024, 256 * 1024, 512 * 1024, 1024 * 1024]
const sourceNames = {
  catalogue: 'Каталог CLI', acp: 'Номинал CLI по ACP', 'catalogue-label': 'Оценка из названия CLI', 'context-command': 'Замер CLI',
  configured: 'Резерв модели', 'global-fallback': 'Общий резерв',
}
const quantity = (n?: number | null, approximate = false) => n != null ? (approximate ? '≈' : '') + number.format(n) : '—'

function TokenField({ value, label, onSave }: { value: string; label: string; onSave: (value: string) => void }) {
  const [draft, setDraft] = useState(value)
  const [invalid, setInvalid] = useState(false)
  const save = () => {
    if (draft === value) return
    const text = draft.replace(/[\s\u202f]/g, '')
    if (text && (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1)) {
      setInvalid(true)
      return
    }
    onSave(text)
  }
  return <div><Input aria-label={label} aria-invalid={invalid} value={draft} inputMode="numeric" placeholder="Авто"
    onChange={e => { setInvalid(false); setDraft(e.target.value) }} onBlur={save}
    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
    {invalid && <small className="field-error" role="alert">Введите положительное целое число токенов.</small>}</div>
}

export function ModelCatalog({ catalog, settings, set, refresh }: {
  catalog: ModelEntry[]; settings: AgentSettings; set: (patch: Partial<AgentSettings>) => void; refresh: ReactNode
}) {
  const fallback = settings.contextFallbackTokens
  const [custom, setCustom] = useState(false)
  const choice = custom || fallback != null && !presets.includes(fallback) ? 'custom' : String(fallback ?? 'auto')
  const configured = (settings.models ?? []).map(entry => typeof entry === 'string' ? { id: entry } : entry)
  const write = (id: string, field: 'label' | 'context', value: string) => {
    const entries = [...configured]
    const index = entries.findIndex(entry => (catalogModel(entry.id, catalog)?.id ?? entry.id) === id)
    if (index >= 0) entries[index] = { ...entries[index], [field]: value || undefined }
    else if (value) entries.push({ id, [field]: value })
    set({ models: entries })
  }
  return <section className="model-catalog">
    <header><h3>Каталог моделей <span className="muted num">· {catalog.length}</span></h3>{refresh}</header>
    {catalog.map(m => {
      const meta = m.contextWindow
      const own = configured.find(entry => (catalogModel(entry.id, catalog)?.id ?? entry.id) === m.id)
      const source = meta?.source === 'context-command' ? (meta.detail ? 'Замер /context detail' : 'Замер /context') : meta ? sourceNames[meta.source] : 'Размер окна неизвестен'
      const availability = m.available == null ? 'Доступность не проверена' : m.available ? 'Доступна' : 'Недоступна'
      return <details key={m.id} className="model-catalog-entry">
        <summary aria-label={`Настройки модели ${m.id}`}>
          <ModelLoadDot entry={m} />
          <span className="model-catalog-name"><strong>{m.label || m.id}</strong>
            <small>{m.label && m.label !== m.id ? m.id + ' · ' : ''}{source}{meta?.stale ? ' · ранее' : ''}{m.available !== true && ' · ' + availability}</small></span>
          <span className="num" title={source}>{meta?.displays?.nominal ?? quantity(meta?.nominal ?? meta?.limit, meta?.precision === 'approximate')}</span>
          <SlidersHorizontal aria-hidden size={14} />
        </summary>
        <div className="model-catalog-fields">
          <label>Название<Input aria-label={`Подпись ${m.id}`} value={own?.label ?? ''} placeholder={m.label || m.id}
            onChange={e => write(m.id, 'label', e.target.value)} /></label>
          <div><span>Резерв модели, токены</span><TokenField key={own?.context ?? ''} value={own?.context ?? ''} label={`Резерв окна ${m.id}`} onSave={v => write(m.id, 'context', v)} /></div>
        </div>
        <dl>{([
          ['ID модели', m.id], ['Доступность', availability], ['Номинальное окно', meta?.displays?.nominal ?? quantity(meta?.nominal ?? meta?.limit, meta?.precision === 'approximate')],
          ['Эффективное окно', meta?.displays?.effective ?? quantity(meta?.effective)], ['Источник', source],
          ['Обновлено', meta?.at ? new Date(meta.at).toLocaleString('ru-RU') : '—'],
          ['Предупреждение', meta?.displays?.warn ?? quantity(meta?.thresholds?.warn)], ['Автосжатие', meta?.displays?.auto ?? quantity(meta?.thresholds?.auto)],
          ['Жёсткий предел', meta?.displays?.hard ?? quantity(meta?.thresholds?.hard)],
        ] as const).map(([label, text]) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}</dl>
        {own && m.available === false && <button type="button" className="btn btn-ghost btn-sm"
          onClick={() => set({ models: (settings.models ?? []).filter((_, index) => configured[index] !== own) })}>
          Убрать из настроек профиля
        </button>}
      </details>
    })}
    <div className="model-catalog-default"><span><strong>Резервный размер окна</strong><small>Для моделей без собственного значения</small></span>
      <Select label="Общий резерв окна" value={choice} options={[
        { value: 'auto', label: 'Авто' }, ...presets.map((n, i) => ({ value: String(n), label: ['128k', '256k', '512k', '1M'][i] })),
        { value: 'custom', label: 'Своё значение' },
      ]} onChange={v => { setCustom(v === 'custom'); if (v !== 'custom') set({ contextFallbackTokens: v === 'auto' ? null : Number(v) }) }} />
    </div>
    {choice === 'custom' && <TokenField key={fallback ?? 'new'} label="Общий резерв, токены" value={String(fallback ?? '')}
      onSave={v => { set({ contextFallbackTokens: v ? Number(v) : null }); if (!v) setCustom(false) }} />}
  </section>
}
