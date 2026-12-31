-- ============================================================================
-- R01_ZERO_DROP 一键回滚（写入，必须走 Archery 网页工单人工审批后执行）
-- 作用：把某个批次 {batch_id} 改过的行，按审计表 before_value 还原回点位表。
-- 参数：{batch_id} {rule_id}
-- 说明：Doris Unique Key + MoW 表用 INSERT INTO 整行覆盖即可还原，
--       非 value 列仍从当前行带过来，只把 point_value 换回 before_value。
--       回滚后再把 dm_eo_data_repair_batch.status 置为 ROLLED_BACK。
-- ============================================================================
INSERT INTO dwi_eo_energy_point_data (
    meter_id, point_code, report_time, record_id, point_value,
    segment, power_direct, energy_type, spec_enum
)
SELECT
    t.meter_id,
    t.point_code,
    t.report_time,
    t.record_id,
    a.before_value                              AS point_value,   -- 还原成修复前的值
    t.segment,
    t.power_direct,
    t.energy_type,
    t.spec_enum
FROM dm_eo_data_repair_audit a
JOIN dwi_eo_energy_point_data t
  ON t.meter_id    = a.meter_id
 AND t.point_code  = a.point_code
 AND t.report_time = a.report_time
WHERE a.batch_id = '{batch_id}'
  AND a.rule_id  = '{rule_id}';


-- 批次状态置为已回滚（同一批工单里执行；用 UPDATE 避免整行覆盖清空其他列）
UPDATE dm_eo_data_repair_batch
SET status = 'ROLLED_BACK'
WHERE batch_id = '{batch_id}';
