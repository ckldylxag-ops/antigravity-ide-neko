# Gemini 猫娘观察台 · Antigravity IDE Observer (`antigravity-ide-neko`)

> 专为 **Google Antigravity IDE**（及安装 Antigravity 扩展的 **VS Code**）打造的**原生无侵入** Gemini 猫娘陪伴挂件、底部状态栏统计胶囊、上下文深度观察窗与 18 周每日 Token 热力图扩展。

本扩展参考并致谢开源项目 [`yunjuanyunshu114-byte/antigravity-observer`](https://github.com/yunjuanyunshu114-byte/antigravity-observer)（MIT 许可），采用标准 VS Code Extension API（`.vsix`）实现：**不修改 IDE 核心文件、不注入 `app.asar`、不触发 `[Unsupported]` 校验警告、IDE 升级不丢失**。

---

## 📸 效果展示

> 以下展示内置双套默认皮肤的五帧表情差分，以及核心互动气泡与上下文观察窗效果（交互与观察窗参考截图复用自上游 MIT 开源项目 [`antigravity-observer`](https://github.com/yunjuanyunshu114-byte/antigravity-observer)；本扩展以原生 `.vsix` 形态提供 Windows 全屏透明独立浮窗、IDE 侧边栏面板、底部状态栏胶囊与 18 周热力图）。

### 双套默认皮肤 · 五帧表情差分总览

<div align="center">
  <img src="./docs/screenshots/08-frames-palette.png" alt="两套内置默认皮肤五帧表情差分浅深主题对比" width="92%" /><br />
  <sub><b>经典紫瞳（<code>purple</code>）与粉金异瞳（<code>heterochromia</code>）</b>在深色 / 浅色主题下的五帧统一基底表情差分对比</sub>
</div>

| 差分状态 | 标识 | 触发场景 |
| :--- | :--- | :--- |
| **静默待机** | `idle` | 平时柔和呼吸待机，透明抠图无遮挡 |
| **吃大米思考** | `eat` | AI 正在推理、生成回复或后台其他 IDE 窗口活跃思考中 |
| **戳一戳** | `xd` | 左键摸头触发 `><` 表情、原生高帧率 Q 弹弹簧回弹与离线 WAV 音效 |
| **呲牙笑彩蛋** | `grin` | 单轮对话完成或快速三连戳触发开心庆祝与彩蛋音效 |
| **确认提醒** | `wait` | 检测到任意窗口权限/命令/方案审查等待确认，弹出点击穿透琥珀提醒并响铃 |

---

## ✨ 功能特色

1. **默认开启「全 IDE / 全屏透明猫娘浮窗」（Windows 原生 WPF，零侵入）**
   - 启动 Antigravity IDE 即自动在右下角出现**仅含透明抠图猫娘本体**的悬浮挂件（无边框、无标题栏、无常驻文字、不占任务栏 / Alt+Tab）。
   - **原生高帧率 Q 弹点击交互**：采用与显示器刷新率同步的 `CompositionTarget.Rendering` + 高精度弹簧阻尼物理（60/120/144+ FPS），预加载立绘与音频，点击按压与连点回弹丝滑无卡顿。
   - **多窗口智能协同（绝不重叠、不丢状态）**：
     - **单猫娘焦点跟随模式（`single`，默认）**：同时开启多个 Antigravity IDE 窗口时，通过跨窗口锁与命名 Mutex 保证全屏仅显示 **1 个**浮动猫娘；自动跟随当前获得焦点的 IDE 窗口切换上下文与项目名，当所有 IDE 窗口都失焦（例如切到浏览器）时**自动复用上一个 Antigravity IDE 窗口焦点**；同时跨窗口聚合后台窗口的待确认（`wait`）与思考中（`eat`）状态，主窗口关闭后由其他窗口自动无缝接管。
     - **多窗口错位防重叠模式（`multi`，可在设置中切换）**：每个 IDE 窗口各自独立显示 1 个浮动猫娘，第 1 个默认右下角、第 2 个默认左下角（自动水平镜像朝内翻转）、更多窗口自动错位，按槽位独立记忆拖拽位置。
   - **全区域任意拖拽**：左键按住猫娘即可拖拽到 **Antigravity IDE 任意位置及多显示器任意角落**，自动记忆位置，拖到左侧自动水平翻转。
   - **摸头交互 & 临时独立气泡**：左键单击摸头触发 Q 弹按压、离线 WAV 音效、三连戳彩蛋，并在猫娘上方（靠顶时自动切到下方）弹出三段式思考气泡（用量条 → 随机/自定义台词 → 收起）；AI 待确认时弹出**完全点击穿透**的琥珀提醒气泡并响铃，绝不遮挡审批按钮；平时气泡隐藏，仅保留纯猫娘图。
   - **右键快捷菜单**：直接切换皮肤、调整大小、开关音效、归位默认角落、打开观察窗/热力图或隐藏浮窗。

2. **猫娘陪伴侧边栏 & 控制面板**
   - 侧边栏内同样支持无文字纯猫娘拖拽，并提供一键开关桌面浮窗、浮窗归位、完整设置抽屉（大小、透明度、气泡缩放、自定义 5 帧立绘与本地音频、自定义台词）及会话切换。

3. **底部状态栏紧凑胶囊**
   - 实时展示当前猫娘状态、模型简称、上下文占用 `%`、会话累计 Token、缓存命中率与中位生成速率 `tok/s`。
   - AI 等待确认时自动切换醒目琥珀警示背景，悬停查看完整 Markdown 遥测详情，点击直达上下文观察窗口。

4. **上下文深度观察窗口 & 18 周每日 Token 热力图**
   - **多会话切换**（自动标星匹配当前工作区的会话）。
   - **上下文拆解**：系统基准（Base）vs 活跃窗口净增长（Active Growth）、压缩次数、工具分类耗时/Token 占比、已加载 `SKILL.md` 清单、最重工具步骤 Top 5、高频读写文件 Top 5。
   - **18 周每日贡献热力图**：点击任意日期查看单日输入/缓存/输出/命中率/轮次/模型分布，并附带 `7 / 14 / 30 天` 详细数据表。

---

## 📦 安装方式（`.vsix`）

### 方式 1：在 Antigravity IDE / VS Code 界面中安装（推荐）
1. 打开 **Antigravity IDE**，按 `Ctrl+Shift+X`（macOS `Cmd+Shift+X`）打开扩展视图；
2. 点击右上角 `...`（更多操作）→ 选择 **从 VSIX 安装...（Install from VSIX...）**；
3. 选择本目录下的 `antigravity-ide-neko-1.1.0.vsix` 即可生效。

### 方式 2：命令行重新打包 / 安装
```bash
# 运行单元测试
node --test test/transcriptEngine.test.cjs test/overlayCoordinator.test.cjs

# 重新打包 .vsix（纯 Node.js，零外部依赖）
npm run package
```

> **提示**：为了获得类似原版「常驻聊天区旁」的陪伴体验，安装后可以按住侧边栏中的 **「猫娘陪伴窗」** 标题，将其直接拖放到右侧辅助侧边栏（Secondary Side Bar）的 Agent 对话面板下方！

---

## ⚙️ 可用配置项（设置中搜索 `antigravityNeko`）

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `antigravityNeko.appDataDir` | `""` | 自定义数据目录；留空自动探测 `~/.gemini/antigravity`、`~/.gemini/antigravity-ide` 等 |
| `antigravityNeko.pollIntervalMs` | `2000` | 本地 `transcript.jsonl` 增量轮询间隔（毫秒） |
| `antigravityNeko.showStatusBar` | `true` | 是否显示底部状态栏统计胶囊 |
| `antigravityNeko.showWaitNotification` | `true` | 检测到待审批/提问时是否弹出 IDE 通知 |
| `antigravityNeko.defaultContextWindow` | `0` | 手动覆写上下文上限 Token 数（`0` 为自动按模型与历史压缩点推断） |
| `antigravityNeko.matchWorkspaceFirst` | `true` | 是否优先关联当前打开工作区对应的活跃对话 |
| `antigravityNeko.enableFloatingOverlay` | `true` | 启动 IDE 时默认开启全屏透明猫娘浮窗（无文字纯猫娘，全区域自由拖拽，Windows） |
| `antigravityNeko.multiWindowOverlayMode` | `"single"` | 多 IDE 窗口协同策略：`single`（默认，全局仅 1 个猫娘智能跟随焦点，失焦复用上一 IDE 焦点并聚合后台状态）或 `multi`（每窗口独立猫娘，第 1 个右下角、第 2 个左下角自动错位防重叠） |

---

## 🙏 开源协议与致谢

本项目基于 [MIT License](./LICENSE) 开源。视觉立绘（经典紫瞳与粉金异瞳五帧差分）、离线 WAV 音效、效果展示参考图及交互设计参考并复用了以下 MIT 开源项目：
- [`yunjuanyunshu114-byte/antigravity-observer`](https://github.com/yunjuanyunshu114-byte/antigravity-observer)
- [`subamanis/agy-cockpit`](https://github.com/subamanis/agy-cockpit)
- [`MeteorNOX/DeepSeek-Balance-Whale-Widget`](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)
- [`Void-LifeStream/dsh-gemini-kitten-widget`](https://github.com/Void-LifeStream/dsh-gemini-kitten-widget)
