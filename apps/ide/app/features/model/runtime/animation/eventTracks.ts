import type { AnimationEventTrackName } from '@salplabs/editor-model'

export const eventTracks = {
  particle_effects: {
    title: 'Particle effects',
    label: 'Particles',
    icon: 'sparkles',
    color: 'success'
  },
  sound_effects: { title: 'Sound effects', label: 'Sounds', icon: 'volume-2', color: 'info' },
  timeline: { title: 'Timeline', label: 'Timeline', icon: 'flag', color: 'secondary' }
} as const satisfies Record<
  AnimationEventTrackName,
  { title: string; label: string; icon: string; color: string }
>
