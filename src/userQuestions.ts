export type ServerRequestId = string | number

export type AsyncQuestion = { title: string; options: string[] | null }

export function parseToolQuestions(params: unknown) {
  const questions = (params as { questions?: unknown } | null)?.questions
  if (!Array.isArray(questions)) return []
  const ids = new Set<string>()
  const result = []
  for (const question of questions) {
    if (typeof question?.id !== 'string' || !question.id || ids.has(question.id)) return []
    ids.add(question.id)
    const options: Array<{ label: string; description: string }> = []
    if (Array.isArray(question.options)) {
      for (const option of question.options) {
        if (typeof option?.label === 'string' && option.label.trim()) {
          options.push({ label: option.label, description: typeof option.description === 'string' ? option.description : '' })
        }
      }
    }
    result.push({
      id: question.id as string,
      header: typeof question.header === 'string' ? question.header : '',
      question: typeof question.question === 'string' ? question.question : '',
      isSecret: question.isSecret === true,
      isOther: question.isOther === true,
      options,
    })
  }
  return result
}

export function readAsyncQuestions(item: unknown): AsyncQuestion[] | undefined {
  const row = item as { type?: string; questions?: unknown }
  if (row?.type !== 'agentMessage' || !Array.isArray(row.questions) || !row.questions.length) return
  // The index is part of the reply identity. Never silently renumber a partial batch.
  if (!row.questions.every(q => typeof q?.title === 'string' && q.title.trim()
    && (q.options == null || (Array.isArray(q.options) && q.options.every((v: unknown) => typeof v === 'string'))))) return
  return row.questions.map(q => ({ title: q.title, options: q.options ?? null }))
}

export function isServerRequestId(value: unknown): value is ServerRequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))
}

export function isBlockingRequest(request: { method: string; params: unknown }): boolean {
  return !['item/tool/requestUserInput', 'request_user_input'].includes(request.method)
    || (request.params as { isBlocking?: unknown } | null)?.isBlocking !== false
}
