import { Vector3 } from './transform'
import { Group, type Object3D } from './nodes'
import { Box3 } from './query'
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial
} from './geometry'

function shape(geometry: BufferGeometry, points: number[] | Float32Array, indices?: number[]) {
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(points), 3))
  if (indices) geometry.setIndex(indices)
}
export class PlaneGeometry extends BufferGeometry {
  constructor(width = 1, height = 1) {
    super()
    const x = width / 2,
      y = height / 2
    shape(this, [-x, -y, 0, x, -y, 0, x, y, 0, -x, y, 0], [0, 1, 2, 2, 3, 0])
  }
}
export class BoxGeometry extends BufferGeometry {
  readonly parameters
  constructor(width = 1, height = 1, depth = 1) {
    super()
    this.parameters = { width, height, depth }
    const points: number[] = []
    for (let i = 0; i < 8; i++)
      points.push(
        (i & 1 ? 0.5 : -0.5) * width,
        (i & 2 ? 0.5 : -0.5) * height,
        (i & 4 ? 0.5 : -0.5) * depth
      )
    shape(
      this,
      points,
      [
        0, 2, 1, 1, 2, 3, 4, 5, 6, 6, 5, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 5, 3, 7, 0, 1, 4, 4, 1, 5, 2,
        6, 3, 3, 6, 7
      ]
    )
  }
}
/** All guide outlines are cuboids. Emit the twelve edges without welding triangles. */
export class EdgesGeometry extends BufferGeometry {
  constructor(box: BufferGeometry) {
    super()
    const out = new Float32Array(72),
      a = box.getAttribute('position').array
    let at = 0
    for (let i = 0; i < 8; i++)
      for (let bit = 1; bit <= 4; bit *= 2)
        if (!(i & bit)) {
          for (let j = 0; j < 3; j++) out[at++] = a[i * 3 + j]!
          for (let j = 0; j < 3; j++) out[at++] = a[(i | bit) * 3 + j]!
        }
    this.setAttribute('position', new BufferAttribute(out, 3))
  }
}
export class CylinderGeometry extends BufferGeometry {
  constructor(top = 1, bottom = 1, height = 1, n = 8) {
    super()
    const y = height / 2,
      points = [0, y, 0, 0, -y, 0],
      indices: number[] = []
    for (let i = 0; i < n; i++) {
      const angle = (i * 2 * Math.PI) / n,
        x = Math.sin(angle),
        z = Math.cos(angle),
        a = 2 + i * 2,
        b = 2 + ((i + 1) % n) * 2
      points.push(x * top, y, z * top, x * bottom, -y, z * bottom)
      if (top) indices.push(0, a, b, a, a + 1, b)
      if (bottom) indices.push(1, b + 1, a + 1, b, a + 1, b + 1)
    }
    shape(this, points, indices)
  }
}
export class ConeGeometry extends CylinderGeometry {
  constructor(r = 1, height = 1, n = 8) {
    super(0, r, height, n)
  }
}
export class CircleGeometry extends BufferGeometry {
  constructor(r = 1, n = 32) {
    super()
    const points = [0, 0, 0],
      indices: number[] = []
    for (let i = 0; i < n; i++) {
      const t = (2 * Math.PI * i) / n
      points.push(Math.cos(t) * r, Math.sin(t) * r, 0)
      indices.push(0, i + 1, ((i + 1) % n) + 1)
    }
    shape(this, points, indices)
  }
}
export class SphereGeometry extends BufferGeometry {
  readonly parameters
  constructor(radius = 1, widthSegments = 32, heightSegments = 16) {
    super()
    this.parameters = { radius, widthSegments, heightSegments }
    const points: number[] = [],
      indices: number[] = [],
      n = widthSegments
    for (let j = 0; j <= heightSegments; j++) {
      const t = (Math.PI * j) / heightSegments,
        y = radius * Math.cos(t),
        r = radius * Math.sin(t)
      for (let i = 0; i < n; i++) {
        const phi = (2 * Math.PI * i) / n
        points.push(-r * Math.cos(phi), y, r * Math.sin(phi))
        if (j === heightSegments) continue
        const a = j * n + i,
          b = j * n + ((i + 1) % n)
        if (j) indices.push(b, a, b + n)
        if (j + 1 < heightSegments) indices.push(a, a + n, b + n)
      }
    }
    shape(this, points, indices)
  }
}
export class GridHelper extends LineSegments<BufferGeometry, LineBasicMaterial> {
  constructor(
    size = 10,
    n = 10,
    center: number | string = 0x444444,
    color: number | string = 0x888888
  ) {
    const points: number[] = [],
      colors: number[] = [],
      half = size / 2,
      main = new Color(center),
      other = new Color(color)
    for (let i = 0; i <= n; i++) {
      const d = (size * i) / n - half,
        c = i * 2 === n ? main : other
      points.push(-half, 0, d, half, 0, d, d, 0, -half, d, 0, half)
      for (let j = 0; j < 4; j++) colors.push(c.r, c.g, c.b)
    }
    const g = new BufferGeometry()
    shape(g, points)
    g.setAttribute('color', new BufferAttribute(new Float32Array(colors), 3))
    super(g, new LineBasicMaterial({ vertexColors: true }))
  }
}
export class AxesHelper extends LineSegments<BufferGeometry, LineBasicMaterial> {
  constructor(size = 1) {
    const g = new BufferGeometry()
    shape(g, [0, 0, 0, size, 0, 0, 0, 0, 0, 0, size, 0, 0, 0, 0, 0, 0, size])
    g.setAttribute(
      'color',
      new BufferAttribute(
        new Float32Array([1, 0, 0, 1, 0.6, 0, 0, 1, 0, 0.6, 1, 0, 0, 0, 1, 0, 0.6, 1]),
        3
      )
    )
    super(g, new LineBasicMaterial({ vertexColors: true }))
  }
}
export class ArrowHelper extends Group {
  constructor(
    direction: Vector3,
    origin: Vector3,
    length: number,
    color: number,
    head: number,
    width: number
  ) {
    super()
    this.position.copy(origin)
    this.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), direction)
    const shaft = new BufferGeometry()
    shape(shaft, [0, 0, 0, 0, length - head, 0])
    this.add(
      new LineSegments(shaft, new LineBasicMaterial({ color })),
      new Mesh(
        new ConeGeometry(width / 2, head, 5).translate(0, length - head / 2, 0),
        new MeshBasicMaterial({ color })
      )
    )
  }
}
export class BoxHelper extends LineSegments<BufferGeometry, LineBasicMaterial> {
  private readonly bounds = new Box3()
  constructor(
    private readonly target: Object3D,
    color: number
  ) {
    super(new EdgesGeometry(new BoxGeometry()), new LineBasicMaterial({ color }))
    this.update()
  }
  update() {
    this.bounds.setFromObject(this.target)
    this.bounds.getCenter(this.position)
    this.bounds.getSize(this.scale)
  }
}
