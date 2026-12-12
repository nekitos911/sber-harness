import { Select } from './ui'

export const budgetHint = 'В режиме «Авто» Harness учитывает память и процессоры компьютера. Если бюджет исчерпан, новые запуски ждут. Текущая работа продолжится и может превысить бюджет.'

export function MemoryBudgetPicker({ value, onChange }: { value: number; onChange: (mib: number) => void }) {
  const amounts = [...new Set([0, 512, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 65536, value])]
  return <Select label="Бюджет памяти Harness" value={String(value)} onChange={v => onChange(Number(v))}
    options={amounts.sort((a, b) => a - b).map(n => ({
      value: String(n), label: !n ? 'Авто · по компьютеру' : n % 1024 ? `${n} МиБ` : `${n / 1024} ГиБ`,
    }))} />
}
