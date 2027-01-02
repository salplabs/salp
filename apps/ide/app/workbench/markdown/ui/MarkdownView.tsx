import {
  createMemo,
  createSignal,
  For,
  Loading,
  Match,
  Show,
  Switch,
  untrack,
  type Component
} from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Lexer, type Token, type Tokens, type TokensList } from 'marked'
import { Button, createCopyFeedback, ToolbarToggleButton, classes, whileShown } from '@salplabs/ui'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import { resolveMarkdownPath } from '../markdownPaths'

type Parsed = Token[] & Pick<TokensList, 'links'>
const NOTHING_PARSED: Parsed = Object.assign([], { links: {} })

type MarkdownViewProps = {
  text: string
  onOpen(path: string): void
  /** Project-relative path of the rendered document, used to resolve relative links. */
  basePath?: string
  /** Document typography (real h1–h6 sizes) instead of compact chat headings. */
  document?: boolean
}

/** Parsed nodes only. HTML and images stay inert text; project links use a semantic command. */
export function MarkdownView(props: MarkdownViewProps) {
  const text = whileShown(() => props.text)
  // A streamed reply only grows at its end. Blocks that did not change keep their token, so an
  // update stops at them, and the last one updates in place.
  const tokens = createMemo<Parsed>((known = NOTHING_PARSED) => {
    const next: Parsed = Lexer.lex(text(), { gfm: true })
    // A link's address may follow at the very end and turns earlier text into a link.
    if (JSON.stringify(next.links) !== JSON.stringify(known.links)) return next
    let index = 0
    while (index < known.length && known[index]!.raw === next[index]?.raw)
      next[index] = known[index++]!
    return next
  })
  return (
    <div class="min-w-0 wrap-anywhere text-sm leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_p]:my-2 [&_p]:whitespace-pre-wrap [&_ul]:my-2 [&_ul]:list-disc [&_ul]:ps-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:ps-5 [&_blockquote]:border-s-2 [&_blockquote]:border-[var(--salp-border-accented)] [&_blockquote]:ps-3 [&_blockquote]:text-[var(--salp-text-muted)] [&_code]:rounded [&_code]:bg-[var(--salp-surface-muted)] [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs">
      <Blocks
        tokens={tokens()}
        onOpen={props.onOpen}
        basePath={props.basePath}
        document={props.document}
      />
    </div>
  )
}

type NodeProps<T extends Token = Token> = {
  token: T
  onOpen(path: string): void
  basePath?: string
  document?: boolean
}

