import { Readable } from 'node:stream'

/** Build a minimal IncomingMessage-like object for the hand-written handler. */
export function makeRequest(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = {}
  return req
}

/** Capture a ServerResponse-like object. */
export function makeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
      return this
    },
    end(chunk = '') {
      this.body += String(chunk)
      return this
    },
  }
}

export async function callHttp(handler, method, url, body) {
  const res = makeResponse()
  await handler(makeRequest(method, url, body), res)
  let json
  try {
    json = res.body.length > 0 ? JSON.parse(res.body) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, headers: res.headers, json, body: res.body }
}

export function userMessageEvent(seq, text, source = { kind: 'user' }) {
  return {
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: {
      role: 'user',
      id: `user_${seq}`,
      source,
      content: [{ type: 'text', text }],
    },
  }
}

export function assistantMessageEvent(seq, content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  return {
    type: 'assistant/message',
    seq,
    time: 1000 + seq,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        id: `assistant_${seq}`,
        source: { kind: 'model', provider: 'fake', model: 'fake-model' },
        content: blocks,
      },
      stream: [],
    },
  }
}

export function makeFakeSession({ id = 'session-test', cwd = '/tmp/workspace', events = [] } = {}) {
  return {
    id,
    header: { cwd },
    snapshotEvents() {
      return events
    },
  }
}

export function makeFakeAgent(session, selection = { provider: 'fake', model: 'fake-model' }) {
  return {
    id: session.id,
    session,
    options: {},
    model: {
      current: () => selection,
    },
  }
}

/** Deterministic fake ctx.llm for tests. */
export function fakeLlm(responder) {
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const output = responder(options, calls.length)
      return (async function* generate() {
        if (typeof output === 'string') {
          yield { type: 'text-delta', index: 0, text: output }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (output && output.error) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: output.error } } }
          return
        }
        if (output && Array.isArray(output.chunks)) {
          for (const chunk of output.chunks) yield chunk
          return
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
