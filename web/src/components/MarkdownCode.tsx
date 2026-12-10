import { Fragment } from 'react'
import { codeSegments } from '../lib/codeSyntax'

export default function MarkdownCode({ text, language }: { text: string; language: string }) {
  return codeSegments(text, language).map(({ from, to, className }) =>
    className ? <span key={from} className={className}>{text.slice(from, to)}</span>
      : <Fragment key={from}>{text.slice(from, to)}</Fragment>,
  )
}
