/**
 * dsh-top-tools —— DSH 顶部工具台（浏览器半）
 *
 * ## 它是什么
 * 窗口顶部一条常驻页签栏：第一个页签固定是「对话」，其余是「工具页」。
 * 工具页是**内容无关的全屏容器**，专门放在对话栏里放不下的东西
 * （3D 模型、知识图谱、数据看板……）。页签可由用户从「已注册工具」里添加、
 * 关闭、拖动排序，顺序与上次选中的页签都持久化在 localStorage。
 *
 * ## 为什么工具页挂在常驻浮层上（而不是 main 面板里）
 * `main` 槽是 keyed 面板，owner 只渲染当前 key 对应的那一个条目：
 * 从工具页切回「对话」时，原先的页面会被卸载，页面里的滚动位置、输入内容、
 * WebGL 上下文就都丢了。所以工具页放在 `shell.overlay`（帧级浮层，切换时不卸载），
 * 靠 visibility 显隐；这样切走再切回是「同一块 DOM」原样回来。
 * 代价是浮层里的页面要自己算好尺寸，这部分在 useLayerRect 里做：
 * 量中列的矩形，顶栏占最上面 44px，其余留给页面。
 *
 * ## 机制（只用 DSH 公开扩展点）
 * - 顶栏与页面 = `shell.overlay` 座位里的两个绝对定位元素。
 * - 切换 = 本插件自己的状态；打开工具页时顺带 `ctx.layout.selectPanel(null)`，
 *   这样从「插件」「自动化任务」这类全局面板点回来能立刻接管中列。
 * - 让位 = 只给中列加 44px 上内边距（不重排帧网格），侧栏与底部面板完全不动。
 * - 全局面板打开时（layout.panelInfo.activePanelId !== null）工具页自动让开。
 *
 * ## 对外 API
 * ```js
 * // 任何插件的浏览器半，注册一行即可上栏：
 * window.__dshTopTools.register({
 *   id: 'my-plugin:3d',           // 必填，全局唯一
 *   title: '3D 模型',              // 页签标题（也可以是 () => string）
 *   icon: null,                   // 可选：React 节点
 *   order: 100,                   // 可选：可用工具列表里的排序
 *   description: '…',             // 可选：在「＋」菜单里的一行说明
 *   Component: props => ...,      // 必填：页面组件，见下
 *   chrome: props => ...,         // 可选：页面顶部的工具栏
 *   onActivate: props => {},      // 可选：被切到前台时
 *   onDeactivate: props => {},    // 可选：被切到后台时（页面没卸载，可在这里暂停动画）
 * })
 * // 也可以 `inject: ['topTools']` 后用 ctx.topTools.register(...)
 * ```
 * 页面组件拿到的 props：
 * - `size`     { width, height } 容器像素尺寸（随侧栏/窗口变化更新）
 * - `active`   当前是否在前台
 * - `toolId`   自己的 id
 * - `open/close/activate(id)`  操作页签
 * - `ctx`      宿主客户端 cordis 上下文
 * - `t`        本插件命名空间的翻译函数
 */
