-- ============================================================================
-- 数据补数（Data Repair）元数据表 DDL
-- 用途：把「人工修复抄表读数」的思路固化成可巡检、可预览、可审批、可回滚的规则
-- 说明：与 dm_eo_inspection_record 同库（租户库，如 chujiang_dm），一租户一套
-- ============================================================================

-- 1. 补数规则定义表（Unique Key：rule_id）
CREATE TABLE IF NOT EXISTS dm_eo_data_repair_rule (
    rule_id             VARCHAR(64)    NOT NULL COMMENT '规则ID | 如 R01_ZERO_DROP',
    rule_name           VARCHAR(128)   COMMENT '规则名称',
    rule_type           VARCHAR(32)    NOT NULL COMMENT '规则类型 | zero_drop_interpolate 掉零线性均摊 / stuck_value 常数回填 / rate_fix 系数修正 / gap_fill 缺行补齐',
    target_table        VARCHAR(64)    NOT NULL COMMENT '目标表 | 如 dwi_eo_energy_point_data',
    value_column        VARCHAR(64)    COMMENT '被改写的数值列 | 如 point_value',
    time_column         VARCHAR(64)    COMMENT '时间列 | 如 report_time',
    key_columns         VARCHAR(255)   COMMENT '分组键（逗号分隔）| 如 meter_id,point_code,segment',
    scope_type          VARCHAR(16)    COMMENT '生效范围类型 | meter / device / tenant',
    scope_ids           VARCHAR(512)   COMMENT '生效范围ID列表（逗号分隔）| 空=全量',
    window_days         INT            COMMENT '每次巡检回溯天数',
    detect_condition    VARCHAR(512)   COMMENT '命中异常的条件（SQL 片段）| 如 point_value <= 0',
    fill_method         VARCHAR(64)    COMMENT '补齐算法 | interpolate_linear 线性均摊 / constant 常数 / factor 系数',
    fill_param          VARCHAR(255)   COMMENT '算法参数 | 如 factor=10 或 round=2',
    threshold_value     DOUBLE         COMMENT '判定阈值 | 如插值单步不得超过 anchor 的 5%',
    enabled             TINYINT        COMMENT '是否启用 | 1启用 0停用',
    auto_apply          TINYINT        COMMENT '是否允许免人工确认直接修复 | 1允许（仅限高危白名单）0需人工确认（默认）',
    remark              VARCHAR(512)   COMMENT '备注',
    create_time         DATETIME       COMMENT '创建时间',
    update_time         DATETIME       COMMENT '更新时间'
) ENGINE = OLAP
UNIQUE KEY (rule_id)
DISTRIBUTED BY HASH(rule_id) BUCKETS 3
PROPERTIES (
    "replication_num" = "1",
    "enable_unique_key_merge_on_write" = "true"
);

-- 2. 补数候选方案表（Unique Key：plan_id），巡检产出、待人工确认
CREATE TABLE IF NOT EXISTS dm_eo_data_repair_plan (
    plan_id             VARCHAR(64)    NOT NULL COMMENT '方案ID | 如 {rule_id}_{meter_id}_{block_start}',
    rule_id             VARCHAR(64)    NOT NULL COMMENT '规则ID',
    tenant_id           BIGINT         COMMENT '租户ID',
    target_table        VARCHAR(64)    COMMENT '目标表',
    key_desc            VARCHAR(255)   COMMENT '定位键描述 | meter_id=17;point_code=PositiveActiveEnergySum;segment=0',
    block_start         DATETIME       COMMENT '异常块起始时间',
    block_end           DATETIME       COMMENT '异常块结束时间',
    block_rows          INT            COMMENT '异常块行数',
    anchor_time         DATETIME       COMMENT '前一个有效读数时间',
    anchor_value        DECIMAL(20, 4) COMMENT '前一个有效读数',
    next_time           DATETIME       COMMENT '后一个有效读数时间',
    next_value          DECIMAL(20, 4) COMMENT '后一个有效读数',
    diff_before         DECIMAL(20, 4) COMMENT '修复前异常块电量贡献（会出现的假用量）',
    diff_after          DECIMAL(20, 4) COMMENT '修复后异常块电量贡献',
    suggested_values    VARCHAR(2048)  COMMENT '建议值预览（JSON：{时间:值}），仅前 N 条用于界面展示',
    status              VARCHAR(16)    COMMENT '状态 | PENDING待确认 / APPROVED已批准 / REJECTED已拒绝 / APPLIED已应用 / EXPIRED已失效（超期未审）',
    detected_at         DATETIME       COMMENT '巡检发现时间',
    reviewed_by         VARCHAR(64)    COMMENT '确认人',
    reviewed_at         DATETIME       COMMENT '确认时间',
    batch_id            VARCHAR(64)    COMMENT '应用批次ID'
) ENGINE = OLAP
UNIQUE KEY (plan_id)
DISTRIBUTED BY HASH(plan_id) BUCKETS 10
PROPERTIES (
    "replication_num" = "1",
    "enable_unique_key_merge_on_write" = "true"
);

