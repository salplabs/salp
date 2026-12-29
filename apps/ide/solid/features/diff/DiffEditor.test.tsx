import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { expectNoReactiveWarnings } from '../../../test/reactiveWarnings'
import { flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { DiffEditor } from './DiffEditor'
import type { CanonicalFeatureModel } from '../studio/canonicalFeature'
import type { ComponentProps } from 'solid-js'

type Props =
  ComponentProps<typeof DiffEditor>['model'] extends CanonicalFeatureModel<infer P> ? P : never
vi.mock('./TextDiff', () => ({
  TextDiff: (props: { original: string; modified: string }) => (
    <pre aria-label="Text comparison">
      {props.original} → {props.modified}
    </pre>
  )
}))
const patch = 'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new'
function fixture(conflict = false, staged = false) {
  const data = {
    path: 'file.json',
    originalPath: null,
    original: 'old',
    modified: 'new',
    patch,
    staged,
    texture: null,
    conflict: conflict ? { binary: false, base: 'base', ours: 'ours', theirs: 'theirs' } : null
  }
  const save = vi.fn(async () => true)
  const context = {
    editSource: vi.fn(async () => ({ document: {}, save })),
    git: {
      diff: vi.fn(async () => data),
      applySelection: vi.fn(async () => {}),
      resolveConflict: vi.fn(async () => {})
    },
    changed: vi.fn(async () => {}),
    guard: vi.fn(async (execute: () => Promise<void>) => {
      await execute()
      return true
    }),
    openSource: vi.fn()
  }
  let live = true
  const model: CanonicalFeatureModel<Props> = {
    getSnapshot: () => ({
      kind: 'diff',
      locale: 'en_US',
      props: { ...data, context: context as unknown as Props['context'] }
    }),
    subscribe: () => () => {},
    commands: {
      isCurrent: () => live,
      document: () => undefined,
      viewState: () => ({}),
      emit() {},
      setLocale() {},
      codeOptions: () => ({}),
      connect: () => () => {}
    }
  }
  return {
    model,
    save,
    context,
    retire: () => {
      live = false
    }
  }
}
it('selects patch lines and stages the exact displayed patch through the canonical Git owner', async () => {
  const f = fixture(),
    capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <DiffEditor model={f.model} />)
  await waitFor(() => expect(f.context.git.diff).toHaveBeenCalledOnce())
  fireEvent.click(view.getByRole('button', { name: 'Select changes' }))
  flush()
  fireEvent.click(view.getByRole('checkbox', { name: 'Select patch line 5' }))
  flush()
  fireEvent.click(view.getByRole('button', { name: 'Stage selected lines' }))
  flush()
  await waitFor(() =>
    expect(f.context.git.applySelection).toHaveBeenCalledExactlyOnceWith(
      'file.json',
      patch,
      [5],
      false
    )
  )
  await waitFor(() => expect(f.context.changed).toHaveBeenCalledWith(false))
  view.unmount()
  expectNoReactiveWarnings(capture)
  capture.stop()
})
it('keeps guarded conflict resolution and source navigation in the canonical owner', async () => {
  const f = fixture(true)
  const view = render(() => <DiffEditor model={f.model} />)
  await waitFor(() => expect(view.getByRole('button', { name: 'Accept ours' })).toBeDefined())
  fireEvent.click(view.getByRole('button', { name: 'Edit result' }))
  expect(f.context.openSource).toHaveBeenCalledWith('file.json')
  f.context.guard.mockImplementationOnce(async () => false)
  fireEvent.click(view.getByRole('button', { name: 'Accept ours' }))
  flush()
  await Promise.resolve()
  flush()
  expect(f.context.git.resolveConflict).not.toHaveBeenCalled()
  fireEvent.click(view.getByRole('button', { name: 'Accept theirs' }))
  flush()
  await waitFor(() =>
    expect(f.context.git.resolveConflict).toHaveBeenCalledExactlyOnceWith('file.json', 'theirs')
  )
  f.retire()
  fireEvent.click(view.getByRole('button', { name: 'Mark result resolved' }))
  flush()
  expect(f.context.git.resolveConflict).toHaveBeenCalledTimes(1)
  view.unmount()
})

it('retains the last successful comparison and patch when refresh fails, then recovers on retry', async () => {
  const f = fixture()
  const freshPatch = patch.replace('-old', '-loaded before').replace('+new', '+loaded after')
  f.context.git.diff.mockResolvedValue({
    path: 'file.json',
    originalPath: null,
    original: 'loaded before',
    modified: 'loaded after',
    patch: freshPatch,
    staged: false,
    texture: null,
    conflict: null
  })
  const view = render(() => <DiffEditor model={f.model} />)
  await waitFor(() =>
    expect(view.getByLabelText('Text comparison').textContent).toContain('loaded before')
  )
  f.context.git.diff.mockRejectedValueOnce(new Error('Git is temporarily busy'))
  fireEvent.click(view.getByRole('button', { name: 'Refresh diff' }))
  await view.findByText('Error: Git is temporarily busy')
  expect(view.getByLabelText('Text comparison').textContent).toContain('loaded after')
  fireEvent.click(view.getByRole('button', { name: 'Select changes' }))
  flush()
  fireEvent.click(view.getByRole('checkbox', { name: 'Select patch line 5' }))
  flush()
  fireEvent.click(view.getByRole('button', { name: 'Stage selected lines' }))
  await waitFor(() =>
    expect(f.context.git.applySelection).toHaveBeenCalledExactlyOnceWith(
      'file.json',
      freshPatch,
      [5],
      false
    )
  )
  await waitFor(() => expect(view.queryByText('Error: Git is temporarily busy')).toBeNull())
  expect(view.getByLabelText('Text comparison').textContent).toContain('loaded after')
  view.unmount()
})

it('only acquires the live document for explicit worktree edits and saves through it', async () => {
  const f = fixture()
  const view = render(() => <DiffEditor model={f.model} />)
  const edit = await view.findByRole('button', { name: 'Edit working tree' })
  expect(f.context.editSource).not.toHaveBeenCalled()
  fireEvent.click(edit)
  flush()
  const save = await view.findByRole('button', { name: 'Save file' })
  expect(f.context.editSource).toHaveBeenCalledWith('file.json')
  fireEvent.click(save)
  flush()
  await waitFor(() => expect(f.save).toHaveBeenCalledOnce())
  view.unmount()
  const staged = fixture(false, true)
  const readonly = render(() => <DiffEditor model={staged.model} />)
  await waitFor(() => expect(staged.context.git.diff).toHaveBeenCalled())
  expect(readonly.queryByRole('button', { name: 'Edit working tree' })).toBeNull()
  readonly.unmount()
})
