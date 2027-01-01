import { render } from '@solidjs/testing-library'
import { createSignal, flush, onSettled, type Component } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { describe, expect, it } from 'vite-plus/test'
import { Field, Input } from './controls'
import { Dialog, Popover } from './overlays'
import { Alert } from './alert'
import { Button } from './button'
import { Card } from './card'

describe('owned JSX slots', () => {
  const cases: Array<[string, Component<{ slot: JSX.Element }>]> = [
    ['Card body', props => <Card>{props.slot}</Card>],
    ['Card header', props => <Card header={props.slot} />],
    ['Card actions', props => <Card title="Tools" actions={props.slot} />],
    ['Card footer', props => <Card footer={props.slot} />],
    ['Button label', props => <Button>{props.slot}</Button>],
    ['Button adornment', props => <Button leading={props.slot}>Tools</Button>],
    ['Alert description', props => <Alert description={props.slot} />],
    ['Alert actions', props => <Alert title="Tools" actions={props.slot} />],
    ['Input adornment', props => <Input value="" onValueChange={() => {}} leading={props.slot} />],
    [
      'Input description',
      props => <Input value="" onValueChange={() => {}} description={props.slot} />
    ],
    ['Field body', props => <Field label="Name">{props.slot}</Field>],
    [
      'Dialog footer',
      props => (
        <Dialog open onOpenChange={() => {}} title="Tools" footer={props.slot}>
          Body
        </Dialog>
      )
    ],
    [
      'Popover heading',
      props => (
        <Popover open onOpenChange={() => {}} trigger="Tools" title={props.slot}>
          Body
        </Popover>
      )
    ]
  ]
  for (const [name, Wrapper] of cases)
    it(`resolves ${name} once and disposes its owner`, () => {
      let created = 0,
        mounted = 0,
        disposed = 0
      function Probe() {
        created++
        onSettled(() => {
          mounted++
          return () => {
            disposed++
          }
        })
        return <span data-probe="">One instance</span>
      }
      const result = render(() => (
        <Wrapper
          slot={
            <span>
              <Probe />
            </span>
          }
        />
      ))
      flush()
      expect(created).toBe(1)
      expect(mounted).toBe(1)
      expect(document.querySelectorAll('[data-probe]')).toHaveLength(1)
      result.unmount()
      expect(disposed).toBe(1)
    })

  it('updates reactive slot content without remounting its nested input', () => {
    let rename!: (label: string) => void
    const result = render(() => {
      const [label, setLabel] = createSignal('First')
      rename = setLabel
      return (
        <Card>
          <div>
            <span>{label()}</span>
            <input aria-label="Rename" />
          </div>
        </Card>
      )
    })
    flush()
    const input = result.getByRole('textbox') as HTMLInputElement
    input.value = 'Unsaved name'
    input.focus()
    rename('Second')
    flush()
    expect(result.getByText('Second')).toBeDefined()
    expect(result.getByRole('textbox')).toBe(input)
    expect(input.value).toBe('Unsaved name')
    expect(document.activeElement).toBe(input)
  })
})
