[以下内容由deepseek harness编写]

# dsh-top-tools（顶部工具台）

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）桌面端加一条**窗口顶部的常驻页签栏**：
第一个页签固定是「对话」，其余页签是**工具页**——整页铺满的功能页，专门放对话栏里装不下的东西
（3D 模型、知识图谱、数据看板、可视化大屏……）。

工具页由插件注册，"注册一行就能上栏"；页签可以由用户添加、关闭、拖动排序，顺序与上次选中的页签都会记住。

## 长什么样

```
┌──────────────────────────────────────────────────────────────┐
│  [💬 对话]  [画布演示 ×]  [知识图谱 ×]  ＋                     │  ← 顶栏（44px）
├──────────┬───────────────────────────────────────────────────┤
│          │                                                   │
│  侧栏     │        当前工具页（整页铺满，随意画）               │
│          │                                                   │
└──────────┴───────────────────────────────────────────────────┘
```

- 「对话」点一下就回到原生对话页；
- 「＋」列出**所有已注册工具**，点一个就加签并打开；
- 页签上 `×` 关闭；按住页签左右拖可以换位置；
- 打开「插件」「自动化任务」这类全局面板时，工具页自动让开，不抢画面。

## 为什么能"切走再切回状态还在"

工具页**不用** `main` 槽（那是 keyed 面板，owner 只渲染当前 key，切走就卸载）。
它们挂在 `shell.overlay` 这个帧级浮层上，从启动到关窗一直挂载，切换只做 `visibility` 显隐。
所以页面里的滚动位置、输入框内容、动画进度、WebGL 上下文都原样保留。
浮层里的页面需要自己算尺寸，插件已经量好并作为 `size` 传进来。

## 给其他插件用：注册一个工具页

在任意插件的**浏览器半**（`client.js`）里：

```js
window.__dshTopTools.register({
  id: 'my-plugin:knowledge-graph',   // 必填，全局唯一，不能叫 conversation
  title: '知识图谱',                  // 页签标题，也可以传 () => '知识图谱'
  icon: null,                        // 可选：React 节点
  order: 100,                        // 可选：在「＋」列表里的排序
  description: '实体关系浏览',          // 可选：在「＋」列表里的一行说明
  Component: KnowledgeGraphPage,     // 必填：页面组件
  chrome: GraphToolbar,              // 可选：页面顶部的工具栏
  onActivate: ({ ctx }) => {},       // 可选：切到前台
  onDeactivate: ({ ctx }) => {},     // 可选：切到后台（页面没卸载，可在这里暂停动画）
})
```

或者走 cordis 服务：`inject: ['topTools']` 后 `ctx.topTools.register(...)`。
如果注册时工具台还没启动，监听 `window` 事件 `dsh-top-tools:ready` 再注册（或直接轮询 `window.__dshTopTools`）。

### 页面组件拿到的 props

| 名字 | 含义 |
| --- | --- |
| `size` | `{ width, height }`：容器像素尺寸，随侧栏/窗口拖拽实时更新 |
| `active` | 当前是否在前台 |
| `toolId` | 自己的 id |
| `open(id)` / `activate(id)` | 切到某个工具页 |
| `close(id)` | 关闭某个页签 |
| `ctx` | 宿主客户端 cordis 上下文（想用 sessions / locale / layout 等就用它） |
| `t` | 本插件命名空间的翻译函数 |

容器是 `100%` 铺满、无内边距、无对话样式污染的普通 div：canvas / WebGL / 图表库直接按 `size` 画就行；
需要自己滚动的页面自己在页面内开滚动容器。

## 机制与边界

- 全部用官方扩展点：`shell.overlay` 座位、`layout` 服务、`locale`、主题 token（`--dsw-alias-*`）。
- **顶栏的宽度 = 中列宽度**：右侧产物栏一开，顶栏就在右栏左边缘停住，不盖右栏自己的头部（那里有收起按钮）。
- 让位只有一件事：给量到的中列元素写 `padding-top: 44px` 内联样式（注销时清掉）。
  不重排帧网格，也不靠 CSS 选择器猜结构；侧栏、右栏、底部面板完全不动。
  右栏全屏时顶栏隐藏、内边距归零。DSH 若改了 `data-shell-overlay` / `data-rightbar-col` 标记，
  顶栏会退化成宽 0 或压住中列顶部，但不会崩溃。
- 隐藏是用 `display:none`（浮层）+ `visibility:hidden`（页面），React 组件不卸载；
  后台要不要继续跑动画由页面自己决定（`onDeactivate` / `onResume` 思路）。
- 状态只存在浏览器 `localStorage`（键 `dsh.top-tools.v1`：`{ open: string[], active: string | null }`），不上传。
- 只保证 **DSH 桌面端 0.2.2-rc.5**；浏览器 Web GUI 未适配。

## 目录

```
dsh-top-tools/
├── package.json        # dsh.client 声明 + bundle patch
├── index.js            # 宿主半（空 apply，只为让 Loader 有一行）
├── client.js           # 浏览器半：顶栏、页签、工具页浮层、注册表
├── cordis.patch.yml    # profile 层插入一行
├── locale/zh.json      # 插件元数据（设置 → 插件 里显示的名字与说明）
└── locale/en.json
```

## 安装 / 卸载

<!-- dsh-plugin-upload:install:start -->

从 npm 下载：

```bash
npm install dsh-top-tools
```

在 DSH 中安装并启用（DSH 会通过 npm registry / pnpm 把包装进当前 profile）：

```bash
plugin_manager install_bundle target="dsh-top-tools"
plugin_manager set_plugin target="include:dsh-top-tools" enabled=true
```

安装后如界面未刷新，重开 DSH 窗口或刷新页面。

npm 页面：<https://www.npmjs.com/package/dsh-top-tools>

<!-- dsh-plugin-upload:install:end -->
