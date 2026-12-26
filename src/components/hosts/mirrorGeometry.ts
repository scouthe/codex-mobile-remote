export type Size = { width: number; height: number }
export type Point = { x: number; y: number }
export type MirrorMeta = {
  deviceWidth: number; deviceHeight: number; offsetTop?: number | null; pageScaleFactor?: number | null
}

export function fitFrame(box: Size, image: Size, zoom: number, pan: Point, rotated: boolean) {
  const available = rotated ? { width: box.height, height: box.width } : box
  const fit = Math.min(available.width / image.width, available.height / image.height) * zoom
  const width = image.width * fit, height = image.height * fit
  const clamp = (value: number, size: number, space: number) => {
    const max = Math.max(0, (size - space) / 2)
    return Math.max(-max, Math.min(value, max))
  }
  return { width, height, x: clamp(pan.x, rotated ? height : width, box.width),
    y: clamp(pan.y, rotated ? width : height, box.height), rotated }
}

// Pointer and pan are in screen pixels relative to the centre of the viewport.
// Input events target Desktop CSS pixels, not JPEG pixels or Android device pixels.
export function desktopPoint(point: Point, frame: ReturnType<typeof fitFrame>, meta: MirrorMeta) {
  const x = point.x - frame.x, y = point.y - frame.y
  if (!frame.width || !frame.height) return
  const u = .5 + (frame.rotated ? y : x) / frame.width
  const v = .5 + (frame.rotated ? -x : y) / frame.height
  const scale = meta.pageScaleFactor || 1
  const top = meta.offsetTop || 0
  if (u < 0 || u > 1 || v < 0 || v > 1 || v * meta.deviceHeight < top) return
  return { x: u * meta.deviceWidth / scale, y: (v * meta.deviceHeight - top) / scale }
}