/** What a token is stays the same at its place in the list, so it is told apart by that alone. */
function Inline(props: { tokens: Token[]; onOpen(path: string): void; basePath?: string }) {
  return (
    <For each={props.tokens} keyed={false}>
      {token => (
        <Dynamic
          component={INLINE[token().type] ?? InlineText}
          token={token()}
          onOpen={props.onOpen}
          basePath={props.basePath}
        />
      )}
    </For>
  )
}
const Mark = (props: NodeProps) => (
  <Dynamic component={props.token.type as 'strong' | 'em' | 'del'}>
    <Inline
      tokens={(props.token as Tokens.Strong).tokens}
      onOpen={props.onOpen}
      basePath={props.basePath}
    />
  </Dynamic>
)
function InlineText(props: NodeProps) {
  const token = () => props.token as Tokens.Text
  return (
    <Show when={token().tokens} fallback={token().text ?? token().raw}>
      {tokens => <Inline tokens={tokens()} onOpen={props.onOpen} basePath={props.basePath} />}
    </Show>
  )
}
function Link(props: NodeProps) {
  const link = () => props.token as Tokens.Link
  const path = createMemo(() => resolveMarkdownPath(link().href, props.basePath))
  const content = <Inline tokens={link().tokens} onOpen={props.onOpen} basePath={props.basePath} />
  return (
    <Switch fallback={<span>{content}</span>}>
      <Match when={/^https?:\/\//i.test(link().href)}>
        <a
          href={link().href}
          target="_blank"
          rel="noopener noreferrer"
          class="text-[var(--salp-accent)] underline underline-offset-2"
        >
          {content}
        </a>
      </Match>
      <Match when={path()}>
        {path => (
          <button
            type="button"
            class="cursor-pointer text-[var(--salp-accent)] underline underline-offset-2"
            onClick={() => props.onOpen(path())}
          >
            {content}
          </button>
        )}
      </Match>
    </Switch>
  )
}
const INLINE: Record<string, Component<NodeProps>> = {
  strong: Mark,
  em: Mark,
  del: Mark,
  codespan: props => <code>{(props.token as Tokens.Codespan).text}</code>,
  br: () => <br />,
  link: Link
}

function Blocks(props: {
  tokens: Token[]
  onOpen(path: string): void
  basePath?: string
  document?: boolean
}) {
  return (
    <For each={props.tokens} keyed={false}>
      {token => (
        <Dynamic
          component={BLOCKS[token().type] ?? Raw}
          token={token()}
          onOpen={props.onOpen}
          basePath={props.basePath}
          document={props.document}
        />
      )}
    </For>
  )
}
const Raw = (props: NodeProps) => <p>{props.token.raw}</p>
function List(props: NodeProps) {
  const list = () => props.token as Tokens.List
  return (
    <Dynamic
      component={list().ordered ? 'ol' : 'ul'}
      start={list().ordered ? (list().start as number) : undefined}
    >
      <For each={list().items} keyed={false}>
        {item => (
          <li>
            <Show when={item().task}>
              <input type="checkbox" disabled checked={item().checked} aria-label="Task complete" />
            </Show>
            <Blocks
              tokens={item().tokens}
              onOpen={props.onOpen}
              basePath={props.basePath}
              document={props.document}
            />
          </li>
        )}
      </For>
    </Dynamic>
  )
}
function Table(props: NodeProps) {
  const table = () => props.token as Tokens.Table
  return (
    <div class="my-2 overflow-auto">
      <table class="w-full border-collapse text-xs">
        <thead>
          <tr>
            <For each={table().header} keyed={false}>
              {cell => (
                <th class="border border-[var(--salp-border)] px-3 py-2 text-start">
                  <Inline tokens={cell().tokens} onOpen={props.onOpen} basePath={props.basePath} />
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <For each={table().rows} keyed={false}>
            {row => (
              <tr>
                <For each={row()} keyed={false}>
                  {cell => (
                    <td class="border border-[var(--salp-border)] px-3 py-2">
                      <Inline
                        tokens={cell().tokens}
                        onOpen={props.onOpen}
                        basePath={props.basePath}
                      />
                    </td>
                  )}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}

const DOCUMENT_HEADING_CLASSES: Record<number, string> = {
  1: 'mt-6 mb-3 border-b border-[var(--salp-border)] pb-2 text-2xl font-semibold text-[var(--salp-text-highlighted)]',
  2: 'mt-5 mb-2 text-xl font-semibold text-[var(--salp-text-highlighted)]',
  3: 'mt-4 mb-2 text-lg font-semibold text-[var(--salp-text-highlighted)]',
  4: 'mt-4 mb-1.5 text-base font-semibold text-[var(--salp-text-highlighted)]',
  5: 'mt-3 mb-1 text-sm font-semibold text-[var(--salp-text-highlighted)]',
  6: 'mt-3 mb-1 text-xs font-semibold text-[var(--salp-text-muted)]'
}

const BLOCKS: Record<string, Component<NodeProps>> = {
  space: () => null,
  heading: props => {
    const heading = () => props.token as Tokens.Heading
    const level = () =>
      props.document ? Math.min(heading().depth, 6) : Math.min(heading().depth + 1, 6)
    const headingClass = () =>
      props.document
        ? (DOCUMENT_HEADING_CLASSES[level()] ?? DOCUMENT_HEADING_CLASSES[6]!)
        : 'mt-4 mb-2 font-semibold text-[var(--salp-text-highlighted)]'
    return (
      <Dynamic component={`h${level()}`} class={headingClass()}>
        <Inline tokens={heading().tokens} onOpen={props.onOpen} basePath={props.basePath} />
      </Dynamic>
    )
  },
  paragraph: props => (
    <p>
      <Inline
        tokens={(props.token as Tokens.Paragraph).tokens}
        onOpen={props.onOpen}
        basePath={props.basePath}
      />
    </p>
  ),
  text: props => (
    <p>
      <InlineText token={props.token} onOpen={props.onOpen} basePath={props.basePath} />
    </p>
  ),
  code: props => <Code token={props.token as Tokens.Code} />,
  blockquote: props => (
    <blockquote>
      <Blocks
        tokens={(props.token as Tokens.Blockquote).tokens}
        onOpen={props.onOpen}
        basePath={props.basePath}
        document={props.document}
      />
    </blockquote>
  ),
  list: List,
  table: Table,
  hr: () => <hr class="my-4 border-[var(--salp-border)]" />
}

const WRAP_KEY = 'salp-ide-agent-code-wrap'

function Code(props: { token: Tokens.Code }) {
  const storage = browserStorage()
  const [wrap, setWrap] = createSignal(readStored(storage, WRAP_KEY) === '1')
  const feedback = createCopyFeedback()
  const copy = () => void feedback.copy(untrack(() => props.token.text))
  const language = () => props.token.lang?.split(/\s/)[0] ?? ''
  const colored = createMemo(async () => {
    const [code, name] = [props.token.text, language()]
    const { coloredCode } = await import('~/workbench/codeEditor/languages')
    return coloredCode(code, name)
  })
  return (
    <div class="my-3 overflow-hidden rounded-lg border border-[var(--salp-border)]">
      <div class="flex items-center gap-1 bg-[var(--salp-surface-muted)] px-3 py-1 text-2xs text-[var(--salp-text-muted)]">
        <span class="flex-1">{language() || 'code'}</span>
        <ToolbarToggleButton
          size="xs"
          icon="wrap-text"
          label="Wrap lines"
          pressed={wrap()}
          onPressedChange={value => {
            setWrap(value)
            writeStored(storage, WRAP_KEY, value ? '1' : '0')
          }}
        />
        <Button size="xs" variant="ghost" onClick={copy}>
          {feedback.label({ idle: 'Copy code' })}
        </Button>
        <feedback.Status />
      </div>
      <pre
        class={classes(
          'overflow-auto p-3 leading-5 [&_code]:bg-transparent! [&_code]:p-0!',
          wrap() && 'whitespace-pre-wrap'
        )}
      >
        <code>
          <Loading fallback={props.token.text}>{colored()}</Loading>
        </code>
      </pre>
    </div>
  )
}
