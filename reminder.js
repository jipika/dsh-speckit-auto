import { randomUUID } from 'node:crypto'
import { unwrapToolCall } from './activation.js'

const MCP_SKILL_RE = /^mcp_dsh-tools(?:-\d+)?_skill$/
const WRITE_TOOLS = new Set([
  'write', 'edit', 'write_file', 'edit_file',
  'replace_file_content', 'multi_replace_file_content',
])
const TASKS_FILE_RE = /(?:^|[\\/])specs[\\/]\d{3,}-[a-z0-9]+(?:-[a-z0-9]+)*[\\/]tasks\.md$/
const SPECKIT_DIR_RE = /(?:^|[\\/])(?:\.speckit|specs)(?:[\\/]|$)/
const MAX_PENDING_CALLS = 64
const MAX_LISTED_TASKS = 8

const STAGE_LABEL = {
  invalid: '待修复',
  'not-started': '未开始',
  specified: '规格就绪',
  planned: '计划就绪',
  tasked: '待实现',
  'in-progress': '实现中',
  complete: '已完成',
}

function isSkillToolName(name) {
  return name === 'skill' || (typeof name === 'string' && MCP_SKILL_RE.test(name))
}

function targetPathOf(input) {
  if (!input || typeof input !== 'object') return null
  for (const key of ['path', 'Path', 'file_path', 'filePath', 'TargetFile', 'target_file']) {
    if (typeof input[key] === 'string' && input[key].length > 0) return input[key]
  }
  return null
}

/**
 * Classify a tool/call event for turn-level implementation tracking.
 * Returns `'implement-skill' | 'tasks-write' | 'spec-write' | 'code-write' | null`.
 */
export function classifyToolCall(data) {
  const unwrapped = unwrapToolCall(data)
  if (!unwrapped) return null
  if (isSkillToolName(unwrapped.tool)) {
    return unwrapped.input?.name === 'speckit-implement' ? 'implement-skill' : null
  }
  if (WRITE_TOOLS.has(unwrapped.tool)) {
    const target = targetPathOf(unwrapped.input)
    if (!target) return null
    if (TASKS_FILE_RE.test(target)) return 'tasks-write'
    if (SPECKIT_DIR_RE.test(target)) return 'spec-write'
    return 'code-write'
  }
  return null
}

export function createTurnActivity(turn = null) {
  return {
    turn,
    implementedCode: false,
    ranImplementSkill: false,
    touchedTasks: false,
    pending: new Map(),
  }
}

export function recordTurnEvent(activity, event) {
  if (!event || typeof event !== 'object') return activity
  const { type, data } = event
  if (type === 'turn/start') {
    return createTurnActivity(data?.turn ?? null)
  }
  if (type === 'workspace-root/change') {
    return createTurnActivity(activity?.turn ?? null)
  }
  const current = activity ?? createTurnActivity()
  if (type === 'user/message') {
    const source = data?.source
    if (source?.kind === 'skill-invocation' && source.form === 'instructions' && source.name === 'speckit-implement') {
      current.ranImplementSkill = true
    }
    return current
  }
  if (type === 'tool/call') {
    const kind = classifyToolCall(data)
    if (kind && typeof data?.callId === 'string') {
      if (current.pending.size >= MAX_PENDING_CALLS) {
        current.pending.delete(current.pending.keys().next().value)
      }
      current.pending.set(data.callId, kind)
    }
    return current
  }
  if (type === 'tool/result') {
    const callId = data?.message?.toolCallId
    if (typeof callId !== 'string' || !current.pending.has(callId)) return current
    const kind = current.pending.get(callId)
    current.pending.delete(callId)
    if (data.message.role === 'tool' && data.message.isError !== true) {
      if (kind === 'code-write') current.implementedCode = true
      else if (kind === 'implement-skill') current.ranImplementSkill = true
      else if (kind === 'tasks-write') current.touchedTasks = true
    }
    return current
  }
  if (type === 'turn/end') {
    current.pending.clear()
    return current
  }
  return current
}

function needsVerificationOnly(feature) {
  return Boolean(
    feature
    && feature.tasks
    && feature.tasks.total > 0
    && feature.tasks.remaining === 0
    && feature.stage !== 'complete',
  )
}

/**
 * Pick the highest-priority unfinished feature that needs model attention.
 */
export function selectAttentionFeature(data) {
  if (!data || data.status !== 'ready' || !Array.isArray(data.features) || data.features.length === 0) {
    return null
  }
  const list = data.features
  return list.find(needsVerificationOnly)
    ?? list.find(f => f.stage === 'in-progress')
    ?? list.find(f => f.stage === 'tasked')
    ?? list.find(f => f.stage === 'invalid')
    ?? list.find(f => f.stage === 'planned' || f.stage === 'specified')
    ?? null
}

function formatOpenTaskIds(feature) {
  const open = (feature.taskItems ?? []).filter(t => !t.checked).map(t => t.id)
  if (open.length === 0) return ''
  const shown = open.slice(0, MAX_LISTED_TASKS).join(', ')
  return open.length > MAX_LISTED_TASKS ? `${shown} 等共 ${feature.tasks?.remaining ?? open.length} 项` : shown
}

function formatInvalidArtifacts(feature) {
  const entries = Object.entries(feature.artifacts ?? {}).filter(([, state]) => state !== 'valid')
  return entries.length > 0 ? entries.map(([k, v]) => `${k}=${v}`).join(', ') : 'artifacts=invalid'
}

