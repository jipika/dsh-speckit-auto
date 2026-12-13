import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const MAX_FEATURES = 80
const MAX_ARTIFACT_BYTES = 256 * 1024
const MAX_TASK_ROWS = 80
const CACHE_MS = 1500
const CACHE_LIMIT = 32

const status = (value) => ({ available: true, status: value, features: [] })

function taskIds(path) {
  const text = readFileSync(path, 'utf8')
  const start = /^## Task List\r?$/m.exec(text)
  if (!start) return []
  const section = text.slice(start.index + start[0].length).split(/^## /m, 1)[0]
  return Array.from(section.matchAll(/^- \[[ x]\] (T\d{3,}) /gm), m => m[1])
}

export function readState(wf, cwd) {
  const { paths } = wf.initPlan(cwd)
  if (Object.values(paths).some((p) => p.state === 'conflict')) return status('conflict')
  if (Object.values(paths).some((p) => p.state === 'missing')) return status('uninitialized')
  const all = wf.features(cwd).features
  const features = all.slice(-MAX_FEATURES).reverse().map(feature => {
    const row = { name: feature.name }
    try {
      for (const name of ['spec.md', 'plan.md', 'tasks.md']) {
        let info
        try { info = lstatSync(join(feature.path, name)) } catch (error) {
          if (error.code !== 'ENOENT') throw error
          continue
        }
        if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES) return { ...row, stage: 'invalid', error: true }
      }
      const view = wf.deriveStage(cwd, feature.path)
      // Verification, not a checked box count alone, determines completion.
      row.stage = view.stage
      row.artifacts = Object.fromEntries(Object.entries(view.artifacts).map(([key, value]) => [key, value.state]))
      row.tasks = view.artifacts.tasks.state === 'valid' ? view.tasks : null
      if (row.tasks?.total > 0) {
        const ids = taskIds(view.artifacts.tasks.path)
        if (ids.length !== row.tasks.total) throw new Error('task list changed during read')
        const tasks = wf.selectTasks(cwd, view.artifacts.tasks.path, ids.join(',')).selected
        if (tasks.length !== row.tasks.total || tasks.filter(t => t.checked).length !== row.tasks.completed) {
          throw new Error('task list changed during read')
        }
        row.taskItems = tasks.slice(0, MAX_TASK_ROWS)
          .map(t => ({ id: t.id, text: t.text.length > 280 ? `${t.text.slice(0, 279)}…` : t.text, checked: t.checked }))
      }
    } catch {
      return { name: feature.name, stage: 'invalid', error: true }
    }
    return row
  })
  return { ...status('ready'), features, limited: all.length > MAX_FEATURES }
}

export async function readSpecState({ contextOfSession, loadWorkflow, sessionId, now = Date.now, cache }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
    return { ok: false, error: '需要一个会话 ID' }
  }
  const context = contextOfSession(sessionId)
  if (typeof context?.cwd !== 'string' || !isAbsolute(context.cwd)) return { ok: false, error: '会话的工作目录尚不可用' }
  if (!context.triggered) return { ok: true, status: 'inactive', features: [] }
  const { cwd } = context
  const ready = cache.get(cwd)
  if (ready && ready.expires > now()) return { ok: true, ...ready.data }
  const wf = await loadWorkflow()
  const latest = contextOfSession(sessionId)
  if (latest?.cwd !== cwd || !latest.triggered) return { ok: false, error: '会话已切换，请重试' }
  if (!wf) return { ok: true, available: false, features: [] }
  const data = readState(wf, cwd)
  cache.delete(cwd)
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
  cache.set(cwd, { expires: now() + CACHE_MS, data })
  return { ok: true, ...data }
}
