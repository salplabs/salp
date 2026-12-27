/**
 * Astro client renderer for Solid 2 (`@solidjs/web`).
 * Prefer `client:only` for islands that depend on browser APIs or the UI kit.
 */
import { createStore, reconcile } from 'solid-js'
import { createComponent, hydrate, render } from '@solidjs/web'

const alreadyInitializedElements = new WeakMap()

export default (element) => (Component, props, slotted, { client }) => {
  if (!element.hasAttribute('ssr') && client !== 'only') return
  const isHydrate = client !== 'only'
  let slot
  const slots = {}
  if (Object.keys(slotted).length > 0) {
    if (client !== 'only') {
      const iterator = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT, (node) => {
        if (node === element) return NodeFilter.FILTER_SKIP
        if (node.nodeName === 'ASTRO-SLOT') return NodeFilter.FILTER_ACCEPT
        if (node.nodeName === 'ASTRO-ISLAND') return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_SKIP
      })
      while ((slot = iterator.nextNode())) {
        slots[slot.getAttribute('name') || 'default'] = slot
      }
    }
    for (const [key, value] of Object.entries(slotted)) {
      if (slots[key]) continue
      slots[key] = document.createElement('astro-slot')
      if (key !== 'default') slots[key].setAttribute('name', key)
      slots[key].innerHTML = value
    }
  }
  const { default: children, ...named } = slots
  if (alreadyInitializedElements.has(element)) {
    alreadyInitializedElements.get(element)(reconcile({ ...props, ...named, children }))
    return
  }
  const [store, setStore] = createStore({ ...props, ...named, children })
  alreadyInitializedElements.set(element, setStore)
  const fn = () => createComponent(Component, store)
  let dispose
  if (isHydrate) {
    dispose = hydrate(fn, element, { renderId: element.dataset.solidRenderId })
  } else {
    element.innerHTML = ''
    dispose = render(fn, element)
  }
  element.addEventListener('astro:unmount', () => dispose(), { once: true })
}
