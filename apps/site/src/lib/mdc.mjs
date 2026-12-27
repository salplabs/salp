/**
 * Lightweight Nuxt Content / MDC compatibility for the Astro docs migration:
 * - ` ```lang [file]` → Shiki title meta
 * - `:::note|tip|warning` / `:::card-group` / `:::card` / `:::steps` container directives
 *   (remark-directive syntax; nest with longer fences, e.g. `::::steps` around `:::tip`)
 * and lets a path in a heading wrap after its slashes, so a phone keeps file names whole.
 */
import { visit } from 'unist-util-visit'

export function codeTitleRemark() {
  return tree => {
    visit(tree, 'code', node => {
      if (!node.meta) return
      const match = node.meta.match(/^\[([^\]]+)\]$/)
      if (!match) return
      node.meta = `title="${match[1]}"`
    })
  }
}

export function headingPaths() {
  return tree => {
    visit(tree, 'heading', heading => {
      visit(heading, 'inlineCode', node => {
        const parts = node.value.split(/(?<=\/)(?=.)/)
        if (parts.length < 2) return
        node.data = {
          ...node.data,
          hChildren: parts.flatMap((value, index) => [
            ...(index ? [{ type: 'element', tagName: 'wbr', properties: {}, children: [] }] : []),
            { type: 'text', value }
          ])
        }
      })
    })
  }
}

/** A Markdown paragraph that renders with the given element and class. */
function titleParagraph(value, className) {
  return {
    type: 'paragraph',
    data: { hName: 'p', hProperties: { class: className } },
    children: [{ type: 'text', value }]
  }
}

function directiveToCallout(node, kind) {
  const title = kind[0].toUpperCase() + kind.slice(1)
  node.data ??= {}
  node.data.hName = 'aside'
  node.data.hProperties = { class: 'docs-callout' }
  node.children = [titleParagraph(title, 'docs-callout-title'), ...node.children]
}

function directiveToCard(node) {
  const attrs = node.attributes ?? {}
  node.data ??= {}
  node.data.hName = 'a'
  node.data.hProperties = {
    class: 'docs-card',
    href: attrs.to ?? '#',
    ...(attrs.target ? { target: attrs.target, rel: 'noopener noreferrer' } : {})
  }
  const kids = []
  if (attrs.title) {
    kids.push(titleParagraph(attrs.title, 'docs-card-title'))
  }
  kids.push(...node.children)
  node.children = kids
}

/** Run after `remark-directive` so container/leaf directives are present. */
export function mdcDirectives() {
  return tree => {
    visit(tree, node => {
      if (
        node.type !== 'containerDirective' &&
        node.type !== 'leafDirective' &&
        node.type !== 'textDirective'
      )
        return
      const name = node.name
      if (name === 'note' || name === 'tip' || name === 'warning') {
        directiveToCallout(node, name)
        return
      }
      if (name === 'card-group') {
        node.data ??= {}
        node.data.hName = 'div'
        node.data.hProperties = { class: 'docs-card-group' }
        return
      }
      if (name === 'card') {
        directiveToCard(node)
        return
      }
      if (name === 'steps') {
        node.data ??= {}
        node.data.hName = 'div'
        node.data.hProperties = { class: 'docs-steps' }
      }
    })
  }
}
