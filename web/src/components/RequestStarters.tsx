import { Bug, ChevronDown, ClipboardCheck, FilePenLine, GitCompareArrows, GitPullRequest, Layers, Link2, ListChecks, ListTodo, Search } from 'lucide-react'
import { MenuButton } from './ui'

const EXAMPLES = [
  { icon: Link2, label: 'Задача по ссылке', hint: 'Вставьте ссылку на задачу или её описание', text: 'Реализуй задачу ' },
  { icon: ListChecks, label: 'Реализовать по SDD', hint: 'Укажите путь или ссылку на спецификацию. Агент сверит проекты по SDD.', text: 'Реализуй задачу по существующему SDD ' },
  { icon: GitCompareArrows, label: 'Сравнить требования', hint: 'Укажите два файла через @', text: 'Сравни требования в этих двух файлах. Перечисли расхождения и вопросы к заказчику. ' },
  { icon: ClipboardCheck, label: 'Тест-кейсы', hint: 'Укажите задачу, требования или файл через @', text: 'Составь тест-кейсы в чате без изменения файлов. Для каждого укажи предусловия, шаги и ожидаемый результат. Включи граничные и негативные сценарии. Требования: ' },
]

const MORE = [
  { icon: Layers, label: 'Несколько сервисов', hint: 'Перечислите сервисы и общее изменение', text: 'Реализуй изменение в нескольких сервисах. Проверь зависимости и совместимость. Сервисы и задача: ' },
  { icon: Search, label: 'Найти в коде', hint: 'Логика и связи сервисов', text: 'Найди в коде ' },
  { icon: Bug, label: 'Исправить баг', hint: 'По ссылке на баг', text: 'Поправь баг ' },
  { icon: ListTodo, label: 'Пачка задач', hint: 'Укажите ключи или ссылки на задачи, по одной в строке', text: 'Возьми пачку задач:\n' },
  { icon: FilePenLine, label: 'Подготовить SDD', hint: 'Требования и сценарии', text: 'Подготовь спецификацию по SDD к задаче ' },
  { icon: GitPullRequest, label: 'Ревью', hint: 'Проверка изменений', text: 'Проведи ревью изменений ' },
]

export function RequestStarters({ choose }: { choose: (text: string) => void }) {
  return <div className="handoff-examples" role="group" aria-label="Начать с шаблона">
    {EXAMPLES.map(({ icon: Icon, label, hint, text }) =>
      <button key={label} type="button" className="handoff-example" onClick={() => choose(text)} data-tip={hint}>
        <Icon aria-hidden />{label}
      </button>)}
    <MenuButton className="handoff-example" label="Ещё шаблоны" icon={<>Ещё <ChevronDown aria-hidden /></>}
      placement="bottom-end" items={MORE.map(({ icon: Icon, label, hint, text }) =>
        ({ icon: <Icon aria-hidden />, label, tip: hint, onSelect: () => choose(text) }))} />
  </div>
}
