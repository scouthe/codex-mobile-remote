import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearThreadGoal,
  getAvailableModelIds,
  getModelCapabilities,
  invalidateModelCatalog,
  updateThreadModelSettings,
  getThreadDetail,
  getThreadFastDetail,
  getThreadGoal,
  getThreadLiveState,
  getOlderThreadMessages,
  listDirectoryComposioConnectors,
  resumeThread,
  forkThreadAtTurn,
  setThreadGoal,
  setThreadGoalBudget,
  startThread,
  startThreadTurn,
  steerThreadTurn,
  uploadFile,
} from './codexGateway'

describe('goal budget', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('sends only an explicit numeric budget or null, never an objective or status', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ result: { goal: {} } }))
    vi.stubGlobal('fetch', fetch)
    for (const value of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(setThreadGoalBudget('t', value)).rejects.toThrow('positive')
    }
    await setThreadGoalBudget('t', 25000)
    await setThreadGoalBudget('t', null)
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual(
      [25000, null].map(tokenBudget => ({
        method: 'thread/goal/set', params: { threadId: 't', origin: 'user', tokenBudget },
      })),
    )
  })
})

describe('attachment upload feedback', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const image = () => new File(['image'], 'camera.png', { type: 'image/png' })

  it('returns the saved path for preview and submission', async () => {
    const fetch = vi.fn(async () => Response.json({ path: '/tmp/uploads/camera.png' }))
    vi.stubGlobal('fetch', fetch)
    expect(await uploadFile(image())).toBe('/tmp/uploads/camera.png')
    expect(fetch.mock.calls).toHaveLength(1)
  })

  it.each([
    [413, 'application/json', '{}', 'maximum 25 MiB'],
    [401, 'application/json', '{}', 'Sign in again'],
    [200, 'text/html', '<html>login</html>', 'Sign in again'],
    [500, 'application/json', '{"error":"Disk is full"}', 'Disk is full'],
    [200, 'application/json', '{}', 'invalid response'],
  ])('reports HTTP %s instead of silently dropping the attachment', async (status, type, body, expected) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, headers: { 'Content-Type': type } })))
    await expect(uploadFile(image())).rejects.toThrow(expected)
  })

  it('reports connection failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await expect(uploadFile(image())).rejects.toThrow('Check the connection')
  })

  it('reports a timeout and cancels the pending upload', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })))
    const assertion = expect(uploadFile(image())).rejects.toThrow('Upload timed out')
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })
})

function mockRpcFetch(): { requests: Array<{ method: string, params: Record<string, unknown> }> } {
  const requests: Array<{ method: string, params: Record<string, unknown> }> = []

  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string'
      ? JSON.parse(init.body) as { method: string, params: Record<string, unknown> }
      : { method: '', params: {} }

    requests.push(body)

    return new Response(JSON.stringify({
      result: {
        turn: {
          id: `turn-${requests.length}`,
        },
      },
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
      },
    })
  }))

  return { requests }
}

describe('official cursor history metadata', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('preserves the older-page flag without inventing absolute turn indexes', async () => {
    const result = {
      thread: { id: 't', turns: [{ id: 'turn-20', status: 'completed', items: [{ type: 'agentMessage', id: 'a', text: 'answer' }] }] },
      threadTurnStartIndexKnown: false, hasMoreOlder: true, partial: true,
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result, hasMoreOlder: true, threadTurnStartIndexKnown: false }), { status: 200 })))
    const latest = await getThreadDetail('t')
    expect(latest).toMatchObject({ hasMoreOlder: true, turnIndexByTurnId: {}, partial: true })
    expect(latest.messages[0]).toMatchObject({ turnId: 'turn-20', text: 'answer' })
    expect(latest.messages[0].turnIndex).toBeUndefined()
    const older = await getOlderThreadMessages('t', 'turn-21')
    expect(older.hasMoreOlder).toBe(true)
    expect(older.turnIndexByTurnId).toEqual({})
    expect(older.messages[0].turnIndex).toBeUndefined()
  })
})

