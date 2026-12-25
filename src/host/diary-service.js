/**
 * Diary domain service: per-session state machine and generation jobs.
 *
 * Phase 1 scope:
 *   - manual open/backfill via /diary, explicit rebuild
 *   - draft autosave, save (upsert one entry per session), cancel/discard
 *   - confirmations are driven by the client; this service enforces data rules
 *
 * Phase 3 will add per-turn automatic updates on top of the same records.
 */
import {
  SCHEMA_VERSION,
  TEMPLATE_ID,
  findEntryRecord,
  loadSessionRecords,
  newDiaryId,
  recordContentEquals,
  removeDraftRecord,
  resolveDshHome,
  saveEntryRecord,
  writeDraftRecord,
} from './storage.js'
import { deriveFallbackTitle, extractVisibleMessages } from './transcript.js'
import { summarizeVisibleMessages } from './summary.js'

export class DiaryError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   * @param {string} [code]
   */
  constructor(message, status = 400, code = 'DIARY_ERROR') {
    super(message)
    this.name = 'DiaryError'
    this.status = status
    this.code = code
  }
}

const MAX_TITLE_CHARS = 200
const MAX_BODY_CHARS = 500_000

function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new DiaryError('请求内容无效。', 400, 'BAD_REQUEST')
  }
  const { title, body, titleLocked } = payload
  if (typeof title !== 'string') throw new DiaryError('标题必须是文本。', 400, 'BAD_TITLE')
  if (title.length > MAX_TITLE_CHARS) throw new DiaryError(`标题不能超过 ${MAX_TITLE_CHARS} 个字符。`, 400, 'BAD_TITLE')
  if (typeof body !== 'string') throw new DiaryError('正文必须是文本。', 400, 'BAD_BODY')
  if (body.length > MAX_BODY_CHARS) throw new DiaryError('正文过长。', 400, 'BAD_BODY')
  return { title, body, titleLocked: Boolean(titleLocked) }
}

function publicContent(record) {
  const meta = record.meta
  return {
    id: meta.id,
    sessionId: meta.sessionId,
    title: typeof meta.title === 'string' ? meta.title : '',
    body: typeof record.body === 'string' ? record.body : '',
    titleLocked: Boolean(meta.titleLocked),
    createdAt: meta.createdAt ?? null,
    updatedAt: meta.updatedAt ?? null,
    workspace: typeof meta.workspace === 'string' ? meta.workspace : '',
    messageWatermark: Number.isFinite(meta.messageWatermark) ? meta.messageWatermark : 0,
    template: meta.template ?? TEMPLATE_ID,
  }
}

/**
 * Choose an effective draft: a draft identical to the saved entry is ignored.
 */
async function loadEffective(dshHome, sessionId) {
  const { entry, draft } = await loadSessionRecords(dshHome, sessionId)
  let effectiveDraft = draft ?? null
  if (effectiveDraft && entry && recordContentEquals(effectiveDraft, entry)) {
    effectiveDraft = null
  }
  const dirty = Boolean(effectiveDraft)
  return {
    entry: entry ?? null,
    draft: effectiveDraft,
    effective: effectiveDraft ?? entry ?? null,
    dirty,
  }
}

export class DiaryService {
  /**
   * @param {{
   *   dshHome?: string | (() => string),
   *   getSession?: (sessionId: string) => any,
   *   getAgent?: (sessionId: string) => any,
   *   getLlm?: () => any,
   *   getDefaultSelection?: () => ({ provider: string, model: string } | undefined),
   *   summarize?: typeof summarizeVisibleMessages,
   *   now?: () => Date,
   *   config?: Record<string, any>,
   * }} [deps]
   */
  constructor(deps = {}) {
    this.deps = deps
    this.config = deps.config ?? {}
    this.runtime = new Map()
    this.jobCounter = 0
  }

  home() {
    const configured = typeof this.deps.dshHome === 'function' ? this.deps.dshHome() : this.deps.dshHome
    return configured ?? resolveDshHome()
  }

  now() {
    return typeof this.deps.now === 'function' ? this.deps.now() : new Date()
  }

  runtimeOf(sessionId) {
    let rt = this.runtime.get(sessionId)
    if (!rt) {
      rt = { requestedOpen: undefined, pendingRebuild: false, error: null, job: null }
      this.runtime.set(sessionId, rt)
    }
    return rt
  }

