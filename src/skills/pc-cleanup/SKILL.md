# Windows 一键清理与优化（pc_cleanup）

面向 Windows 10/11 的本机安全清理与系统响应优化工具，基于内嵌 PowerShell 脚本运行，**零外部依赖**。

## 四大能力

1. **最近文件浏览记录（`recent`）**：资源管理器“最近使用”、跳转列表、Win+R 历史、地址栏/搜索框历史、打开/保存对话框历史、注册表 MRU。
2. **垃圾文件（`junk`）**：临时目录、浏览器缓存、回收站、崩溃转储、错误报告；可选 `advanced`（更新缓存/预读/缩略图/系统日志/UWP 缓存，需管理员）与 `devCaches`（npm/pip/yarn/gradle/go-build 缓存）。
3. **内存释放（`memory`）**：清空各进程工作集（`EmptyWorkingSet`），管理员权限下同时清理待机内存。
4. **系统配置优化（`optimize` / `aggressive`）**：
   - **标准优化（`optimize`）**：视觉/动画/菜单延迟、资源管理器防卡顿、后台减负、内核/网络调度、电源方案及外设防休眠。
   - **激进优化（`aggressive`）**：额外关闭小组件、Edge 常驻、P2P 更新、部分非必要服务、内存压缩、休眠等（有明确代价，须先向用户说明）。
   - **一键还原（`action=restore`）**：所有优化修改前均记录原值到 `optimize-backup.json`，可完整还原。

## 安全机制

- 仅清理硬编码固定路径，绝不递归扫描用户文档目录；跳过符号链接/联接点与最近 N 分钟内修改过的临时文件。
- 删除注册表项前自动 `reg export` 备份到 `<workDir>\regbackup`。
- 绝不触碰安全设置（Defender、防火墙、Windows Update、系统还原、UAC）。
- 完整操作日志写入 `<workDir>\logs\clean-*.log`（默认 `%LOCALAPPDATA%\pc-cleanup\logs`）。

## 工具用法与纪律

- `action=preview`（只读）：预览本次将执行的项目与预计可释放空间，**不做任何修改**。每次执行清理/优化前应先跑一次 `preview`。
- `action=clean`（修改）：实际执行清理/优化，**必须先征得用户同意后带 `allowMutating=true`**。不传任何类别开关时默认执行「浏览记录 + 垃圾文件 + 内存 + 标准优化」。
- `action=restore`（修改）：一键还原之前应用过的全部配置优化，**必须带 `allowMutating=true`**。
- `action=logs`（只读）：查看最近一次执行日志及是否存在可还原的优化备份。
- `elevate=true`：当前非管理员时触发 UAC 提权窗口执行（用于高级清理、待机内存及系统级注册表/服务优化），结束后自动回读日志。
- `aggressive=true` 与 `restartExplorer=true` 有明显副作用，**必须先向用户说明并获明确同意后再开启**。
