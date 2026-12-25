/**
 * Host half of dsh-diary-plugin.
 *
 * Phase 0 only provides the minimal scaffolding:
 * - registers the `/diary` slash command (placeholder response)
 * - registers `/api/dsh-diary/health` and `/api/dsh-diary/smoke` routes
 * - proves `$DSH_HOME/diaries/` can be written and read back
 *
 * The diary state machine, AI summarization and storage layer are implemented
 * in later phases.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-diary-plugin'

/** `webServer` is always present in the web profile; `commands` is resolved lazily. */
export const inject = ['webServer']

export const ROUTE_PREFIX = '/api/dsh-diary'
export const HEALTH_PATH = `${ROUTE_PREFIX}/health`
export const SMOKE_PATH = `${ROUTE_PREFIX}/smoke`

/**
 * Resolve the DSH home directory: explicit env `DSH_HOME` (with `~` expansion)
 * wins, otherwise `~/.dsh`, matching `@deepseek-ai/dsh-home-paths`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homedir]
 * @returns {string}
 */
export function resolveDshHome(env = process.env, homedir = os.homedir()) {
  const raw = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (raw.length === 0) return path.join(homedir, '.dsh')
  if (raw === '~') return homedir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homedir, raw.slice(2))
  return path.resolve(raw)
}

/**
 * Diaries directory under the DSH home. Phase 1 will add the formal
 * `YYYY/MM/<date>-<slug>-<shortId>.md` layout and `.drafts/`.
 *
 * @param {string} [dshHome]
 * @returns {string}
 */
export function diariesDir(dshHome = resolveDshHome()) {
  return path.join(dshHome, 'diaries')
}

/**
 * Atomic write: write to a sibling temporary file, then rename over target.
 *
 * @param {string} file
 * @param {string} content
 */
export async function atomicWriteFile(file, content) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Write and read back the smoke diary markdown file.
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
    '# 复盘日志 · 阶段 0 冒烟测试',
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

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

/**
 * Build the Node HTTP handler for all plugin routes.
 *
 * @param {{ dshHome?: string }} [options]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createWebHandler(options = {}) {
  return async (req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      sendJson(res, 400, { error: 'bad url' })
      return
    }

    if (url.pathname === HEALTH_PATH) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      const dshHome = options.dshHome ?? resolveDshHome()
      sendJson(res, 200, {
        ok: true,
        plugin: name,
        phase: 0,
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
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    sendJson(res, 404, { error: 'not found' })
  }
}

/**
 * Register the `/diary` slash command. `commands` is optional: its absence must
 * not stop the rest of the plugin from applying.
 *
 * @param {any} ctx
 */
function registerCommands(ctx) {
  ctx.inject(['commands'], (inner) => {
    inner.effect(
      () => inner.commands.register({
        name: 'diary',
        description: '复盘日志：记录当前会话（阶段 0 占位）',
        handler: async (invocation) => {
          const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
          if (raw === 'smoke') {
            try {
              const written = await writeSmokeDiary()
              return {
                kind: 'success',
                text: `[阶段 0] 已写入并读回测试复盘：${written.file}`,
              }
            } catch (error) {
              return { kind: 'error', text: `写入测试复盘失败：${error instanceof Error ? error.message : String(error)}` }
            }
          }
          return {
            kind: 'success',
            text: '[阶段 0] /diary 已注册，占位响应。输入 /diary smoke 可验证 $DSH_HOME/diaries 写入。',
          }
        },
      }),
      'dsh-diary-plugin: /diary command',
    )
  })
}

/**
 * @param {any} ctx
 */
export function apply(ctx) {
  const handler = createWebHandler()
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }), 'dsh-diary-plugin: api routes')
  registerCommands(ctx)
}