window.__ModuleLoader__.load({
  id: 'dsh-top-tools',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React

    /** 本插件在 locale 服务里的命名空间。 */
    const NS = 'topTools'
    /** 顶栏高度（同时作为中列让出的高度）。 */
    const BAR_HEIGHT = 44
    /** 页签顺序与选中项的持久化键。 */
    const STORAGE_KEY = 'dsh.top-tools.v1'
    /** 注册表就绪广播：晚于本插件启动的插件可以监听它再注册。 */
    const READY_EVENT = 'dsh-top-tools:ready'

    // ── 文案 ────────────────────────────────────────────────────────────────
    const ZH = {
      'bar.conversation': '对话',
      'bar.add': '添加工具页',
      'bar.addEmpty': '还没有可添加的工具',
      'bar.addHint': '插件调用 register() 注册后，会出现在这里',
      'bar.close': '关闭「{title}」',
      'bar.drag': '拖动排序',
      'bar.empty.title': '顶栏还没有工具页',
      'bar.empty.hint': '点「＋」从已注册的工具里挑一个；插件注册工具后会自动出现在那里。',
      'bar.missing.hint': '注册它的插件没有加载，或已被卸载。',
      'bar.unavailable': '工具不可用',
    }
    const EN = {
      'bar.conversation': 'Chat',
      'bar.add': 'Add a tool page',
      'bar.addEmpty': 'No tools to add yet',
      'bar.addHint': 'A plugin shows up here once it calls register()',
      'bar.close': 'Close “{title}”',
      'bar.drag': 'Drag to reorder',
      'bar.empty.title': 'No tool pages yet',
      'bar.empty.hint': 'Press “+” to pick a registered tool; plugins appear there as soon as they register one.',
      'bar.missing.hint': 'The plugin that registered it is not loaded, or was uninstalled.',
      'bar.unavailable': 'Unavailable',
    }

    // ── 注册表（纯数据，与 React 无关） ──────────────────────────────────────
    /** id → 归一化后的工具定义。 */
    const tools = new Map()
    /** 注册表订阅者。 */
    const toolSubscribers = new Set()
    /** 每次注册/注销都自增，供 useSyncExternalStore 做快照比较。 */
    let toolRevision = 0

    function notifyTools() {
      toolRevision += 1
      for (const fn of toolSubscribers) {
        try {
          fn()
        } catch (error) {
          console.error('[dsh-top-tools] 注册表订阅者报错', error)
        }
      }
    }

    /** 把插件传进来的定义校验并补默认值。 */
    function normalizeTool(def) {
      if (def === null || typeof def !== 'object') throw new Error('topTools.register：需要传入一个对象')
      const id = String(def.id ?? '').trim()
      if (id === '') throw new Error('topTools.register：缺少 id')
      if (id === 'conversation') throw new Error('topTools.register：id「conversation」是保留名')
      if (typeof def.Component !== 'function') throw new Error(`topTools.register：${id} 的 Component 必须是组件函数`)
      return {
        id,
        title: def.title ?? id,
        icon: def.icon ?? null,
        order: Number.isFinite(def.order) ? def.order : 0,
        description: typeof def.description === 'string' ? def.description : '',
        Component: def.Component,
        chrome: typeof def.chrome === 'function' ? def.chrome : null,
        onActivate: typeof def.onActivate === 'function' ? def.onActivate : null,
        onDeactivate: typeof def.onDeactivate === 'function' ? def.onDeactivate : null,
      }
    }

    /** 注册一个工具页；返回注销函数。重复 id 会覆盖（与官方 slots 的「占位即替换」一致）。 */
    function registerTool(def) {
      const tool = normalizeTool(def)
      tools.set(tool.id, tool)
      notifyTools()
      return () => unregisterTool(tool.id)
    }

    function unregisterTool(id) {
      if (!tools.delete(id)) return
      notifyTools()
    }

    function getTool(id) {
      return tools.get(id) ?? null
    }

    /** 所有已注册工具，按 order、再按 id 排序。 */
    function listTools() {
      return [...tools.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    }

    function subscribeTools(fn) {
      toolSubscribers.add(fn)
      return () => toolSubscribers.delete(fn)
    }

    // ── 页签状态（顺序 + 选中项，持久化） ────────────────────────────────────
    // active === null 表示「对话」。
    const stateHolder = { snapshot: null, listeners: new Set() }

    function readStoredState() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (raw === null) return { open: [], active: null }
        const parsed = JSON.parse(raw)
        const open = Array.isArray(parsed.open)
          ? [...new Set(parsed.open.filter((id) => typeof id === 'string' && id !== ''))]
          : []
        const active = typeof parsed.active === 'string' && parsed.active !== '' ? parsed.active : null
        return { open, active }
      } catch (error) {
        console.warn('[dsh-top-tools] 读取本机页签记录失败，按空状态处理', error)
        return { open: [], active: null }
      }
    }

    function peekState() {
      if (stateHolder.snapshot === null) stateHolder.snapshot = readStoredState()
      return stateHolder.snapshot
    }

    function commitState(next) {
      stateHolder.snapshot = next
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch (error) {
        console.warn('[dsh-top-tools] 保存页签记录失败（不影响使用）', error)
      }
      for (const fn of stateHolder.listeners) {
        try {
          fn()
        } catch (error) {
          console.error('[dsh-top-tools] 状态订阅者报错', error)
        }
      }
    }

    function subscribeState(fn) {
      stateHolder.listeners.add(fn)
      return () => stateHolder.listeners.delete(fn)
    }

    // ── 运行时（apply 时填好；组件在 apply 之后渲染，所以可以安全读） ─────────
    /** @type {{ ctx: any, t: (key: string, vars?: any) => string, layout: any } | null} */
    let runtime = null

    /** 切到某个工具页（id 为 null 表示回到「对话」）。 */
    function activateTab(id) {
      if (runtime === null) return
      if (id === null) {
        commitState({ ...peekState(), active: null })
        return
      }
      if (!tools.has(id)) return
      const snapshot = peekState()
      const open = snapshot.open.includes(id) ? snapshot.open : [...snapshot.open, id]
      commitState({ open, active: id })
      // 从「插件」「自动化任务」这类全局面板切回来时，先把那块面板让掉
      const panelId = runtime.layout.panelInfo.getSnapshot().activePanelId
      if (panelId !== null) runtime.layout.selectPanel(null)
    }

    /** 关闭页签；关的是当前页时，切到相邻工具页，没有工具页就回「对话」。 */
    function closeTab(id) {
      const snapshot = peekState()
      if (!snapshot.open.includes(id)) return
      const open = snapshot.open.filter((item) => item !== id)
      const wasActive = snapshot.active === id
      const nextActive = wasActive ? (open.length > 0 ? open[open.length - 1] : null) : snapshot.active
      commitState({ open, active: nextActive })
    }

    /** 把某个工具移到 open 列表的目标下标。 */
    function moveTab(id, toIndex) {
      const snapshot = peekState()
      const index = snapshot.open.indexOf(id)
      if (index < 0) return
      const rest = snapshot.open.filter((item) => item !== id)
      const clamped = Math.max(0, Math.min(rest.length, toIndex))
      rest.splice(clamped, 0, id)
      if (rest.join('\u0000') === snapshot.open.join('\u0000')) return
      commitState({ ...snapshot, open: rest })
    }

    /** 对外暴露的注册表对象（同时给 cordis 服务与 window 镜像）。 */
    const publicApi = {
      version: 1,
      register: registerTool,
      unregister: unregisterTool,
      get: getTool,
      list: listTools,
      subscribe: subscribeTools,
      open: activateTab,
      add: (id) => {
        if (!tools.has(id)) return
        const snapshot = peekState()
        if (!snapshot.open.includes(id)) commitState({ ...snapshot, open: [...snapshot.open, id] })
        activateTab(id)
      },
      close: closeTab,
      available: () => listTools().filter((tool) => !peekState().open.includes(tool.id)),
      getState: peekState,
    }

    // ── 样式 ────────────────────────────────────────────────────────────────
    // 只给中列加一条上内边距（让出顶栏），不重排帧网格；侧栏、右栏、底部面板都不动。
    // 依赖官方既有标记 data-shell-bottom / data-shell-overlay，标记变化时顶栏会压住中列顶部，不崩溃。
    const CSS = `
/* ── 顶栏本体 ─────────────────────────────────────────────── */
.dsh-tt-bar {
  position: absolute;
  top: var(--dsh-windows-titlebar-height, 0px);
  left: 0;
  /* 宽度由 JS 按中列量出来：右栏一开，顶栏就在右栏左边缘停住，
     不盖住右栏自己的头部（那里有收起按钮）。 */
  height: var(--dsh-top-tools-bar, ${BAR_HEIGHT}px);
  z-index: 3;
  display: flex;
  align-items: flex-end;
  gap: 2px;
  padding: 0 10px 0 12px;
  box-sizing: border-box;
  background: var(--dsw-alias-bg-base);
  box-shadow: inset 0 -.5px 0 var(--dsw-alias-border-l2);
  -webkit-app-region: drag;
  pointer-events: auto;
}
html[data-windows-titlebar] .dsh-tt-bar {
  border-top-left-radius: var(--dsh-windows-content-radius, 16px);
  corner-shape: round;
}
[data-rightbar-fullscreen] .dsh-tt-bar { display: none; }

.dsh-tt-strip {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -webkit-app-region: no-drag;
}
.dsh-tt-strip::-webkit-scrollbar { display: none; }

/* ── 单个页签 ─────────────────────────────────────────────── */
.dsh-tt-tab {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 1 auto;
  min-width: 56px;
  max-width: 200px;
  height: 30px;
  padding: 0 8px 0 12px;
  border: .5px solid transparent;
  border-bottom: none;
  border-radius: 8px 8px 0 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  -webkit-app-region: no-drag;
  touch-action: pan-y;
  transition: background-color .1s ease, color .1s ease, border-color .1s ease;
}
.dsh-tt-tab:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.dsh-tt-tab[data-active='true'] {
  background: var(--dsw-alias-bg-base);
  border-color: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
}
.dsh-tt-tab[data-dragging='true'] { opacity: .6; cursor: grabbing; }
.dsh-tt-tab__label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-tt-tab__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
}
.dsh-tt-tab__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 14px;
  line-height: 1;
}
.dsh-tt-tab__close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-tt-tab[data-active='true'] .dsh-tt-tab__close { color: var(--dsw-alias-label-secondary); }

/* ── 加号与工具选择菜单 ──────────────────────────────────── */
.dsh-tt-add {
  flex: none;
  width: 28px;
  height: 28px;
  margin: 0 2px 3px 4px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 17px;
  line-height: 1;
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.dsh-tt-add:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }

.dsh-tt-menu-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  -webkit-app-region: no-drag;
}
.dsh-tt-menu {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 61;
  min-width: 240px;
  max-width: 340px;
  max-height: 320px;
  overflow: auto;
  margin-top: 2px;
  padding: 6px;
  border: .5px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform);
  box-shadow: 0 8px 24px rgba(15, 20, 40, .16);
  -webkit-app-region: no-drag;
}
.dsh-tt-menu__item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.dsh-tt-menu__item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-tt-menu__desc {
  display: block;
  margin-top: 2px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 15px;
}
.dsh-tt-menu__empty {
  padding: 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 17px;
}

/* ── 工具页浮层（常驻，切走只隐藏不卸载） ─────────────────── */
.dsh-tt-sheet-layer {
  position: absolute;
  z-index: 2;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  pointer-events: auto;
}
.dsh-tt-sheet-layer[data-hidden='true'] { display: none; }
.dsh-tt-page {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  visibility: hidden;
  pointer-events: none;
}
.dsh-tt-page[data-active='true'] { visibility: visible; pointer-events: auto; }
.dsh-tt-page-chrome {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-tt-page-body {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}

/* ── 空态 ───────────────────────────────────────────────── */
.dsh-tt-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 32px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-tt-empty__title {
  color: var(--dsw-alias-label-secondary);
  font-size: 14px;
  font-weight: 500;
}
.dsh-tt-empty__hint { font-size: 12px; line-height: 18px; max-width: 380px; }
`

    function installStyles() {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'dsh-top-tools')
      style.setAttribute('data-plugin-css', 'dsh-top-tools/top-tools.css')
      style.textContent = CSS
      document.head.appendChild(style)
      document.documentElement.style.setProperty('--dsh-top-tools-bar', `${BAR_HEIGHT}px`)
      return () => {
        style.remove()
        document.documentElement.style.removeProperty('--dsh-top-tools-bar')
      }
    }

    // ── 小工具 ──────────────────────────────────────────────────────────────
    /** 取工具标题（接受字符串或 thunk；空标题退化成「工具不可用」）。 */
    function toolTitle(tool) {
      const t = runtime === null ? (key) => key : runtime.t
      const raw = typeof tool.title === 'function' ? tool.title() : tool.title
      return typeof raw === 'string' && raw !== '' ? raw : t('bar.unavailable')
    }

    function formatTitle(t, key, vars) {
      const text = t(key)
      if (vars === undefined) return text
      return text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])))
    }

    /** 当前 main 槽正在显示的全局面板 id（null = 没有全局面板，中列是会话）。 */
    function useActivePanelId() {
      const getSnapshot = useCallback(() => {
        if (runtime === null) return null
        return runtime.layout.panelInfo.getSnapshot().activePanelId ?? null
      }, [])
      const subscribe = useCallback((onChange) => {
        if (runtime === null) return () => {}
        return runtime.layout.panelInfo.subscribe(onChange)
      }, [])
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    /**
     * 量出中列的矩形（顶栏的左边界与工具页的位置都靠它）。
     * 用 ResizeObserver 跟住侧栏/窗口拖拽；用 MutationObserver 跟住折叠、抽屉这些只改属性不改尺寸的情况。
     */
    function useLayerRect() {
      const [rect, setRect] = useState(null)
      useEffect(() => {
        let resize = null
        let mutations = null
        let timer = 0
        let attempts = 0

        const attach = () => {
          const overlay = document.querySelector('[data-shell-overlay]')
          const frame = overlay === null ? null : overlay.parentElement
          const rightbar = frame === null ? null : frame.querySelector('[data-rightbar-col]')
          const center = rightbar === null ? null : rightbar.previousElementSibling
          // 座位可能在挂载后一两帧才进 DOM：找不到就再试几次
          if (frame === null || center === null) {
            attempts += 1
            if (attempts < 40) timer = window.setTimeout(attach, 50)
            return
          }
          const measure = () => {
            const frameRect = frame.getBoundingClientRect()
            const centerRect = center.getBoundingClientRect()
            setRect({
              left: Math.max(0, centerRect.left - frameRect.left),
              top: Math.max(0, centerRect.top - frameRect.top),
              width: Math.max(0, centerRect.width),
              height: Math.max(0, centerRect.height),
            })
          }
          // 让位直接写在量到的那个中列元素上（内联样式），不依赖 CSS 选择器猜结构；
          // 右栏全屏时顶栏隐藏，内边距同时归零，避免全屏面板上方留一条死区。
          const applyOffset = () => {
            center.style.paddingTop = frame.hasAttribute('data-rightbar-fullscreen') ? '0px' : `${BAR_HEIGHT}px`
          }
          applyOffset()
          measure()
          resize = new ResizeObserver(() => {
            applyOffset()
            measure()
          })
          resize.observe(frame)
          resize.observe(center)
          mutations = new MutationObserver(() => {
            applyOffset()
            measure()
          })
          mutations.observe(frame, { attributes: true })
        }

        attach()
        return () => {
          window.clearTimeout(timer)
          if (resize !== null) resize.disconnect()
          if (mutations !== null) mutations.disconnect()
          // 注销时把让位还原，别把宿主的中列永久改掉
          const overlay = document.querySelector('[data-shell-overlay]')
          const frame = overlay === null ? null : overlay.parentElement
          const rightbar = frame === null ? null : frame.querySelector('[data-rightbar-col]')
          const center = rightbar === null ? null : rightbar.previousElementSibling
          if (center !== null) center.style.paddingTop = ''
        }
      }, [])
      return rect
    }

    // ── 页签栏 + 工具页浮层 ─────────────────────────────────────────────────
    function TopToolsLayer() {
      const t = runtime.t
      const state = useSyncExternalStore(subscribeState, peekState, peekState)
      useSyncExternalStore(subscribeTools, () => toolRevision)
      const activePanelId = useActivePanelId()
      const rect = useLayerRect()
      const [menuOpen, setMenuOpen] = useState(false)

      const openTools = state.open.map((id) => tools.get(id)).filter((tool) => tool !== undefined)
      const available = listTools().filter((tool) => !state.open.includes(tool.id))
      const menuRef = useRef(null)
      const addRef = useRef(null)

      // 菜单开着时，点空白处或按 Esc 关掉（不用遮罩，避免和浮层的层级打架）
      useEffect(() => {
        if (!menuOpen) return undefined
        const onPointerDown = (event) => {
          const menu = menuRef.current
          const add = addRef.current
          if (menu !== null && menu.contains(event.target)) return
          if (add !== null && add.contains(event.target)) return
          setMenuOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setMenuOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [menuOpen])

      // 全局面板（插件 / 自动化任务…）开着时，工具页让开
      const sheetAllowed = activePanelId === null
      const wantedActive = state.active
      const sheetVisible = sheetAllowed && wantedActive !== null
      const activeId = sheetVisible && tools.has(wantedActive) ? wantedActive : null
      const conversationActive = sheetAllowed && wantedActive === null

      const startDrag = (event, tool) => {
        if (event.button !== 0) return
        const element = event.currentTarget
        const startX = event.clientX
        let dragging = false
        const strip = element.parentElement
        const onMove = (moveEvent) => {
          if (dragging) return
          if (Math.abs(moveEvent.clientX - startX) < 4) return
          dragging = true
          element.setAttribute('data-dragging', 'true')
        }
        const onUp = (upEvent) => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          element.removeAttribute('data-dragging')
          if (!dragging) return
          const tabs = strip === null ? [] : [...strip.querySelectorAll('[data-tool-id]')]
          let target = tabs.length
          for (let index = 0; index < tabs.length; index += 1) {
            const tabRect = tabs[index].getBoundingClientRect()
            if (upEvent.clientX < tabRect.left + tabRect.width / 2) {
              target = index
              break
            }
          }
          const ordered = tabs.map((node) => node.getAttribute('data-tool-id'))
          const originIndex = ordered.indexOf(tool.id)
          moveTab(tool.id, originIndex >= 0 && target > originIndex ? target - 1 : target)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      }

      const conversationTab = h(
        'button',
        {
          type: 'button',
          className: 'dsh-tt-tab',
          'data-active': conversationActive ? 'true' : 'false',
          title: t('bar.conversation'),
          onClick: () => activateTab(null),
        },
        h(
          'span',
          { className: 'dsh-tt-tab__icon', 'aria-hidden': true },
          h(
            'svg',
            { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none' },
            h('path', {
              d: 'M2.5 3.5h11v7h-6l-3 2.2v-2.2h-2z',
              stroke: 'currentColor',
              strokeWidth: 1.2,
              strokeLinejoin: 'round',
            }),
          ),
        ),
        h('span', { className: 'dsh-tt-tab__label' }, t('bar.conversation')),
      )

      const toolTabs = openTools.map((tool) =>
        h(
          'button',
          {
            key: tool.id,
            type: 'button',
            className: 'dsh-tt-tab',
            'data-tool-id': tool.id,
            'data-active': activeId === tool.id ? 'true' : 'false',
            title: t('bar.drag'),
            onPointerDown: (event) => startDrag(event, tool),
            onClick: () => activateTab(tool.id),
          },
          tool.icon === null
            ? null
            : h('span', { className: 'dsh-tt-tab__icon', 'aria-hidden': true }, tool.icon),
          h('span', { className: 'dsh-tt-tab__label' }, toolTitle(tool)),
          h(
            'span',
            {
              className: 'dsh-tt-tab__close',
              role: 'button',
              tabIndex: -1,
              title: formatTitle(t, 'bar.close', { title: toolTitle(tool) }),
              'aria-label': formatTitle(t, 'bar.close', { title: toolTitle(tool) }),
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => {
                event.stopPropagation()
                closeTab(tool.id)
              },
            },
            '\u00d7',
          ),
        ),
      )

      const bar = h(
        'div',
        {
          className: 'dsh-tt-bar',
          style: rect === null ? { left: 0, width: 0 } : { left: `${rect.left}px`, width: `${rect.width}px` },
          role: 'tablist',
          'aria-label': t('bar.add'),
        },
        h(
          'div',
          { className: 'dsh-tt-strip' },
          conversationTab,
          ...toolTabs,
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-tt-add',
              ref: addRef,
              title: available.length === 0 ? t('bar.addEmpty') : t('bar.add'),
              'aria-label': t('bar.add'),
              onClick: () => setMenuOpen((open) => !open),
            },
            '\uff0b',
          ),
        ),
        menuOpen
          ? h(
              'div',
              {
                className: 'dsh-tt-menu',
                ref: menuRef,
                onClick: (event) => event.stopPropagation(),
              },
              available.length === 0
                ? h(
                    'div',
                    { className: 'dsh-tt-menu__empty' },
                    h('div', null, t('bar.addEmpty')),
                    h('div', null, t('bar.addHint')),
                  )
                : available.map((tool) =>
                    h(
                      'button',
                      {
                        key: tool.id,
                        type: 'button',
                        className: 'dsh-tt-menu__item',
                        onClick: () => {
                          setMenuOpen(false)
                          publicApi.add(tool.id)
                        },
                      },
                      h('span', null, toolTitle(tool)),
                      tool.description === ''
                        ? null
                        : h('span', { className: 'dsh-tt-menu__desc' }, tool.description),
                    ),
                  ),
            )
          : null,
      )

      const sheetStyle =
        rect === null
          ? { display: 'none' }
          : {
              left: `${rect.left}px`,
              top: `${rect.top + BAR_HEIGHT}px`,
              width: `${rect.width}px`,
              height: `${Math.max(0, rect.height - BAR_HEIGHT)}px`,
            }

      const pageSize = rect === null ? { width: 0, height: 0 } : { width: rect.width, height: Math.max(0, rect.height - BAR_HEIGHT) }

      const sheet = h(
        'div',
        {
          className: 'dsh-tt-sheet-layer',
          style: sheetStyle,
          'data-hidden': sheetVisible ? undefined : 'true',
          'data-top-tools-sheet': '',
        },
        ...openTools.map((tool) =>
              h(
                'div',
                {
                  key: tool.id,
                  className: 'dsh-tt-page',
                  'data-active': activeId === tool.id ? 'true' : undefined,
                  'aria-hidden': activeId === tool.id ? undefined : 'true',
                  'data-tool-id': tool.id,
                },
                tool.chrome === null
                  ? null
                  : h(
                      'div',
                      { className: 'dsh-tt-page-chrome' },
                      h(tool.chrome, {
                        size: pageSize,
                        active: activeId === tool.id,
                        toolId: tool.id,
                        ctx: runtime.ctx,
                        t,
                      }),
                    ),
                h(
                  'div',
                  { className: 'dsh-tt-page-body' },
                  h(tool.Component, {
                    size: pageSize,
                    active: activeId === tool.id,
                    toolId: tool.id,
                    open: activateTab,
                    close: closeTab,
                    activate: activateTab,
                    ctx: runtime.ctx,
                    t,
                  }),
                ),
              ),
            ),
        activeId === null
          ? h(
              'div',
              { className: 'dsh-tt-empty' },
              h('div', { className: 'dsh-tt-empty__title' }, t('bar.empty.title')),
              h('div', { className: 'dsh-tt-empty__hint' }, t('bar.empty.hint')),
            )
          : null,
      )

      return h(React.Fragment, null, bar, sheet)
    }

    // ── 插件入口 ────────────────────────────────────────────────────────────
    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        runtime = { ctx, t, layout: ctx.layout }

        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'top-tools: 字典')
        ctx.effect(() => installStyles(), 'top-tools: 顶栏样式')

        // 注册表：cordis 服务 + window 镜像（后者给不走服务注入的插件用）
        ctx.effect(() => {
          const dispose = typeof ctx.reflect?.provide === 'function' ? ctx.reflect.provide('topTools', publicApi) : undefined
          window.__dshTopTools = publicApi
          window.dispatchEvent(new CustomEvent(READY_EVENT))
          return () => {
            if (typeof dispose === 'function') dispose()
            if (window.__dshTopTools === publicApi) delete window.__dshTopTools
          }
        }, 'top-tools: 注册表服务')

        // 顶栏 + 工具页浮层：一个常驻座位
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'dsh-top-tools', order: -100 }, TopToolsLayer),
        )
      },
    }
  },
})
