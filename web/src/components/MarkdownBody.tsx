import { lazy, Suspense, useRef, useState, type ComponentPropsWithoutRef, type ReactElement } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'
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

export default function MarkdownBody({ text, contextCompactions }: { text: string; contextCompactions: boolean }) {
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
