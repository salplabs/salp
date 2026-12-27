import { createMemo, createSignal, For, Loading, untrack } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { Lexer, type Token, type Tokens, type TokensList } from 'marked'
import { Button, createCopyFeedback, ToolbarToggleButton } from '@salpland/ui'
import { browserStorage, readStored, writeStored } from '../../app/utils/persistentStorage'
import { projectPath } from '../../app/workbench/agent/projectPaths'

type Parsed = Token[] & Pick<TokensList, 'links'>
const NOTHING_PARSED: Parsed = Object.assign([], { links: {} })

/** Parsed nodes only. HTML and images stay inert text; project links use a semantic command. */
export function AgentMarkdown(props: { text: string; onOpen(path: string): void }) {
  // A streamed reply only grows at its end. Blocks that did not change keep their token, and with it
  // their DOM, so each update renders one block and a selection above it survives.
  const tokens = createMemo<Parsed>((known = NOTHING_PARSED) => {
    const next: Parsed = Lexer.lex(props.text, { gfm: true })
    // A link's address may follow at the very end and turns earlier text into a link.
    if (JSON.stringify(next.links) !== JSON.stringify(known.links)) return next
    let index = 0
    while (index < known.length && known[index]!.raw === next[index]?.raw)
      next[index] = known[index++]!
    return next
  })
  return (
    <div class="min-w-0 wrap-anywhere text-sm leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_p]:my-2 [&_p]:whitespace-pre-wrap [&_ul]:my-2 [&_ul]:list-disc [&_ul]:ps-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:ps-5 [&_blockquote]:border-s-2 [&_blockquote]:border-[var(--salp-border-accented)] [&_blockquote]:ps-3 [&_blockquote]:text-[var(--salp-text-muted)] [&_code]:rounded [&_code]:bg-[var(--salp-surface-muted)] [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs">
      <Blocks tokens={tokens()} onOpen={props.onOpen} />
    </div>
  )
}
function Inline(props: { tokens: Token[]; onOpen(path: string): void }) {
  return (
    <For each={props.tokens}>
      {token => {
        if (token.type === 'strong' || token.type === 'em' || token.type === 'del')
          return (
            <Dynamic component={token.type}>
              <Inline tokens={(token as Tokens.Strong).tokens} onOpen={props.onOpen} />
            </Dynamic>
          )
        if (token.type === 'codespan') return <code>{token.text}</code>
        if (token.type === 'br') return <br />
        if (token.type === 'link') {
          const link = token as Tokens.Link
          const path = projectPath(link.href)
          return /^https?:\/\//i.test(link.href) ? (
            <a
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              class="text-[var(--salp-accent)] underline underline-offset-2"
            >
              <Inline tokens={link.tokens} onOpen={props.onOpen} />
            </a>
          ) : path ? (
            <button
              type="button"
              class="cursor-pointer text-[var(--salp-accent)] underline underline-offset-2"
              onClick={() => props.onOpen(path)}
            >
              <Inline tokens={link.tokens} onOpen={props.onOpen} />
            </button>
          ) : (
            <span>
              <Inline tokens={link.tokens} onOpen={props.onOpen} />
            </span>
          )
        }
        const text = token as Tokens.Text
        return text.tokens ? (
          <Inline tokens={text.tokens} onOpen={props.onOpen} />
        ) : (
          <>{text.text ?? token.raw}</>
        )
      }}
    </For>
  )
}
function Blocks(props: { tokens: Token[]; onOpen(path: string): void }) {
  return (
    <For each={props.tokens}>
      {token => {
        switch (token.type) {
          case 'space':
            return null
          case 'heading':
            return (
              <Dynamic
                component={`h${Math.min(token.depth + 1, 6)}`}
                class="mt-4 mb-2 font-semibold text-[var(--salp-text-highlighted)]"
              >
                <Inline tokens={token.tokens ?? []} onOpen={props.onOpen} />
              </Dynamic>
            )
          case 'paragraph':
            return (
              <p>
                <Inline tokens={token.tokens ?? []} onOpen={props.onOpen} />
              </p>
            )
          case 'text':
            return (
              <p>
                <Inline tokens={[token]} onOpen={props.onOpen} />
              </p>
            )
          case 'code':
            return <Code token={token as Tokens.Code} />
          case 'blockquote':
            return (
              <blockquote>
                <Blocks tokens={token.tokens ?? []} onOpen={props.onOpen} />
              </blockquote>
            )
          case 'list':
            return (
              <Dynamic
                component={token.ordered ? 'ol' : 'ul'}
                start={token.ordered ? token.start : undefined}
              >
                <For each={token.items}>
                  {item => (
                    <li>
                      {item.task && (
                        <input
                          type="checkbox"
                          disabled
                          checked={item.checked}
                          aria-label="Task complete"
                        />
                      )}
                      <Blocks tokens={item.tokens} onOpen={props.onOpen} />
                    </li>
                  )}
                </For>
              </Dynamic>
            )
          case 'table':
            return (
              <div class="my-2 overflow-auto">
                <table class="w-full border-collapse text-xs">
                  <thead>
                    <tr>
                      <For each={token.header}>
                        {cell => (
                          <th class="border border-[var(--salp-border)] px-3 py-2 text-start">
                            <Inline tokens={cell.tokens} onOpen={props.onOpen} />
                          </th>
                        )}
                      </For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={token.rows}>
                      {row => (
                        <tr>
                          <For each={row}>
                            {cell => (
                              <td class="border border-[var(--salp-border)] px-3 py-2">
                                <Inline tokens={cell.tokens} onOpen={props.onOpen} />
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
          case 'hr':
            return <hr class="my-4 border-[var(--salp-border)]" />
          default:
            return <p>{token.raw}</p>
        }
      }}
    </For>
  )
}
const WRAP_KEY = 'salp-ide-agent-code-wrap'

function Code(props: { token: Tokens.Code }) {
  const storage = browserStorage()
  const [wrap, setWrap] = createSignal(readStored(storage, WRAP_KEY) === '1')
  const feedback = createCopyFeedback()
  const copy = () => void feedback.copy(untrack(() => props.token.text))
  const language = () => props.token.lang?.split(/\s/)[0] ?? ''
  const spans = createMemo(async () => {
    const [code, name] = [props.token.text, language()]
    const { highlightCode } = await import('../../app/workbench/codemirror/highlightCode')
    return highlightCode(code, name)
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
        class={[
          'overflow-auto p-3 leading-5 [&_code]:bg-transparent! [&_code]:p-0!',
          wrap() && 'whitespace-pre-wrap'
        ]}
      >
        <code>
          <Loading fallback={props.token.text}>
            <For each={spans()}>
              {span => (
                <span style={span.color ? { color: span.color } : undefined}>{span.text}</span>
              )}
            </For>
          </Loading>
        </code>
      </pre>
    </div>
  )
}
