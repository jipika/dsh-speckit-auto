/**
 * dsh-speckit-auto — Client half.
 *
 * 两个 UI 面（设置行 + 标题栏浮层），全部官方扩展点，零官方文件改动：
 *
 * 1) 设置 → 通用：「Speckit 自动模式」Switch（settings.general.item order 34）。
 * 2) 会话标题栏 utilities：checklist 图标（order -3，时钟 -5 与 ⋯ 0 之间），
 *    点击弹 macOS 风 popover —— MenuSurface 官方毛玻璃材质（含 macOS 原生
 *    backing），由 JS 锚在触发钮下方，useDismissOnOutsidePointer 外点即关，
 *    Escape 关闭并还焦点。popover 里：自动模式 Switch（与设置行同一
 *    configForms namespace，两处同值）、独立滚动的 feature 列表、灰线 stepper、
 *    独立滚动的 tasks.md 只读清单。数据来自 host 的 /dsh-speckit-auto 认证 RPC 通道（connection.rpc），不再用裸 fetch。
 *
 * 苹果味纪律（apple-design skill）：
 *   - 材质用官方 MenuSurface（blur+亮边+柔影+macOS backing），不自绘玻璃；
 *   - 入场/退场走 MenuSurface 的 phase 机制（materialize），reduced-motion
 *     由官方 CSS 处理；
 *   - 排版：标题 15/20 semibold 微负字距，正文 13/18，小字 11/14 微正字距；
 *   - 彩色只有两处：Switch 绿、进行中角标绿；其余黑白灰 token。
 *
 * 数据纪律：UI 只读。勾选回写归 agent 流程；「查看规格文档」走官方
 * sidebarRight.openResource；「运行分析」只在草稿为空时预填 /speckit-analyze。
 */

