# PackLeader 代码审查报告（2026-12-16）

分支 `2.1`，审查基线提交 `e0f7958`。审查方式：按模块通读 `src/core`、`src/tools`、`src/llm`、`src/host.ts`、`src/cli.ts`，并抽查 `ui-web` 事件处理与历史请求部分；只读，未改动文件。
验证基线：`node --disable-warning=ExperimentalWarning --test test/*.test.ts`。

状态说明：
- **已修复**：本轮（`e0f7958`）已改完并提交。
- **待修**：截至 `e0f7958` 仍存在，行号按该提交核过。

---

## 本轮已修复

### 缓存命中率虚高（与官方平台账单不一致）
- **位置**：`ui-web/src/App.tsx`（底栏）、`ui-web/src/components/Menus.tsx`（ContextCard）、`src/core/loop.ts`（`compactNow()`）、`src/host.ts`（`sessionUsage` / `onUsage`）、`src/core/audit.ts`（`writeSources`）
- **成因 1（口径）**：前端「缓存命中」用的是**最近一次调用**的 `latestCacheRead / latestPrompt`。最后一次调用的 prompt 里几乎全是重复前缀（如 148.0k / 147.3k），显示 99.5%。官方平台是**区间累计**：`累计 cacheRead ÷ 累计 prompt`。
- **成因 2（漏计量）**：`compactNow()` 的两次摘要 `llm.chat()`（前缀复用 + 降级转写）既不写 `llm/usage` 也不记 audit；而那次恰恰是基本未命中缓存的大调用（102k prompt 只命中 16k）。核对官方与本地账本差额（`prompt +98,706 / cacheRead +16,384 / completion +4,082`）补上后累计 = `3,945,856 / 4,386,353 = 89.96%`，与官方一致。
- **修复**：
  - 摘要调用用量挂在 `compaction/summary.usage`（不新增 `llm/usage`，避免污染 `latestPrompt` / 上下文锚点），`host.sessionUsage()` 累加、`audit.writeSources()` 投影进 `llm_calls`；
  - 前端底栏与上下文卡统一改为本会话累计口径（分母 `cacheRead>prompt` 时取 `cacheRead+prompt` 兜底）；
  - host 推 `context-usage` 时附带 `totalCalls/totalPrompt/totalCompletion/totalCacheRead/totalCacheWrite`，前端调用结束即刷新。
- **遗留**：历史会话里已落盘的那条 `compaction/summary`（无 `usage` 字段）无法回溯补上，仅影响该老会话约 1~2 个百分点；新会话起完整。

---

## 高优先级（应先修）

### 1. 强制解锁后，旧 run 迟到的 turn-end 会清掉同会话新一轮的运行态
- **位置**：`src/host.ts:1226-1233`（正常结束）、`1244-1252`（异常结束）与 `1412-1423`（stopWatchdog）。
- **触发**：点停止后，有工具 20 秒内不响应中止，watchdog 删除 `activeRuns` 并发送 `turn-end(cancelled)`；此时用户立刻在同一会话发新消息，`startTurn` 正常开新一轮。
- **后果**：旧 run 稍后结束（或被 abort 抛错），`try/catch` **无条件**再发一条 `turn-end`（甚至 `error`）。`finally` 中有 `activeRuns.get(sid) === run` 保护（`1255`），但 `try`、`catch` 中那两处没有。前端收到 `turn-end` 就结束运行态，新一轮仍在跑却显示已结束；旧 run 还会与新 run 并发写同一个 `session.jsonl`，可能丢事件。
- **建议**：把 `1226` 和 `1244-1252` 两处 `send` 包进 `if (activeRuns.get(sid) === run)`；watchdog 也应把 `run` 标记为 superseded 并真正中止工具。
- **验证**：单测里模拟一个永不 resolve 的工具 → 调 `abort` → 等 20s watchdog 发 `turn-end` → 再 `send` 新消息 → 让旧工具 resolve，观察是否再收到第二条 `turn-end`。

### 2. SSE 跨分块的 CRLF 会让流式输出一直延迟到流结束
- **位置**：`src/llm/openai.ts:405-414`。
- **触发**：网关使用 `\r\n\r\n` 分隔事件，且 TCP 分包恰好把 `\r` 和 `\n` 分到两个 chunk（很常见）。
- **后果**：`replace(/\r\n/g,'\n')` 只作用于本次 decode 的字符串，跨块的 `\r` 和 `\n` 拼不回；`buffer.indexOf('\n\n')` 在整个流期间都找不到分隔符，事件堆积到 EOF 才被消费（界面看起来停止响应、结束瞬间全部出现），超长流还会让 buffer 不断增长。
- **建议**：在拼接后的 `buffer` 上归一化，或统一用 `/\r?\n\r?\n/` 查找并记住分隔符长度。
- **验证**：用本地 node HTTP 服务按 1 字节切块写 `data: {...}\r\n\r\n`，走 `OpenAiClient` 测流式回调时机。

