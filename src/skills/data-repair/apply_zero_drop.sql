-- ============================================================================
-- R01_ZERO_DROP 落地修复（写入，必须走 Archery 网页工单人工审批后执行）
-- 语句顺序：先写审计表（留 before/after），再用 INSERT INTO 覆盖点位表（Doris
--           Unique Key + MoW 表，整行覆盖即更新，无需 DELETE/UPDATE）。
-- 执行方式：本文件含多条语句，需按 util/SqlSplitter.split_sql_statements 拆分逐条执行；
--           Archery 工单里请拆成两条分别提交，先审计、后覆盖。
-- 参数：
--   {start_time} {end_time} {positive_min} {threshold_ratio} {key_filter} {block_filter}
--   {batch_id}   应用批次号（对应 dm_eo_data_repair_batch.batch_id，审计与回滚的锚点）
--   {rule_id}    规则ID，默认 R01_ZERO_DROP
--
-- 注意：修复值 = A + (B - A) * k / (N + 1)，与 preview_zero_drop.sql 完全同源；
--       两个文件的「聚合层级 / 别名 / WHERE」必须保持一致，改动请同步。
-- ============================================================================

-- 【语句 1】写入审计表：逐行留存 修复前 / 修复后，供界面复核与一键回滚
INSERT INTO dm_eo_data_repair_audit (
    audit_id, batch_id, rule_id, target_table, key_desc,
    meter_id, point_code, segment,
    report_time, before_value, after_value, applied_time
)
SELECT
    MD5(CONCAT('{batch_id}', '|dwi_eo_energy_point_data|', z.meter_id, '|', z.point_code, '|', z.report_time)) AS audit_id,
    '{batch_id}'                                   AS batch_id,
    '{rule_id}'                                    AS rule_id,
    'dwi_eo_energy_point_data'                     AS target_table,
    CONCAT('meter_id=', z.meter_id, ';point_code=', z.point_code, ';segment=', z.segment) AS key_desc,
    z.meter_id                                     AS meter_id,
    z.point_code                                   AS point_code,
    z.segment                                      AS segment,
    z.report_time                                  AS report_time,
    z.before_value                                 AS before_value,
    CAST(ROUND(z.anchor_value + (z.next_value - z.anchor_value) * z.k / (z.block_rows + 1), 2)
         AS DECIMAL(16, 2))                        AS after_value,
    NOW()                                          AS applied_time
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
WHERE z.g > 0
  AND z.block_rows > 0
  AND z.k > 0
  AND z.next_value IS NOT NULL
  AND z.next_value > z.anchor_value
  AND (z.next_value - z.anchor_value) / (z.block_rows + 1) * 100
      / NULLIF(z.anchor_value, 0) <= {threshold_ratio}
  {block_filter};


-- 【语句 2】用修复值整行覆盖点位表（Doris Unique Key + MoW，必须带全列）
--           非 value 列一律从原行带过来，只把 point_value 换成补数后的值。
INSERT INTO dwi_eo_energy_point_data (
    meter_id, point_code, report_time, record_id, point_value,
    segment, power_direct, energy_type, spec_enum
)
SELECT
    t.meter_id,
    t.point_code,
    t.report_time,
    t.record_id,
    a.after_value                               AS point_value,   -- 仅此列被改写
    t.segment,
    t.power_direct,
    t.energy_type,
    t.spec_enum
FROM dm_eo_data_repair_audit a
JOIN dwi_eo_energy_point_data t
  ON t.meter_id    = a.meter_id
 AND t.point_code  = a.point_code
 AND t.report_time = a.report_time
WHERE a.batch_id  = '{batch_id}'
  AND a.rule_id   = '{rule_id}';
