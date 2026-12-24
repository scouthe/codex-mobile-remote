import { describe, expect, it } from 'vitest'
import { normalizeThreadGroupsV2, normalizeThreadMessagesV2, readThreadInProgressFromResponse } from './v2'
import type { ThreadReadResponse } from '../appServerDtos'

function threadReadResponseWithContent(content: ThreadReadResponse['thread']['turns'][number]['items'][number][]): ThreadReadResponse {
  return {
    thread: {
      id: 'thread-1',
      extra: null,
      sessionId: 'thread-1',
      forkedFromId: null,
      parentThreadId: null,
      preview: 'Use a skill',
      ephemeral: false,
      section: null,
      sectionEnteredAt: null,
      projectId: null,
      historyMode: 'legacy',
      modelProvider: 'openai',
      createdAt: 1,
      updatedAt: 2,
      recencyAt: 2,
      status: { type: 'idle' },
      path: null,
      cwd: '/tmp/project',
      cliVersion: 'test',
      source: 'appServer',
      canAcceptDirectInput: true,
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      name: null,
      gitInfo: null,
      turns: [{
        id: 'turn-1',
        status: 'completed',
        error: null,
        itemsView: 'full',
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: content,
      }],
    },
  }
}

describe('normalizeThreadGroupsV2', () => {
  it.each([false, true])('keeps the newest record before grouping duplicate thread IDs (reverse=%s)', (reverse) => {
    const current = { ...threadReadResponseWithContent([]).thread, updatedAt: 200, cwd: '/new-project',
      sessionActivityKnown: true, sessionRevision: 'new', taskState: 'completed', taskError: '' }
    const stale = { ...current, updatedAt: 100, cwd: '/old-project', sessionRevision: 'old', taskState: 'failed', taskError: 'interrupted' }
    const rows = reverse ? [stale, current] : [current, stale]
    const groups = normalizeThreadGroupsV2({ data: rows, nextCursor: 'next', backwardsCursor: null })
    expect(groups).toHaveLength(1)
    expect(groups[0]?.threads).toHaveLength(1)
    expect(groups[0]?.threads[0]).toMatchObject({ id: current.id, cwd: '/new-project', sessionRevision: 'new', taskState: 'completed' })
    expect(groups[0]?.threads[0]?.taskError).toBeUndefined()
  })
})

