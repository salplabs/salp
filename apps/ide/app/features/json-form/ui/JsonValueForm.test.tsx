import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { commitFormValue } from '../../../../test/jsonForm'
import { JsonValueForm } from './JsonValueForm'

it('follows what is pasted, also with comments in it', () => {
  const onChange = vi.fn()
  const { container, unmount } = render(() => (
    <JsonValueForm value={{ b: 1 }} label="Particle" identity="test" onChange={onChange} />
  ))
  flush()
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.assign(paste, { clipboardData: { getData: () => '{ "a": { "x": 1 /* c */ } }' } })
  container.querySelector('.form')!.dispatchEvent(paste)
  expect(onChange).toHaveBeenLastCalledWith({ b: 1, a: { x: 1 } })
  commitFormValue(container, 'B', '2')
  expect(onChange).toHaveBeenLastCalledWith({ b: 2, a: { x: 1 } })
  unmount()
})
