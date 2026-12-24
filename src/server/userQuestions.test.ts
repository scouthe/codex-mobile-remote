import { describe, expect, it, vi } from 'vitest'
import { AppServerProcess } from './codexAppServerBridge'

function fixture() {
  const server = new AppServerProcess()
  const send = vi.fn()
  const receive = (message: unknown) => server['handleLine'](JSON.stringify(message))
  const rpc = vi.spyOn(server, 'rpc').mockResolvedValue({})
  Object.assign(server, { initialized: true, sendLine: send })
  const notify = vi.fn()
  server.onNotification(notify)
  const params = { threadId: 'test', turnId: 'turn', itemId: 'i', isBlocking: true, questions: [{ id: 'q', question: 'Name?', options: null }] }
  const ask = (id: string | number) => receive({ method: 'item/tool/requestUserInput', id, params })
  return { server, send, receive, rpc, notify, ask }
}

describe('shared app-server questions', () => {
  it('guides the originating turn once for an asynchronous message and ignores replay', async () => {
    const { receive, rpc, server } = fixture()
    const item = { id: 'call_1', type: 'agentMessage', delivery: 'async', text: 'Choose',
      questions: [{ title: 'Color?', options: ['Blue', 'Green'] }] }
    const message = { method: 'item/completed', params: { threadId: 'test', turnId: 'turn', item } }
    receive(message)
    receive(message)
    const [request] = server.listPendingServerRequests()
    expect(server.listPendingServerRequests()).toHaveLength(1)
    expect(request.params).toMatchObject({ isBlocking: false, questions: [{ question: 'Color?' }] })
    const answer = { id: request.id, requestKey: request.requestKey, result: { answers: { '0': { answers: ['Blue'] } } } }
    const results = await Promise.allSettled([server.respondToServerRequest(answer), server.respondToServerRequest(answer)])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(rpc).toHaveBeenCalledExactlyOnceWith('turn/steer', {
      threadId: 'test', expectedTurnId: 'turn', input: [{ type: 'text', text: expect.stringContaining('Blue') }],
    })
    receive(message)
    expect(server.listPendingServerRequests()).toHaveLength(0)
  })

  it('does not let an old browser answer a recycled request ID', async () => {
    const { ask, receive, server, send } = fixture()
    ask(1)
    const [old] = server.listPendingServerRequests()
    receive({ method: 'serverRequest/resolved', params: { threadId: 'test', requestId: 1 } })
    ask(1)
    await expect(server.respondToServerRequest({ id: 1, requestKey: old.requestKey, result: {} })).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    expect(server.listPendingServerRequests()).toHaveLength(1)
  })

  it('rejoins only a thread waiting for input and coalesces notifications without claiming a writer', async () => {
    const { receive, rpc } = fixture()
    const status = (activeFlags: string[]) => receive({ method: 'thread/status/changed', params: {
      threadId: 'test', status: { type: 'active', activeFlags },
    } })
    status([])
    expect(rpc).not.toHaveBeenCalled()
    status(['waitingOnUserInput'])
    status(['waitingOnUserInput'])
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledExactlyOnceWith('thread/resume', { threadId: 'test', excludeTurns: true }))
  })

  it('distinguishes string and integer IDs and closes on an official resolution from Desktop', async () => {
    const { ask, receive, server, send, notify } = fixture()
    ask(0)
    ask('0')
    expect(server.listPendingServerRequests().map(r => r.id)).toEqual([0, '0'])
    receive({ method: 'serverRequest/resolved', params: { threadId: 'test', requestId: 0 } })
    expect(server.listPendingServerRequests().map(r => r.id)).toEqual(['0'])
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      method: 'server/request/resolved', params: expect.objectContaining({ threadId: 'test', id: 0 }),
    }))
    const payload = { id: '0', result: { answers: { q: { answers: ['Alice'] } } } }
    await server.respondToServerRequest(payload)
    expect(send).toHaveBeenCalledExactlyOnceWith({ jsonrpc: '2.0', ...payload })
    await expect(server.respondToServerRequest(payload)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('retains unsent questions on transport failure and expires them when the turn ends', async () => {
    const { ask, receive, server, send } = fixture()
    ask(1)
    send.mockImplementationOnce(() => { throw new Error('offline') })
    await expect(server.respondToServerRequest({ id: 1, result: { answers: {} } })).rejects.toThrow('offline')
    expect(server.listPendingServerRequests()).toHaveLength(1)
    receive({ method: 'turn/completed', params: { threadId: 'test', turn: { id: 'turn' } } })
    expect(server.listPendingServerRequests()).toHaveLength(0)
  })
})