  resolveSelection(session, agent) {
    if (this.config.provider && this.config.model) {
      return { provider: this.config.provider, model: this.config.model }
    }
    try {
      const current = agent?.model?.current?.()
      if (current?.provider && current?.model) return { provider: current.provider, model: current.model }
    } catch {
      // fall through
    }
    try {
      const config = session?.requestHeader?.()?.config
      if (config?.provider && config?.model) return { provider: config.provider, model: config.model }
    } catch {
      // fall through
    }
    try {
      const options = agent?.options
      if (options?.provider && options?.model) return { provider: options.provider, model: options.model }
    } catch {
      // fall through
    }
    try {
      const fallback = this.deps.getDefaultSelection?.()
      if (fallback?.provider && fallback?.model) return { provider: fallback.provider, model: fallback.model }
    } catch {
      // fall through
    }
    return undefined
  }

  /** Snapshot of the current session diary state for the polling client. */
  async getState(sessionId) {
    const home = this.home()
    const rt = this.runtime.get(sessionId)
    const loaded = await loadEffective(home, sessionId)
    const generating = Boolean(rt?.job)
    const open = rt?.requestedOpen === undefined ? Boolean(loaded.draft) : rt.requestedOpen
    let status
    if (generating) status = 'generating'
    else if (loaded.draft) status = 'draft'
    else if (loaded.entry) status = 'saved'
    else status = 'none'
    return {
      sessionId,
      open,
      status,
      generating,
      dirty: loaded.dirty,
      content: loaded.effective ? publicContent(loaded.effective) : null,
      file: loaded.entry?.file ?? null,
      draftFile: loaded.draft?.file ?? null,
      savedAt: loaded.entry?.meta?.updatedAt ?? null,
      progress: rt?.job?.progress ?? null,
      error: rt?.error ?? null,
      pendingRebuild: Boolean(rt?.pendingRebuild),
    }
  }

  /**
   * Start a full-history backfill or rebuild job. Returns as soon as the job
   * is scheduled; callers poll `getState()` for progress and completion.
   */
  async startGeneration(sessionId, { session, lockedTitle } = {}) {
    const home = this.home()
    const liveSession = session ?? this.deps.getSession?.(sessionId)
    if (!liveSession) {
      throw new DiaryError('当前会话不可用，无法读取对话内容。', 409, 'NO_SESSION')
    }
    let events = []
    try {
      events = typeof liveSession.snapshotEvents === 'function' ? liveSession.snapshotEvents() : []
    } catch {
      events = []
    }
    const messages = extractVisibleMessages(events)
    if (messages.length === 0) {
      throw new DiaryError('当前会话还没有可总结的可见对话。', 400, 'NO_MESSAGES')
    }
    const llm = this.deps.getLlm?.()
    const agent = this.deps.getAgent?.(sessionId)
    const selection = this.resolveSelection(liveSession, agent)
    if (!llm || typeof llm.stream !== 'function' || !selection) {
      throw new DiaryError('未找到可用模型：请先在对话中选择模型，或配置默认模型后重试。', 400, 'NO_MODEL')
    }
    const workspace = typeof liveSession.header?.cwd === 'string'
      ? liveSession.header.cwd
      : (typeof liveSession.cwd === 'string' ? liveSession.cwd : '')

    const rt = this.runtimeOf(sessionId)
    if (rt.job) {
      rt.job.controller.abort()
      rt.job = null
    }
    this.jobCounter += 1
    const jobId = `job_${this.jobCounter}`
    const controller = new AbortController()
    const job = {
      id: jobId,
      controller,
      writing: null,
      progress: { stage: 'collecting', current: 0, total: 0, message: '正在读取会话内容…' },
      promise: null,
    }
    rt.job = job
    rt.error = null
    rt.pendingRebuild = false
    rt.requestedOpen = true

    const summarize = this.deps.summarize ?? summarizeVisibleMessages
    const fallbackTitle = deriveFallbackTitle(messages)
    const maxSummaryTokens = Number.isFinite(this.config.maxSummaryTokens) ? this.config.maxSummaryTokens : 2048
    const temperature = Number.isFinite(this.config.temperature) ? this.config.temperature : 0.2
    const chunkChars = Number.isFinite(this.config.chunkChars) ? this.config.chunkChars : 8000
    const timeoutMs = Number.isFinite(this.config.modelTimeoutMs) ? this.config.modelTimeoutMs : 120_000

    job.promise = (async () => {
      try {
        // Read the base metadata before the slow model call; edits/saves are
        // rejected while a job is running, so this base stays authoritative.
        const baseRecords = await loadSessionRecords(home, sessionId)
        if (rt.job?.id !== jobId || controller.signal.aborted) return
        const base = baseRecords.draft ?? baseRecords.entry ?? null
        const summary = await summarize({
          llm,
          selection,
          messages,
          lockedTitle,
          fallbackTitle,
          signal: controller.signal,
          maxTokens: maxSummaryTokens,
          temperature,
          chunkChars,
          timeoutMs,
          onProgress: (progress) => {
            if (rt.job?.id === jobId) rt.job.progress = progress
          },
        })
        if (rt.job?.id !== jobId || controller.signal.aborted) return
        const nowIso = this.now().toISOString()
        const baseMeta = base?.meta ?? {}
        const keepLocked = typeof lockedTitle === 'string' && lockedTitle.trim().length > 0
        const lockedByBase = Boolean(baseMeta.titleLocked) && typeof baseMeta.title === 'string' && baseMeta.title.trim().length > 0
        const meta = {
          id: typeof baseMeta.id === 'string' && baseMeta.id.length > 0 ? baseMeta.id : newDiaryId(),
          sessionId,
          title: keepLocked
            ? lockedTitle.trim()
            : (lockedByBase ? baseMeta.title : summary.title),
          titleLocked: keepLocked || lockedByBase,
          createdAt: typeof baseMeta.createdAt === 'string' ? baseMeta.createdAt : nowIso,
          updatedAt: nowIso,
          workspace: typeof baseMeta.workspace === 'string' && baseMeta.workspace.length > 0 ? baseMeta.workspace : workspace,
          messageWatermark: Number.isFinite(summary.messageWatermark) ? summary.messageWatermark : 0,
          recording: false,
          mode: 'manual',
          template: TEMPLATE_ID,
          schemaVersion: SCHEMA_VERSION,
        }
        // Synchronous hand-off to `job.writing`: cancel() awaits this promise
        // before deleting the draft, so there is no post-cancel resurrection.
        job.writing = writeDraftRecord(home, sessionId, { meta, body: summary.body })
        try {
          await job.writing
        } finally {
          job.writing = null
        }
        if (rt.job?.id !== jobId || controller.signal.aborted) return
        rt.error = null
        if (rt.job?.id === jobId) {
          rt.job.progress = {
            stage: 'done',
            current: summary.chunks ?? 1,
            total: summary.chunks ?? 1,
            message: '复盘日志已生成',
          }
        }
      } catch (error) {
        if (rt.job?.id === jobId && !controller.signal.aborted) {
          rt.error = errorMessage(error)
        }
      } finally {
        if (rt.job?.id === jobId) rt.job = null
      }
    })()

    return this.getState(sessionId)
  }

