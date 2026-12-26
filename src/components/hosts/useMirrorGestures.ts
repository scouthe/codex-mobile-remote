import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { desktopPoint, fitFrame, type Point } from './mirrorGeometry'
import type { useWindowMirror } from './useWindowMirror'

const distance = (a: Point, b: Point) => Math.hypot(a.x-b.x, a.y-b.y)
const midpoint = (a: Point, b: Point) => ({ x: (a.x+b.x)/2, y: (a.y+b.y)/2 })
export function useMirrorGestures(stage: Ref<HTMLElement | undefined>, mirror: ReturnType<typeof useWindowMirror>) {
  const box = ref({ width: 0, height: 0 })
  const zoom = ref(1), rotated = ref(false), pan = ref({ x: 0, y: 0 })
  const frame = computed(() => fitFrame(box.value, mirror.image.value, zoom.value, pan.value, rotated.value))
  const style = computed(() => ({
    width: frame.value.width + 'px', height: frame.value.height + 'px',
    transform: 'translate(-50%, -50%) translate(' + frame.value.x + 'px,' + frame.value.y + 'px) rotate(' + (rotated.value ? 90 : 0) + 'deg)',
  }))
  const observer = new ResizeObserver(([entry]) => {
    box.value = { width: entry.contentRect.width, height: entry.contentRect.height }
  })
  onMounted(() => observer.observe(stage.value!))
  onUnmounted(() => observer.disconnect())
  const fingers = new Map<number, Point>()
  let tap: Point | undefined
  function cancel() { tap = undefined; fingers.clear() }
  function reset() { cancel(); zoom.value = 1; pan.value = { x: 0, y: 0 } }
  watch([rotated, mirror.live], reset)
  watch([box, mirror.control], cancel)
  function scale(factor: number, from = { x: 0, y: 0 }, to = from) {
    const next = Math.max(1, Math.min(6, zoom.value * factor))
    const ratio = next / zoom.value
    pan.value = { x: to.x + (frame.value.x - from.x) * ratio, y: to.y + (frame.value.y - from.y) * ratio }
    zoom.value = next
  }
  function point(event: MouseEvent) {
    const rect = stage.value!.getBoundingClientRect()
    return { x: event.clientX - rect.left - rect.width/2, y: event.clientY - rect.top - rect.height/2 }
  }
  function remote(p: Point) {
    if (mirror.metadata.value) return desktopPoint(p, frame.value, mirror.metadata.value)
  }
  function scroll(p: Point, x: number, y: number) {
    const coords = remote(p)
    const limit = (v: number) => Math.min(5000, Math.max(-5000, v))
    if (coords) mirror.input({ type: 'wheel', ...coords, deltaX: limit(x), deltaY: limit(y) })
  }
  function wheel(e: WheelEvent) {
    if (e.ctrlKey || !mirror.control.value) scale(e.deltaY < 0 ? 1.15 : 1/1.15, point(e))
    else scroll(point(e), e.deltaX, e.deltaY)
  }
  function down(e: PointerEvent) {
    if (!mirror.live.value || e.button !== 0) return
    stage.value!.setPointerCapture(e.pointerId)
    stage.value!.focus({ preventScroll: true })
    fingers.set(e.pointerId, point(e))
    tap = fingers.size === 1 ? point(e) : undefined
  }
  function move(e: PointerEvent) {
    const previous = fingers.get(e.pointerId)
    if (!previous) return
    const p = point(e)
    fingers.set(e.pointerId, p)
    if (fingers.size === 2) {
      const other = [...fingers].find(([id]) => id !== e.pointerId)![1]
      scale(distance(p, other)/Math.max(1,distance(previous, other)), midpoint(previous,other), midpoint(p,other))
    } else if (fingers.size === 1) {
      if (tap && distance(p,tap) < 6) return
      tap = undefined
      if (!mirror.control.value) scale(1, previous, p)
      else {
        const a = remote(previous), b = remote(p)
        if (a && b) scroll(p, a.x-b.x, a.y-b.y)
      }
    }
  }
  function up(e: PointerEvent) {
    if (!fingers.delete(e.pointerId) || !tap || !mirror.control.value) return
    const p = point(e), coords = remote(p)
    if (coords && distance(p, tap) < 6) {
      const click = { type: 'mouse', ...coords, button: 'left', clickCount: 1 } as const
      mirror.input({ ...click, event: 'mousePressed', buttons: 1 })
      mirror.input({ ...click, event: 'mouseReleased', buttons: 0 })
    }
    tap = undefined
  }
  return { style, zoom, rotated, scale, reset, down, move, up, wheel, cancel }
}
