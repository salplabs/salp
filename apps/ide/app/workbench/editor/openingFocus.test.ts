// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { claimFocus } from './openingFocus'

afterEach(() => document.body.replaceChildren())

function show(html: string) {
  document.body.innerHTML = html
  return (id: string) => document.getElementById(id)!
}

const PAGE = `
  <button id="tab"></button>
  <div role="tree"><div id="row" tabindex="-1"></div></div>
  <input id="filter">
  <div id="palette" role="dialog" aria-modal="true"><input id="search"></div>
  <div id="menu" role="menu"><div id="item" tabindex="-1"></div></div>
  <div data-salp-editor-pane="left"><textarea id="editor"></textarea></div>
`

describe('the focus of an editor that opens', () => {
  it.each(['tab', 'row', 'search', 'item', 'editor'])('leaves %s if it stayed there', id => {
    const get = show(PAGE)
    get(id).focus()
    expect(claimFocus()()).toBe(true)
  })

  it.each([
    ['tab', 'search'],
    ['tab', 'filter'],
    ['row', 'search'],
    ['row', 'tab'],
    ['editor', 'filter'],
    ['search', 'item']
  ])('does not take it from what the user went to: %s to %s', (from, to) => {
    const get = show(PAGE)
    get(from).focus()
    const mayFocus = claimFocus()
    get(to).focus()
    expect(mayFocus()).toBe(false)
  })

  it('takes it if nobody has it, also because the element has left the page', () => {
    const get = show(PAGE)
    expect(claimFocus()()).toBe(true)
    get('row').focus()
    const mayFocus = claimFocus()
    get('row').remove()
    expect(mayFocus()).toBe(true)
  })

  it('still takes it after the menu or dialog that began the opening gave it back', () => {
    const get = show(PAGE)
    for (const layer of ['item', 'search'])
      for (const opener of ['row', 'editor']) {
        get(layer).focus()
        const mayFocus = claimFocus()
        get(opener).focus()
        expect(mayFocus()).toBe(true)
        get('filter').focus()
        expect(mayFocus()).toBe(false)
      }
  })
})
