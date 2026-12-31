-- ============================================================================
-- R01_ZERO_DROP 掉零块逐行前后值预览（只读，界面「修复前 / 修复后」对比用）
-- 参数：
--   {start_time}  {end_time}    与检测一致的窗口
--   {key_filter}                额外过滤，形如 "AND src.meter_id IN (17,18)"，无则留空
--   {block_filter}              只预览某一块，形如 "AND z.meter_id = 17 AND z.segment = 0
--                               AND z.report_time >= '2026-12-28 22:00:00'"，无则留空
--   {positive_min}              有效读数下限
--
-- 算法：块内第 k 行（k = 1..N）= A + (B - A) * k / (N + 1)
--       A = 前锚点值、B = 后锚点值、N = 该块异常行数。
--
-- 说明：LEAD 在同一 g（同组多行）上结果不确定，所以先在「组末行」上算 LEAD，
--       再用 MAX(CASE WHEN 组末行 ...) 传播到组内所有行。
--       别名约定：最内层子查询别名固定为 src，{key_filter} 里请用 src.xxx 限定列。
-- ============================================================================
SELECT
    z.meter_id,
    z.point_code,
    z.segment,
    z.report_time,
    z.before_value,                                                 -- 修复前值
    CAST(ROUND(z.anchor_value + (z.next_value - z.anchor_value) * z.k / (z.block_rows + 1), 2)
         AS DECIMAL(16, 2)) AS after_value,                         -- 修复后值
    z.anchor_value,                                                 -- 前锚点 A
    z.next_value,                                                   -- 后锚点 B
    z.block_rows,                                                   -- 异常行数 N
    z.k,                                                            -- 块内第 k 行
    CAST(ROUND(z.before_value, 2) AS DECIMAL(16, 2)) AS before_round,
    CAST(ROUND((z.anchor_value + (z.next_value - z.anchor_value) * z.k / (z.block_rows + 1))
               - z.before_value, 2)
         AS DECIMAL(16, 2)) AS delta_value,                         -- 修复后 - 修复前（增量，正数为补上去的电量）
    ROUND(z.before_value * 100 / NULLIF(z.anchor_value, 0), 4) AS before_ratio   -- 修复前/前锚点(%)
FROM (
    SELECT
        y.meter_id,
        y.point_code,
        y.segment,
        y.report_time,
        y.point_value AS before_value,
        y.g,
        y.k,
        y.block_rows,
        y.anchor_value,
        MAX(CASE WHEN y.is_group_tail = 1 THEN y.lead_anchor END) OVER (
            PARTITION BY y.meter_id, y.point_code, y.segment, y.g
        ) AS next_value
    FROM (
        SELECT
            x.meter_id,
            x.point_code,
            x.segment,
            x.report_time,
            x.point_value,
            x.g,
            x.idx,
            x.idx - 1                 AS k,
            x.grp_cnt - 1             AS block_rows,
            x.anchor_value,
            CASE WHEN x.idx = x.grp_cnt THEN 1 ELSE 0 END AS is_group_tail,
            LEAD(x.anchor_value, 1, NULL) OVER (
                PARTITION BY x.meter_id, x.point_code, x.segment ORDER BY x.report_time
            ) AS lead_anchor
        FROM (
            SELECT
                w.meter_id,
                w.point_code,
                w.segment,
                w.report_time,
                w.point_value,
                w.g,
                w.idx,
                w.grp_cnt,
                MAX(CASE WHEN w.idx = 1 THEN w.point_value END) OVER (
                    PARTITION BY w.meter_id, w.point_code, w.segment, w.g
                ) AS anchor_value
            FROM (
                SELECT
                    v.meter_id,
                    v.point_code,
                    v.segment,
                    v.report_time,
                    v.point_value,
                    v.g,
                    ROW_NUMBER() OVER (
                        PARTITION BY v.meter_id, v.point_code, v.segment, v.g
                        ORDER BY v.report_time
                    ) AS idx,
                    COUNT(1) OVER (
                        PARTITION BY v.meter_id, v.point_code, v.segment, v.g
                    ) AS grp_cnt
                FROM (
                    SELECT
                        src.meter_id,
                        src.point_code,
                        src.segment,
                        src.report_time,
                        src.point_value,
                        SUM(CASE WHEN src.point_value > {positive_min} THEN 1 ELSE 0 END) OVER (
                            PARTITION BY src.meter_id, src.point_code, src.segment
                            ORDER BY src.report_time
                            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                        ) AS g
                    FROM dwi_eo_energy_point_data src
                    WHERE src.report_time >= '{start_time}'
                      AND src.report_time <  '{end_time}'
                      AND src.power_direct = 1
                      AND src.segment IS NOT NULL
                      AND src.point_value IS NOT NULL
                      {key_filter}
                ) v
            ) w
        ) x
    ) y
) z
WHERE z.g > 0                    -- 排除窗口开头无前锚点的掉零块
  AND z.block_rows > 0           -- 该组含异常行
  AND z.k > 0                    -- 只要异常行（idx=1 是锚点本身）
  AND z.next_value IS NOT NULL   -- 有后锚点
  AND z.next_value > z.anchor_value   -- 计数器未清零/倒退
  {block_filter}
ORDER BY z.meter_id, z.point_code, z.segment, z.report_time;