describe('startThreadTurn collaboration mode payloads', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends default collaboration mode explicitly after a plan turn', async () => {
    const { requests } = mockRpcFetch()

    await startThreadTurn('thread-1', 'make a plan', [], 'gpt-5.4', 'medium', undefined, [], 'plan')
    await startThreadTurn('thread-1', 'implement it', [], 'gpt-5.4', 'medium', undefined, [], 'default')

    expect(requests).toHaveLength(2)
    expect(requests[0].method).toBe('turn/start')
    expect(requests[0].params.collaborationMode).toEqual({
      mode: 'plan',
      settings: {
        model: 'gpt-5.4',
        reasoning_effort: 'medium',
        developer_instructions: null,
      },
    })
    expect(requests[1].method).toBe('turn/start')
    expect(requests[1].params.collaborationMode).toEqual({
      mode: 'default',
      settings: {
        model: 'gpt-5.4',
        reasoning_effort: 'medium',
        developer_instructions: null,
      },
    })
  })
})

describe('startThread desktop-compatible history', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('creates user threads with the paginated history contract used by Codex Desktop', async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string; params: Record<string, unknown> }
        : { method: '', params: {} }
      requests.push(body)
      return new Response(JSON.stringify({
        result: {
          thread: { id: 'thread-web-1' },
          model: 'gpt-5.6-sol',
          modelProvider: 'custom',
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    await expect(startThread('/home/user/project', 'gpt-5.6-sol')).resolves.toMatchObject({
      threadId: 'thread-web-1',
    })
    expect(requests).toEqual([{
      method: 'thread/start',
      params: {
        cwd: '/home/user/project',
        model: 'gpt-5.6-sol',
        historyMode: 'paginated',
        threadSource: 'user',
        serviceTier: null,
      },
    }])
  })
})

describe('forkThreadAtTurn', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('forks through the selected turn with one atomic official request', async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string; params: Record<string, unknown> }
        : { method: '', params: {} }
      requests.push(body)
      return new Response(JSON.stringify({
        result: {
          thread: {
            id: 'forked-thread-1',
            cwd: '/home/user/project',
            turns: [
              {
                id: 'turn-1',
                status: 'completed',
                items: [{ id: 'item-1', type: 'userMessage', content: [{ type: 'input_text', text: 'keep this' }] }],
              },
            ],
          },
          model: 'gpt-5.4',
          modelProvider: 'custom',
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    await expect(forkThreadAtTurn('source-thread-1', 'turn-1')).resolves.toMatchObject({
      threadId: 'forked-thread-1',
      cwd: '/home/user/project',
    })
    expect(requests).toEqual([{
      method: 'thread/fork',
      params: {
        threadId: 'source-thread-1',
        lastTurnId: 'turn-1',
        threadSource: 'user',
      },
    }])
  })

  it('normalizes an official in-progress target-turn rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { message: 'last_turn_id cannot reference a turn that is in progress' },
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })))

    await expect(forkThreadAtTurn('source-thread-1', 'turn-1'))
      .rejects.toThrow('This response is still running. Finish it before creating a fork.')
  })

  it('preserves an invalid target-turn error instead of calling it in progress', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { message: 'last_turn_id does not exist in this thread' },
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })))

    await expect(forkThreadAtTurn('source-thread-1', 'turn-missing'))
      .rejects.toThrow('last_turn_id does not exist in this thread')
  })
})

describe('thread goal RPCs', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reads, sets, and clears the official thread goal without a custom route', async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    const goal = {
      threadId: 'thread-1',
      objective: 'Ship the mobile client',
      status: 'active' as const,
      tokenBudget: null,
      tokensUsed: 120,
      timeUsedSeconds: 8,
      createdAt: 1,
      updatedAt: 2,
    }

    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string; params: Record<string, unknown> }
        : { method: '', params: {} }
      requests.push(body)

      const result = body.method === 'thread/goal/get'
        ? { goal }
        : body.method === 'thread/goal/set'
          ? { goal: { ...goal, objective: body.params.objective } }
          : {}
      return new Response(JSON.stringify({ result }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    await expect(getThreadGoal('thread-1')).resolves.toEqual(goal)
    await expect(setThreadGoal('thread-1', 'Keep clients synchronized', 'paused')).resolves.toMatchObject({
      objective: 'Keep clients synchronized',
    })
    await expect(clearThreadGoal('thread-1')).resolves.toBeUndefined()

    expect(requests).toEqual([
      { method: 'thread/goal/get', params: { threadId: 'thread-1' } },
      { method: 'thread/goal/set', params: { threadId: 'thread-1', objective: 'Keep clients synchronized', status: 'paused' } },
      { method: 'thread/goal/clear', params: { threadId: 'thread-1' } },
    ])
  })
})