-- 3. 补数应用批次表（Unique Key：batch_id），对应一张 Archery 工单
CREATE TABLE IF NOT EXISTS dm_eo_data_repair_batch (
    batch_id            VARCHAR(64)    NOT NULL COMMENT '批次ID | 如 BAT20261230001',
    rule_id             VARCHAR(64)    COMMENT '规则ID',
    plan_ids            VARCHAR(2048)  COMMENT '合并的 plan_id 列表',
    total_rows          INT            COMMENT '影响行数',
    sql_digest          VARCHAR(64)    COMMENT '提交工单的 SQL 指纹（sha256 前16位），保证审批的 SQL 与生成的一致',
    ticket_url          VARCHAR(512)   COMMENT 'Archery 工单链接',
    status              VARCHAR(16)    COMMENT '状态 | GENERATED已生成 / SUBMITTED已提工单 / APPLIED已执行 / FAILED失败 / ROLLED_BACK已回滚',
    applicant           VARCHAR(64)    COMMENT '申请人',
    apply_time          DATETIME       COMMENT '应用时间',
    create_time         DATETIME       COMMENT '创建时间'
) ENGINE = OLAP
UNIQUE KEY (batch_id)
DISTRIBUTED BY HASH(batch_id) BUCKETS 3
PROPERTIES (
    "replication_num" = "1",
    "enable_unique_key_merge_on_write" = "true"
);

-- 4. 逐行前后值审计表（Unique Key：audit_id），用于预览、复核与一键回滚
CREATE TABLE IF NOT EXISTS dm_eo_data_repair_audit (
    audit_id            VARCHAR(64)    NOT NULL COMMENT '审计ID | md5(batch_id|table|key|time)',
    batch_id            VARCHAR(64)    COMMENT '批次ID',
    rule_id             VARCHAR(64)    COMMENT '规则ID',
    target_table        VARCHAR(64)    COMMENT '目标表',
    key_desc            VARCHAR(255)   COMMENT '定位键描述（冗余展示用）',
    meter_id            BIGINT         COMMENT '表计ID（R01 定位列）',
    point_code          VARCHAR(255)   COMMENT '点位代码（R01 定位列）',
    segment             INT            COMMENT '峰谷段（R01 定位列）',
    report_time         DATETIME       COMMENT '记录时间',
    before_value        DECIMAL(20, 4) COMMENT '修复前值',
    after_value         DECIMAL(20, 4) COMMENT '修复后值',
    applied_time        DATETIME       COMMENT '写入时间'
) ENGINE = OLAP
UNIQUE KEY (audit_id)
DISTRIBUTED BY HASH(audit_id) BUCKETS 10
PROPERTIES (
    "replication_num" = "1",
    "enable_unique_key_merge_on_write" = "true"
);

-- 5. 内置规则初始化（R01：掉零/负值线性均摊）
INSERT INTO dm_eo_data_repair_rule (
    rule_id, rule_name, rule_type, target_table, value_column, time_column, key_columns,
    scope_type, scope_ids, window_days, detect_condition, fill_method, fill_param,
    threshold_value, enabled, auto_apply, remark, create_time, update_time
) VALUES (
    'R01_ZERO_DROP', '表计示值掉零线性均摊', 'zero_drop_interpolate',
    'dwi_eo_energy_point_data', 'point_value', 'report_time', 'meter_id,point_code,segment',
    'tenant', '', 7, 'point_value <= 0', 'interpolate_linear', 'round=2',
    5.0, 1, 0,
    '同一 meter_id+point_code+segment 内，连续 <=0 的读数块，用上前一个有效读数 A 与下一个有效读数 B 按行数均摊：
     第 k 行 = A + (B-A)*k/(N+1)。仅当 B>A 时才修；需人工确认后才落库；每行前后值写审计表可回滚。',
    NOW(), NOW()
);