### 3. SSRF 防护有两处可绕过，调试开关在重定向时失效
- **位置**：`src/tools/web.ts:230-247`（`blockedFetchReason`）、`184-207`（`isBlockedIPv6`）、`293-314`（重定向循环）。
- **触发与后果**：
  - `blockedFetchReason` 先 `lookup` 校验，随后 `fetch` 自己再解析一次，因此 DNS rebinding（TTL=0 先返公网 IP、再返 127.0.0.1）可绕过；
  - `isBlockedIPv6` 未覆盖 NAT64 `64:ff9b::/96`、6to4 `2002::/16`、Teredo `2001:0::/32` 这些内嵌 IPv4 的段；
  - 重定向跳转时调用 `blockedFetchReason(nextUrl)` 没有传 `{allowPrivate}`（`313`），而入口传了（`287`），所以 `PL_WEB_ALLOW_PRIVATE=1` 调试本机服务遇 302 立刻被拒（功能不一致）；
  - `for (let hop = 0; hop <= 5; hop++)` 实际发 6 次请求，与报错文案「超过上限（5）」不符。
- **建议**：用自定义 `lookup` 或 dispatcher 固定解析结果，或连接后校验 socket 远端地址；补齐 IPv6 段；明确重定向处的 `allowPrivate` 语义；跳数计数从 1 起。
- **验证**：对 `blockedFetchReason` 直接跑 `2002:7f00:1::`、`64:ff9b::7f00:1` 断言应返回拒绝。

### 4. 危险命令清单漏掉 Windows 主要删除命令，full 档会直接放行
- **位置**：`src/core/policy.ts:22-34`（`DANGERS`，`gate()` 的 `100` 行决定 full 档是否弹审批）。
- **触发**：`Remove-Item -Recurse -Force C:\x`、`rd /s /q D:\data`、`del /f /s /q` 均不匹配任何模式；`rm -r -f /`（两个 flag 分开写）不中第一条，也不满足第二条；`DELETE FROM "s"."t"` / `DELETE FROM db.t` 因 `\w+` 不匹配也不中。
- **后果**：这是 Windows 桌面应用，full 模式下上述破坏性操作不弹审批（与注释「full 档一律问一次」矛盾）。
- **建议**：补 PowerShell/CMD 删除、`rm` 拆开 flag、`DELETE FROM` 放宽为「出现 `DELETE FROM` 且无 `WHERE`」等。
- **验证**：对 `dangerOf('Remove-Item -Recurse -Force C:\\x')`、`dangerOf('rm -r -f /')`、`dangerOf('DELETE FROM "s"."t"')` 断言非 null。

### 5. `cli.ts` 的 baseURL 优先级仍与 apiKey 不一致
- **位置**：`src/cli.ts:149-155` 对比 `142-148`。
- **触发**：机器上设了 `DEEPSEEK_BASE_URL`（其他工具常见），同时在界面里配过端点/Key。
- **后果**：apiKey 取 config.json 的 Key，baseURL 却取 `DEEPSEEK_BASE_URL`，导致 Key 和端点错配（与之前修掉的 401 同类问题，只是发生在 baseURL 一侧）。
- **建议**：将 `env('DEEPSEEK_BASE_URL')` 移到 `providerUrl` 之后，`baseExplicit` 同步调整。

### 6. `fork` 出的会话会失去撤销能力和附件
- **位置**：`src/core/session.ts:457-506`（`fork`）；`src/core/attach.ts:62-79`。
- **后果**：
  - `fork` 不复制 `ckpt/<id>`，分叉会话点「撤销」永远提示没有可撤销改动；
  - 附件 `path` 是绝对路径并指向 `files/<源会话id>/...`，分叉后仍指向原会话；删除原会话后（`Session.remove` 会 `rm files/<id>`），分叉会话历史图片静默消失。
- **建议**：`fork` 时复制（或按 `parentSession` 回落查找）`files/` 与 `ckpt/`，或把附件存相对文件名按当前会话解析。
- **验证**：`Session.fork` 后查 `<data>/ckpt/<newId>` 与 `files/<newId>` 是否存在。