  /** Handler behind the host `/diary` slash command. */
  async handleCommand(invocation, rawInput = '') {
    const session = invocation?.agent?.session
    if (!session || typeof session.id !== 'string') {
      return { kind: 'error', text: '当前会话不可用，无法打开复盘日志。' }
    }
    const sessionId = session.id
    const home = this.home()
    const text = String(rawInput ?? '').trim()
    const rt = this.runtimeOf(sessionId)

    if (/^rebuild(\s|$)/.test(text)) {
      try {
        const loaded = await loadEffective(home, sessionId)
        if (loaded.entry || loaded.draft) {
          rt.requestedOpen = true
          rt.pendingRebuild = true
          rt.error = null
          return { kind: 'success', text: '已打开复盘日志，请在面板中确认重新生成。' }
        }
        if (rt.job) {
          rt.requestedOpen = true
          return { kind: 'success', text: '正在根据当前会话生成复盘日志，请在聊天旁查看进度。' }
        }
        await this.startGeneration(sessionId, { session, lockedTitle: undefined })
        return { kind: 'success', text: '正在根据当前会话生成复盘日志，请在聊天旁查看进度。' }
      } catch (error) {
        return { kind: 'error', text: errorMessage(error) }
      }
    }

    try {
      const loaded = await loadEffective(home, sessionId)
      if (loaded.entry || loaded.draft || rt.job) {
        rt.requestedOpen = true
        rt.pendingRebuild = false
        return { kind: 'success', text: loaded.entry || loaded.draft ? '已打开复盘日志。' : '正在生成复盘日志，请稍候…' }
      }
      await this.startGeneration(sessionId, { session, lockedTitle: undefined })
      return { kind: 'success', text: '正在根据当前会话生成复盘日志，请在聊天旁查看进度。' }
    } catch (error) {
      if (error instanceof DiaryError) return { kind: 'error', text: error.message }
      return { kind: 'error', text: `生成复盘日志失败：${errorMessage(error)}` }
    }
  }

  async open(sessionId) {
    const rt = this.runtimeOf(sessionId)
    rt.requestedOpen = true
    return this.getState(sessionId)
  }

  async requestRebuild(sessionId) {
    const loaded = await loadEffective(this.home(), sessionId)
    if (!loaded.entry && !loaded.draft) {
      throw new DiaryError('当前没有可重新生成的内容。', 400, 'NO_CONTENT')
    }
    const rt = this.runtimeOf(sessionId)
    rt.requestedOpen = true
    rt.pendingRebuild = true
    return this.getState(sessionId)
  }

  async dismissRebuild(sessionId) {
    const rt = this.runtimeOf(sessionId)
    rt.pendingRebuild = false
    return this.getState(sessionId)
  }

