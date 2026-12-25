/**
 * Client half of dsh-diary-plugin.
 *
 * Phase 1: the real diary panel.
 * - `DiaryDock` is registered into `conversation.composer.dock` (session scope,
 *   always mounted in chat). It polls the session diary state and portals the
 *   floating editor next to the chat when the panel is open.
 * - `DiaryOverlay` owns the editor, autosave draft, save/cancel confirmations,
 *   rebuild confirmation and progress display.
 * - `DiaryPanel` remains the global panel opened from the sidebar entry; the
 *   log list and Markdown preview arrive in phase 2.
 */
import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export const name = 'dsh-diary-plugin-client'

export const inject = ['slots', 'locale', 'layout']

const NS = 'dshDiary'
const PANEL_ID = 'retro-diary'
const API = {
  health: '/api/dsh-diary/health',
  smoke: '/api/dsh-diary/smoke',
  sessions: '/api/dsh-diary/sessions',
}

const zh = {
  sidebarLabel: '复盘日志',
  pageTitle: '复盘日志',
  phaseBadge: '阶段 1 · 核心闭环',
  pageIntro: '在对话中输入 /diary 打开聊天旁的复盘面板；生成的复盘日志可编辑并保存到本地。日志列表与预览将在阶段 2 接入。',
  healthTitle: 'Host 接口',
  healthDesc: '验证插件与 DSH Host 的本地通道是否连通。',
  healthBtn: '检查 Host 接口',
  smokeTitle: '存储冒烟测试',
  smokeDesc: '向 $DSH_HOME/diaries/_smoke.md 写入测试复盘并读回。',
  smokeBtn: '写入测试复盘',
  backBtn: '返回会话',
  loading: '请求中…',
  errorPrefix: '请求失败：',
  panelTitle: '复盘日志',
  titlePlaceholder: '复盘标题',
  bodyPlaceholder: '## 概述\n…\n\n## 关键进展\n…\n\n## 结论 / 决定\n…\n\n## 待办 / 未决\n…',
  editorEmptyGenerating: '正在生成复盘日志，完成后可在这里编辑。',
  statusDraft: '草稿 · 尚未保存',
  statusDirty: '有未保存修改',
  statusSaved: '已保存',
  statusGenerating: '正在生成…',
  savedPath: '已保存到 {path}',
  save: '保存',
  saving: '保存中…',
  close: '关闭',
  cancel: '取消',
  cancelGenerate: '取消生成',
  rebuild: '重新生成',
  rebuildRunning: '生成中…',
  retryGenerate: '重试生成',
  autosaveSaving: '正在自动保存草稿…',
  autosaveSaved: '草稿已自动保存',
  autosaveError: '草稿自动保存失败',
  errorBannerPrefix: '操作失败：',
  pollErrorPrefix: '状态刷新失败：',
  confirmSaveTitle: '保存复盘日志？',
  confirmSaveBody: '保存后将写入 $DSH_HOME/diaries，永久保留本次复盘。',
  confirmSaveOk: '确认保存',
  confirmCancelTitleUnsaved: '取消记录？',
  confirmCancelBodyUnsaved: '取消后，本次生成的复盘内容不会记录到日志，草稿将被丢弃。',
  confirmCancelTitleSaved: '放弃未保存的修改？',
  confirmCancelBodySaved: '放弃未保存的修改并关闭？已保存的复盘日志不会被删除。',
  confirmCancelOkUnsaved: '确认取消',
  confirmCancelOkSaved: '放弃修改并关闭',
  continueEditing: '继续编辑',
  confirmRebuildTitle: '重新生成复盘日志？',
  confirmRebuildBody: '将根据当前会话全部可见对话重新生成；当前未保存的修改会被替换，已保存的日志在再次保存前保持不变。',
  confirmRebuildOk: '确认重新生成',
  modalDismiss: '取消',
  sectionPercent: '{percent}%',
}

