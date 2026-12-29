import { expect, it, vi } from 'vite-plus/test'
import { ModelView } from '../page/models.ts'

it('isolates a manual clip on both sides until game playback is restored', () => {
  for (const hasWalk of [true, false]) {
    const view = Object.assign(Object.create(ModelView.prototype), {
      gameState: { clips: { bite: {} } },
      surface: { invalidate: vi.fn() },
      model: {
        animator: {
          stop: vi.fn(),
          setEntity: vi.fn(),
          play: vi.fn(() => hasWalk),
          resetToBindPose: vi.fn()
        }
      }
    })
    const { animator } = view.model
    view.chooseClip('walk')
    expect(animator.setEntity).toHaveBeenLastCalledWith(null)
    expect(animator.play).toHaveBeenCalledWith('walk', { exclusive: true })
    expect(animator.resetToBindPose).toHaveBeenCalledTimes(hasWalk ? 0 : 1)
    view.chooseClip('')
    expect(animator.stop).toHaveBeenCalledTimes(2)
    expect(animator.setEntity).toHaveBeenLastCalledWith(view.gameState)
    expect(animator.play).toHaveBeenCalledTimes(1)
  }
})
