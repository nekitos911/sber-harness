import { Bug, ListTodo, FilePenLine, GitCompareArrows, ListChecks, Search } from 'lucide-react'

const EXAMPLES = [
  { icon: GitCompareArrows, label: 'Сравнить требования', hint: 'Укажите два файла через @', text: 'Сравни требования в этих двух файлах. Перечисли расхождения и вопросы к заказчику. ' },
  { icon: Search, label: 'Найти в коде', hint: 'Логика и связи сервисов', text: 'Найди в коде ' },
  { icon: ListChecks, label: 'Задача', hint: 'Реализовать задачу по ссылке или описанию', text: 'Реализуй задачу ' },
  { icon: Bug, label: 'Исправить баг', hint: 'По ссылке на баг', text: 'Поправь баг ' },
  { icon: ListTodo, label: 'Пачка задач', hint: 'Укажите ключи или ссылки на задачи, по одной в строке', text: 'Возьми пачку задач:\n' },
  { icon: ListChecks, label: 'Реализовать по SDD', hint: 'Укажите путь к существующей спецификации и проекты', text: 'Реализуй задачу по существующему SDD ' },
  { icon: FilePenLine, label: 'Подготовить SDD', hint: 'Требования и сценарии', text: 'Подготовь спецификацию по SDD к задаче ' },
  { icon: GitCompareArrows, label: 'Ревью', hint: 'Проверка изменений', text: 'Проведи ревью изменений ' },
]

export function RequestStarters({ choose }: { choose: (text: string) => void }) {
  return <div className="handoff-examples" role="group" aria-label="Начать с шаблона">
    {EXAMPLES.map(({ icon: Icon, label, hint, text }) =>
      <button key={label} type="button" className="handoff-example" onClick={() => choose(text)} data-tip={hint}>
        <Icon aria-hidden />{label}
      </button>)}
  </div>
}