describe('listDirectoryComposioConnectors', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends search queries as query params expected by the server', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input))
      return new Response(JSON.stringify({
        data: [],
        nextCursor: null,
        total: 0,
      }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      })
    }))

    await listDirectoryComposioConnectors('instagram', '50', 25)

    expect(requests).toEqual(['/codex-api/composio/connectors?query=instagram&cursor=50&limit=25'])
  })
})

describe('getAvailableModelIds', () => {
  afterEach(() => {
    invalidateModelCatalog()
    vi.unstubAllGlobals()
  })

  it('sends matching persistent settings for Plan but no settings during steer', async () => {
    const { requests } = mockRpcFetch()
    await startThreadTurn('t', 'plan', [], 'gpt-6.3-astra', 'persistent', [], [], 'plan', 'priority')
    expect(requests[0]).toMatchObject({ method: 'turn/start', params: {
      model: 'gpt-6.3-astra', effort: 'persistent', serviceTier: 'priority',
      collaborationMode: { mode: 'plan', settings: { model: 'gpt-6.3-astra', reasoning_effort: 'persistent' } },
    } })
    await steerThreadTurn('t', 'expected', 'guide', [], [], [])
    expect(requests[1]).toEqual({ method: 'turn/steer', params: {
      threadId: 't', expectedTurnId: 'expected', input: [{ type: 'text', text: 'guide' }],
    } })
  })

  it('coalesces paged model metadata and ignores hidden models', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ result: { data: [{ id: 'hidden', hidden: true }], nextCursor: '2' } }))
      .mockResolvedValueOnce(Response.json({ result: { data: [{ id: 'gpt-6.3-astra', supportedReasoningEfforts: [
        { reasoningEffort: 'persistent' },
      ] }] } }))
    vi.stubGlobal('fetch', fetch)
    const [models, ids] = await Promise.all([getModelCapabilities(), getAvailableModelIds({ includeProviderModels: false })])
    expect(models[0].efforts).toEqual(['persistent'])
    expect(ids).toEqual(['gpt-6.3-astra'])
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetch.mock.calls[1][1].body).params).toEqual({ cursor: '2' })
  })

  it('reads nested thread preferences and writes only thread-scoped changes', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ result: { thread: {
        id: 't', model: 'gpt-6.3-astra', reasoningEffort: 'persistent', turns: [],
      } } }))
      .mockResolvedValueOnce(Response.json({ result: {} }))
    vi.stubGlobal('fetch', fetch)
    expect(await getThreadDetail('t')).toMatchObject({ model: 'gpt-6.3-astra', reasoningEffort: 'persistent' })
    await updateThreadModelSettings('t', { effort: 'ultra', serviceTier: null })
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      method: 'thread/settings/update', params: { threadId: 't', effort: 'ultra', serviceTier: null },
    })
  })

  it('uses provider models without waiting for model/list when provider models are required', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input))
      if (String(input) === '/codex-api/provider-models') {
        return new Response(JSON.stringify({
          data: ['big-pickle', 'deepseek-v4-flash-free'],
          exclusive: true,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`unexpected request ${String(input)}`)
    }))

    await expect(getAvailableModelIds({
      includeProviderModels: true,
      requireProviderModels: true,
    })).resolves.toEqual(['big-pickle', 'deepseek-v4-flash-free'])
    expect(requests).toEqual(['/codex-api/provider-models'])
  })

  it('requests models for an explicit thread provider', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input))
      if (String(input) === '/codex-api/provider-models?provider=opencode-zen') {
        return new Response(JSON.stringify({
          data: ['big-pickle', 'ring-2.6-1t-free'],
          exclusive: true,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`unexpected request ${String(input)}`)
    }))

    await expect(getAvailableModelIds({
      includeProviderModels: true,
      requireProviderModels: true,
      providerId: 'opencode-zen',
    })).resolves.toEqual(['big-pickle', 'ring-2.6-1t-free'])
    expect(requests).toEqual(['/codex-api/provider-models?provider=opencode-zen'])
  })

  it('falls back to model/list when provider models are optional and unavailable', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(input))
      if (String(input) === '/codex-api/provider-models') {
        return new Response(JSON.stringify({ data: [] }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string }
        : { method: '' }
      expect(body.method).toBe('model/list')
      return new Response(JSON.stringify({
        result: {
          data: [
            { id: 'gpt-5.5' },
            { model: 'gpt-5.4-mini' },
          ],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    await expect(getAvailableModelIds({
      includeProviderModels: true,
    })).resolves.toEqual(['gpt-5.5', 'gpt-5.4-mini'])
    expect(requests).toEqual(['/codex-api/provider-models', '/codex-api/rpc'])
  })
})

describe('getThreadDetail', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each(['completed', 'running', 'canceled'] as const)('uses the shared %s state instead of an older interrupted projection', async (state) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: { thread: {
      id: 'observer-thread', sessionActivityKnown: true, sessionRevision: 'new-revision',
      inProgress: state === 'running', taskState: state,
      terminalState: state === 'running' ? '' : state,
      terminalTurnId: state === 'running' ? '' : 'new-turn', terminalError: '',
      turns: [{ id: 'old-turn', status: 'failed', error: { message: 'interrupted' }, items: [] }],
    } } })))

    await expect(getThreadDetail('observer-thread')).resolves.toMatchObject({
      taskState: state, error: null, inProgress: state === 'running',
    })
  })

  it('preserves a real failed turn when its id matches the shared terminal marker', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: { thread: {
      id: 'failed-thread', sessionActivityKnown: true, inProgress: false,
      terminalState: 'completed', terminalTurnId: 'failed-turn', terminalError: '',
      turns: [{ id: 'failed-turn', status: 'failed', error: { message: 'HTTP 401: authentication failed' }, items: [] }],
    } } })))
    await expect(getThreadDetail('failed-thread')).resolves.toMatchObject({
      taskState: 'failed', error: 'HTTP 401: authentication failed',
    })
  })

  it.each(['HTTP 502: new failure', ''])('does not borrow an old interrupted error for a new failed marker (%s)', async (terminalError) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: { thread: {
      id: 'failed-thread', sessionActivityKnown: true, inProgress: false,
      terminalState: 'failed', terminalTurnId: 'new-turn', terminalError,
      turns: [{ id: 'old-turn', status: 'failed', error: { message: 'interrupted' }, items: [] }],
    } } })))
    await expect(getThreadDetail('failed-thread')).resolves.toMatchObject({
      taskState: 'failed', error: terminalError || 'Task failed',
    })
  })

  it('reads modelProvider from nested thread payloads returned by thread/read', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string; params: Record<string, unknown> }
        : { method: '', params: {} }
      expect(body.method).toBe('thread/read')
      return new Response(JSON.stringify({
        result: {
          thread: {
            id: body.params.threadId,
            modelProvider: 'opencode_zen',
            turns: [],
          },
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    await expect(getThreadDetail('legacy-thread')).resolves.toMatchObject({
      modelProvider: 'opencode_zen',
    })
  })
})

