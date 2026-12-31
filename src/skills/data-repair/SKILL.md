---
name: data-repair
description: 通过补数规则（R01_ZERO_DROP）巡检掉零读数块、预览前后对比并生成待审批工单 SQL（只读走 archery，写库一律走 Archery 网页工单人工审批）。
triggers: [补数, 掉零, 读数修复, 数据修复, repair]
---

# Data Repair（数据补数预览与工单工具）

本插件内嵌于 PackLeader：
- 可在 PackLeader 顶栏点击「数据补数」按钮直接打开可视化前后对比工作台；
- 也可在对话中或命令行调用 `repair_api.mjs` 执行只读检测、逐行预览与工单 SQL 生成。

## 安全红线

1. **只读查询复用 Archery 插件**：`detect` / `preview` 仅执行只读 SELECT，全程进 Archery 审计，绝不直连生产库。
2. **写库不自动化**：`render-apply` / `render-rollback` 仅渲染 SQL 与 `sha256` 指纹，由人工复核后提交 Archery 网页工单审批执行。
3. **参数白名单**：`--meters`、`--segment` 强制纯数字校验，杜绝拼接注入。

## 命令行用法

```powershell
# 1. 检测全租户掉零块
node "<skill-directory>/repair_api.mjs" detect `
  --db chujiang_dm --start "2026-12-28 00:00:00" --end "2026-12-31 00:00:00"

# 2. 逐行前后值预览（可附加 --html 导出静态对比页）
node "<skill-directory>/repair_api.mjs" preview `
  --db chujiang_dm --start "2026-12-28 00:00:00" --end "2026-12-31 00:00:00" --meters 17

# 3. 渲染待提交 Archery 工单的修复 SQL（含 batch_id 和 sql_digest）
node "<skill-directory>/repair_api.mjs" render-apply `
  --start "2026-12-28 00:00:00" --end "2026-12-31 00:00:00" --meters 17 --batch BAT20261231001

# 4. 渲染一键回滚 SQL
node "<skill-directory>/repair_api.mjs" render-rollback --batch BAT20261231001
```
