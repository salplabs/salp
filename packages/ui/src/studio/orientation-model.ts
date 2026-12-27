export type CameraView =
  | 'perspective'
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'top'
  | 'bottom'
  | 'side'
export type OrientationBubble = {
  id: string
  label: string
  positive: boolean
  color: string
  view: CameraView
  hint: string
  x: number
  y: number
  depth: number
}
const AXES: ReadonlyArray<
  Omit<OrientationBubble, 'x' | 'y' | 'depth'> & { direction: readonly [number, number, number] }
> = [
  {
    id: '+x',
    label: 'X',
    positive: true,
    color: 'var(--salp-danger)',
    direction: [-1, 0, 0],
    view: 'left',
    hint: 'Left (+X)'
  },
  {
    id: '-x',
    label: '',
    positive: false,
    color: 'var(--salp-danger)',
    direction: [1, 0, 0],
    view: 'right',
    hint: 'Right (−X)'
  },
  {
    id: '+y',
    label: 'Y',
    positive: true,
    color: 'var(--salp-success)',
    direction: [0, 1, 0],
    view: 'top',
    hint: 'Top (+Y)'
  },
  {
    id: '-y',
    label: '',
    positive: false,
    color: 'var(--salp-success)',
    direction: [0, -1, 0],
    view: 'bottom',
    hint: 'Bottom (−Y)'
  },
  {
    id: '+z',
    label: 'Z',
    positive: true,
    color: 'var(--salp-info)',
    direction: [0, 0, 1],
    view: 'back',
    hint: 'Back (+Z)'
  },
  {
    id: '-z',
    label: '',
    positive: false,
    color: 'var(--salp-info)',
    direction: [0, 0, -1],
    view: 'front',
    hint: 'Front (−Z)'
  }
]
/** Camera-space axes, including the Bedrock X mirror used by model previews. */
export function orientationBubbles(
  quaternion: readonly [number, number, number, number],
  mirrorX = true
): OrientationBubble[] {
  const [qx, qy, qz, qw] = quaternion
  return AXES.map(({ direction, ...axis }) => {
    const [vx, vy, vz] = direction
    const x = !mirrorX && axis.id.endsWith('x') ? -vx : vx
    const [ux, uy, uz] = [-qx, -qy, -qz]
    const tx = 2 * (uy * vz - uz * vy),
      ty = 2 * (uz * x - ux * vz),
      tz = 2 * (ux * vy - uy * x)
    const rx = x + qw * tx + uy * tz - uz * ty
    const ry = vy + qw * ty + uz * tx - ux * tz
    const rz = vz + qw * tz + ux * ty - uy * tx
    if (!mirrorX && axis.id.endsWith('x')) {
      axis.view = axis.view === 'left' ? 'right' : 'left'
      axis.hint = axis.positive ? 'Right (+X)' : 'Left (−X)'
    }
    return { ...axis, x: 38 + rx * 26, y: 38 - ry * 26, depth: rz }
  }).sort((a, b) => a.depth - b.depth)
}
