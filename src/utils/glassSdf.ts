/**
 * Generates an optical convex-bezel SDF displacement map (as a PNG data URL)
 * following Aave Labs' "Building Glass for the Web" approach:
 * - Flat neutral center (R=128, G=128) so underlying text stays undistorted
 * - Smooth convex squircle/rounded-rect bezel normals along the outer rim
 *   so corners bend light cleanly without creasing or tearing.
 */
const cache = new Map<string, string>()

export function generateGlassDisplacementMap(
  width: number,
  height: number,
  cornerRadius: number,
  bezelWidth = 18,
): string {
  const w = Math.max(32, Math.round(width))
  const h = Math.max(32, Math.round(height))
  const r = Math.min(cornerRadius, Math.min(w, h) / 2)
  const bw = Math.min(bezelWidth, Math.min(w, h) / 2)
  const key = `${w}x${h}:${Math.round(r)}:${Math.round(bw)}`

  const hit = cache.get(key)
  if (hit) return hit

  if (typeof document === 'undefined') return ''

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''

  const img = ctx.createImageData(w, h)
  const data = img.data

  const halfW = w / 2
  const halfH = h / 2
  // Inner box half-extents for rounded-rect SDF
  const bx = Math.max(0, halfW - r)
  const by = Math.max(0, halfH - r)

  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - halfH
    const ay = Math.abs(py)
    const qy = ay - by

    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - halfW
      const ax = Math.abs(px)
      const qx = ax - bx

      // Exact signed distance to rounded box boundary (negative inside)
      const ox = Math.max(qx, 0)
      const oy = Math.max(qy, 0)
      const outsideDist = Math.hypot(ox, oy)
      const insideDist = Math.min(Math.max(qx, qy), 0)
      const sdf = outsideDist + insideDist - r

      // Distance inward from border (>= 0 inside element)
      const distFromEdge = -sdf
      const idx = (y * w + x) * 4

      if (distFromEdge <= 0 || distFromEdge >= bw) {
        // Neutral displacement in center and outside
        data[idx] = 128
        data[idx + 1] = 128
        data[idx + 2] = 128
        data[idx + 3] = 255
        continue
      }

      // Compute smooth outward surface normal of the rounded-box SDF
      let nx = 0
      let ny = 0
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy) || 1
        nx = (qx / len) * Math.sign(px)
        ny = (qy / len) * Math.sign(py)
      } else if (qx > qy) {
        nx = Math.sign(px)
      } else {
        ny = Math.sign(py)
      }

      // Convex dome slope profile: strong refraction right near the bezel edge,
      // easing smoothly to 0 across the bezel width (no sharp crease).
      const t = 1 - distFromEdge / bw // 1 at outer rim, 0 at inner bezel edge
      const smooth = t * t * (3 - 2 * t)
      const magnitude = Math.sin(smooth * (Math.PI / 2))

      // Invert normal so convex glass bends outer light inward like a real lens
      const dx = -nx * magnitude
      const dy = -ny * magnitude

      data[idx] = Math.round(128 + dx * 127)
      data[idx + 1] = Math.round(128 + dy * 127)
      data[idx + 2] = 128
      data[idx + 3] = 255
    }
  }

  ctx.putImageData(img, 0, 0)
  const url = canvas.toDataURL('image/png')
  if (cache.size > 60) cache.clear()
  cache.set(key, url)
  return url
}