const en = {
  sidebarLabel: 'Retro diary',
  pageTitle: 'Retro diary',
  phaseBadge: 'Phase 1 · Core loop',
  pageIntro: 'Type /diary in a conversation to open the diary panel beside chat; generated retrospectives are editable and saved locally. The log list and preview arrive in phase 2.',
  healthTitle: 'Host API',
  healthDesc: 'Checks the local channel between the plugin and the DSH host.',
  healthBtn: 'Check host API',
  smokeTitle: 'Storage smoke test',
  smokeDesc: 'Writes a test entry to $DSH_HOME/diaries/_smoke.md and reads it back.',
  smokeBtn: 'Write smoke diary',
  backBtn: 'Back to conversation',
  loading: 'Requesting…',
  errorPrefix: 'Request failed: ',
  panelTitle: 'Retro diary',
  titlePlaceholder: 'Retrospective title',
  bodyPlaceholder: '## 概述\n…\n\n## 关键进展\n…\n\n## 结论 / 决定\n…\n\n## 待办 / 未决\n…',
  editorEmptyGenerating: 'Generating the retrospective. You can edit it here once it is ready.',
  statusDraft: 'Draft · not saved yet',
  statusDirty: 'Unsaved changes',
  statusSaved: 'Saved',
  statusGenerating: 'Generating…',
  savedPath: 'Saved to {path}',
  save: 'Save',
  saving: 'Saving…',
  close: 'Close',
  cancel: 'Cancel',
  cancelGenerate: 'Cancel generation',
  rebuild: 'Regenerate',
  rebuildRunning: 'Generating…',
  retryGenerate: 'Retry generation',
  autosaveSaving: 'Autosaving draft…',
  autosaveSaved: 'Draft autosaved',
  autosaveError: 'Draft autosave failed',
  errorBannerPrefix: 'Action failed: ',
  pollErrorPrefix: 'State refresh failed: ',
  confirmSaveTitle: 'Save retrospective?',
  confirmSaveBody: 'Saving writes the entry under $DSH_HOME/diaries and keeps it permanently.',
  confirmSaveOk: 'Save',
  confirmCancelTitleUnsaved: 'Discard this diary?',
  confirmCancelBodyUnsaved: 'This generated retrospective will not be recorded and the draft will be discarded.',
  confirmCancelTitleSaved: 'Discard unsaved changes?',
  confirmCancelBodySaved: 'Discard unsaved changes and close? The saved entry will not be deleted.',
  confirmCancelOkUnsaved: 'Discard draft',
  confirmCancelOkSaved: 'Discard and close',
  continueEditing: 'Keep editing',
  confirmRebuildTitle: 'Regenerate retrospective?',
  confirmRebuildBody: 'The retrospective will be regenerated from all visible conversation messages. Unsaved changes will be replaced; the saved entry stays unchanged until you save again.',
  confirmRebuildOk: 'Regenerate',
  modalDismiss: 'Cancel',
  sectionPercent: '{percent}%',
}

const PAGE_STYLES = `
.dsh-diary-page {
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
  padding: 32px clamp(20px, 4vw, 48px) 48px;
  color: inherit;
  font-size: 14px;
  line-height: 1.6;
}
.dsh-diary-shell { max-width: 880px; margin: 0 auto; }
.dsh-diary-header { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.dsh-diary-title { margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.01em; }
.dsh-diary-badge {
  display: inline-flex; align-items: center; height: 22px; padding: 0 9px;
  border-radius: 999px; font-size: 12px;
  background: color-mix(in srgb, currentColor 9%, transparent);
  opacity: 0.85;
}
.dsh-diary-intro { margin: 0 0 24px; opacity: 0.72; max-width: 62ch; }
.dsh-diary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 18px; }
.dsh-diary-card {
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  border-radius: 12px; padding: 16px 18px;
  background: color-mix(in srgb, currentColor 2.5%, transparent);
}
.dsh-diary-card h2 { margin: 0 0 4px; font-size: 14px; font-weight: 600; }
.dsh-diary-card p { margin: 0 0 14px; opacity: 0.68; font-size: 13px; }
.dsh-diary-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.dsh-diary-btn {
  appearance: none; height: 32px; padding: 0 12px; border-radius: 8px;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
  background: transparent; color: inherit; font: inherit; font-size: 13px; cursor: pointer;
}
.dsh-diary-btn:hover:not(:disabled) { background: color-mix(in srgb, currentColor 7%, transparent); }
.dsh-diary-btn:disabled { opacity: 0.5; cursor: default; }
.dsh-diary-btn-primary {
  border-color: transparent; color: #fff;
  background: color-mix(in srgb, #4d6bfe 88%, #000 12%);
}
.dsh-diary-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, #4d6bfe 78%, #000 22%); }
.dsh-diary-output {
  margin: 16px 0 0; padding: 14px 16px; border-radius: 10px; max-height: 320px; overflow: auto;
  border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  background: color-mix(in srgb, currentColor 3%, transparent);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
}
.dsh-diary-hint { opacity: 0.55; font-size: 12px; }
`