window.__ModuleLoader__.load({
  id: 'dsh-speckit-auto',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { createPortal } = require('react-dom')
    // 裸 require：宿主模块图必有这些行（dsh-card-summon 同款注释）。
    const prim = require('@deepseek-ai/dsh-client-ui-primitives')
    const { Switch, MenuSurface, MENU_TRANSITION_MS, useDismissOnOutsidePointer, IconChecklistOutlineRegular } = prim

    const NS = 'dsh-speckit-auto'
    const STATE_URL = '/dsh-speckit-auto/state'
    const STATE_CHANNEL = '/dsh-speckit-auto'
    const STATE_METHOD = 'state'
    let rpc = null
    /** 每个可见会话只共享一个轮询，不因两个入口重复请求。 */
    const POLL_MS = 8000

    // ── 样式（全 token，无硬编码色值）─────────────────────────────────────
    const styles = {
      settingsRow: {
        position: 'relative', display: 'flex', alignItems: 'center', gap: '8px',
        padding: '16px 0', boxShadow: 'inset 0 -0.5px 0 0 var(--dsw-alias-border-l2)',
      },
      settingsCopy: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px', paddingRight: '48px' },
      settingsTitle: { fontSize: '14px', fontWeight: 400, lineHeight: '22px', color: 'var(--dsw-alias-label-primary)' },
      settingsDesc: { fontSize: '12px', fontWeight: 400, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      error: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-danger, #d33)' },

      // 标题栏触发钮：28px 圆靶，照 ScheduleCatalogAction.module.css 的 trigger。
      triggerRoot: { position: 'relative', marginLeft: '4px' },
      trigger: {
        display: 'inline-flex', flex: 'none', alignItems: 'center', justifyContent: 'center',
        width: '28px', height: '28px', padding: 0, border: 0, borderRadius: '28px',
        background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer',
      },
      triggerOpen: { color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-interactive-bg-hover)' },
      dot: {
        position: 'absolute', top: '3px', right: '3px', width: '6px', height: '6px',
        borderRadius: '6px', background: 'var(--dsw-static-green-500)', pointerEvents: 'none',
      },

      // popover：MenuSurface 管材质，这里只管几何与内容排版。
      // 位置由 JS 量出触发钮矩形后写成 left/top（见 placePop）。不使用 CSS anchor()：
      // 该 API 在部分 Electron 运行时不可用，边距会退化成 0，弹层就贴到左上角。
      pop: {
        position: 'fixed', top: 0, left: 0,
        width: '380px', maxWidth: 'calc(100vw - 32px)',
        zIndex: 100, boxSizing: 'border-box', margin: 0, borderRadius: '16px',
        boxShadow: 'inset 0 1px 0 var(--dsw-alias-border-l2), 0 12px 32px rgba(0,0,0,.14), 0 2px 6px rgba(0,0,0,.08)',
      },
      // Keep MenuSurface's material out of the scroller. The inner shell is a
      // bounded flex column so the header, stepper, and footer stay pinned while
      // the feature list and task list scroll independently inside.
      popScroll: {
        boxSizing: 'border-box', borderRadius: 'inherit', padding: '14px 16px 10px',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
        maxHeight: 'min(580px, calc(100dvh - 96px))',
      },
      popArrow: { position: 'absolute', top: '-4px', left: '12px', width: '8px', height: '8px', rotate: '45deg', background: 'var(--dsw-menu-surface-fill)', borderRadius: '1px 0 0 0', pointerEvents: 'none' },
      popHead: { flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' },
      popTitle: { fontSize: '15px', fontWeight: 600, lineHeight: '20px', letterSpacing: '-0.01em', color: 'var(--dsw-alias-label-primary)' },
      autoWrap: { display: 'inline-flex', alignItems: 'center', gap: '8px' },
      autoLabel: { fontSize: '12px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },

      featureList: {
        flex: 'none', maxHeight: 'min(156px, 28dvh)', overflowY: 'auto',
        overscrollBehaviorY: 'contain', paddingRight: '4px', marginRight: '-4px',
      },
      featureRow: {
        display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
        padding: '7px 8px', border: 0, borderRadius: 'var(--dsw-radius-md)',
        background: 'transparent', cursor: 'pointer', textAlign: 'left', font: 'inherit',
      },
      featureRowActive: { background: 'var(--dsw-alias-interactive-bg-hover)' },
      featureName: { flex: 1, minWidth: 0, fontSize: '13px', fontWeight: 500, lineHeight: '18px', color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      featureBadge: { flex: 'none', fontSize: '11px', lineHeight: '14px', letterSpacing: '0.01em', color: 'var(--dsw-alias-label-tertiary)' },

      bar: { flex: 'none', height: '4px', borderRadius: '4px', background: 'var(--dsw-alias-border-l2)', overflow: 'hidden', margin: '10px 2px 12px' },
      barFill: { height: '100%', borderRadius: '4px', background: 'var(--dsw-alias-label-secondary)' },

      steps: { flex: 'none', display: 'flex', alignItems: 'center', gap: '6px', margin: '0 2px 12px' },
      step: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', lineHeight: '14px', letterSpacing: '0.01em', whiteSpace: 'nowrap' },
      stepDone: { color: 'var(--dsw-alias-label-tertiary)' },
      stepNow: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      stepTodo: { color: 'var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary))', opacity: 0.6 },
      stepLine: { flex: 1, height: '0.5px', background: 'var(--dsw-alias-border-l2)', minWidth: '8px' },

      tasksCard: {
        flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden',
        borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-module-platform)',
        padding: '10px 12px', marginBottom: '10px',
      },
      tasksHead: { flex: 'none', fontSize: '11px', lineHeight: '14px', letterSpacing: '0.02em', color: 'var(--dsw-alias-label-tertiary)', marginBottom: '6px' },
      tasksList: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehaviorY: 'contain', paddingRight: '4px', marginRight: '-4px' },
      taskRow: { display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '3px 0' },
      taskText: { flex: 1, minWidth: 0, fontSize: '13px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' },
      taskDone: { color: 'var(--dsw-alias-label-tertiary)', textDecoration: 'line-through' },
      taskNow: { fontWeight: 500 },
      circle: { flex: 'none', width: '15px', height: '15px', marginTop: '1.5px', borderRadius: '15px', boxSizing: 'border-box' },

      popFoot: { flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '8px', boxShadow: 'inset 0 0.5px 0 0 var(--dsw-alias-border-l2)' },
      footBtn: { border: 0, background: 'transparent', padding: '4px 2px', font: 'inherit', fontSize: '12px', lineHeight: '16px', cursor: 'pointer', borderRadius: 'var(--dsw-radius-sm)' },
      footPrimary: { color: 'var(--dsw-alias-label-secondary)' },
      footSecondary: { color: 'var(--dsw-alias-label-tertiary)' },
      empty: { flex: 'none', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', padding: '6px 2px 10px' },
    }

    // Settled reads per visible session; unmount aborts pending work.
    const feeds = new Map()
    const LOADING = Object.freeze({ status: 'loading', data: null })

    function feedOf(sessionId, connection) {
      let feed = feeds.get(sessionId)
      if (feed) return feed
      let state = LOADING, timer, pending
      const listeners = new Set()
      async function refresh() {
        if (pending || listeners.size === 0 || document.visibilityState === 'hidden') return
        const controller = new AbortController()
        pending = controller
        try {
          let data
          try {
            const result = await connection.rpc.call(STATE_CHANNEL, STATE_METHOD, { sessionId }, controller.signal)
            if (!result.ok) throw new Error(result.error?.message ?? '读取失败')
            data = result.value
          } catch (rpcError) {
            // A host that predates the RPC channel still serves the owner-only GET
            // route; fall back to it with credentials so a running older host reads
            // fine without a restart. Newer hosts answer the RPC above.
            const res = await fetch(`${STATE_URL}?sessionId=${encodeURIComponent(sessionId)}`, {
              cache: 'no-store', credentials: 'include', signal: controller.signal,
            })
            // Older hosts may answer the RPC POST with an empty 405; never parse an
            // empty body as JSON. Only a successful JSON envelope is accepted.
            let body = null
            if (res.ok) { try { body = await res.json() } catch { body = null } }
            if (!res.ok || !body || body.ok !== true) throw new Error(body?.error ?? rpcError?.message ?? `HTTP ${res.status}`)
            data = body
          }
          if (!controller.signal.aborted) state = { status: 'ready', data }
        } catch (error) {
          if (!controller.signal.aborted) state = { status: 'error', data: state.data, error: String(error?.message ?? error) }
        } finally {
          if (pending === controller) pending = undefined
          if (!controller.signal.aborted) for (const listener of listeners) listener()
        }
      }
      feed = {
        read: () => state, refresh,
        subscribe(listener) {
          feeds.set(sessionId, feed)
          listeners.add(listener)
          if (listeners.size === 1) {
            void refresh()
            timer = setInterval(refresh, POLL_MS)
            document.addEventListener('visibilitychange', refresh)
          }
          return () => {
            listeners.delete(listener)
            if (listeners.size === 0) {
              clearInterval(timer)
              document.removeEventListener('visibilitychange', refresh)
              pending?.abort()
              pending = undefined
              if (feeds.get(sessionId) === feed) feeds.delete(sessionId)
            }
          }
        },
      }
      feeds.set(sessionId, feed)
      return feed
    }

    const IDLE_FEED = { subscribe: () => () => {}, read: () => LOADING, refresh: () => {} }
    function useSpecState(sessionId, visible, connection) {
      const feed = React.useMemo(() => visible && sessionId && connection ? feedOf(sessionId, connection) : IDLE_FEED, [sessionId, visible, connection])
      return [React.useSyncExternalStore(feed.subscribe, feed.read), feed.refresh]
    }

    // Workspace fallback: choose the newest known unfinished feature. Never
    // claim that it is bound to this conversation or that a task is running.
    function activeFeature(data) {
      const list = data?.features ?? []
      return list.find(f => f.stage === 'in-progress')
        ?? list.find(f => ['tasked', 'planned', 'specified'].includes(f.stage))
        ?? list.find(f => f.stage !== 'complete')
        ?? list[0]
    }

    const STAGE_LABEL = {
      'invalid': '待修复', 'not-started': '未开始', 'specified': '规格就绪',
      'planned': '计划就绪', 'tasked': '待实现', 'in-progress': '实现中', 'complete': '已完成',
    }

    function featureBadge(f) {
      const label = STAGE_LABEL[f.stage] ?? f.stage
      if (f.tasks && (f.stage === 'in-progress' || f.stage === 'tasked')) return `${label} · ${f.tasks.completed}/${f.tasks.total}`
      return label
    }

    // ── 小组件 ────────────────────────────────────────────────────────────
    function TaskCircle({ checked, current }) {
      if (checked) {
        return h('svg', { style: styles.circle, viewBox: '0 0 15 15', 'aria-hidden': true },
          h('circle', { cx: 7.5, cy: 7.5, r: 7, fill: 'var(--dsw-alias-label-tertiary)' }),
          h('path', { d: 'M4.4 7.8l2 2 4.2-4.6', stroke: 'var(--dsw-alias-bg-module-platform)', strokeWidth: 1.4, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' }))
      }
      if (current) {
        return h('svg', { style: styles.circle, viewBox: '0 0 15 15', 'aria-hidden': true },
          h('circle', { cx: 7.5, cy: 7.5, r: 6.6, fill: 'none', stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 1.4 }),
          h('path', { d: 'M7.5 0.9 A6.6 6.6 0 0 1 14.1 7.5', fill: 'none', stroke: 'var(--dsw-alias-label-primary)', strokeWidth: 1.4, strokeLinecap: 'round' }))
      }
      return h('svg', { style: styles.circle, viewBox: '0 0 15 15', 'aria-hidden': true },
        h('circle', { cx: 7.5, cy: 7.5, r: 6.6, fill: 'none', stroke: 'var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))', strokeWidth: 1.2 }))
    }

    function Stepper({ feature }) {
      // 四段：规格 / 计划 / 任务 / 实现。done 由工件状态与勾选计数推导。
      const art = feature.artifacts ?? {}
      const tasks = feature.tasks
      const implDone = feature.stage === 'complete'
      const implStarted = feature.stage === 'in-progress' || implDone
      const steps = [
        { label: '规格', done: art.spec === 'valid' },
        { label: '计划', done: art.plan === 'valid' },
        { label: '任务', done: art.tasks === 'valid' },
        { label: '实现', done: implDone, current: implStarted && !implDone },
      ]
      const firstOpen = steps.findIndex(s => !s.done)
      const nodes = []
      steps.forEach((s, i) => {
        const current = s.current || (i === firstOpen && !s.done && !implStarted)
        const cls = s.done ? styles.stepDone : current ? styles.stepNow : styles.stepTodo
        nodes.push(h('span', { key: s.label, style: { ...styles.step, ...cls } },
          s.label,
          s.done ? h('span', { 'aria-hidden': true }, ' ✓') : current ? h('span', { 'aria-hidden': true }, ' ◐') : null))
        if (i < steps.length - 1) nodes.push(h('span', { key: `${s.label}-line`, style: styles.stepLine, 'aria-hidden': true }))
      })
      const ratio = tasks && tasks.total > 0 ? tasks.completed / tasks.total : 0
      return h(React.Fragment, null,
        h('div', { style: styles.bar, role: 'progressbar', 'aria-valuenow': Math.round(ratio * 100), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': '任务进度' },
          h('div', { style: { ...styles.barFill, width: `${Math.round(ratio * 100)}%` } })),
        h('div', { style: styles.steps }, nodes))
    }

    function useFormSnapshot(form) {
      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())
      React.useEffect(() => {
        setSnapshot(form.getSnapshot())
        return form.subscribe(() => { setSnapshot(form.getSnapshot()) })
      }, [form])
      return snapshot
    }

    function AutoSwitch({ form }) {
      const snapshot = useFormSnapshot(form)
      const enabled = (snapshot.value ?? {}).auto === true
      const locked = snapshot.status !== 'ready' || snapshot.writable === false
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      return h('span', { style: styles.autoWrap },
        h('span', { style: styles.autoLabel }, '自动模式'),
        h(Switch, {
          checked: enabled, disabled: locked || busy, label: 'Speckit 自动模式',
          ...(failed ? { title: '保存失败，重试一次' } : {}),
          onChange: (next) => {
            setFailed(false); setBusy(true)
            void form.set('auto', next)
              .then((accepted) => { if (accepted === false) setFailed(true) })
              .catch(() => { setFailed(true) })
              .finally(() => { setBusy(false) })
          },
        }))
    }

    function PanelBody({ state, form, selected, setSelected, onOpenDoc, onAnalyze, notice }) {
      const data = state.data
      const features = data?.features ?? []
      const active = features.find(f => f.name === selected) ?? activeFeature(data)
      const items = active?.taskItems ?? []
      const firstOpen = items.findIndex(t => !t.checked)
      const readyToAnalyze = ['spec', 'plan', 'tasks'].every(k => active?.artifacts?.[k] === 'valid')
      return h(React.Fragment, null,
        h('div', { style: styles.popHead }, h('span', { style: styles.popTitle }, '规格'), h(AutoSwitch, { form })),
        state.status === 'loading' && h('div', { style: styles.empty, role: 'status' }, '读取中…'),
        state.status === 'error' && h('div', { style: styles.empty, role: 'alert' },
          h('div', null, '读取失败，稍后重试。'),
          state.error && h('div', { style: { fontSize: '11px', opacity: 0.7, marginTop: '4px' } }, String(state.error).slice(0, 300))),
        data?.available === false && h('div', { style: styles.empty }, '规格工作流不可用。'),
        data?.status === 'inactive' && h('div', { style: styles.empty },
          '这个会话还没用过 Speckit。开启自动模式后，较大的改动会自动走规格流程；小改动不会。也可以直接在输入框用 /speckit 系列命令。'),
        data?.status === 'uninitialized' && h('div', { style: styles.empty }, '当前项目还没有规格。开启自动模式后，可以直接提出功能需求。'),
        data?.status === 'conflict' && h('div', { style: styles.empty, role: 'alert' }, '规格目录有冲突，请检查 .speckit 和 specs。'),
        data?.status === 'ready' && features.length === 0 && h('div', { style: styles.empty }, '当前项目还没有功能规格。'),
        data?.limited && h('div', { style: styles.empty }, '仅显示最近编号的规格。'),
        features.length > 0 && h('div', { style: styles.featureList, 'aria-label': '规格列表' },
          features.map(f => h('button', {
            key: f.name, type: 'button', 'aria-pressed': active?.name === f.name,
            style: { ...styles.featureRow, ...(active?.name === f.name ? styles.featureRowActive : {}) },
            onClick: () => setSelected(f.name),
          }, h('span', { style: styles.featureName }, f.name), h('span', { style: styles.featureBadge }, featureBadge(f))))),
        active && h(React.Fragment, null,
          active.stage === 'invalid' && h('div', { style: styles.empty, role: 'status' }, '规格工件需要修复；未校验的任务不计入进度。'),
          active.tasks && active.tasks.total > 0 && active.tasks.remaining === 0 && active.stage !== 'complete'
            && h('div', { style: styles.empty, role: 'status' }, '全部任务已勾选，等待完整 Verification 验证记录后标记完成。'),
          !active.error && h(Stepper, { feature: active }),
          items.length > 0 && h('div', { style: styles.tasksCard },
            h('div', { style: styles.tasksHead }, '任务'),
            h('div', { role: 'list', style: styles.tasksList }, items.map((t, i) => h('div', { key: t.id, role: 'listitem', style: styles.taskRow },
              h(TaskCircle, { checked: t.checked, current: i === firstOpen }),
              h('span', { 'aria-label': `${t.checked ? '已完成' : i === firstOpen ? '下一待办' : '待办'}：${t.text}`,
                style: { ...styles.taskText, ...(t.checked ? styles.taskDone : i === firstOpen ? styles.taskNow : {}) } }, t.text))))),
          notice && h('div', { style: styles.empty, role: 'status' }, notice),
          h('div', { style: styles.popFoot },
            active.artifacts?.spec === 'valid' && h('button', { type: 'button', style: { ...styles.footBtn, ...styles.footPrimary }, onClick: () => onOpenDoc(active) }, '查看规格文档'),
            readyToAnalyze && h('button', { type: 'button', style: { ...styles.footBtn, ...styles.footSecondary }, onClick: () => onAnalyze(active) }, '运行分析'))))
    }

    function HeaderAction({ ctx, form, sessionId, useSession }) {
      const visible = useSession(s => s.openState) === 'open'
      const [open, setOpen] = React.useState(false)
      const [phase, setPhase] = React.useState('enter')
      const [selected, setSelected] = React.useState(null)
      const [notice, setNotice] = React.useState('')
      const rootRef = React.useRef(null)
      const triggerRef = React.useRef(null)
      const popRef = React.useRef(null)
      const closeTimer = React.useRef(null)
      const id = React.useId().replace(/[^-a-zA-Z0-9_]/g, '')
      const anchorName = `--dsh-speckit-${id}`
      const [pos, setPos] = React.useState(null)
      const [state, refresh] = useSpecState(sessionId, visible, rpc)
      const active = activeFeature(state.data)

      const show = React.useCallback((feature) => {
        clearTimeout(closeTimer.current)
        setNotice('')
        setSelected(feature ?? null)
        setPhase('enter')
        setOpen(true)
        void refresh()
      }, [refresh])
      const dismiss = React.useCallback(() => {
        clearTimeout(closeTimer.current)
        setPhase('dismiss')
        const duration = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : MENU_TRANSITION_MS.dismiss
        closeTimer.current = setTimeout(() => setOpen(false), duration)
      }, [])
      // Measure the trigger and pin the panel inside the viewport. Reading geometry in a
      // layout effect keeps the first painted frame correct instead of flashing at 0,0.
      React.useLayoutEffect(() => {
        if (!open) { setPos(null); return }
        function place() {
          const trigger = triggerRef.current
          if (!trigger) return
          const rect = trigger.getBoundingClientRect()
          const vw = document.documentElement.clientWidth || window.innerWidth
          const vh = document.documentElement.clientHeight || window.innerHeight
          const width = Math.max(240, Math.min(380, vw - 32))
          const margin = 16
          const left = Math.min(Math.max(margin, rect.right - width), Math.max(margin, vw - width - margin))
          const top = Math.min(rect.bottom + 8, Math.max(margin, vh - 96))
          const arrow = Math.min(Math.max(12, rect.left + rect.width / 2 - left - 4), width - 20)
          setPos({ left, top, width, arrow })
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open])

      useDismissOnOutsidePointer(rootRef, open, dismiss, popRef)
      React.useEffect(() => () => clearTimeout(closeTimer.current), [])
      React.useEffect(() => {
        if (!visible) { clearTimeout(closeTimer.current); setOpen(false) }
      }, [visible])
      React.useEffect(() => {
        if (open) popRef.current?.focus({ preventScroll: true })
      }, [open])
      if (!visible) return null

      function openDoc(feature) {
        try {
          const sidebar = ctx.get('sidebarRight')
          if (!sidebar?.openResource) throw new Error('unavailable')
          const address = `dsh-resource://file/session/${encodeURIComponent(sessionId)}/specs/${encodeURIComponent(feature.name)}/spec.md`
          if (sidebar.openResourceIn) sidebar.openResourceIn(sessionId, address)
          else sidebar.openResource(address)
          dismiss()
        } catch { setNotice('当前界面无法打开规格文档。') }
      }
      function analyze(feature) {
        try {
          const binding = ctx.get('sessions')?.binding(sessionId)
          const input = ctx.get('conversation')?.input
          if (!binding || !input?.requestDraftInitialization) throw new Error('unavailable')
          const outcome = input.requestDraftInitialization(binding, {
            prompt: `/speckit-analyze --feature ${feature.name}`, whenDraftExists: 'keep',
          })
          if (outcome !== 'applied') {
            setNotice(outcome === 'preserved' ? '已保留输入框里现有的草稿。清空后可再预填。' : '输入框暂不可编辑。')
            return
          }
          dismiss()
          input.for(binding.ctx).focus()
        } catch { setNotice('当前界面无法预填分析指令。') }
      }
      function onKeyDown(event) {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        event.stopPropagation()
        dismiss()
        triggerRef.current?.focus()
      }
      return h('div', { ref: rootRef, style: styles.triggerRoot },
        h('button', {
          ref: triggerRef, type: 'button', title: '规格', onKeyDown,
          style: { ...styles.trigger, ...(open ? styles.triggerOpen : {}), anchorName },
          'aria-expanded': open, 'aria-haspopup': 'dialog', 'aria-controls': open ? id : undefined,
          'aria-label': active ? `规格：${active.name}，${featureBadge(active)}` : '规格',
          onClick: () => open && phase !== 'dismiss' ? dismiss() : show(),
        }, h(IconChecklistOutlineRegular, { size: 16 }),
           active?.stage === 'in-progress' && h('span', { style: styles.dot, 'aria-hidden': true })),
        open && createPortal(h(MenuSurface, {
          ref: popRef, phase, id, tabIndex: -1,
          style: {
            ...styles.pop,
            ...(pos ? { left: `${pos.left}px`, top: `${pos.top}px`, width: `${pos.width}px` } : { visibility: 'hidden' }),
          },
          role: 'dialog', 'aria-label': 'Speckit 规格', onKeyDown,
        }, h('span', { style: { ...styles.popArrow, ...(pos ? { left: `${pos.arrow}px` } : {}) }, 'aria-hidden': true }),
          h('div', { style: styles.popScroll }, h(PanelBody, { state, form, selected, setSelected, notice, onOpenDoc: openDoc, onAnalyze: analyze }))), document.body))
    }

    /** 设置 → 通用那行（v0.1.0 原样保留）。 */
    function SettingsRow({ form }) {
      const snapshot = useFormSnapshot(form)
      const enabled = (snapshot.value ?? {}).auto === true
      const locked = snapshot.status !== 'ready' || snapshot.writable === false
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      return h('div', { style: styles.settingsRow },
        h('div', { style: styles.settingsCopy },
          h('div', { style: styles.settingsTitle }, 'Speckit 自动模式'),
          h('div', { style: styles.settingsDesc },
            '开启后新功能/跨文件改动自动走规格流程（specify→plan→tasks→implement），按需建改规格、免逐步确认；小修和问答不受影响。关闭时保持 /speckit 显式触发。'),
          failed && h('div', { style: styles.error, role: 'alert' }, '保存失败，重试一次')),
        h(Switch, {
          checked: enabled, disabled: locked || busy, label: 'Speckit 自动模式',
          onChange: (next) => {
            setFailed(false); setBusy(true)
            void form.set('auto', next)
              .then((accepted) => { if (accepted === false) setFailed(true) })
              .catch(() => { setFailed(true) })
              .finally(() => { setBusy(false) })
          },
        }))
    }

    function apply(ctx) {
      rpc = ctx.get('connection')
      const form = ctx.configForms.get(NS)
      // Visibility comes from the state endpoint, not from a projection: an absent
      // projection value is indistinguishable from "not activated", and gating on it
      // hid the header button for good. The endpoint answers `status: 'inactive'`
      // until this Session actually runs a Speckit workflow.
      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities', id: 'speckit-spec', order: -3,
      }, function SpecAction(props) {
        return h(HeaderAction, { ...props, ctx, form, key: props.sessionId })
      }))
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item', id: 'speckit-auto', order: 34,
      }, function SpecSetting(props) { return h(SettingsRow, { ...props, form }) }))
    }

    exports.apply = apply
    exports.inject = ['slots', 'configForms', 'connection']
    return module.exports
  },
})
