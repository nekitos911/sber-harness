import type { LanguageSupport } from '@codemirror/language'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { java } from '@codemirror/lang-java'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { sql } from '@codemirror/lang-sql'
import { yaml } from '@codemirror/lang-yaml'
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight'

export function codeLanguage(id: string): LanguageSupport | null {
  switch (id.toLowerCase()) {
    case 'javascript': case 'js': case 'mjs': case 'cjs': return javascript()
    case 'jsx': return javascript({ jsx: true })
    case 'typescript': case 'ts': case 'mts': case 'cts': return javascript({ typescript: true })
    case 'tsx': return javascript({ typescript: true, jsx: true })
    case 'python': case 'py': return python()
    case 'java': case 'kt': return java()
    case 'json': case 'jsonc': return json()
    case 'md': case 'markdown': return markdown({ codeLanguages: (name) => codeLanguage(name)?.language ?? null })
    case 'css': case 'scss': case 'less': return css()
    case 'html': case 'htm': case 'vue': case 'svelte': return html()
    case 'sql': return sql()
    case 'yml': case 'yaml': return yaml()
    default: return null
  }
}

export const codeHighlight = tagHighlighter([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword], class: 'syn-keyword' },
  { tag: [t.string, t.special(t.string), t.regexp], class: 'syn-string' },
  { tag: [t.number, t.bool, t.null, t.atom], class: 'syn-number' },
  { tag: [t.comment, t.lineComment, t.blockComment], class: 'syn-comment' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: 'syn-fn' },
  { tag: [t.typeName, t.className, t.namespace], class: 'syn-type' },
  { tag: [t.propertyName, t.attributeName], class: 'syn-prop' },
  { tag: [t.meta, t.annotation, t.tagName], class: 'syn-meta' },
  { tag: t.heading, class: 'syn-heading' },
  { tag: t.link, class: 'syn-link' },
  { tag: t.invalid, class: 'syn-invalid' },
])

export function codeSegments(text: string, id: string) {
  const segments: { from: number; to: number; className?: string }[] = []
  // shortcut: very large blocks render as plain text, add viewport-based highlighting if needed.
  const language = text.length <= 50_000 ? codeLanguage(id) : null
  let offset = 0
  if (language) {
    highlightTree(language.language.parser.parse(text), codeHighlight, (from, to, className) => {
      if (offset < from) segments.push({ from: offset, to: from })
      segments.push({ from, to, className })
      offset = to
    })
  }
  if (offset < text.length) segments.push({ from: offset, to: text.length })
  return segments
}
