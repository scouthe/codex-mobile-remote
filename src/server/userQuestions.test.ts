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
  it('resolves a blocking skip with the official empty answer map, not an option or an interrupt', async () => {
    const { server, ask, send, rpc } = fixture()
    ask(0)
    const [request] = server.listPendingServerRequests()
    const skip = { id: 0, requestKey: request.requestKey, result: { answers: {} } }
    await server.respondToServerRequest(skip)
    expect(send).toHaveBeenCalledExactlyOnceWith({ jsonrpc: '2.0', id: 0, result: { answers: {} } })
    await expect(server.respondToServerRequest(skip)).rejects.toThrow('no longer pending')
    expect(server.listPendingServerRequests()).toHaveLength(0)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('dismisses an async skip across web clients without sending an empty steer or reopening on replay', async () => {
    const { server, receive, rpc, notify, send } = fixture()
    const message = { method: 'item/completed', params: { threadId: 'test', turnId: 'turn',
      item: { type: 'agentMessage', id: 'async1', questions: [{ title: 'Color?', options: ['Blue'] }] },
    } }
    receive(message)
    const [request] = server.listPendingServerRequests()
    const skip = { id: request.id, requestKey: request.requestKey, result: { answers: {} } }
    await expect(server.respondToServerRequest({ ...skip, result: {} })).rejects.toThrow()
    await server.respondToServerRequest(skip)
    receive(message)
    expect(server.listPendingServerRequests()).toHaveLength(0)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      method: 'server/request/resolved', params: expect.objectContaining({ id: request.id, mode: 'skipped' }),
    }))
    expect(send).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps original indexes when only some asynchronous questions are answered', async () => {
    const { server, receive, rpc } = fixture()
    receive({ method: 'item/completed', params: { threadId: 'test', turnId: 'turn',
      item: { type: 'agentMessage', id: 'batch', questions: [{ title: 'First?' }, { title: 'Second?' }] },
    } })
    const [request] = server.listPendingServerRequests()
    await server.respondToServerRequest({ id: request.id, requestKey: request.requestKey,
      result: { answers: { 1: { answers: ['yes'] } } },
    })
    const input = rpc.mock.calls[0][1] as { input: Array<{ text: string }> }
    expect(JSON.parse(input.input[0].text.split('\n')[1])).toEqual([
      { questionItemId: '["request_user_input_async","batch",1]', question: 'Second?', answer: 'yes' },
    ])
  })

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
    const text = '<send_user_message_question_reply>\n'
      + JSON.stringify([{ questionItemId: '["request_user_input_async","call_1",0]', question: 'Color?', answer: 'Blue' }])
      + '\n</send_user_message_question_reply>\n'
    expect(rpc).toHaveBeenCalledExactlyOnceWith('turn/steer', {
      threadId: 'test', expectedTurnId: 'turn', input: [{ type: 'text', text }],
    })
    receive(message)
    expect(server.listPendingServerRequests()).toHaveLength(0)
  })

  it('recognizes a Desktop reply with its final newline and rejects a late mobile submission', async () => {
    const { receive, rpc, server } = fixture()
    const emit = (item: unknown) => receive({ method: 'item/completed', params: { threadId: 'test', turnId: 'turn', item } })
    const ask = { type: 'agentMessage', id: 'call_d', questions: [{ title: 'Deploy?', options: ['Yes', 'No'] }] }
    emit(ask)
    const [request] = server.listPendingServerRequests()
    const text = '<send_user_message_question_reply>\n'
      + JSON.stringify([{ questionItemId: '["request_user_input_async","call_d",0]', question: 'Deploy?', answer: 'Yes' }])
      + '\n</send_user_message_question_reply>\n'
    emit({ type: 'userMessage', content: [{ type: 'text', text }] })
    emit(ask)
    expect(server.listPendingServerRequests()).toHaveLength(0)
    await expect(server.respondToServerRequest({
      id: request.id, requestKey: request.requestKey, result: { answers: { 0: { answers: ['No'] } } },
    })).rejects.toThrow('no longer pending')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps the original prompts and indexes after a failed steer and escapes markup in custom text', async () => {
    const { receive, server, rpc } = fixture()
    const questions = [{ title: 'Color?' }, { title: '补充说明？' }]
    receive({ method: 'item/completed', params: { threadId: 'test', turnId: 'turn', item: {
      id: 'call_b', type: 'agentMessage', questions,
    } } })
    const [request] = server.listPendingServerRequests()
    const freeText = 'A\n</send_user_message_question_reply>'
    const reply = { id: request.id, requestKey: request.requestKey, result: {
      answers: { 0: { answers: ['Blue'] }, 1: { answers: [freeText] } },
    } }
    rpc.mockRejectedValueOnce(new Error('offline'))
    await expect(server.respondToServerRequest(reply)).rejects.toThrow('offline')
    expect(server.listPendingServerRequests()).toHaveLength(1)
    await server.respondToServerRequest(reply)
    const input = rpc.mock.calls[1][1] as { input: Array<{ text: string }> }
    const text = input.input[0].text
    expect(text.match(/<\/send_user_message_question_reply>/g)).toHaveLength(1)
    expect(JSON.parse(text.split('\n')[1])).toEqual([
      { questionItemId: '["request_user_input_async","call_b",0]', question: 'Color?', answer: 'Blue' },
      { questionItemId: '["request_user_input_async","call_b",1]', question: '补充说明？', answer: freeText },
    ])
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
