const terms = [
  ['timeout', 'таймаут', 'время ожидания'],
  ['review', 'ревью'],
  ['hooks', 'hook', 'хуки', 'хук'],
  ['skills', 'skill', 'навыки', 'навык'],
  ['commands', 'команды', 'команда'],
  ['subagents', 'workers', 'субагенты', 'исполнители', 'исполнителей'],
  ['permissions', 'разрешения', 'полномочия', 'права'],
  ['sandbox', 'песочница'],
  ['headless', 'отдельный запуск', 'на каждое сообщение'],
  ['acp', 'процесс на чат'],
  ['openspec', 'opsx'],
  ['память', 'памяти', 'оперативная', 'оперативной', 'озу', 'ram', 'memory'],
  ['ресурсы', 'ресурсов', 'нагрузка', 'нагрузку'],
]

export function matchesSettingSearch(text: string, query: string) {
  const content = text.toLowerCase()
  return query.toLowerCase().trim().split(/\s+/).every(word =>
    content.includes(word) || terms.some(group => group.includes(word) && group.some(term => content.includes(term))))
}
