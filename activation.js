export const ACTIVATION_KEY = 'dsh-speckit-activation'

// A hub/status/init request or an unrelated skill does not start a feature workflow.
const workflowSkills = new Set([
  'speckit-specify', 'speckit-clarify', 'speckit-plan',
  'speckit-tasks', 'speckit-analyze', 'speckit-implement',
])
const MCP_SKILL_RE = /^mcp_dsh-tools(?:-\d+)?_skill$/
const WRITE_TOOLS = new Set([
  'write', 'edit', 'write_file', 'edit_file',
  'replace_file_content', 'multi_replace_file_content',
])
const SPEC_ARTIFACT_RE = /(?:^|[\\/])specs[\\/]\d{3,}-[a-z0-9]+(?:-[a-z0-9]+)*[\\/](?:spec|plan|tasks)\.md$/
const MAX_PENDING = 32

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
 * Unwrap both native DSH tool calls and `dsh-agy-link` (`agy_tool`) bridged calls.
 * Returns `{ tool, input }` or `null` when arguments cannot be parsed.
 */
export function unwrapToolCall(data) {
  if (!data || typeof data.name !== 'string') return null
  let args
  try { args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments } catch { return null }
  if (!args || typeof args !== 'object') return null
  if (data.name === 'agy_tool') {
    const innerTool = typeof args.tool === 'string' ? args.tool : null
    const innerInput = args.input && typeof args.input === 'object' ? args.input : {}
    return innerTool ? { tool: innerTool, input: innerInput } : null
  }
  return { tool: data.name, input: args }
}

function isWorkflowActivationCall(data) {
  const unwrapped = unwrapToolCall(data)
  if (!unwrapped) return false
  if (isSkillToolName(unwrapped.tool)) {
    return workflowSkills.has(unwrapped.input?.name)
  }
  if (WRITE_TOOLS.has(unwrapped.tool)) {
    const target = targetPathOf(unwrapped.input)
    return typeof target === 'string' && SPEC_ARTIFACT_RE.test(target)
  }
  return false
}

export function initialActivation(header, inheritedEventCount = 0) {
  return { triggered: false, cwd: header.cwd ?? null, inheritedEventCount, pending: [] }
}

export function applyActivation(state, event) {
  if (event.type === 'workspace-root/change') {
    const cwd = event.data.cwd
    return cwd === state.cwd ? state : { ...state, cwd, triggered: false, pending: [] }
  }
  if (event.seq < state.inheritedEventCount || state.triggered) return state
  const { type, data } = event
  if (type === 'user/message') {
    const source = data.source
    if (source?.kind === 'skill-invocation' && source.form === 'instructions' && workflowSkills.has(source.name)) {
      return { ...state, triggered: true, pending: [] }
    }
  }
  if (type === 'tool/call') {
    if (!isWorkflowActivationCall(data)) return state
    return { ...state, pending: [...state.pending.slice(-(MAX_PENDING - 1)), data.callId] }
  }
  if (type === 'tool/result' && state.pending.includes(data.message.toolCallId)) {
    if (data.message.role === 'tool' && data.message.isError !== true) {
      return { ...state, triggered: true, pending: [] }
    }
    return { ...state, pending: state.pending.filter(id => id !== data.message.toolCallId) }
  }
  if ((type === 'step/end' || type === 'turn/end') && state.pending.length > 0) {
    return { ...state, pending: [] }
  }
  return state
}
