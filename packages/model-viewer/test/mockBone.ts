export function mockBone() {
  const position = [0, 0, 0] as [number, number, number]
  const rotation = [0, 0, 0] as [number, number, number]
  const scale = [1, 1, 1] as [number, number, number]
  return {
    position: {
      get x() {
        return position[0]
      },
      set x(value: number) {
        position[0] = value
      },
      get y() {
        return position[1]
      },
      set y(value: number) {
        position[1] = value
      },
      get z() {
        return position[2]
      },
      set z(value: number) {
        position[2] = value
      },
      toArray: () => [...position],
      set: (...xyz: number[]) => {
        position[0] = xyz[0] ?? 0
        position[1] = xyz[1] ?? 0
        position[2] = xyz[2] ?? 0
      }
    },
    rotation: {
      get x() {
        return rotation[0]
      },
      set x(value: number) {
        rotation[0] = value
      },
      get y() {
        return rotation[1]
      },
      set y(value: number) {
        rotation[1] = value
      },
      get z() {
        return rotation[2]
      },
      set z(value: number) {
        rotation[2] = value
      },
      toArray: () => [...rotation],
      set: (...xyz: number[]) => {
        rotation[0] = xyz[0] ?? 0
        rotation[1] = xyz[1] ?? 0
        rotation[2] = xyz[2] ?? 0
      }
    },
    scale: {
      get x() {
        return scale[0]
      },
      set x(value: number) {
        scale[0] = value
      },
      get y() {
        return scale[1]
      },
      set y(value: number) {
        scale[1] = value
      },
      get z() {
        return scale[2]
      },
      set z(value: number) {
        scale[2] = value
      },
      set: (...xyz: number[]) => {
        scale[0] = xyz[0] ?? 1
        scale[1] = xyz[1] ?? 1
        scale[2] = xyz[2] ?? 1
      },
      toArray: () => [...scale]
    },
    userData: {
      defaultRotation: [0, 0, 0] as [number, number, number],
      defaultPosition: [0, 0, 0] as [number, number, number]
    },
    _position: position,
    _rotation: rotation,
    _scale: scale
  }
}