const PANEL_STYLES = `
.dsh-diary-overlay {
  box-sizing: border-box;
  position: fixed;
  top: 64px;
  right: 16px;
  bottom: 96px;
  width: min(430px, calc(100vw - 32px));
  z-index: 60;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #1f2328);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.22);
  font-size: 13px;
  line-height: 1.55;
}
.dsh-diary-overlay * { box-sizing: border-box; }
.dsh-diary-overlay-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 16px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18));
}
.dsh-diary-overlay-heading { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dsh-diary-overlay-title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.dsh-diary-overlay-status {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.82));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
}
.dsh-diary-overlay-head-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.dsh-diary-ghost-btn {
  appearance: none; height: 28px; padding: 0 9px; border-radius: 7px;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.85));
  font: inherit; font-size: 12px; cursor: pointer;
}
.dsh-diary-ghost-btn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, #1f2328);
  background: color-mix(in srgb, currentColor 8%, transparent);
}
.dsh-diary-ghost-btn:disabled { opacity: 0.45; cursor: default; }
.dsh-diary-progress { padding: 9px 16px 0; display: flex; flex-direction: column; gap: 5px; }
.dsh-diary-progress-track {
  height: 4px; border-radius: 999px; overflow: hidden;
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f2328) 10%, transparent);
}
.dsh-diary-progress-bar {
  height: 100%; border-radius: 999px;
  background: var(--dsw-alias-brand-primary, #4d6bfe);
  transition: width 220ms ease;
}
.dsh-diary-progress-bar[data-indeterminate] {
  width: 35% !important;
  animation: dsh-diary-indeterminate 1.2s ease-in-out infinite;
}
@keyframes dsh-diary-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(320%); }
}
.dsh-diary-progress-label {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.82));
}
.dsh-diary-banner {
  margin: 10px 16px 0;
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  display: flex;
  gap: 8px;
  align-items: flex-start;
  justify-content: space-between;
  word-break: break-word;
}
.dsh-diary-banner-error {
  color: var(--dsw-alias-state-error-primary, #c0392b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c0392b) 9%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #c0392b) 22%, transparent);
}
.dsh-diary-banner-info {
  color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.85));
  background: color-mix(in srgb, currentColor 5%, transparent);
}
.dsh-diary-banner-btn {
  flex-shrink: 0; appearance: none; height: 24px; padding: 0 8px; border-radius: 6px;
  border: 1px solid currentColor; background: transparent; color: inherit;
  font: inherit; font-size: 12px; cursor: pointer;
}
.dsh-diary-banner-btn:disabled { opacity: 0.5; cursor: default; }
.dsh-diary-editor { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 10px 16px 12px; gap: 8px; }
.dsh-diary-title-input {
  width: 100%; flex-shrink: 0;
  border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: inherit;
  padding: 6px 8px; font: inherit; font-size: 17px; font-weight: 600; letter-spacing: -0.01em;
  outline: none;
}
.dsh-diary-title-input:hover:not(:disabled) { background: color-mix(in srgb, currentColor 4%, transparent); }
.dsh-diary-title-input:focus { border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35)); background: color-mix(in srgb, currentColor 3%, transparent); }
.dsh-diary-title-input::placeholder { color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.6)); font-weight: 500; }
.dsh-diary-body-input {
  flex: 1; min-height: 140px; width: 100%; resize: none;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.2)); border-radius: 10px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #1f2328) 2.5%, transparent);
  color: inherit; padding: 11px 12px;
  font: inherit; font-size: 13px; line-height: 1.65;
  outline: none;
}
.dsh-diary-body-input:focus { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 55%, transparent); }
.dsh-diary-body-input:disabled, .dsh-diary-title-input:disabled { opacity: 0.62; cursor: default; }
.dsh-diary-body-input::placeholder { color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.55)); }
.dsh-diary-overlay-foot {
  flex-shrink: 0;
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 16px 14px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18));
}
.dsh-diary-meta {
  min-height: 16px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.8));
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dsh-diary-foot-actions { display: flex; justify-content: flex-end; gap: 8px; }
.dsh-diary-btn-panel {
  appearance: none; height: 32px; padding: 0 14px; border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: transparent; color: inherit; font: inherit; font-size: 13px; cursor: pointer;
}
.dsh-diary-btn-panel:hover:not(:disabled) { background: color-mix(in srgb, currentColor 7%, transparent); }
.dsh-diary-btn-panel:disabled { opacity: 0.48; cursor: default; }
.dsh-diary-btn-panel-primary {
  border-color: transparent; color: #fff;
  background: var(--dsw-alias-brand-primary, #4d6bfe);
}
.dsh-diary-btn-panel-primary:hover:not(:disabled) { filter: brightness(0.94); background: var(--dsw-alias-brand-primary, #4d6bfe); }
.dsh-diary-btn-panel-danger { color: var(--dsw-alias-state-error-primary, #c0392b); }
.dsh-diary-modal-backdrop {
  position: fixed; inset: 0; z-index: 90;
  display: flex; align-items: center; justify-content: center;
  padding: 24px; background: rgba(0, 0, 0, 0.38);
  animation: dsh-diary-fade 120ms ease-out;
}
@keyframes dsh-diary-fade { from { opacity: 0; } to { opacity: 1; } }
.dsh-diary-modal {
  width: min(390px, 100%);
  border-radius: 14px; padding: 20px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #1f2328);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.3);
  font-size: 13px; line-height: 1.6;
}
.dsh-diary-modal h3 { margin: 0 0 8px; font-size: 15px; font-weight: 600; }
.dsh-diary-modal p { margin: 0 0 18px; color: var(--dsw-alias-label-secondary, rgba(80, 80, 80, 0.88)); }
.dsh-diary-modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 900px) {
  .dsh-diary-overlay {
    top: auto; left: 12px; right: 12px; bottom: 12px;
    width: auto; max-height: min(72vh, 640px);
  }
}
`

