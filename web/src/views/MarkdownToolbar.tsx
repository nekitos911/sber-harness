import { Bold, Image, Italic, Link, List, ListChecks, ListOrdered, Quote, Strikethrough } from 'lucide-react'
import type { RefObject } from 'react'
import type { EditorView } from '@codemirror/view'
import { IconButton } from '../components/ui'
import { markdownEdit, type MarkdownAction } from './markdownCommands'
import './MarkdownToolbar.css'

const groups = [
  [['h1', 'Заголовок 1', 'H1'], ['h2', 'Заголовок 2', 'H2'], ['h3', 'Заголовок 3', 'H3']],
  [['bold', 'Полужирный', <Bold />], ['italic', 'Курсив', <Italic />], ['strike', 'Зачёркнутый', <Strikethrough />]],
  [['ordered', 'Нумерованный список', <ListOrdered />], ['bullet', 'Маркированный список', <List />],
    ['task', 'Список задач', <ListChecks />], ['quote', 'Цитата', <Quote />]],
  [['link', 'Вставить ссылку', <Link />], ['image', 'Вставить изображение', <Image />]],
] as const

export function MarkdownToolbar({ editor }: { editor: RefObject<EditorView | null> }) {
  const apply = (action: MarkdownAction) => {
    const view = editor.current
    if (!view || view.state.readOnly) return
    view.dispatch({ ...markdownEdit(view.state, action), scrollIntoView: true, userEvent: 'input.format' })
    view.focus()
  }
  return <div className="md-format" role="group" aria-label="Форматирование Markdown">
    {groups.map(group => <div key={group[0][0]} className="md-format-group">
      {group.map(([action, label, icon]) => <IconButton key={action} size="sm" label={label} icon={icon}
        onMouseDown={event => event.preventDefault()} onClick={() => apply(action)} />)}
    </div>)}
  </div>
}