  async rebuild(sessionId) {
    const home = this.home()
    const loaded = await loadEffective(home, sessionId)
    const lockedTitle = loaded.effective?.meta?.titleLocked && typeof loaded.effective.meta.title === 'string'
      ? loaded.effective.meta.title
      : undefined
    return this.startGeneration(sessionId, { lockedTitle })
  }

  async updateDraft(sessionId, payload) {
    const input = validatePayload(payload)
    const home = this.home()
    const rt = this.runtimeOf(sessionId)
    if (rt.job) throw new DiaryError('正在生成复盘日志，请稍候再编辑。', 409, 'GENERATING')
    const { entry, draft } = await loadSessionRecords(home, sessionId)
    const base = draft ?? entry ?? null
    const baseMeta = base?.meta ?? {}
    const nowIso = this.now().toISOString()
    const titleLocked = input.titleLocked
      || Boolean(baseMeta.titleLocked)
      || Boolean(base && input.title !== (baseMeta.title ?? ''))
    const meta = {
      id: typeof baseMeta.id === 'string' && baseMeta.id.length > 0 ? baseMeta.id : newDiaryId(),
      sessionId,
      title: input.title,
      titleLocked,
      createdAt: typeof baseMeta.createdAt === 'string' ? baseMeta.createdAt : nowIso,
      updatedAt: nowIso,
      workspace: typeof baseMeta.workspace === 'string' ? baseMeta.workspace : '',
      messageWatermark: Number.isFinite(baseMeta.messageWatermark) ? baseMeta.messageWatermark : 0,
      recording: false,
      mode: 'manual',
      template: TEMPLATE_ID,
      schemaVersion: SCHEMA_VERSION,
    }
    rt.requestedOpen = true
    // Revert-to-saved cleanup: identical content does not keep a pending draft.
    if (entry && entry.meta.title === input.title && entry.body === input.body && Boolean(entry.meta.titleLocked) === titleLocked) {
      await removeDraftRecord(home, sessionId)
    } else {
      await writeDraftRecord(home, sessionId, { meta, body: input.body })
    }
    rt.error = null
    return this.getState(sessionId)
  }

  async save(sessionId, payload) {
    const input = validatePayload(payload)
    const home = this.home()
    const rt = this.runtimeOf(sessionId)
    if (rt.job) throw new DiaryError('正在生成复盘日志，请稍候再保存。', 409, 'GENERATING')
    const { entry, draft } = await loadSessionRecords(home, sessionId)
    const nowIso = this.now().toISOString()
    const title = input.title.trim().length > 0 ? input.title.trim() : '未命名复盘'
    const base = draft ?? entry ?? null
    const baseMeta = base?.meta ?? {}
    const titleLocked = input.titleLocked
      || Boolean(baseMeta.titleLocked)
      || Boolean(base && title !== String(baseMeta.title ?? '').trim())
    const meta = {
      id: entry?.meta?.id ?? draft?.meta?.id ?? newDiaryId(),
      sessionId,
      title,
      titleLocked,
      createdAt: entry?.meta?.createdAt ?? draft?.meta?.createdAt ?? nowIso,
      updatedAt: nowIso,
      workspace: entry?.meta?.workspace ?? draft?.meta?.workspace ?? '',
      messageWatermark: Number.isFinite(draft?.meta?.messageWatermark)
        ? draft.meta.messageWatermark
        : (Number.isFinite(entry?.meta?.messageWatermark) ? entry.meta.messageWatermark : 0),
      recording: false,
      mode: 'manual',
      template: TEMPLATE_ID,
      schemaVersion: SCHEMA_VERSION,
    }
    await saveEntryRecord(home, { meta, body: input.body })
    await removeDraftRecord(home, sessionId)
    rt.requestedOpen = true
    rt.pendingRebuild = false
    rt.error = null
    return this.getState(sessionId)
  }

  /** Discard the draft / unsaved edits, stop any job, close the panel. */
  async cancel(sessionId) {
    const home = this.home()
    const rt = this.runtimeOf(sessionId)
    const job = rt.job
    if (job) {
      job.controller.abort()
      rt.job = null
      if (job.writing) {
        try {
          await job.writing
        } catch {
          // ignore write failure during cancellation
        }
      }
    }
    await removeDraftRecord(home, sessionId)
    rt.requestedOpen = false
    rt.pendingRebuild = false
    rt.error = null
    return this.getState(sessionId)
  }

  /** Abort running jobs without touching on-disk drafts. */
  dispose() {
    for (const rt of this.runtime.values()) {
      if (rt.job) {
        rt.job.controller.abort()
        rt.job = null
      }
    }
    this.runtime.clear()
  }
}

export { findEntryRecord }