### 7. 同名附件跨轮会互相覆盖；复制失败被静默忽略
- **位置**：`src/core/attach.ts:69-79`（`${String(i).padStart(2,'0')}-${name}`）。
- **触发**：第 1 轮拖入 `a.txt`，第 2 轮又拖入另一个同名文件（`a.txt`）。
- **后果**：两轮都落在 `01-a.txt`，第 2 轮覆盖第 1 轮。文本类因已内联影响不大，但图片和其他「只记路径」的附件会让历史消息看到新文件内容。另外 `copyFile(...).catch(() => undefined)` 失败时仍把附件推进 `attachments`，路径不存在却显示「已保存到…」。
- **建议**：落盘前探测目标是否存在并递增后缀；复制失败时跳过并记入提示。
- **验证**：连续两轮 `ingestFiles` 同名文件看目录里是否只剩一个 `01-a.txt`。

### 8. 无法清空已保存的 API Key
- **位置**：`src/host.ts:2031-2036`（`key` 空串＝保持原值）。
- **后果**：把某家从带鉴权的端点改为免鉴权端点（本地 llama.cpp / 免鉴权网关）后，旧 Authorization 仍会被发出，有的网关会直接 401；用户只能删掉整家供应商重建。
- **建议**：加一个显式 `clearApiKey: true` 标志（界面「清除 Key」按钮）。

---

## 中低优先级 / 体验与健壮性问题

9. **`src/llm/adapters.ts:313` 的 `cur.name += tc.function.name`**：有的 OpenAI 兼容网关在每个 delta 里都重复带完整 `name`，会把工具名拼成 `readread` 并导致找不到工具。改成 `if (!cur.name)` 才赋值更稳。
10. **`src/host.ts:2623-2625` 退出流程**：先 `await Promise.allSettled(activeRuns...)`（无超时）再 `jobManager.killAll()`；若某个工具不响应 abort / 后台作业还在跑，host 进程关不掉，而 GUI 已退出。建议先 `killAll()` 并给 `allSettled` 加超时兜底。
11. **`src/core/checkpoint.ts:108-129` 快照保留策略**：`cutoff = currentTurn - keepTurns` 且删 `turn <= cutoff`，实际保留 `keepTurns + 1` 轮（124 行注释写的是 keepTurns 轮），差一；并且被剪掉的轮次用 `undo --turn N` 只会得到「没有可撤销改动」，用户无感知。`115-122` 行对非数字目录名依赖 manifest，`Number(name.split('-')[0])` 若目录名以数字开头但并非 `<turn>-...` 格式会误判（如 `12-backup` 会被当成 turn 12 直接删，不进 manifest 分支）。建议直接用 manifest 的 `turn` 判。
12. **`src/core/session.ts:732-737` `deriveMessages` 选最新 `compaction/summary` 时未按 `maxSeq(throughSeq)` 过滤**：同函数另两处（`741-743`）都有过滤。当前靠 seq 单调性不触发，是一处防御性缺口。
13. **`src/tools/fs.ts:319-341` 的 `write` 不保留原文件 CRLF/BOM（仅 `.ps1` 补 BOM）**：模型 read 后 write 回去会让整个 CRLF 文件变 LF，git diff 满屏。建议写前探测原文件换行风格。
14. **`src/core/policy.ts:70-73` 的 `inside()` 用 `rel.startsWith('..')`**：workspace 内合法名字以 `..` 开头（如 `..env`）会被误判越界，guarded 档拒绝写入。应判 `rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)`。
15. **`src/host.ts:2428-2431` 的 `history-slice` 找不到会话时只 `break`，不回 `requestId` 响应**：若前端按 requestId 等回包会一直等。注：当前 `ui-web` 已不再发送 `history-slice`（改走 readmodel / `history-index` / `history-turn`），影响面仅剩旧客户端。
16. **`src/core/session.ts:29-51` 的 `readImageBase64Cached` 用同步 `readFileSync`**：每轮 `deriveMessages` 对每张历史图在主线程同步读文件，host 是单线程 stdio，会卡住其他命令响应；缓存只按条数（48）无字节上限。

---

## 已核查、未发现问题的地方

- SSE 的 CRLF 归一化在单块内正确；`Anthropic` 的 `tool_result` 合并、`Responses` 的 `output_item` 去重有防重入保护；
- `settings.providersOf` / `saveSettings` 的「顶层快照回填」与 `providers` 整份替换、`provider-remove` 的 active 回落逻辑自洽；
- `RepeatToolGuard`、`readBodyCapped`、`expandIPv6`（含 `::ffff:`、内嵌 v4）实现是正确的；
- CLI 的 apiKey 优先级顺序、日志目录统一、`deriveMessages` 对孤儿 tool_call/tool 的修补（`MISSING_TOOL_RESULT`）均按预期生效。