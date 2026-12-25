import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import {
  HEALTH_PATH,
  SMOKE_PATH,
  createWebHandler,
  diariesDir,
  readSmokeDiary,
  resolveDshHome,
  writeSmokeDiary,
} from '../src/host/index.js'

/** Build a minimal IncomingMessage-like object for the handler. */
function makeRequest(method, url) {
  const req = Readable.from([])
  req.method = method
  req.url = url
  req.headers = {}
  return req
}

/** Capture a ServerResponse-like object. */
function makeResponse() {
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

async function call(handler, method, url) {
  const res = makeResponse()
  await handler(makeRequest(method, url), res)
  let json
  try {
    json = res.body.length > 0 ? JSON.parse(res.body) : undefined
  } catch {
    json = undefined
  }
  return { status: res.status, headers: res.headers, json, body: res.body }
}

test('resolveDshHome: env DSH_HOME wins, blank falls back to ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/dsh-x' }, '/home/me'), '/tmp/dsh-x')
  assert.equal(resolveDshHome({ DSH_HOME: '  ' }, '/home/me'), path.join('/home/me', '.dsh'))
  assert.equal(resolveDshHome({}, '/home/me'), path.join('/home/me', '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '~/custom' }, '/home/me'), path.join('/home/me', 'custom'))
})

test('writeSmokeDiary writes to $DSH_HOME/diaries and reads back identically', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  try {
    const written = await writeSmokeDiary({ dshHome: home, now: new Date('2026-12-25T00:00:00.000Z') })
    assert.equal(written.file, path.join(home, 'diaries', '_smoke.md'))
    assert.equal(written.roundTrip, true)
    assert.match(written.content, /kind: phase-0-smoke/)
    assert.match(written.content, /2026-12-25T00:00:00\.000Z/)

    const onDisk = await readFile(path.join(diariesDir(home), '_smoke.md'), 'utf8')
    assert.equal(onDisk, written.content)

    const readBack = await readSmokeDiary({ dshHome: home })
    assert.deepEqual(readBack, { file: written.file, content: written.content })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('web routes: health, smoke write/read, method and path errors', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  try {
    const handler = createWebHandler({ dshHome: home })

    const health = await call(handler, 'GET', HEALTH_PATH)
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.equal(health.json.plugin, 'dsh-diary-plugin')
    assert.equal(health.json.diariesDir, path.join(home, 'diaries'))

    const missing = await call(handler, 'GET', SMOKE_PATH)
    assert.equal(missing.status, 404)

    const created = await call(handler, 'POST', SMOKE_PATH)
    assert.equal(created.status, 200)
    assert.equal(created.json.ok, true)
    assert.equal(created.json.roundTrip, true)
    assert.match(created.json.content, /阶段 0 冒烟测试/)

    const fetched = await call(handler, 'GET', SMOKE_PATH)
    assert.equal(fetched.status, 200)
    assert.equal(fetched.json.content, created.json.content)

    const wrongMethod = await call(handler, 'DELETE', SMOKE_PATH)
    assert.equal(wrongMethod.status, 405)

    const wrongPath = await call(handler, 'GET', '/api/dsh-diary/nope')
    assert.equal(wrongPath.status, 404)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('apply registers the route, and /diary registers when commands service is available', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-diary-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const routes = []
    const registrations = []
    const effects = []
    const disposers = []
    const innerContext = {
      commands: {
        register(definition) {
          registrations.push(definition)
          return () => {}
        },
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
    }
    const ctx = {
      effect(fn) {
        effects.push(fn())
      },
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
      inject(deps, callback) {
        assert.deepEqual(deps, ['commands'])
        callback(innerContext)
      },
    }

    const { apply } = await import('../src/host/index.js')
    apply(ctx)

    assert.equal(routes.length, 1)
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(routes[0].path, '/api/dsh-diary')
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].name, 'diary')

    const placeholder = await registrations[0].handler({ rawInput: '' })
    assert.equal(placeholder.kind, 'success')
    assert.match(placeholder.text, /阶段 0/)

    const smoke = await registrations[0].handler({ rawInput: ' smoke ' })
    assert.equal(smoke.kind, 'success')
    assert.match(smoke.text, /_smoke\.md/)
    const content = await readFile(path.join(home, 'diaries', '_smoke.md'), 'utf8')
    assert.match(content, /阶段 0 冒烟测试/)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})
