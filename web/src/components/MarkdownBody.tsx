import { lazy, Suspense, useRef, useState, type ComponentPropsWithoutRef, type ReactElement } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy, Image } from 'lucide-react'
import type { MessageFiles } from './Markdown'
import { ChatAttachment } from './chat/ChatAttachment'
import { isImagePath, markMessageFiles } from '../lib/attachments'
import { ContextDivider } from './chat/ContextDivider'
import { markContextCompactions, readContextCompaction } from './chat/contextCompaction'

const MarkdownCode = lazy(() => import('./MarkdownCode'))

function CodeBlock(props: ComponentPropsWithoutRef<'pre'>) {
  const ref = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(ref.current?.textContent ?? '')
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch { /* clipboard blocked: nothing to do */ }
  }
  return (
    <div className="md-code">
      <button type="button" className="icon-btn icon-btn-sm md-copy" onClick={copy} aria-label={copied ? 'Скопировано' : 'Копировать код'}>
        {copied ? <Check /> : <Copy />}
      </button>
      <pre ref={ref}>{props.children}</pre>
    </div>
  )
}

const components: Components = {
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled aria-label={checked ? 'Выполнено' : 'Не выполнено'} />,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ className, children }) => {
    const language = /(?:^|\s)language-([^\s]+)/.exec(className ?? '')?.[1]
    if (!language || typeof children !== 'string') return <code className={className}>{children}</code>
    return <code className={className}>
      <Suspense fallback={children}><MarkdownCode text={children} language={language} /></Suspense>
    </code>
  },
  a: ({ href, children }) => href
    ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
    : <span>{children}</span>,
  img: ({ src, alt, title }) => {
    if (!src) return <span>{alt}</span>
    // A rendered document must not make requests to external image hosts.
    if (URL.parse(src, location.href)?.origin !== location.origin) {
      return <a href={src} target="_blank" rel="noreferrer noopener">{alt || src}</a>
    }
    return <img src={src} alt={alt ?? ''} title={title} loading="lazy" />
  },
}

const transcriptComponents: Components = {
  ...components,
  aside: ({ children }) => {
    const data = typeof children === 'string' ? readContextCompaction(children) : null
    return data ? <ContextDivider {...data} /> : <aside>{children}</aside>
  },
}
const transcriptPlugins = [markContextCompactions]

// Parsed trees by text (ReactMarkdown is a pure function): a chat shown again, its older messages, the same report on
// another screen are not parsed again — parsing was most of the cost of opening a long chat.
const parsed = new Map<string, ReactElement>()
const plugins = [remarkGfm]

function attachedMessage(text: string, { cwd, paths }: MessageFiles) {
  const placed = new Set<number>()
  const body = ReactMarkdown({
    children: text, remarkPlugins: plugins, rehypePlugins: [() => markMessageFiles(paths, placed)],
    components: { ...components, span: ({ node, children }) => {
      const n = Number(node?.properties.attachment)
      const path = paths[n - 1]
      if (!path) return <span>{children}</span>
      return isImagePath(path)
        ? <span className="chip file-chip" data-inline><span className="message-image-ref"><Image aria-hidden />Изображение №{n}</span></span>
        : <ChatAttachment cwd={cwd} path={path} message={text} inline />
    } },
  })
  const previews = paths.map((path, i) => ({ path, number: i + 1 })).filter(file => !placed.has(file.number))
  return <>
    {!!previews.length && <div className="msg-atts" aria-label="Вложения">
      {previews.map(({ path, number }) => <ChatAttachment key={number} cwd={cwd} path={path} number={number} message={text} />)}
    </div>}
    {body}
  </>
}

export default function MarkdownBody({ text, contextCompactions, files }: { text: string; contextCompactions: boolean; files?: MessageFiles }) {
  // В разных чатах одному и тому же тексту могут соответствовать разные локальные файлы.
  if (files?.paths.length) return attachedMessage(text, files)
  const decorate = contextCompactions && text.includes('IMPORTANT: This conversation')
  const key = (decorate ? '1' : '0') + text
  let tree = parsed.get(key)
  if (!tree) {
    tree = ReactMarkdown({
      remarkPlugins: plugins, components: decorate ? transcriptComponents : components,
      rehypePlugins: decorate ? transcriptPlugins : undefined, children: text,
    }) as ReactElement
    parsed.set(key, tree)
    if (parsed.size > 1000) parsed.delete(parsed.keys().next().value!) // oldest out
  }
  return tree
}
