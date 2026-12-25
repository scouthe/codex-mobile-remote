import { z } from 'zod'
import { meta, snapshot, turns, type ThreadView } from '../../shared/hub.js'
import { HubError } from './transport.js'

const envelope = z.object({ prefix: z.string(), cursor: z.string().min(1).optional() })
const streamFrame = z.discriminatedUnion('type', [
  envelope.extend({ type: z.literal('view'), seq: z.literal(1), view: snapshot }),
  envelope.extend({
    type: z.literal('delta'), base: z.number().int().nonnegative(), seq: z.number().int().positive(),
    meta, keep: z.number().int().nonnegative(), turns,
    append: z.object({ index: z.number().int().nonnegative(), text: z.string() }).optional(),
  }),
])
export type Baseline = { view: ThreadView; prefix: string; cursor?: string; seq: number }

export function mergeFrame(id: string, old: Baseline | undefined, input: unknown, first: boolean): Baseline {
  const f = streamFrame.parse(input)
  const invalid = new HubError('STREAM_GAP', 409)
  const { seq, prefix, cursor } = f
  if (f.type === 'view') {
    if (f.view.threadId !== id || !first) throw invalid
    return { view: f.view, seq, prefix, cursor }
  }
  if (!old || old.view.threadId !== id || f.meta.threadId !== id || seq !== f.base + 1
    || f.keep > old.view.turns.length || (f.base === 0
      ? !first || !prefix || prefix !== old.prefix || !!f.append
      : f.base !== old.seq)) throw invalid
  const next = old.view.turns.slice(0, f.keep)
  if (f.append) {
    const turn = old.view.turns[f.keep]
    const { index, text } = f.append
    const item = turn?.items[index]
    if (typeof item?.text !== 'string') throw invalid
    const items = [...turn.items]
    items[index] = { ...item, text: item.text + text }
    next.push({ ...turn, items })
  }
  return { view: { ...f.meta, turns: next.concat(f.turns) }, seq, prefix, cursor }
}