describe('getThreadFastDetail', () => {
  it('passes optional questions through fast and live responses even when the turn tail has no question item', async () => {
    const pendingQuestions = [{ id: 'async:q', requestKey: 'k', params: { threadId: 't', isBlocking: false } }]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      thread: { id: 't', turns: [] }, inProgress: true, partial: true, pendingQuestions, activeRequest: null,
    })))
    expect((await getThreadFastDetail('t')).pendingQuestions).toEqual(pendingQuestions)
    expect((await getThreadLiveState('t')).pendingQuestions).toEqual(pendingQuestions)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not invent turn indexes when a bounded session tail has an unknown start', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      thread: {
        id: 'large-thread',
        turns: [{
          id: 'turn-tail',
          status: 'completed',
          items: [{ id: 'assistant-tail', type: 'agentMessage', text: 'tail answer' }],
        }],
      },
      partial: true,
      threadTurnStartIndexKnown: false,
      hasMoreOlder: true,
      fullHydrationDeferred: true,
      inProgress: false,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))

    const detail = await getThreadFastDetail('large-thread')

    expect(detail.messages).toEqual([
      expect.objectContaining({ id: 'assistant-tail', text: 'tail answer', turnId: 'turn-tail' }),
    ])
    expect(detail.messages[0]?.turnIndex).toBeUndefined()
    expect(detail.turnIndexByTurnId).toEqual({})
  })
})

