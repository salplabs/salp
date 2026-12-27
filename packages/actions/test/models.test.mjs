import { expect, it, vi } from 'vite-plus/test'
import { ModelView } from '../page/models.ts'

it('isolates a manual clip on both sides until game playback is restored', () => {
  for (const hasWalk of [true, false]) {
    const view = Object.assign(Object.create(ModelView.prototype), {
      gameState: { clips: { bite: {} } },
      stopAnimation: vi.fn(),
      setEntityState: vi.fn(),
      playAnimation: vi.fn(() => hasWalk),
      resetToBindPose: vi.fn()
    })
    view.chooseClip('walk')
    expect(view.setEntityState).toHaveBeenLastCalledWith(null)
    expect(view.playAnimation).toHaveBeenCalledWith('walk', { exclusive: true })
    expect(view.resetToBindPose).toHaveBeenCalledTimes(hasWalk ? 0 : 1)
    view.chooseClip('')
    expect(view.stopAnimation).toHaveBeenCalledTimes(2)
    expect(view.setEntityState).toHaveBeenLastCalledWith(view.gameState)
    expect(view.playAnimation).toHaveBeenCalledTimes(1)
  }
})