async function requestJson(url, options = {}) {
  const { method = 'GET', body, signal } = options
  const init = {
    method,
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    signal,
  }
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetch(url, init)
  const text = await response.text()
  let payload
  try {
    payload = text.length > 0 ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  if (!response.ok) {
    const error = new Error(payload && typeof payload === 'object' && typeof payload.error === 'string'
      ? payload.error
      : `HTTP ${response.status}`)
    error.status = response.status
    error.code = payload && typeof payload === 'object' ? payload.code : undefined
    throw error
  }
  return payload
}

function sessionUrl(sessionId, action) {
  return `${API.sessions}/${encodeURIComponent(sessionId)}/${action}`
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function contentSignature(content) {
  if (!content) return ''
  return [
    content.id ?? '',
    content.title ?? '',
    content.titleLocked ? '1' : '0',
    content.updatedAt ?? '',
    content.body ?? '',
  ].join('\u0001')
}

function DiaryIcon({ size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 3.5h9a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2Z" />
      <path d="M8 8h6M8 12h6M8 16h4" />
    </svg>
  )
}

/** Sidebar global panel row icon (id must match the `main` panel key). */
function SidebarIcon({ size = 16 }) {
  return <DiaryIcon size={size} />
}

function formatError(t, error) {
  return `${t('errorPrefix')}${messageOf(error)}`
}

/** Phase-2 placeholder page: sidebar entry target. */
function DiaryPanel({ t, selectPanel, checkHealth, writeSmoke }) {
  const [busy, setBusy] = useState(false)
  const [output, setOutput] = useState('')

  const run = async (label, action) => {
    setBusy(true)
    setOutput(`${label} …`)
    try {
      const result = await action()
      setOutput(`${label}\n\n${JSON.stringify(result, null, 2)}`)
    } catch (error) {
      setOutput(formatError(t, error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dsh-diary-page" data-dsh-diary-panel="phase-1">
      <style>{PAGE_STYLES}</style>
      <div className="dsh-diary-shell">
        <header className="dsh-diary-header">
          <h1 className="dsh-diary-title">{t('pageTitle')}</h1>
          <span className="dsh-diary-badge">{t('phaseBadge')}</span>
        </header>
        <p className="dsh-diary-intro">{t('pageIntro')}</p>

        <div className="dsh-diary-grid">
          <section className="dsh-diary-card">
            <h2>{t('healthTitle')}</h2>
            <p>{t('healthDesc')}</p>
            <div className="dsh-diary-actions">
              <button
                type="button"
                className="dsh-diary-btn"
                disabled={busy}
                onClick={() => run(t('healthBtn'), checkHealth)}
              >
                {t('healthBtn')}
              </button>
            </div>
          </section>

          <section className="dsh-diary-card">
            <h2>{t('smokeTitle')}</h2>
            <p>{t('smokeDesc')}</p>
            <div className="dsh-diary-actions">
              <button
                type="button"
                className="dsh-diary-btn dsh-diary-btn-primary"
                disabled={busy}
                onClick={() => run(t('smokeBtn'), writeSmoke)}
              >
                {t('smokeBtn')}
              </button>
            </div>
          </section>
        </div>

        <div className="dsh-diary-actions">
          <button type="button" className="dsh-diary-btn" onClick={() => selectPanel(null)}>
            {t('backBtn')}
          </button>
          {busy && <span className="dsh-diary-hint">{t('loading')}</span>}
        </div>

        {output.length > 0 && (
          <pre className="dsh-diary-output" aria-live="polite">{output}</pre>
        )}
      </div>
    </div>
  )
}

function ConfirmModal({ t, modal, busy, onConfirm, onDismiss }) {
  const isSave = modal.type === 'save'
  const isCancel = modal.type === 'cancel'
  const isRebuild = modal.type === 'rebuild'
  let title = ''
  let bodyText = ''
  let confirmLabel = ''
  let danger = false
  if (isSave) {
    title = t('confirmSaveTitle')
    bodyText = t('confirmSaveBody')
    confirmLabel = t('confirmSaveOk')
  } else if (isCancel) {
    const hasSaved = modal.saved === true
    title = hasSaved ? t('confirmCancelTitleSaved') : t('confirmCancelTitleUnsaved')
    bodyText = hasSaved ? t('confirmCancelBodySaved') : t('confirmCancelBodyUnsaved')
    confirmLabel = hasSaved ? t('confirmCancelOkSaved') : t('confirmCancelOkUnsaved')
    danger = true
  } else if (isRebuild) {
    title = t('confirmRebuildTitle')
    bodyText = t('confirmRebuildBody')
    confirmLabel = t('confirmRebuildOk')
  }
  return (
    <div
      className="dsh-diary-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onDismiss()
      }}
    >
      <div
        className="dsh-diary-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-dsh-diary-modal={modal.type}
      >
        <h3>{title}</h3>
        <p>{bodyText}</p>
        <div className="dsh-diary-modal-actions">
          <button type="button" className="dsh-diary-btn-panel" disabled={busy} onClick={onDismiss}>
            {t('modalDismiss')}
          </button>
          <button
            type="button"
            className={`dsh-diary-btn-panel ${danger ? 'dsh-diary-btn-panel-danger' : 'dsh-diary-btn-panel-primary'}`}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * Floating diary editor next to chat. Owns its state copy and polling while open.
 * @param {{ sessionId: string, initialState: any, t: (key: string) => string, onClosed: (state: any) => void }} props
 */
function DiaryOverlay({ sessionId, initialState, t, onClosed }) {
  const [state, setState] = useState(initialState)
  const stateRef = useRef(initialState)
  const initialContent = initialState?.content
  const [title, setTitle] = useState(initialContent?.title ?? '')
  const [body, setBody] = useState(initialContent?.body ?? '')
  const [titleLocked, setTitleLocked] = useState(Boolean(initialContent?.titleLocked))
  const fieldsRef = useRef({
    title: initialContent?.title ?? '',
    body: initialContent?.body ?? '',
    titleLocked: Boolean(initialContent?.titleLocked),
  })
  const [localDirty, setLocalDirty] = useState(false)
  const localDirtyRef = useRef(false)
  const lastAdoptedSigRef = useRef('')
  const editSeqRef = useRef(0)
  const mutationSeqRef = useRef(0)
  const autosaveTimerRef = useRef(null)
  const closedRef = useRef(false)
  const [autosaveState, setAutosaveState] = useState('idle')
  const [actionError, setActionError] = useState('')
  const [pollError, setPollError] = useState('')
  const [busy, setBusy] = useState(false)
  const [modal, setModal] = useState(null)

  const applyIncomingState = (next) => {
    stateRef.current = next
    setState(next)
  }

  const setFields = (patch) => {
    const next = { ...fieldsRef.current, ...patch }
    fieldsRef.current = next
    if ('title' in patch) setTitle(next.title)
    if ('body' in patch) setBody(next.body)
    if ('titleLocked' in patch) setTitleLocked(next.titleLocked)
  }

  // Adopt server content when the user has no local unsaved typing.
  useEffect(() => {
    if (state.generating) return
    if (localDirtyRef.current) return
    const sig = contentSignature(state.content)
    if (sig === lastAdoptedSigRef.current) return
    lastAdoptedSigRef.current = sig
    const next = {
      title: state.content?.title ?? '',
      body: state.content?.body ?? '',
      titleLocked: Boolean(state.content?.titleLocked),
    }
    fieldsRef.current = next
    setTitle(next.title)
    setBody(next.body)
    setTitleLocked(next.titleLocked)
    localDirtyRef.current = Boolean(state.dirty)
    setLocalDirty(Boolean(state.dirty))
  }, [state])

  // A `/diary rebuild` command sets pendingRebuild; ask for confirmation in the panel.
  useEffect(() => {
    if (state.pendingRebuild && !state.generating && !busy && modal === null && !closedRef.current) {
      setModal({ type: 'rebuild', source: 'command' })
    }
  }, [state.pendingRebuild, state.generating, busy, modal])

  // Poll state while open. Responses that started before a local mutation are ignored.
  useEffect(() => {
    let disposed = false
    let timer = null
    const tick = async () => {
      if (disposed || closedRef.current) return
      const started = mutationSeqRef.current
      let next = null
      try {
        next = await requestJson(sessionUrl(sessionId, 'state'))
      } catch (error) {
        if (!disposed && !closedRef.current) setPollError(messageOf(error))
      }
      if (disposed || closedRef.current) return
      if (next !== null) {
        if (started === mutationSeqRef.current) {
          setPollError('')
          if (next.open === false) {
            closedRef.current = true
            onClosed(next)
            return
          }
          applyIncomingState(next)
        }
      }
      if (!disposed && !closedRef.current) {
        timer = window.setTimeout(tick, stateRef.current?.generating ? 450 : 900)
      }
    }
    tick()
    return () => {
      disposed = true
      if (timer !== null) window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // Cleanup timers when the overlay unmounts.
  useEffect(() => () => {
    closedRef.current = true
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (modal === null) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        handleModalDismiss()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  async function runAutosave() {
    if (closedRef.current) return
    const seq = editSeqRef.current
    const fields = fieldsRef.current
    mutationSeqRef.current += 1
    setAutosaveState('saving')
    try {
      const next = await requestJson(sessionUrl(sessionId, 'draft'), {
        method: 'POST',
        body: { title: fields.title, body: fields.body, titleLocked: fields.titleLocked },
      })
      if (closedRef.current) return
      if (seq !== editSeqRef.current) return
      applyIncomingState(next)
      if (!next.dirty) {
        // User reverted exactly to the saved entry: drop the local dirty flag
        // and let the adoption effect refresh fields from the saved content.
        localDirtyRef.current = false
        setLocalDirty(false)
        lastAdoptedSigRef.current = ''
      }
      setAutosaveState('saved')
    } catch (error) {
      if (closedRef.current || seq !== editSeqRef.current) return
      setAutosaveState('error')
      setActionError(`${t('autosaveError')}：${messageOf(error)}`)
    }
  }

  function scheduleAutosave() {
    if (autosaveTimerRef.current !== null) window.clearTimeout(autosaveTimerRef.current)
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null
      void runAutosave()
    }, 650)
  }

  function markEdited() {
    editSeqRef.current += 1
    localDirtyRef.current = true
    setLocalDirty(true)
    setActionError('')
    setAutosaveState('idle')
    scheduleAutosave()
  }

  function handleTitleChange(event) {
    const value = event.target.value
    const prev = fieldsRef.current
    const titleLockedNext = prev.titleLocked || value !== prev.title
    setFields({ title: value, titleLocked: titleLockedNext })
    markEdited()
  }

  function handleBodyChange(event) {
    setFields({ body: event.target.value })
    markEdited()
  }

  function clearAutosaveTimer() {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = null
    }
  }

  async function performSave() {
    if (busy) return
    clearAutosaveTimer()
    mutationSeqRef.current += 1
    setBusy(true)
    setActionError('')
    setModal(null)
    try {
      const fields = fieldsRef.current
      const next = await requestJson(sessionUrl(sessionId, 'save'), {
        method: 'POST',
        body: { title: fields.title, body: fields.body, titleLocked: fields.titleLocked },
      })
      if (closedRef.current) return
      applyIncomingState(next)
      const content = next.content
      const adopted = {
        title: content?.title ?? fields.title,
        body: content?.body ?? fields.body,
        titleLocked: Boolean(content?.titleLocked ?? fields.titleLocked),
      }
      fieldsRef.current = adopted
      setTitle(adopted.title)
      setBody(adopted.body)
      setTitleLocked(adopted.titleLocked)
      localDirtyRef.current = false
      setLocalDirty(false)
      lastAdoptedSigRef.current = contentSignature(content)
      setAutosaveState('idle')
    } catch (error) {
      if (!closedRef.current) setActionError(`${t('errorBannerPrefix')}${messageOf(error)}`)
    } finally {
      if (!closedRef.current) setBusy(false)
    }
  }

  async function performCancel() {
    if (busy) return
    clearAutosaveTimer()
    mutationSeqRef.current += 1
    setBusy(true)
    setActionError('')
    setModal(null)
    try {
      const next = await requestJson(sessionUrl(sessionId, 'cancel'), { method: 'POST' })
      if (closedRef.current) return
      closedRef.current = true
      onClosed(next)
    } catch (error) {
      if (!closedRef.current) {
        setActionError(`${t('errorBannerPrefix')}${messageOf(error)}`)
        setBusy(false)
      }
    }
  }

  async function performRebuild() {
    if (busy) return
    clearAutosaveTimer()
    mutationSeqRef.current += 1
    setBusy(true)
    setActionError('')
    setModal(null)
    try {
      const next = await requestJson(sessionUrl(sessionId, 'rebuild'), { method: 'POST' })
      if (closedRef.current) return
      applyIncomingState(next)
      const content = next.content
      const adopted = {
        title: content?.title ?? '',
        body: content?.body ?? '',
        titleLocked: Boolean(content?.titleLocked),
      }
      fieldsRef.current = adopted
      setTitle(adopted.title)
      setBody(adopted.body)
      setTitleLocked(adopted.titleLocked)
      lastAdoptedSigRef.current = contentSignature(content)
      localDirtyRef.current = false
      setLocalDirty(false)
      editSeqRef.current += 1
      setAutosaveState('idle')
    } catch (error) {
      if (!closedRef.current) {
        setActionError(`${t('errorBannerPrefix')}${messageOf(error)}`)
        if (localDirtyRef.current) scheduleAutosave()
      }
    } finally {
      if (!closedRef.current) setBusy(false)
    }
  }

  function handleModalDismiss() {
    if (busy) return
    const current = modal
    setModal(null)
    if (current?.type === 'rebuild' && current.source === 'command') {
      mutationSeqRef.current += 1
      const snapshot = stateRef.current
      if (snapshot) applyIncomingState({ ...snapshot, pendingRebuild: false })
      void requestJson(sessionUrl(sessionId, 'rebuild-dismiss'), { method: 'POST' })
        .then((next) => {
          if (!closedRef.current) applyIncomingState(next)
        })
        .catch(() => {})
    }
  }

  function handleModalConfirm() {
    if (busy || modal === null) return
    if (modal.type === 'save') void performSave()
    else if (modal.type === 'cancel') void performCancel()
    else if (modal.type === 'rebuild') void performRebuild()
  }

  function handleSaveClick() {
    if (busy || generating) return
    if (dirty) setModal({ type: 'save' })
    else void performSave()
  }

  function handleCancelClick() {
    if (busy) return
    if (dirty) setModal({ type: 'cancel', saved: Boolean(state.file) })
    else void performCancel()
  }

  function handleRebuildClick() {
    if (busy || generating || !hasContent) return
    setModal({ type: 'rebuild', source: 'local' })
  }

  const generating = Boolean(state.generating)
  const dirty = localDirty || Boolean(state.dirty)
  const hasContent = Boolean(title.length > 0 || body.length > 0)
  const progress = state.progress
  const percent = progress && progress.total > 0
    ? Math.min(100, Math.max(0, Math.round((progress.current / progress.total) * 100)))
    : null
  const statusText = generating
    ? (progress?.message || t('statusGenerating'))
    : dirty
      ? (state.file ? t('statusDirty') : t('statusDraft'))
      : state.file
        ? t('statusSaved')
        : t('statusDraft')
  const cancelLabel = generating && !dirty ? t('cancelGenerate') : (state.file && !dirty ? t('close') : t('cancel'))
  const footerHint = generating
    ? ''
    : dirty
      ? (state.file ? `${t('statusDirty')} · ${state.file}` : t('statusDraft'))
      : state.file
        ? t('savedPath').replace('{path}', state.file)
        : t('statusDraft')
  const autosaveHint = autosaveState === 'saving'
    ? t('autosaveSaving')
    : autosaveState === 'saved'
      ? t('autosaveSaved')
      : ''
  const showEmptyGenerating = generating && !hasContent
  const serverError = state.error
  const inputsDisabled = generating || busy

  return (
    <div className="dsh-diary-overlay" data-dsh-diary-overlay="phase-1" role="region" aria-label={t('panelTitle')}>
      <style>{PANEL_STYLES}</style>
      <div className="dsh-diary-overlay-head">
        <div className="dsh-diary-overlay-heading">
          <span className="dsh-diary-overlay-title">{t('panelTitle')}</span>
          <span className="dsh-diary-overlay-status" title={statusText}>{statusText}</span>
        </div>
        <div className="dsh-diary-overlay-head-actions">
          <button
            type="button"
            className="dsh-diary-ghost-btn"
            disabled={busy || generating || !hasContent}
            onClick={handleRebuildClick}
            title={t('rebuild')}
          >
            {generating ? t('rebuildRunning') : t('rebuild')}
          </button>
        </div>
      </div>

      {generating && (
        <div className="dsh-diary-progress" role="status" aria-live="polite">
          <div className="dsh-diary-progress-track">
            <div
              className="dsh-diary-progress-bar"
              data-indeterminate={percent === null ? '' : undefined}
              style={percent === null ? undefined : { width: `${percent}%` }}
            />
          </div>
          <span className="dsh-diary-progress-label">{progress?.message || t('statusGenerating')}</span>
        </div>
      )}

      {serverError && (
        <div className="dsh-diary-banner dsh-diary-banner-error" role="alert">
          <span>{serverError}</span>
          <button
            type="button"
            className="dsh-diary-banner-btn"
            disabled={busy || generating}
            onClick={() => { if (!busy && !generating) void performRebuild() }}
          >
            {t('retryGenerate')}
          </button>
        </div>
      )}

      {actionError && (
        <div className="dsh-diary-banner dsh-diary-banner-error" role="alert">
          <span>{actionError}</span>
        </div>
      )}

      {pollError && (
        <div className="dsh-diary-banner dsh-diary-banner-info" role="status">
          <span>{`${t('pollErrorPrefix')}${pollError}`}</span>
        </div>
      )}

      <div className="dsh-diary-editor">
        <input
          className="dsh-diary-title-input"
          type="text"
          value={title}
          onChange={handleTitleChange}
          placeholder={showEmptyGenerating ? t('statusGenerating') : t('titlePlaceholder')}
          aria-label={t('titlePlaceholder')}
          disabled={inputsDisabled}
          spellCheck={false}
          autoComplete="off"
        />
        <textarea
          className="dsh-diary-body-input"
          value={body}
          onChange={handleBodyChange}
          placeholder={showEmptyGenerating ? t('editorEmptyGenerating') : t('bodyPlaceholder')}
          aria-label={t('bodyPlaceholder')}
          disabled={inputsDisabled}
          spellCheck={false}
        />
      </div>

      <div className="dsh-diary-overlay-foot">
        <div className="dsh-diary-meta" title={footerHint || autosaveHint}>
          {footerHint}{footerHint && autosaveHint ? ' · ' : ''}{autosaveHint}
        </div>
        <div className="dsh-diary-foot-actions">
          <button
            type="button"
            className="dsh-diary-btn-panel"
            disabled={busy}
            onClick={handleCancelClick}
            data-dsh-diary-action="cancel"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className="dsh-diary-btn-panel dsh-diary-btn-panel-primary"
            disabled={busy || generating}
            onClick={handleSaveClick}
            data-dsh-diary-action="save"
          >
            {busy ? t('saving') : t('save')}
          </button>
        </div>
      </div>

      {modal !== null && (
        <ConfirmModal
          t={t}
          modal={modal}
          busy={busy}
          onConfirm={handleModalConfirm}
          onDismiss={handleModalDismiss}
        />
      )}
    </div>
  )
}

/**
 * Session-scoped dock occupant. Polls only while the diary overlay is closed;
 * once open, the overlay owns polling and reports closure back through `onClosed`.
 */
function DiaryDock({ sessionId, t }) {
  const [state, setState] = useState(null)
  const activeState = state && state.sessionId === sessionId ? state : null
  const open = Boolean(activeState?.open)

  useEffect(() => {
    setState(null)
    return undefined
  }, [sessionId])

  useEffect(() => {
    if (!sessionId || open) return undefined
    let disposed = false
    let inFlight = false
    let timer = null
    const poll = async () => {
      if (disposed || inFlight) return
      inFlight = true
      try {
        const next = await requestJson(sessionUrl(sessionId, 'state'))
        if (!disposed) {
          setState(next)
          if (next.open === true) return // effect cleanup stops the loop
        }
      } catch {
        // Keep previous state; next tick retries.
      } finally {
        inFlight = false
        if (!disposed) timer = window.setTimeout(poll, 800)
      }
    }
    poll()
    return () => {
      disposed = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [sessionId, open])

  if (!sessionId || !activeState || !activeState.open) return null
  return createPortal(
    <DiaryOverlay
      key={sessionId}
      sessionId={sessionId}
      initialState={activeState}
      t={t}
      onClosed={(next) => setState(next)}
    />,
    document.body,
  )
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-diary-plugin: dictionaries')
  const t = ctx.locale.bind(NS)

  ctx.slots.inject('main', () => ctx.slots.register(
    {
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: () => ({
        selectPanel: (panelId) => ctx.layout.selectPanel(panelId),
        checkHealth: () => requestJson(API.health),
        writeSmoke: () => requestJson(API.smoke, { method: 'POST' }),
      }),
    },
    DiaryPanel,
  ))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    {
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 30,
      label: () => t('sidebarLabel'),
      locale: NS,
    },
    SidebarIcon,
  ))

  // The actual diary editor mounts from inside Chat via the ambient composer
  // dock and portals next to the chat. The slot owns the session scope, so
  // session switches and unmounts release the polling and panel automatically.
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
    {
      name: 'conversation.composer.dock',
      id: 'retro-diary-dock',
      order: 40,
      locale: NS,
    },
    DiaryDock,
  ))
}
