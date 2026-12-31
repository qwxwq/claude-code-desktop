# Claude Code Desktop

基于 **Electron + React + TypeScript** 打造的 Windows 桌面端 **Claude Code CLI** 图形界面客户端（适配 Anthropic 官方与 DeepSeek Anthropic 兼容接口），聚焦高可靠的任务执行、极速桌面截屏与本地办公文档读写导出体验。

## 核心特性

### 交互与效率
- **极速区域框选截屏**：集成原生 `fastcap.exe` 与预热透明浮层，支持工具栏按钮、`/screenshot` 指令或全局快捷键 `Ctrl+Shift+A` 一键隐藏主窗口并拖拽框选截屏。
- **排队发送与立即插队**：模型生成期间可继续输入排队；每条队列项自动冻结目录、模型与实际生效权限，支持撤回编辑、立即插队，以及任务失败或急停后的自动冻结保护。
- **双档模型切换与 1M 上下文**：提供 `Flash`（极速 + 原生视觉识图）与 `Pro`（旗舰纯文本深度推理）两档显式切换，顶栏实时展示当前单轮上下文占用（384k 自动压缩线 / 1M 上限）。
- **会话与检索增强**：空白会话自动去重与回收、跨会话全文检索、对话内 `Ctrl+F` 搜索、附件图片灯箱放大、Markdown / 数学公式（KaTeX）/ Mermaid 流程图渲染，以及单条回复零 Token 本地导出 Word / PDF。

### 安全与隐私隔离
- **工作区信任隔离**：未信任目录自动通过 `--setting-sources user` 隔离陌生仓库自带的 Hook 与 MCP，并由主进程按真实路径强制将全自动模式降级为 `acceptEdits`，杜绝跨目录越权与旧队列隐式升权。
- **私密临时会话**：支持 `--no-session-persistence` 不落盘会话记录、独立临时截图目录、不写入全局最近目录、桌面通知隐藏正文，并在结束时全链路擦除临时图像。
- **安全文件交互**：对正文识别到的脚本/可执行文件与快捷方式仅提供资源管理器定位，拦截直接执行与 UNC 路径访问。

### 内置桌面工具集（MCP `desktop-toolkit`）
- **文档读取 (`read_document`)**：支持 PDF（PyMuPDF + RapidOCR 自动离线 OCR 与分页降级）、Word（`.docx` 表格与回执）、Excel（按 `!ref` 物理行列坐标读取，保留原始高精度数值、隐藏格式与未缓存公式提示，支持超 60 列/250 行续读）、PPT（按 `presentation.xml` 真实播放顺序及独立 `.rels` 关联备注）与多编码文本。
- **办公文档导出 (`export_pdf` / `export_docx` / `export_excel` / `export_pptx`)**：内核级独占落盘防并发覆盖，导出失败或缺失回执自动拦截后续队列推进。
- **系统剪贴板与屏幕截取 (`read_clipboard` / `write_clipboard` / `capture_screen`)**：支持文本、文件路径与图片原生回传。

### 数据与执行可靠性
- **全局紧急停止**：支持托盘一键停止全部运行任务并冻结所有队列，急停覆盖普通队列、插队、重试和编辑重发全部路径。
- **跨项目上下文防串台**：每轮消息永久记录执行目录（`executionCwd`），目录丢失拒绝启动，换目录后旧任务迟到事件不污染新项目，跨目录重试/编辑严格隔离上下文与历史摘要。
- **原子持久化与崩溃恢复**：会话按文件拆分原子落盘 + 独立删除墓碑防复活，退出前收齐渲染端最新草稿并等待串行提交（磁盘满可重试或取消退出）；缓存清理核对全源引用并提供 7 天内部 `.trash` 回收区。

## 本轮文件变更与恢复

先在顶栏选择具体的本地项目目录。任务结束后，点击回复下方的「本轮变更」，查看新增、修改和删除的文件。文本可逐行查看差异，二进制文件显示大小。执行失败或中止后，已写入的文件也能审阅。

点击「恢复此文件」可将单个文件还原到任务开始时的磁盘内容，保留当时尚未提交的编辑，无需 Git。恢复新增文件会将它移出原位置。恢复前请先保存编辑器中的改动，并核对确认框内的工作目录和文件清单。

- **批量恢复**　只处理明确勾选的文件，未勾选时禁用。只有收到成功的原生 `Write` 或 `Edit` 回执，并且从起始版本重放操作得到的字节与结束时一致，才可勾选。内容吻合无法证明改动只来自 Agent。
- **逐个确认**　通过脚本写入、删除、二进制内容或缺少回执等未经核实的操作，每次只能恢复一项，需输入完整相对路径。写入前重新核对文件内容、身份、修改时间及父目录。遇到只读、替换、冲突或旧快照缺少身份信息时跳过。
- **找回原件**　移除或替换文件时会保留原件，原来打开它的编辑器随后保存到旧句柄的内容也能在备份中找回。可从审阅面板点击「打开目录」。同盘时保存在应用数据目录的 `claude-code-desktop/restore-backups`，异盘时使用工作区下的 `.claude-restore-<轮次 ID>` 并写入忽略规则。确认框会显示实际路径。**这些原件以明文独立保留，包括私密会话主动恢复时移出的原件。删除会话或清理快照不会删除它们，确认不再需要后请自行清理。**

