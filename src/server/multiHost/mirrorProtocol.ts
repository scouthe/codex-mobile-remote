import { z } from 'zod'

// Never proxy CDP, arbitrary WebSocket messages or keyboard commands.
const xy = { x: z.number().min(0).max(20000), y: z.number().min(0).max(20000) }
const side = z.number().int().min(200).max(2560)
const delta = z.number().min(-5000).max(5000)
const modifier = z.number().int().min(0).max(15).optional()
const commands = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), width: side, height: side, acks: z.literal(true), lowPower: z.boolean() }).strict(),
  z.object({ type: z.literal('frameAck') }).strict(),
  z.object({ type: z.literal('control'), enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('mouse'), ...xy, event: z.enum(['mousePressed','mouseReleased','mouseMoved']),
    button: z.enum(['left','none','right']), buttons: z.number().int().min(0).max(2), clickCount: z.number().int().min(0).max(2),
    modifiers: modifier }).strict(),
  z.object({ type: z.literal('wheel'), ...xy, deltaX: delta, deltaY: delta }).strict(),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(8192) }).strict(),
  z.object({ type: z.literal('key'), event: z.enum(['keyDown','keyUp','rawKeyDown']),
    key: z.string().min(1).max(32), code: z.string().max(32), keyCode: z.number().int().min(0).max(255), modifiers: modifier }).strict(),
])

export type MirrorCommand = z.infer<typeof commands>
export type MirrorInput = Extract<MirrorCommand, { type: 'mouse' | 'wheel' | 'key' | 'text' }>

export function mirrorCommand(raw: string, control: boolean) {
  let value: unknown
  try { value = JSON.parse(raw) } catch { return }
  const result = commands.safeParse(value)
  if (!result.success) return
  if (control || ['start','frameAck','control'].includes(result.data.type)) return result.data
}

export function mirrorEvent(raw: string) {
  let value: unknown
  try { value = JSON.parse(raw) } catch { return }
  return z.discriminatedUnion('type', [
    z.object({ type: z.literal('ready') }),
    z.object({ type: z.literal('meta'), meta: z.object({
      deviceWidth: z.number().positive().max(20000), deviceHeight: z.number().positive().max(20000),
      offsetTop: z.number().nullish(), pageScaleFactor: z.number().positive().nullish(),
    }) }),
    z.object({ type: z.literal('visibility'), visible: z.boolean() }),
    z.object({ type: z.enum(['closed','revoked','warning','error']) }),
  ]).safeParse(value).data
}
