/**
 * Host half of dsh-diary-plugin.
 *
 * Phase 1 wires the manual diary loop:
 * - `/diary` slash command opens / backfills the current session diary
 * - session REST endpoints under `/api/dsh-diary/sessions/:sessionId/*`
 *   drive state polling, draft autosave, save, cancel and rebuild
 * - saved entries live under `$DSH_HOME/diaries`, drafts under `.drafts/`
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { DiaryError, DiaryService } from './diary-service.js'
import {
  atomicWriteFile,
  diariesDir,
  resolveDshHome,
} from './storage.js'

export { atomicWriteFile, diariesDir, resolveDshHome }
export { DiaryError, DiaryService }

export const name = 'dsh-diary-plugin'

/** `webServer` is always present in the web profile; other services are resolved lazily. */
export const inject = ['webServer']

export const ROUTE_PREFIX = '/api/dsh-diary'
export const HEALTH_PATH = `${ROUTE_PREFIX}/health`
export const SMOKE_PATH = `${ROUTE_PREFIX}/smoke`
export const SESSION_PREFIX = `${ROUTE_PREFIX}/sessions/`

/**
 * Write and read back the smoke diary markdown file (kept for quick probes).
 *
 * @param {{ dshHome?: string, now?: Date }} [options]
 * @returns {Promise<{ file: string, content: string, roundTrip: boolean }>}
 */
export async function writeSmokeDiary(options = {}) {
  const home = options.dshHome ?? resolveDshHome()
  const file = path.join(diariesDir(home), '_smoke.md')
  const stamp = (options.now ?? new Date()).toISOString()
  const content = [
    '---',
    'kind: phase-0-smoke',
    `createdAt: ${stamp}`,
    '---',
    '',
    '# 复盘日志 · 冒烟测试',
    '',
    `- 写入时间：${stamp}`,
    `- 插件：${name}`,
    '',
  ].join('\n')
  await atomicWriteFile(file, content)
  const readBack = await readFile(file, 'utf8')
  return { file, content: readBack, roundTrip: readBack === content }
}

/**
 * @param {{ dshHome?: string }} [options]
 * @returns {Promise<{ file: string, content: string } | undefined>}
 */
export async function readSmokeDiary(options = {}) {
  const home = options.dshHome ?? resolveDshHome()
  const file = path.join(diariesDir(home), '_smoke.md')
  try {
    const content = await readFile(file, 'utf8')
    return { file, content }
  } catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read and parse a bounded JSON request body.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<any>}
 */
function readJsonBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(new DiaryError('请求体过大。', 413, 'BODY_TOO_LARGE'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8').trim()
      if (text.length === 0) {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new DiaryError('请求体不是有效的 JSON。', 400, 'BAD_JSON'))
      }
    })
    req.on('error', (error) => fail(error))
  })
}

async function handleSessionRoute(req, res, url, service) {
  const rest = url.pathname.slice(SESSION_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1) {
    sendJson(res, 404, { error: 'not found' })
    return
  }
  let sessionId
  try {
    sessionId = decodeURIComponent(rest.slice(0, slash))
  } catch {
    sendJson(res, 400, { error: 'bad session id' })
    return
  }
  const action = rest.slice(slash + 1)
  if (sessionId.length === 0) {
    sendJson(res, 404, { error: 'not found' })
    return
  }

  try {
    if (action === 'state') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      sendJson(res, 200, await service.getState(sessionId))
      return
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }

    let state
    switch (action) {
      case 'open':
        state = await service.open(sessionId)
        break
      case 'draft': {
        const body = await readJsonBody(req)
        state = await service.updateDraft(sessionId, body)
        break
      }
      case 'save': {
        const body = await readJsonBody(req)
        state = await service.save(sessionId, body)
        break
      }
      case 'cancel':
        state = await service.cancel(sessionId)
        break
      case 'rebuild-request':
        state = await service.requestRebuild(sessionId)
        break
      case 'rebuild-dismiss':
        state = await service.dismissRebuild(sessionId)
        break
      case 'rebuild':
        state = await service.rebuild(sessionId)
        break
      default:
        sendJson(res, 404, { error: 'not found' })
        return
    }
    sendJson(res, 200, state)
  } catch (error) {
    if (error instanceof DiaryError) {
      sendJson(res, error.status, { error: error.message, code: error.code })
      return
    }
    sendJson(res, 500, { error: errorMessage(error) })
  }
}

