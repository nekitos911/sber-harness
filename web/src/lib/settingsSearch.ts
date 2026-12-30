const terms = [
  ['timeout', 'таймаут', 'тайм-аут', 'время ожидания', 'ожидание первого ответа'],
  ['review', 'ревью'],
  ['hooks', 'hook', 'хуки', 'хук'],
  ['skills', 'skill', 'навыки', 'навык'],
  ['commands', 'команды', 'команда'],
  ['subagents', 'workers', 'субагенты', 'субагентов', 'исполнители', 'исполнителей', 'помощники'],
  ['автозакрытие', 'автозакрытия', 'автоскрытие', 'автозакрывать'],
  ['завершенные', 'завершенных'],
  ['permissions', 'разрешения', 'полномочия', 'права'],
  ['sandbox', 'песочница'],
  ['headless', 'отдельный запуск', 'на каждое сообщение'],
  ['acp', 'процесс на чат'],
  ['openspec', 'opsx'],
  ['память', 'памяти', 'оперативная', 'оперативной', 'озу', 'ram', 'memory'],
  ['ресурсы', 'ресурсов', 'нагрузка', 'нагрузку'],
]

const normalize = (s: string) => s.toLowerCase().replaceAll('ё', 'е').replace(/[‑–]/g, '-')

export function matchesSettingSearch(text: string, query: string) {
  const content = normalize(text)
  return normalize(query).trim().split(/\s+/).every(word =>
    content.includes(word) || terms.some(group => group.includes(word) && group.some(term => content.includes(term))))
}
