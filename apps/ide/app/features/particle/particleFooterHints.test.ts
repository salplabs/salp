import { describe, expect, it } from 'vitest'
import { particleEditorFooterHints } from './particleFooterHints'

const rest = { playing: false, picked: false, handles: false }
const ids = (options: Partial<typeof rest>) =>
  particleEditorFooterHints({ ...rest, ...options }).map(hint => hint.id)

describe('particle editor footer hints', () => {
  it('toggles the play label with playback state', () => {
    expect(particleEditorFooterHints({ ...rest, playing: true })[0]).toMatchObject({
      id: 'particle.playback.toggle',
      label: 'Pause particles',
      keybind: { key: 'space' }
    })
    expect(particleEditorFooterHints(rest)[0]?.label).toBe('Play particles')
  })

  it('follows the selection', () => {
    expect(ids({})).toContain('particle.pick')
    expect(ids({ picked: true })).toEqual(
      expect.arrayContaining(['particle.camera.frameSelection', 'particle.unpick'])
    )
    expect(ids({ picked: true })).not.toContain('particle.pick')
    expect(ids({ handles: true })).toContain('particle.handles')
  })
})