/**
 * Build the Node HTTP handler for all plugin routes.
 *
 * @param {{
 *   dshHome?: string | (() => string),
 *   service?: DiaryService,
 *   getSession?: (sessionId: string) => any,
 *   getAgent?: (sessionId: string) => any,
 *   getLlm?: () => any,
 *   getDefaultSelection?: () => any,
 *   summarize?: any,
 *   now?: () => Date,
 *   config?: Record<string, any>,
 * }} [options]
 */
export function createWebHandler(options = {}) {
  const service = options.service ?? new DiaryService({
    dshHome: options.dshHome,
    getSession: options.getSession,
    getAgent: options.getAgent,
    getLlm: options.getLlm,
    getDefaultSelection: options.getDefaultSelection,
    summarize: options.summarize,
    now: options.now,
    config: options.config,
  })

  return async (req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      sendJson(res, 400, { error: 'bad url' })
      return
    }

    if (url.pathname.startsWith(SESSION_PREFIX)) {
      await handleSessionRoute(req, res, url, service)
      return
    }

    if (url.pathname === HEALTH_PATH) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const rawHome = typeof options.dshHome === 'function' ? options.dshHome() : options.dshHome
      const dshHome = rawHome ?? resolveDshHome()
      sendJson(res, 200, {
        ok: true,
        plugin: name,
        phase: 1,
        dshHome,
        diariesDir: diariesDir(dshHome),
      })
      return
    }

    if (url.pathname === SMOKE_PATH) {
      try {
        if (req.method === 'GET') {
          const existing = await readSmokeDiary(options)
          if (existing === undefined) {
            sendJson(res, 404, { error: 'smoke diary not found yet' })
            return
          }
          sendJson(res, 200, { ok: true, ...existing })
          return
        }
        if (req.method === 'POST') {
          const written = await writeSmokeDiary(options)
          sendJson(res, 200, { ok: written.roundTrip, ...written })
          return
        }
        sendJson(res, 405, { error: 'method not allowed' })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
      return
    }

    sendJson(res, 404, { error: 'not found' })
  }
}

function optionalService(ctx, key) {
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(key)
      if (value !== undefined) return value
    }
  } catch {
    // fall through
  }
  try {
    return ctx[key]
  } catch {
    return undefined
  }
}

/**
 * Register the `/diary` slash command. `commands` is optional: its absence must
 * not stop the rest of the plugin from applying.
 *
 * @param {any} ctx
 * @param {DiaryService} service
 */
function registerCommands(ctx, service) {
  ctx.inject(['commands'], (inner) => {
    inner.effect(
      () => inner.commands.register({
        name: 'diary',
        description: '复盘日志：打开或根据当前会话生成复盘（/diary rebuild 重新生成）',
        // Declaring unstructured input lets the composer keep the command token
        // active so arguments such as `rebuild` can follow `/diary`.
        input: { hint: '可选：rebuild 重新生成' },
        handler: async (invocation) => {
          const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
          if (raw === 'smoke') {
            try {
              const written = await writeSmokeDiary()
              return {
                kind: 'success',
                text: `已写入并读回测试复盘：${written.file}`,
              }
            } catch (error) {
              return { kind: 'error', text: `写入测试复盘失败：${errorMessage(error)}` }
            }
          }
          return service.handleCommand(invocation, raw)
        },
      }),
      'dsh-diary-plugin: /diary command',
    )
  })
}

/**
 * @param {any} ctx
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
  const service = new DiaryService({
    dshHome: () => resolveDshHome(),
    getSession: (sessionId) => {
      const sessions = optionalService(ctx, 'sessions')
      const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
      if (live) return live
      const agents = optionalService(ctx, 'agents')
      return agents && typeof agents.get === 'function' ? agents.get(sessionId)?.session : undefined
    },
    getAgent: (sessionId) => {
      const agents = optionalService(ctx, 'agents')
      return agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    },
    getLlm: () => optionalService(ctx, 'llm'),
    getDefaultSelection: () => {
      const defaults = optionalService(ctx, 'agentDefaultModel')
      return defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : undefined
    },
    config: config ?? {},
  })

  const handler = createWebHandler({ service })
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }), 'dsh-diary-plugin: api routes')
  ctx.effect(() => () => service.dispose(), 'dsh-diary-plugin: diary jobs')
  registerCommands(ctx, service)
}
