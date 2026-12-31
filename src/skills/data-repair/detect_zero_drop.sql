-- ============================================================================
-- R01_ZERO_DROP 掉零块检测（只读，供定时巡检 / Archery 预览）
-- 参数：
--   {start_time}  {end_time}     检测窗口（左闭右开）
--   {key_filter}                 额外过滤，形如 "AND src.meter_id IN (17,18)"，无则留空
--   {positive_min}               有效读数下限，默认 0（即 point_value > 0 视为有效读数）
--   {threshold_ratio}            单步均摊增量占前锚点的百分比上限，超过标 STEP_TOO_LARGE
--
-- 分组思路（按「有效读数」切块）：
--   g = 该行之前（含本行）出现过的有效读数条数。
--   每条有效读数开启一个新组，紧随其后的若干 <=0 读数落在同一个 g 里；
--   g = 0 表示窗口开头就是掉零、无前锚点（标记 NO_PREV_ANCHOR，不修）。
--   重要：必须在保留全部正常组的前提下做 LEAD 取后锚点，再在外层过滤 block_rows > 0，
--        不能在 LEAD 之前用 HAVING COUNT(1) > 1 滤掉正常组，否则会跳到下一个掉零块的前锚点。
--
-- 别名约定：最内层子查询别名固定为 src，{key_filter} 里请用 src.xxx 限定列。
-- 说明：Archery 的 SQL 解析器不接受 WITH 语法，这里统一用嵌套子查询实现。
-- ============================================================================
SELECT
    x.meter_id,
    IFNULL(m.meter_name, '') AS meter_name,
    x.point_code,
    x.segment,
    x.power_direct,
    x.block_rows,                                               -- 异常行数 N
    x.block_start,                                              -- 异常块起始时间
    x.block_end,                                                -- 异常块结束时间
    x.anchor_time,                                              -- 前锚点时间
    x.anchor_value,                                             -- 前锚点值 A
    x.next_time,                                                -- 后锚点时间
    x.next_value,                                               -- 后锚点值 B
    ROUND((x.next_value - x.anchor_value) / (x.block_rows + 1), 2) AS step_value,  -- 每行均摊增量
    ROUND((x.next_value - x.anchor_value) / (x.block_rows + 1) * 100
          / NULLIF(x.anchor_value, 0), 4) AS step_ratio,                        -- 单步增量占锚点比例(%)
    CASE
        WHEN x.g = 0                                    THEN 'NO_PREV_ANCHOR'   -- 窗口开头无前锚点，需前扩窗口
        WHEN x.next_value IS NULL                       THEN 'NO_NEXT_ANCHOR'   -- 窗口尾部无后锚点，暂不修
        WHEN x.next_value <= x.anchor_value             THEN 'COUNTER_RESET'    -- 计数器清零/换表，不做均摊
        WHEN (x.next_value - x.anchor_value) / (x.block_rows + 1) * 100
             / NULLIF(x.anchor_value, 0) > {threshold_ratio}
                                                        THEN 'STEP_TOO_LARGE'   -- 单步过大，人工确认口径
        ELSE 'REPAIRABLE'
    END AS detect_status
FROM (
    SELECT
        b.meter_id,
        b.point_code,
        b.segment,
        b.power_direct,
        b.g,
        b.block_rows,
        b.block_start,
        b.block_end,
        b.anchor_time,
        b.anchor_value,
        LEAD(b.anchor_time, 1, NULL) OVER (
            PARTITION BY b.meter_id, b.point_code, b.segment ORDER BY b.g
        ) AS next_time,
        LEAD(b.anchor_value, 1, NULL) OVER (
            PARTITION BY b.meter_id, b.point_code, b.segment ORDER BY b.g
        ) AS next_value
    FROM (
        SELECT
            g.meter_id,
            g.point_code,
            g.segment,
            g.power_direct,
            g.g,
            MAX(CASE WHEN g.g > 0 AND g.idx_in_grp = 1 THEN g.report_time END)  AS anchor_time,
            MAX(CASE WHEN g.g > 0 AND g.idx_in_grp = 1 THEN g.point_value END)  AS anchor_value,
            SUM(CASE WHEN g.point_value <= {positive_min} THEN 1 ELSE 0 END)    AS block_rows,
            MIN(CASE WHEN g.point_value <= {positive_min} THEN g.report_time END) AS block_start,
            MAX(CASE WHEN g.point_value <= {positive_min} THEN g.report_time END) AS block_end
        FROM (
            SELECT
                s.meter_id,
                s.point_code,
                s.segment,
                s.power_direct,
                s.report_time,
                s.point_value,
                s.g,
                ROW_NUMBER() OVER (
                    PARTITION BY s.meter_id, s.point_code, s.segment, s.g
                    ORDER BY s.report_time
                ) AS idx_in_grp
            FROM (
                SELECT
                    src.meter_id,
                    src.point_code,
                    src.segment,
                    src.power_direct,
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
            ) s
        ) g
        GROUP BY g.meter_id, g.point_code, g.segment, g.power_direct, g.g
    ) b
) x
LEFT JOIN (
    SELECT id, MAX(name) AS meter_name
    FROM dim_eo_m_meter
    WHERE deleted = 0
    GROUP BY id
) m ON x.meter_id = m.id
WHERE x.block_rows > 0
ORDER BY x.meter_id, x.point_code, x.segment, x.block_start;
