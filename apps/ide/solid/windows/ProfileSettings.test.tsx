import { fireEvent, render, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { ProfileSummary } from '@salpland/protocol'
import { draftFromSummary, profileDraftProblem, writeProfile } from '~/shared/profileEdits'
import { BUILT_IN_PROFILES } from '~/shared/buildProfiles'
import { insertPlaceholder } from './NameTemplateInput'
import { ProfileSettings } from './ProfileSettings'

const beta: ProfileSummary = {
  ...BUILT_IN_PROFILES[1]!,
  name: 'beta',
  configured: true,
  strict: true,
  config: { extends: 'release', strict: true, target: { behaviorPack: 'dist/bp' } }
}

function click(element: Element) {
  fireEvent.click(element)
  flush()
}

function setup(
  preview: ProfileSummary | null = null,
  profiles: readonly ProfileSummary[] = [...BUILT_IN_PROFILES, beta]
) {
  const commands = {
    save: vi.fn(async () => null),
    preview: vi.fn(async () => preview),
    remove: vi.fn(async () => null)
  }
  const view = render(() => (
    <ProfileSettings
      profiles={profiles}
      packs={['behaviorPack', 'resourcePack']}
      commands={commands}
    />
  ))
  click(view.getByRole('button', { name: 'Edit profile beta' }))
  return { view, commands }
}

describe('ProfileSettings', () => {
  const parent: ProfileSummary = {
    ...beta,
    name: 'base',
    exports: [{ format: 'mcpack', packs: ['resourcePack'] }],
    config: { export: { format: 'mcpack', packs: ['resourcePack'] } }
  }

  it('shows format and packs inherited by a partial export override', () => {
    const child = {
      ...beta,
      extends: 'base',
      config: { extends: 'base', export: { channel: 'beta' } }
    }
    const { view } = setup(null, [parent, child])
    const pack = view.getByRole('checkbox', { name: 'Behavior pack' })
    expect(pack.getAttribute('aria-checked')).toBe('false')
    expect(
      view.getByRole('group', { name: 'Insert into Export 1 file name' }).textContent
    ).toContain('Pack')
  })

  it.each(['parent', 'child'])('does not merge a single-entry list on the %s', position => {
    const base = position === 'parent' ? { ...parent, config: { export: parent.exports } } : parent
    const item = { channel: 'beta' }
    const child = {
      ...beta,
      extends: 'base',
      config: { extends: 'base', export: position === 'child' ? [item] : item }
    }
    const { view } = setup(null, [base, child])
    expect(view.getByRole('checkbox', { name: 'Behavior pack' }).getAttribute('aria-checked')).toBe(
      'true'
    )
  })

  it('overrides an inherited subset when selecting every pack', async () => {
    const child = { ...beta, extends: 'base', config: { extends: 'base' } }
    const { view, commands } = setup(null, [parent, child])
    click(view.getByRole('checkbox', { name: 'Behavior pack' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      exports: [{ packs: ['behaviorPack', 'resourcePack'] }]
    })
  })

  it('allows clearing the label for just one export', async () => {
    const child = { ...beta, config: { label: 'beta', export: { label: 'custom' } } }
    const { view, commands } = setup(null, [child])
    fireEvent.input(view.getByLabelText('Export 1 pack label'), { target: { value: '' } })
    flush()
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      label: 'beta',
      exports: [{ label: '' }]
    })
  })

  it('can inherit an export label again after opting out', async () => {
    const child = { ...beta, config: { label: 'beta', export: { label: '' } } }
    const { view, commands } = setup(null, [child])
    click(view.getByRole('button', { name: 'Inherit export 1 pack label' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({ exports: [{ label: null }] })
  })

  it('prevents new edits while the submitted draft is saving', async () => {
    const { view, commands } = setup()
    let finish!: () => void
    commands.save.mockImplementationOnce(
      () =>
        new Promise<null>(resolve => {
          finish = () => resolve(null)
        })
    )
    click(view.getByRole('button', { name: 'Save to config.json' }))
    const field = view.getByRole('textbox', { name: 'Profile name' })
    expect.soft(field.matches(':disabled')).toBe(true)
    finish()
    await waitFor(() => expect(view.queryByRole('textbox', { name: 'Profile name' })).toBeNull())
  })

  it('restores a partial object after adding and removing another export', async () => {
    const child = {
      ...beta,
      extends: 'base',
      config: { extends: 'base', export: { channel: 'beta' } }
    }
    const { view, commands } = setup(null, [parent, child])
    click(view.getByRole('button', { name: 'Add export' }))
    click(view.getByRole('button', { name: 'Remove export 2' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    const draft = commands.save.mock.calls[0]![0]
    expect(draft.exportList).toBeFalsy()
    expect(draft.exports).toMatchObject([{ channel: 'beta', format: null, packs: null }])
  })

  it('can add another export when the inherited world folder is chosen at export time', async () => {
    const world = { format: 'mcworld' as const }
    const base = { ...parent, exports: [world], config: { export: world } }
    const child = {
      ...beta,
      extends: 'base',
      config: { extends: 'base', export: { channel: 'beta', packs: ['resourcePack'] } }
    }
    const { view, commands } = setup(null, [base, child])
    click(view.getByRole('button', { name: 'Add export' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      exports: [{ format: 'mcworld', channel: 'beta' }, { format: 'mcpack' }]
    })
    const draft = commands.save.mock.calls[0]![0]
    const config = { salp: { profiles: { base: base.config, beta: child.config } } }
    const saved = JSON.parse(writeProfile(JSON.stringify(config), config, draft, 'beta')).salp
      .profiles.beta
    expect.soft(saved.export[0].packs).toEqual(['resourcePack'])
    const reopened = { ...child, exports: saved.export, config: saved }
    expect(profileDraftProblem(draftFromSummary(reopened), [base, reopened], 'beta')).toBeNull()
  })

  it('keeps the world used for a format override after adding an export', async () => {
    const child = {
      ...beta,
      extends: 'base',
      config: { extends: 'base', export: { world: 'worlds/test' } }
    }
    const { view, commands } = setup(null, [parent, child])
    click(view.getByRole('button', { name: 'Add export' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    const config = { salp: { profiles: { base: parent.config, beta: child.config } } }
    const saved = writeProfile(
      JSON.stringify(config),
      config,
      commands.save.mock.calls[0]![0],
      'beta'
    )
    expect(JSON.parse(saved).salp.profiles.beta.export[0].world).toBe('worlds/test')
  })

  it('keeps the effective first export when adding another to a partial override', async () => {
    const world = { format: 'mcworld' as const, world: 'worlds/test', fileName: 'myworld' }
    const base = { ...beta, name: 'base', exports: [world], config: { export: world } }
    const child = {
      ...beta,
      extends: 'base',
      config: { extends: 'base', export: { channel: 'beta' } }
    }
    const { view, commands } = setup(null, [base, child])
    click(view.getByRole('button', { name: 'Add export' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      exports: [{ ...world, channel: 'beta' }, { format: 'mcpack' }]
    })
  })

  it('shows inherited settings and saves only what the profile sets', async () => {
    const { view, commands } = setup()
    // Release has no channel, so its packs keep the manifests' UUIDs and versions.
    expect((view.getByRole('textbox', { name: 'Export channel' }) as HTMLInputElement).value).toBe(
      ''
    )
    expect((view.getByLabelText('Export 1 export channel') as HTMLInputElement).value).toBe('')
    expect(view.getByText(/keep the UUIDs and versions of your manifests/)).toBeTruthy()
    expect(view.queryByRole('button', { name: 'Change' })).toBeNull()
    expect((view.getByRole('textbox', { name: 'Behavior pack' }) as HTMLInputElement).value).toBe(
      'dist/bp'
    )
    click(view.getByRole('button', { name: 'Inherit strict' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'beta',
        extends: 'release',
        strict: null,
        exports: null,
        targets: [{ kind: 'perPack', folders: { behaviorPack: 'dist/bp' } }]
      }),
      'beta'
    )
  })

  it('builds name templates from buttons and shows the names they make', async () => {
    const { view, commands } = setup({
      ...beta,
      packFolders: [
        { pack: 'BP', folder: 'same' },
        { pack: 'RP', folder: 'same' }
      ],
      exports: [{ archives: ['demo-beta.mcaddon'] }]
    })
    const folders = within(view.getByRole('group', { name: 'Insert into Pack folder name' }))
    click(folders.getByRole('button', { name: 'Insert Pack' }))
    click(folders.getByRole('button', { name: 'Insert Profile' }))
    const files = within(view.getByRole('group', { name: 'Insert into Export 1 file name' }))
    // One .mcaddon holds every pack, so it can't be named after one.
    expect(files.queryByRole('button', { name: 'Insert Pack' })).toBeNull()
    expect(
      (view.getByRole('textbox', { name: 'Pack folder name' }) as HTMLInputElement).value
    ).toBe('[pack]_[profile]')
    expect(await view.findByText('demo-beta.mcaddon')).toBeTruthy()
    expect(view.getByText(/Two packs get the same name/)).toBeTruthy()
    expect(commands.preview).toHaveBeenLastCalledWith(
      expect.objectContaining({ packFolder: '[pack]_[profile]' }),
      'beta'
    )
  })

  it('inserts at the caret, over the selection', () => {
    expect(insertPlaceholder('a_b', 2, 3, '[pack]', '-')).toEqual({ value: 'a_[pack]', caret: 8 })
    expect(insertPlaceholder('ab', 1, 1, '[pack]', '-')).toEqual({ value: 'a-[pack]b', caret: 8 })
  })

  it('takes over inherited exports when one is changed', async () => {
    const { view, commands } = setup()
    click(view.getByRole('checkbox', { name: 'Resource pack' }))
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      channel: null,
      exports: [{ format: 'mcaddon', channel: null, packs: ['behaviorPack'] }]
    })
  })

  it('edits the channel and label once, for every export', async () => {
    const { view, commands } = setup()
    fireEvent.input(view.getByRole('textbox', { name: 'Pack label' }), {
      target: { value: 'beta' }
    })
    flush()
    expect((view.getByLabelText('Export 1 pack label') as HTMLInputElement).placeholder).toBe(
      'beta'
    )
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({ label: 'beta', exports: null })
  })

  it('turns an inherited channel off when it is cleared', async () => {
    const { view, commands } = setup()
    click(view.getByRole('button', { name: 'Cancel' }))
    click(view.getByRole('button', { name: 'Edit profile dev' }))
    const channel = view.getByRole('textbox', { name: 'Export channel' }) as HTMLInputElement
    const exported = view.getByLabelText('Export 1 export channel') as HTMLInputElement
    expect([channel.value, exported.value]).toEqual(['dev', 'dev'])
    fireEvent.input(channel, { target: { value: '' } })
    flush()
    expect([channel.value, exported.value]).toEqual(['', ''])
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({ channel: false, exports: null })
  })

  it('turns the channel off for one export, and inherits it again', async () => {
    const { view, commands } = setup()
    click(view.getByRole('button', { name: 'Cancel' }))
    click(view.getByRole('button', { name: 'Edit profile dev' }))
    const channel = view.getByLabelText('Export 1 export channel') as HTMLInputElement
    const inherit = { name: 'Inherit export 1 export channel' }
    expect(view.queryByRole('button', inherit)).toBeNull()
    fireEvent.input(channel, { target: { value: '' } })
    flush()
    expect(channel.value).toBe('')
    click(view.getByRole('button', inherit))
    expect(channel.value).toBe('dev')
    fireEvent.input(channel, { target: { value: '' } })
    flush()
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      channel: null,
      exports: [{ channel: false }]
    })
  })

  it('toggles destinations in place, keeping the folders', async () => {
    const { view, commands } = setup()
    click(view.getByRole('checkbox', { name: 'Dedicated Server' }))
    click(view.getByRole('button', { name: 'Add folder' }))
    fireEvent.input(view.getByLabelText('Folder in the project'), { target: { value: 'dist' } })
    flush()
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() => expect(commands.save).toHaveBeenCalledOnce())
    expect(commands.save.mock.calls[0]![0]).toMatchObject({
      targets: [
        { kind: 'perPack', folders: { behaviorPack: 'dist/bp' } },
        { kind: 'named', name: 'server' },
        { kind: 'folder', path: 'dist' }
      ]
    })
  })

  it('asks before removing a profile', async () => {
    const { view, commands } = setup()
    click(view.getByRole('button', { name: 'Cancel' }))
    click(view.getByRole('button', { name: 'Remove profile beta' }))
    expect(commands.remove).not.toHaveBeenCalled()
    click(await view.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(commands.remove).toHaveBeenCalledWith('beta'))
  })

  it('keeps unsaved changes to a profile when another is removed', async () => {
    const commands = {
      save: vi.fn(async () => null),
      preview: vi.fn(async () => null),
      remove: vi.fn(async () => null)
    }
    const view = render(() => (
      <ProfileSettings
        profiles={[...BUILT_IN_PROFILES, beta, { ...beta, name: 'dist' }]}
        packs={['behaviorPack']}
        commands={commands}
      />
    ))
    click(view.getByRole('button', { name: 'Edit profile beta' }))
    click(view.getByRole('button', { name: 'Inherit strict' }))
    click(view.getByRole('button', { name: 'Remove profile dist' }))
    click(await view.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(commands.remove).toHaveBeenCalledWith('dist'))
    await waitFor(() => expect(view.queryByText('Remove the dist profile?')).toBeNull())
    click(view.getByRole('button', { name: 'Save to config.json' }))
    await waitFor(() =>
      expect(commands.save).toHaveBeenCalledWith(expect.objectContaining({ strict: null }), 'beta')
    )
  })

  it('edits under the profile’s row, keeping the list, and asks before dropping changes', async () => {
    const { view } = setup()
    // The other profiles stay where they were.
    expect(view.getByRole('button', { name: 'Edit profile release' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Close profile beta' })).toBeTruthy()
    click(view.getByRole('button', { name: 'Inherit strict' }))
    click(view.getByRole('button', { name: 'Edit profile release' }))
    expect(await view.findByText('Discard changes to beta?')).toBeTruthy()
    // Still editing beta until the changes are dropped.
    expect(view.getByRole('button', { name: 'Close profile beta' })).toBeTruthy()
    click(await view.findByRole('button', { name: 'Discard' }))
    await waitFor(() =>
      expect(view.getByRole('button', { name: 'Close profile release' })).toBeTruthy()
    )
    expect(view.getByRole('button', { name: 'Edit profile beta' })).toBeTruthy()
  })
})