- **范围**　比较工作目录内两次扫描的结果。其他程序同期写入的内容也可能出现。尚未保存的编辑、两次扫描之间曾被覆盖的中间版本、目录外的导出、权限、时间戳、空目录和 Git 暂存区不在恢复范围内。恢复需要支持硬链接的文件系统。
- **限制**　不扫描盘符根目录、用户主目录和网络共享。跳过链接、常见密钥文件、`.env*`、`.git`、`node_modules` 和部分构建目录。单次扫描最多 2 秒、5000 项、32 MiB，单文件最多 4 MiB。每轮最多存档 300 个文件，前后内容合计最多 24 MiB。点击「文件跟踪受限」可查看原因。
- **并发**　工作区有任务运行时暂停恢复。多个普通会话同时使用重叠目录时，对应轮次仅供审阅。涉及私密会话的并发轮次不存档。
- **保存**　普通会话仅将发生变化的文件内容通过 Electron `safeStorage` 加密保存在本机，最长保留 14 天，最多 60 轮、256 MiB。私密会话只保留在内存中，关闭会话后清除。无法加密或写盘时也只保存在内存中。内存快照最多 32 轮、64 MiB，退出应用后失效。

## 环境要求

- Windows 10 / 11 (x64)
- Node.js >= 20
- 本地已安装并可运行的 [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code)（在软件左下角「设置」中自动检测或指定路径）
- （可选）Python 3 + `pymupdf` + `rapidocr-onnxruntime`（用于高精度 PDF 目录提取与扫描件离线 OCR）

## 快速开始

```bash
# 安装依赖
npm install

# 开发模式运行
npm run dev

# 构建渲染进程与 Electron 主进程/MCP
npm run build

# 启动已构建的桌面端
npm start
```

### 离线打包为 Windows 目录版 (`release/win-unpacked`)

```bash
npm run build
npx electron-builder --win --dir --config.electronDist=node_modules/electron/dist --config.win.signAndEditExecutable=false
```

## 回归测试

在 Windows x64 上安装依赖后，从仓库根目录运行。测试使用合成文档和临时会话，模拟 CLI、剪贴板和截屏，不调用真实模型。已在 Node.js 24 下验证。

```powershell
# 177 项源码回归，无需打包
npm test

# 独立检查工作目录扫描、差异、存档和恢复
npm run test:review

# 构建后，用临时项目验证 Electron 加密快照、审阅界面和恢复结果
npx electron . --smoke-test --review-smoke

# 按上文完成构建和目录打包后，运行全部 180 项
npm test -- --check-package
```

完整检查还会比对开发构建与 `release/win-unpacked` 的文件内容、启动程序内嵌的 ASAR 校验值，以及打包后 MCP 的 PDF 分页读取。修改源码后请先重新构建和打包，再运行完整检查。

## 目录结构

```text
├── assets/                 # 图标资源与极速截屏工具 fastcap.exe
├── electron/               # Electron 主进程、预加载、CLI 桥接、存储、MCP 服务与文档导出
│   ├── main.ts             # 主窗口、托盘、全局快捷键与 IPC 调度
│   ├── claudeBridge.ts     # Claude Code CLI 子进程管理与流式协议解析
│   ├── mcpServer.ts        # 内置 desktop-toolkit MCP 服务器
│   ├── docExport.ts        # Word / Excel / PPT / PDF 本地导出引擎
│   ├── store.ts            # 会话原子持久化、删除墓碑与缓存清理
│   └── snipper.ts          # 预热透明框选截屏实现
├── tests/                  # 桌面端回归脚本与模拟测试数据
├── src/                    # React + TypeScript 前端界面
│   ├── App.tsx             # 会话、队列、工作区与主界面状态管理
│   ├── components/         # 侧边栏、设置弹窗、Markdown/Mermaid、工具调用卡片等
│   └── utils/              # 流式事件归约器 (streamReducer.ts)
└── Launch Claude Code Desktop.vbs  # Windows 无黑框静默启动脚本
```

## 常用快捷键

- `Ctrl + Shift + Space`：全局呼出 / 隐藏主窗口（可在「设置 > 常规与引擎 > 启用全局热键」中一键开关，避免与 IDE 快捷键冲突）
- `Ctrl + Shift + A`：全局区域框选截屏（跟随全局热键开关）
- `Ctrl + N`：新建会话
- `Ctrl + F`：当前对话内搜索（支持检索正文、引用、附件名、报错与工具参数/输出）
- `Ctrl + B`：折叠 / 展开侧边栏
- `Ctrl + ,`：打开设置弹窗（支持 `Esc` 快速关闭）
- `F2`（侧边栏聚焦会话项时）：重命名会话