describe('getThreadLiveState', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not revive an active turn ID from a stale projection after an authoritative idle marker', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      thread: { id: 'thread-1', turns: [{
        id: 'turn-done', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: 'done' }],
      }] },
      sessionActivityKnown: true,
      inProgress: false,
      activeTurnId: '',
      terminalTurnId: 'turn-done',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })))

    await expect(getThreadLiveState('thread-1')).resolves.toMatchObject({
      inProgress: false, activeTurnId: '', terminalTurnId: 'turn-done',
    })
  })

  it('preserves bounded projection metadata for the message reducer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      thread: {
        id: 'large-thread',
        turns: [{
          id: 'turn-tail',
          status: 'completed',
          items: [{ id: 'assistant-tail', type: 'agentMessage', text: 'tail answer' }],
        }],
      },
      partial: true,
      threadTurnStartIndex: 12,
      hasMoreOlder: true,
      fullHydrationDeferred: true,
      sessionActivityKnown: true,
      sessionRevision: 'r12',
      isInProgress: false,
      taskState: 'completed',
      streamCursor: { streamEpoch: 'epoch-1', latestSeq: 12, oldestSeq: 1 },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))

    await expect(getThreadLiveState('large-thread')).resolves.toMatchObject({
      partial: true,
      fullHydrationDeferred: true,
      hasMoreOlder: true,
      sessionRevision: 'r12',
      messages: [expect.objectContaining({ text: 'tail answer' })],
    })
  })

  it('keeps live-tail turn indexes unknown when the server could not read the session prefix', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      thread: {
        id: 'large-thread',
        turns: [{
          id: 'turn-tail',
          status: 'completed',
          items: [{ id: 'assistant-tail', type: 'agentMessage', text: 'tail answer' }],
        }],
      },
      partial: true,
      threadTurnStartIndexKnown: false,
      hasMoreOlder: true,
      fullHydrationDeferred: true,
      isInProgress: false,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })))

    const detail = await getThreadLiveState('large-thread')

    expect(detail.messages[0]?.turnIndex).toBeUndefined()
    expect(detail.turnIndexByTurnId).toEqual({})
  })
})

describe('resumeThread', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('coalesces repeated resume failures for the same thread', async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string; params: Record<string, unknown> }
        : { method: '', params: {} }
      requests.push(body)
      return new Response(JSON.stringify({ error: 'no rollout found for thread id missing-thread' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      })
    }))

    const results = await Promise.allSettled([
      resumeThread('missing-thread'),
      resumeThread('missing-thread'),
    ])

    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(requests).toEqual([
      { method: 'thread/resume', params: { threadId: 'missing-thread' } },
    ])
  })

  it('evicts a stalled resume so later resume attempts are not pinned forever', async () => {
    vi.useFakeTimers()
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method: string; params: Record<string, unknown> }
        : { method: '', params: {} }
      requests.push(body)
      return new Promise<Response>(() => undefined)
    }))

    const first = resumeThread('stalled-thread')
    void resumeThread('stalled-thread')
    expect(requests).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(30_000)

    const retried = resumeThread('stalled-thread')
    expect(retried).not.toBe(first)
    expect(requests).toEqual([
      { method: 'thread/resume', params: { threadId: 'stalled-thread' } },
      { method: 'thread/resume', params: { threadId: 'stalled-thread' } },
    ])
  })
})
