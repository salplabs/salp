import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { Alert } from './alert'
import { Button } from './button'
import { Checkbox, Input, Slider } from './controls'
import { Collapsible } from './collapsible'
import { SectionHeader } from './section'
import { TabList, TabTrigger, TabsRoot } from './tabs'
import { TreeRow } from './tree'

it('keeps prose selectable and disables selection on click and drag controls', () => {
  const view = render(() => (
    <>
      <Alert title="Build failed" description="The resource pack is missing textures." />
      <Button>Save project</Button>
      <Input ariaLabel="Project name" value="world" onValueChange={() => {}} />
      <Checkbox
        checked={false}
        onCheckedChange={() => {}}
        label="Line numbers"
        description="Show numbers in the gutter."
      />
      <Slider ariaLabel="Opacity" value={40} onValueChange={() => {}} />
      <TreeRow label="entity.json" />
      <TabsRoot value="build" onValueChange={() => {}}>
        <TabList ariaLabel="Panels">
          <TabTrigger value="build">Build</TabTrigger>
        </TabList>
      </TabsRoot>
      <SectionHeader title="Files" />
      <SectionHeader title="Explorer" expanded onExpandedChange={() => {}} />
      <Collapsible label="Advanced" open>
        Details stay readable.
      </Collapsible>
    </>
  ))
  flush()

  expect(
    view.getByText('The resource pack is missing textures.').closest('.select-none')
  ).toBeNull()
  expect(view.getByRole('button', { name: 'Save project' }).classList.contains('select-none')).toBe(
    true
  )
  expect(
    view.getByRole('textbox', { name: 'Project name' }).classList.contains('select-text')
  ).toBe(true)
  expect(view.getByText('Line numbers').classList.contains('select-none')).toBe(true)
  expect(view.getByText('Show numbers in the gutter.').closest('.select-none')).toBeNull()
  expect(
    view.container.querySelector('.salp-checkbox-control')!.classList.contains('select-none')
  ).toBe(true)
  expect(view.getByRole('slider', { name: 'Opacity' }).closest('.select-none')).not.toBeNull()
  expect(
    view.getByText('entity.json').closest('.salp-tree-row')!.classList.contains('select-none')
  ).toBe(true)
  expect(view.getByRole('tab', { name: 'Build' }).classList.contains('select-none')).toBe(true)
  expect(view.getByRole('heading', { name: 'Files' }).classList.contains('select-none')).toBe(false)
  expect(view.getByRole('button', { name: 'Explorer' }).classList.contains('select-none')).toBe(
    true
  )
  expect(view.getByRole('button', { name: 'Advanced' }).classList.contains('select-none')).toBe(
    true
  )
  expect(view.getByText('Details stay readable.').closest('.select-none')).toBeNull()
})
