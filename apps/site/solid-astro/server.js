/**
 * Astro server renderer for Solid 2. Sync string rendering only — Solid 2
 * dropped `renderToStringAsync` / `Suspense` in favor of streaming APIs.
 */
import { createComponent, generateHydrationScript, NoHydration, renderToString, ssr } from '@solidjs/web'
import { getContext, incrementId } from './context.js'

const slotName = (str) => str.trim().replace(/[-_]([a-z])/g, (_, w) => w.toUpperCase())
const escapeSlotName = (str) => str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function check(Component) {
  if (typeof Component !== 'function') return false
  if (Component.name === 'QwikComponent') return false
  const componentStr = Component.toString()
  if (componentStr.includes('$$payload') || componentStr.includes('$$renderer')) return false
  try {
    const result = await renderToStaticMarkup.call(this, Component, {}, {})
    return typeof result.html === 'string'
  } catch {
    return false
  }
}

async function renderToStaticMarkup(Component, props, { default: children, ...slotted } = {}, metadata = {}) {
  const ctx = getContext(this.result)
  const renderId = metadata?.hydrate ? incrementId(ctx) : ''
  const needsHydrate = metadata?.astroStaticSlot ? !!metadata.hydrate : true
  const tagName = needsHydrate ? 'astro-slot' : 'astro-static-slot'

  const renderFn = () => {
    const slots = {}
    for (const [key, value] of Object.entries(slotted)) {
      const name = slotName(key)
      slots[name] = ssr(`<${tagName} name="${escapeSlotName(name)}">${value}</${tagName}>`)
    }
    const newProps = {
      ...props,
      ...slots,
      children: children != null ? ssr(`<${tagName}>${children}</${tagName}>`) : children
    }
    const tree = createComponent(Component, newProps)
    return needsHydrate ? tree : createComponent(NoHydration, { get children() { return tree } })
  }

  const componentHtml = renderToString(renderFn, {
    renderId,
    ...(needsHydrate ? {} : { noScripts: true })
  })
  return {
    attrs: { 'data-solid-render-id': renderId },
    html: componentHtml
  }
}

const renderer = {
  name: 'solid-js',
  check,
  renderToStaticMarkup,
  supportsAstroStaticSlot: true,
  renderHydrationScript: () => generateHydrationScript()
}

export default renderer
