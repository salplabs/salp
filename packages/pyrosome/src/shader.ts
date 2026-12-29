// The common arithmetic uses scalar and vector declarations only.
export function wg(code: string) {
  return code
    .replace(/\b(float|bool|int|uint|vec[234]) (\w+)\s*=/g, 'var $2:$1=')
    .replace(/\bfloat\b/g, 'f32')
    .replace(/\bint\b/g, 'i32')
    .replace(/\buint\b/g, 'u32')
    .replace(/\b(vec[234])\b/g, '$1f')
}