describe('normalizeThreadMessagesV2', () => {
  it('keeps asynchronous questions and options on the originating assistant item', () => {
    const item = { type: 'agentMessage' as const, id: 'call_1', phase: 'commentary' as const,
      delivery: 'async' as const, memoryCitation: null, text: 'Choose',
      questions: [{ title: 'Color?', options: ['Blue', 'Green'] }] }
    expect(normalizeThreadMessagesV2(threadReadResponseWithContent([item]))[0]).toMatchObject({
      id: item.id, questions: item.questions,
    })
  })

  it('preserves commentary, final-answer phase and turn duration for conversation grouping', () => {
    const response = threadReadResponseWithContent([
      { type: 'agentMessage', id: 'progress', text: 'Checking files', phase: 'commentary', memoryCitation: null, delivery: null },
      { type: 'agentMessage', id: 'final', text: 'Done', phase: 'final_answer', memoryCitation: null, delivery: null },
    ])
    response.thread.turns[0].durationMs = 98_000

    const messages = normalizeThreadMessagesV2(response)
    expect(messages.map((message) => ({ phase: message.messagePhase, durationMs: message.turnDurationMs }))).toEqual([
      { phase: 'commentary', durationMs: 98_000 },
      { phase: 'final_answer', durationMs: 98_000 },
    ])
  })

  it('preserves selected skill inputs on the rendered user message', () => {
    const messages = normalizeThreadMessagesV2(threadReadResponseWithContent([{
      type: 'userMessage',
      id: 'user-1',
      clientId: null,
      content: [
        { type: 'text', text: 'Use the browser skill', text_elements: [] },
        { type: 'skill', name: 'browser-use:browser', path: '/Users/igor/.codex/skills/browser/SKILL.md' },
      ],
    }]))

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      id: 'user-1',
      role: 'user',
      text: 'Use the browser skill',
      skills: [{ name: 'browser-use:browser', path: '/Users/igor/.codex/skills/browser/SKILL.md' }],
    })
  })

  it('renders skill-only user messages instead of dropping them as raw blocks', () => {
    const messages = normalizeThreadMessagesV2(threadReadResponseWithContent([{
      type: 'userMessage',
      id: 'user-2',
      clientId: null,
      content: [
        { type: 'skill', name: 'composio-cli', path: '/Users/igor/.codex/skills/composio-cli/SKILL.md' },
      ],
    }]))

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      id: 'user-2',
      role: 'user',
      text: '',
      skills: [{ name: 'composio-cli', path: '/Users/igor/.codex/skills/composio-cli/SKILL.md' }],
    })
    expect(messages[0].isUnhandled).toBeUndefined()
  })

  it('decodes escaped heartbeat instructions without exposing raw XML', () => {
    const messages = normalizeThreadMessagesV2(threadReadResponseWithContent([{
      type: 'userMessage',
      id: 'automation-user-1',
      clientId: null,
      content: [{
        type: 'text',
        text: `<heartbeat>
<automation_id>automation-1</automation_id>
<current_time_iso>2026-05-09T00:00:00.000Z</current_time_iso>
<instructions>
Reply with &lt;/instructions&gt; and A &amp; B
</instructions>
</heartbeat>`,
        text_elements: [],
      }],
    }]))

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      id: 'automation-user-1',
      role: 'user',
      text: 'Reply with </instructions> and A & B',
      isAutomationRun: true,
      automationDisplayName: 'automation-1',
    })
  })

  it('applies a base turn index for paged thread slices', () => {
    const messages = normalizeThreadMessagesV2(threadReadResponseWithContent([{
      type: 'userMessage',
      id: 'user-3',
      clientId: null,
      content: [{ type: 'text', text: 'Paged message', text_elements: [] }],
    }]), 12)

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      id: 'user-3',
      turnId: 'turn-1',
      turnIndex: 12,
    })
  })

  it('renders failed turn errors as chat system messages', () => {
    const response = threadReadResponseWithContent([{
      type: 'userMessage',
      id: 'user-4',
      clientId: null,
      content: [{ type: 'text', text: 'hi', text_elements: [] }],
    }])
    response.thread.turns[0].status = 'failed'
    response.thread.turns[0].error = {
      message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
      codexErrorInfo: null,
      additionalDetails: null,
      misalignment: null,
    }

    const messages = normalizeThreadMessagesV2(response)

    expect(messages).toHaveLength(2)
    expect(messages[1]).toMatchObject({
      id: 'turn-1-error',
      role: 'system',
      text: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
      messageType: 'turnError',
      turnId: 'turn-1',
      turnIndex: 0,
    })
  })

  it('uses turn index fallback ids for failed turns with blank ids', () => {
    const response = threadReadResponseWithContent([])
    response.thread.turns = [
      {
        id: '',
        status: 'failed',
        error: {
          message: 'first failed turn',
          codexErrorInfo: null,
          additionalDetails: null,
          misalignment: null,
        },
        itemsView: 'full',
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [],
      },
      {
        id: '   ',
        status: 'failed',
        error: {
          message: 'second failed turn',
          codexErrorInfo: null,
          additionalDetails: null,
          misalignment: null,
        },
        itemsView: 'full',
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [],
      },
    ]

    const messages = normalizeThreadMessagesV2(response, 8)

    expect(messages).toEqual([
      expect.objectContaining({
        id: 'turn-8-error',
        text: 'first failed turn',
        turnId: undefined,
        turnIndex: 8,
      }),
      expect.objectContaining({
        id: 'turn-9-error',
        text: 'second failed turn',
        turnId: undefined,
        turnIndex: 9,
      }),
    ])
  })
})

describe('readThreadInProgressFromResponse', () => {
  it('treats active thread status objects as in progress', () => {
    const response = threadReadResponseWithContent([])
    ;(response.thread as unknown as { status: { type: string } }).status = { type: 'active' }

    expect(readThreadInProgressFromResponse(response)).toBe(true)
  })
})
