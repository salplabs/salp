import { Vector3 } from '@salplabs/scene'

// Centripetal Catmull–Rom, with reflected endpoints. The control points in
// this illustration are distinct, so all three knot intervals are positive.
export function spline(points) {
  const last = points.length - 1
  const knots = [
    points[0].clone().multiplyScalar(2).sub(points[1]),
    ...points,
    points[last]
      .clone()
      .multiplyScalar(2)
      .sub(points[last - 1])
  ]
  function sample(t) {
    const i = Math.min(last - 1, Math.floor(t * last)),
      u = t * last - i
    const [a, b, c, d] = knots.slice(i, i + 4)
    const l = Math.sqrt(a.distanceTo(b)),
      m = Math.sqrt(b.distanceTo(c)),
      r = Math.sqrt(c.distanceTo(d))
    function component(k) {
      const v = (c[k] - b[k]) / m
      const start = ((b[k] - a[k]) / l - (c[k] - a[k]) / (l + m) + v) * m
      const end = (v - (d[k] - b[k]) / (m + r) + (d[k] - c[k]) / r) * m
      return (
        b[k] +
        start * u +
        (-3 * b[k] + 3 * c[k] - 2 * start - end) * u * u +
        (2 * b[k] - 2 * c[k] + start + end) * u * u * u
      )
    }
    return new Vector3(component('x'), component('y'), component('z'))
  }
  const lengths = [0]
  let prev = sample(0)
  for (let i = 1; i <= 2000; i++) {
    const p = sample(i / 2000)
    lengths.push(lengths[i - 1] + p.distanceTo(prev))
    prev = p
  }
  const length = lengths.at(-1)
  function time(fraction) {
    const distance = fraction * length
    const i = lengths.findIndex(v => v >= distance)
    return i ? (i - 1 + (distance - lengths[i - 1]) / (lengths[i] - lengths[i - 1])) / 2000 : 0
  }
  return {
    length,
    sample,
    point: f => sample(time(f)),
    tangent(f) {
      const t = time(f)
      return sample(t + 0.0001)
        .sub(sample(t - 0.0001))
        .normalize()
    }
  }
}

export function shell(outline) {
  const profile = Array.from({ length: 49 }, (_, i) => outline.sample(i / 48))
  const vertices = [],
    normals = [],
    indices = []
  for (let i = 0; i <= 64; i++) {
    const s = Math.sin((i * Math.PI) / 32),
      c = Math.cos((i * Math.PI) / 32)
    for (let j = 0; j <= 48; j++) {
      const { x, y } = profile[j]
      const { x: dx, y: dy } = profile[Math.min(j + 1, 48)]
        .clone()
        .sub(profile[Math.max(j - 1, 0)])
        .normalize()
      vertices.push(x * s, y, x * c)
      normals.push(dy * s, -dx, dy * c)
      const a = i * 49 + j
      if (i < 64 && j < 48) indices.push(a, a + 49, a + 1, a + 50, a + 1, a + 49)
    }
  }
  return { vertices, normals, indices }
}

export function water() {
  const vertices = [],
    indices = []
  for (let j = 0; j <= 420; j++)
    for (let i = 0; i <= 500; i++) {
      vertices.push(i * (260 / 500) - 130, 0, Math.fround(j * (150 / 420) - 75) - 62)
      const a = j * 501 + i
      if (j < 420 && i < 500) indices.push(a, a + 501, a + 1, a + 501, a + 502, a + 1)
    }
  return { vertices, indices }
}
