# Gemini 猫娘观察台 · Antigravity IDE Observer (`antigravity-ide-neko`)

> 专为 **Google Antigravity IDE**（及安装 Antigravity 扩展的 **VS Code**）打造的**原生无侵入** Gemini 猫娘陪伴挂件、底部状态栏统计胶囊、上下文深度观察窗与 18 周每日 Token 热力图扩展。

本扩展参考并致谢开源项目 [`yunjuanyunshu114-byte/antigravity-observer`](https://github.com/yunjuanyunshu114-byte/antigravity-observer)（MIT 许可），采用标准 VS Code Extension API（`.vsix`）实现：**不修改 IDE 核心文件、不注入 `app.asar`、不触发 `[Unsupported]` 校验警告、IDE 升级不丢失**。

---

## ✨ 功能特色

1. **默认开启「全 IDE / 全屏透明猫娘浮窗」（Windows 原生 WPF，零侵入）**
   - 启动 Antigravity IDE 即自动在右下角出现**仅含透明抠图猫娘本体**的悬浮挂件（无边框、无标题栏、无常驻文字、不占任务栏/Alt+Tab）。
   - **全区域任意拖拽**：左键按住猫娘即可拖拽到 **Antigravity IDE 任意位置（代码编辑区、终端、右侧 Agent 聊天区右下角）及多显示器任意角落**，自动记忆位置，拖到左侧自动水平翻转。
   - **摸头交互 & 临时独立气泡**：左键单击摸头触发 Q 弹按压、离线 WAV 音效、三连戳彩蛋，并在猫娘上方（靠顶时自动切到下方）弹出三段式思考气泡（用量条 → 随机/自定义台词 → 收起）；AI 待确认时弹出**完全点击穿透**的琥珀提醒气泡并响铃，绝不遮挡审批按钮；平时气泡隐藏，仅保留纯猫娘图。
   - **右键快捷菜单**：直接切换皮肤、调整大小、开关音效、归位右下角、打开观察窗/热力图或隐藏浮窗。

2. **猫娘陪伴侧边栏 & 控制面板**
   - 侧边栏内同样支持无文字纯猫娘拖拽，并提供一键开关桌面浮窗、浮窗归位、完整设置抽屉（大小、透明度、气泡缩放、自定义 5 帧立绘与本地音频、自定义台词）及会话切换。

2. **底部状态栏紧凑胶囊**
   - 实时展示当前猫娘状态、模型简称、上下文占用 `%`、会话累计 Token、缓存命中率与中位生成速率 `tok/s`。
   - AI 等待确认时自动切换醒目琥珀警示背景，悬停查看完整 Markdown 遥测详情，点击直达上下文观察窗口。

3. **上下文深度观察窗口 & 18 周每日 Token 热力图**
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
npm test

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

---

## 🙏 开源协议与致谢

本项目基于 [MIT License](./LICENSE) 开源。视觉立绘（经典紫瞳与粉金异瞳五帧差分）、离线 WAV 音效及交互设计参考并复用了以下 MIT 开源项目：
- [`yunjuanyunshu114-byte/antigravity-observer`](https://github.com/yunjuanyunshu114-byte/antigravity-observer)
- [`subamanis/agy-cockpit`](https://github.com/subamanis/agy-cockpit)
- [`MeteorNOX/DeepSeek-Balance-Whale-Widget`](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)
- [`Void-LifeStream/dsh-gemini-kitten-widget`](https://github.com/Void-LifeStream/dsh-gemini-kitten-widget)