/**
 * Build a concise live systemPrompt.context reminder for an activated session.
 * Returns empty string when nothing needs attention.
 */
export function buildContextReminder(data) {
  const feature = selectAttentionFeature(data)
  if (!feature) return ''
  if (feature.stage === 'invalid') {
    return `Speckit 进度提醒（实时盘面）：specs/${feature.name}/ 存在格式无效的工件（${formatInvalidArtifacts(feature)}），进度无法正确计入，请按 speckit 规范修复格式后再结束。`
  }
  if (needsVerificationOnly(feature)) {
    return `Speckit 进度提醒（实时盘面）：specs/${feature.name}/tasks.md 全部 ${feature.tasks.total}/${feature.tasks.total} 项任务已勾选，但尚未写入完整通过的 \`## Verification\` JSON 块（要求 \`"scope": {"kind":"full","tasks":[]}\` 且 \`"overallResult":"pass"\`），因此状态仍停留在「实现中」而非「已完成」。验证全部通过后请补齐该验证块。`
  }
  if (feature.tasks && feature.tasks.remaining > 0) {
    const stageLabel = STAGE_LABEL[feature.stage] ?? feature.stage
    const open = formatOpenTaskIds(feature)
    const openSuffix = open ? `，未勾选：${open}` : ''
    return `Speckit 进度提醒（实时盘面）：specs/${feature.name}/tasks.md 当前为「${stageLabel}」（已完成 ${feature.tasks.completed}/${feature.tasks.total}${openSuffix}）。禁止做了规划/实现了代码却不更新状态：每完成并验证一项任务，立即将对应 \`- [ ]\` 改为 \`- [x]\`；全部完成并验证后，必须在 \`## Verification\` 下记录完整通过的 JSON 验证块（full + pass）。`
  }
  const stageLabel = STAGE_LABEL[feature.stage] ?? feature.stage
  return `Speckit 进度提醒（实时盘面）：当前规格 specs/${feature.name}/ 处于「${stageLabel}」，尚未生成 tasks.md；若本轮进入实现，请补齐 tasks.md 并在完成验证后逐项勾选与写入 Verification。`
}

/**
 * Decide whether the agent should be steered once at `agent/turn-stopping`
 * to finish updating `tasks.md` checkboxes and/or `## Verification`.
 * Returns `{ summary, text }` or `null` when stopping is appropriate.
 */
export function evaluateStopGuard({ data, turnActivity }) {
  const feature = selectAttentionFeature(data)
  if (!feature) return null
  const didImplement = Boolean(turnActivity?.implementedCode || turnActivity?.ranImplementSkill)
  const touchedTasks = Boolean(turnActivity?.touchedTasks)
  if (!didImplement && !touchedTasks) return null

  if (needsVerificationOnly(feature)) {
    return {
      summary: `Speckit 提醒：${feature.name} 缺完整 Verification`,
      text: `Speckit 完成检查拦截：specs/${feature.name}/tasks.md 的全部 ${feature.tasks.total}/${feature.tasks.total} 项任务已勾选，但 \`## Verification\` 缺少完整通过（\`"scope": {"kind":"full","tasks":[]}\` 且 \`"overallResult":"pass"\`）的验证记录，当前仍显示「实现中」。请补齐完整通过的 \`## Verification\` 块并复核；若尚有验证未通过或无法执行，请在回复中明确说明原因。`,
    }
  }
  if (feature.stage === 'invalid') {
    return {
      summary: `Speckit 提醒：${feature.name} 规格工件格式无效`,
      text: `Speckit 完成检查拦截：specs/${feature.name}/ 存在格式无效的工件（${formatInvalidArtifacts(feature)}），导致进度面板无法解析。请立即修复无效工件的格式后再结束本轮。`,
    }
  }
  if (didImplement && feature.tasks && feature.tasks.remaining > 0) {
    const open = formatOpenTaskIds(feature)
    const openDetail = open ? `（未勾选：${open}）` : ''
    return {
      summary: `Speckit 提醒：${feature.name} 仍有 ${feature.tasks.remaining} 项任务未勾选`,
      text: `Speckit 完成检查拦截：你本轮修改了实现代码，但 specs/${feature.name}/tasks.md 仍有 ${feature.tasks.remaining}/${feature.tasks.total} 项任务未勾选${openDetail}。凡已实现并验证通过的任务，请立刻将对应 \`- [ ]\` 改为 \`- [x]\`；若全部完成请写入完整通过的 \`## Verification\` JSON 块（\`scope.kind: "full"\`, \`overallResult: "pass"\`）；若确实因阻塞或需用户确认而未完成，请保留 \`- [ ]\` 并在回复中逐项说明未完成原因。`,
    }
  }
  if (didImplement && (feature.stage === 'specified' || feature.stage === 'planned')) {
    return {
      summary: `Speckit 提醒：${feature.name} 尚未生成 tasks.md`,
      text: `Speckit 完成检查拦截：你本轮已修改实现代码，但规格 specs/${feature.name}/ 仍停留在「${STAGE_LABEL[feature.stage] ?? feature.stage}」，缺少 tasks.md。请补齐 specs/${feature.name}/tasks.md，勾选已完成项并写入 \`## Verification\`，否则面板无法跟踪完成状态。`,
    }
  }
  return null
}

/**
 * Build an immutable DSH notice UserMessage for `agent.steer(...)`
 * without adding any runtime dependency on `@deepseek-ai/dsh-llm`.
 */
export function createNoticeMessage(text, summary) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: 'speckit-auto-reminder',
      form: 'notice',
      summary,
    }),
  })
}
