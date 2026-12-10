# -*- coding: utf-8 -*-
"""生成能效项目组第 45 周（2026-11-02 ~ 11-06）周报 DOCX。"""

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

CN_FONT = "微软雅黑"
BODY_FONT = "宋体"
NAVY = RGBColor(0x1F, 0x38, 0x64)
GREY = RGBColor(0x59, 0x59, 0x59)
GREEN = RGBColor(0x1E, 0x7B, 0x34)
ORANGE = RGBColor(0xB4, 0x5F, 0x06)
GRAY = RGBColor(0x7F, 0x7F, 0x7F)


def set_font(run, name=CN_FONT, size=10.5, bold=False, color=None, italic=False):
    run.font.name = name
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.italic = italic
    if color is not None:
        run.font.color.rgb = color
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), name)
    rfonts.set(qn("w:ascii"), name)
    rfonts.set(qn("w:hAnsi"), name)


def shade(cell, hex_color):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_color)
    tc_pr.append(shd)


def cell_margins(table, top=60, bottom=60, left=90, right=90):
    tbl_pr = table._tbl.tblPr
    mar = OxmlElement("w:tblCellMar")
    for tag, val in (("top", top), ("left", left), ("bottom", bottom), ("right", right)):
        el = OxmlElement(f"w:{tag}")
        el.set(qn("w:w"), str(val))
        el.set(qn("w:type"), "dxa")
        mar.append(el)
    tbl_pr.append(mar)


def repeat_header(row):
    tr_pr = row._tr.get_or_add_trPr()
    el = OxmlElement("w:tblHeader")
    el.set(qn("w:val"), "true")
    tr_pr.append(el)


def add_page_number(paragraph):
    run = paragraph.add_run()
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = " PAGE "
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    run._r.append(fld_begin)
    run._r.append(instr)
    run._r.append(fld_end)
    return run


doc = Document()

# ---------- 页面与默认样式 ----------
sec = doc.sections[0]
sec.page_width = Cm(21.0)
sec.page_height = Cm(29.7)
sec.top_margin = Cm(2.4)
sec.bottom_margin = Cm(2.2)
sec.left_margin = Cm(2.6)
sec.right_margin = Cm(2.6)
CONTENT_W = Cm(21.0 - 2.6 * 2)

normal = doc.styles["Normal"]
normal.font.name = BODY_FONT
normal.font.size = Pt(10.5)
normal.element.rPr.rFonts.set(qn("w:eastAsia"), BODY_FONT)
normal.paragraph_format.line_spacing = 1.4
normal.paragraph_format.space_after = Pt(0)

h1 = doc.styles["Heading 1"]
h1.font.name = CN_FONT
h1.font.size = Pt(14)
h1.font.bold = True
h1.font.color.rgb = NAVY
h1.element.rPr.rFonts.set(qn("w:eastAsia"), CN_FONT)
h1.paragraph_format.space_before = Pt(14)
h1.paragraph_format.space_after = Pt(6)
h1.paragraph_format.keep_with_next = True

h2 = doc.styles["Heading 2"]
h2.font.name = CN_FONT
h2.font.size = Pt(11.5)
h2.font.bold = True
h2.font.color.rgb = RGBColor(0x2E, 0x54, 0x96)
h2.element.rPr.rFonts.set(qn("w:eastAsia"), CN_FONT)
h2.paragraph_format.space_before = Pt(8)
h2.paragraph_format.space_after = Pt(4)
h2.paragraph_format.keep_with_next = True

# ---------- 页眉页脚 ----------
header_p = sec.header.paragraphs[0]
header_p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
set_font(header_p.add_run("能效项目组 · 周报"), CN_FONT, 8.5, color=GRAY)

footer_p = sec.footer.paragraphs[0]
footer_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
set_font(footer_p.add_run("第 "), CN_FONT, 8.5, color=GRAY)
set_font(add_page_number(footer_p), CN_FONT, 8.5, color=GRAY)
set_font(footer_p.add_run(" 页"), CN_FONT, 8.5, color=GRAY)

# ---------- 标题 ----------
t = doc.add_paragraph()
t.alignment = WD_ALIGN_PARAGRAPH.CENTER
t.paragraph_format.space_before = Pt(6)
t.paragraph_format.space_after = Pt(2)
set_font(t.add_run("能效项目组工作周报"), CN_FONT, 20, bold=True, color=NAVY)

sub = doc.add_paragraph()
sub.alignment = WD_ALIGN_PARAGRAPH.CENTER
sub.paragraph_format.space_after = Pt(10)
set_font(sub.add_run("2026 年 11 月 2 日 — 11 月 6 日（第 45 周）"), CN_FONT, 11, color=GREY)

# 分隔线
line = doc.add_paragraph()
line.paragraph_format.space_after = Pt(8)
p_pr = line._p.get_or_add_pPr()
p_bdr = OxmlElement("w:pBdr")
bottom = OxmlElement("w:bottom")
bottom.set(qn("w:val"), "single")
bottom.set(qn("w:sz"), "10")
bottom.set(qn("w:space"), "1")
bottom.set(qn("w:color"), "1F3864")
p_bdr.append(bottom)
p_pr.append(p_bdr)

# 信息行
info = doc.add_paragraph()
info.paragraph_format.space_after = Pt(2)
set_font(info.add_run("汇 报 人："), CN_FONT, 9.5, color=GREY)
set_font(info.add_run("＿＿＿＿＿＿"), BODY_FONT, 9.5)
set_font(info.add_run("          汇报周期："), CN_FONT, 9.5, color=GREY)
set_font(info.add_run("2026-11-02 至 2026-11-06"), BODY_FONT, 9.5)

info2 = doc.add_paragraph()
info2.paragraph_format.space_after = Pt(6)
set_font(info2.add_run("统 计 口 径："), CN_FONT, 9.5, color=GREY)
set_font(info2.add_run("2026 年 11 月 2 日至 11 月 6 日每日进度记录，共 5 个工作日"), BODY_FONT, 9.5)


def body(text, first_indent=True, space_after=4, size=10.5, color=None, bold=False):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(space_after)
    p.paragraph_format.line_spacing = 1.45
    if first_indent:
        p.paragraph_format.first_line_indent = Pt(size * 2)
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    set_font(p.add_run(text), BODY_FONT, size, bold=bold, color=color)
    return p


def bullet(label, text):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(18)
    p.paragraph_format.first_line_indent = Pt(-9)
    p.paragraph_format.space_after = Pt(4)
    p.paragraph_format.line_spacing = 1.45
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    set_font(p.add_run("▪ "), CN_FONT, 10.5, color=NAVY)
    set_font(p.add_run(label), CN_FONT, 10.5, bold=True, color=NAVY)
    set_font(p.add_run("  " + text), BODY_FONT, 10.5)
    return p


def note(text):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(18)
    p.paragraph_format.space_after = Pt(4)
    p.paragraph_format.line_spacing = 1.35
    set_font(p.add_run(text), BODY_FONT, 9.5, color=GREY)
    return p


# ---------- 一、本周概览 ----------
doc.add_heading("一、本周概览", level=1)
body(
    "本周工作以【曙光医院】数据治理与查询能力完善为主线，同步推进冷站告警类功能上线、"
    "双汇一体算法联调及慕思报表问题处理。全周共跟踪工作事项 14 项，其中已完成 / 已上线 10 项，"
    "进行中 3 项，待确认 1 项，整体按计划推进。"
)
bullet("需求闭环", "用量记录按日 / 月 / 年维度返回明细（导出同步）、工单与巡检菜单开放、历史用量数据导入新系统均已完成，曙光医院日常查询与业务办理链路基本打通。")
bullet("数据治理", "修复日报导出文件基准值缺失问题；重新调整 2025 年 5—8 月电量与冷量数据，并导出东西院用量、冷量数据交付项目经理；电量数据与表计分类仍在持续校准。")
bullet("功能上线", "SCOP 告警、冷站电量超额、冷站冷量超额功能优化已上线；冷站支持告警配置功能完成开发与测试，具备上线条件。")

# ---------- 二、重点项目进展 ----------
doc.add_heading("二、重点项目进展", level=1)

doc.add_heading("（一）曙光医院（本周重点）", level=2)
body(
    "本周曙光医院共推进 10 项工作，覆盖用量查询、点位数据、菜单开放、历史数据迁移及电量 / 冷量数据校准，"
    "其中 7 项已完成、2 项持续进行、1 项闭环状态待确认。"
)

doc.add_heading("1. 用量记录查询维度改造 —— 已完成", level=2)
note("对应进度：11.2 第 1 项 / 11.3 第 1 项")
bullet("改造结果", "按日查询返回“日”维度明细，按月查询返回“月”维度明细，按年查询返回“年”维度明细，查询与导出逻辑保持一致。")
bullet("价值", "解决原先各时间粒度均返回同一维度明细的问题，查询结果与导出文件可直接用于对账与汇报。")

doc.add_heading("2. 设备点位数据问题排查 —— 已完成", level=2)
note("对应进度：11.2 第 2、5 项 / 11.3 第 2 项")
bullet("排查内容", "针对设备点位数据异常完成定位与排查，并对新旧系统 10 月份设备点位数据进行比对取数。")
bullet("遗留", "比对差异结论与修复清单尚未正式输出，列入下周计划。")

doc.add_heading("3. 工单与巡检菜单开放 —— 已完成", level=2)
note("对应进度：11.2 第 3 项 / 11.3 第 3 项")
body("已完成工单、巡检菜单的权限与入口开放，用户可正常访问对应功能模块。", first_indent=False)

doc.add_heading("4. 用量记录筛选条件顺序调整 —— 待确认", level=2)
note("对应进度：11.2 第 4 项（用量范围前置）")
body(
    "需求于 11.2 提出，后续进度记录中未单独标注完成情况。需确认是否已随查询维度改造一并上线，"
    "避免需求遗漏。",
    first_indent=False,
)

doc.add_heading("5. 历史用量数据导入新系统 —— 已完成", level=2)
note("对应进度：11.2 第 6 项 / 11.3 第 4 项")
body(
    "已将已提交的历史用量数据完成导入，新系统历史数据可查，为后续数据核对与报表追溯提供基础。",
    first_indent=False,
)

doc.add_heading("6. 电量数据核查与表计分类 —— 进行中", level=2)
note("对应进度：11.4 第 2 项 / 11.5 / 11.6 第 1 项")
bullet("已完成", "电量数据核查、表计分类确认与分配，并按核查结果开展数据修复与确认。")
bullet("进行中", "11.5 完成冷量数据与 SCOP 调整后，电量数据继续调整；11.6 对 2025 年 5—8 月电量重新调整并出数。")

doc.add_heading("7. 日报导出基准值缺失修复 —— 已完成", level=2)
note("对应进度：11.6 第 1 项")
body(
    "已修复导出日报文件中基准值缺失的问题，导出文件基准值字段完整，可直接用于日常能耗分析。",
    first_indent=False,
)

doc.add_heading("（二）冷站与告警", level=2)
bullet("冷站支持告警配置", "完成功能开发与测试（11.4），可支持按冷站维度配置告警规则。")
bullet("告警功能优化上线", "SCOP 告警、冷站电量超额、冷站冷量超额三项功能优化已完成并上线（11.6）。")

doc.add_heading("（三）双汇一体", level=2)
body(
    "算法优化功能进入实施联调阶段，同步进行参数调整（11.4），当前处于联调验证中，尚未收尾。",
    first_indent=False,
)

doc.add_heading("（四）慕思", level=2)
body("处理报表中缺少水表记录的问题（11.6），保障报表数据完整性。", first_indent=False)

# ---------- 三、事项清单 ----------
doc.add_heading("三、本周工作事项清单", level=1)

rows = [
    ("1", "曙光医院", "用量记录查询按日 / 月 / 年维度返回明细，导出同步改造", "已完成", "11.3"),
    ("2", "曙光医院", "设备点位数据问题排查", "已完成", "11.3"),
    ("3", "曙光医院", "工单、巡检菜单开放", "已完成", "11.3"),
    ("4", "曙光医院", "已提交历史用量数据导入新系统", "已完成", "11.3"),
    ("5", "曙光医院", "日报导出文件基准值缺失问题修复", "已完成", "11.6"),
    ("6", "曙光医院", "2025 年 5—8 月电量 / 冷量数据重新调整并导出东西院数据", "已完成", "11.6"),
    ("7", "曙光医院", "冷量数据调整与 SCOP 调整", "已完成", "11.5"),
    ("8", "冷站告警", "冷站支持告警配置功能开发与测试", "已完成", "11.4"),
    ("9", "冷站告警", "SCOP 告警、冷站电量超额、冷站冷量超额优化上线", "已上线", "11.6"),
    ("10", "慕思", "报表中缺少水表记录问题处理", "已完成", "11.6"),
    ("11", "曙光医院", "电量数据核查、表计分类确认分配及数据修复", "进行中", "11.4—11.6"),
    ("12", "曙光医院", "新旧系统 10 月设备点位数据对比", "进行中", "11.2—11.3"),
    ("13", "双汇一体", "算法优化功能实施联调与参数调整", "进行中", "11.4"),
    ("14", "曙光医院", "用量记录筛选条件顺序调整（用量范围前置）", "待确认", "11.2"),
]

status_color = {"已完成": GREEN, "已上线": GREEN, "进行中": ORANGE, "待确认": GRAY}

table = doc.add_table(rows=1, cols=5)
table.style = "Table Grid"
table.alignment = WD_TABLE_ALIGNMENT.CENTER
cell_margins(table)

widths = [Cm(1.2), Cm(2.3), Cm(8.4), Cm(1.7), Cm(2.2)]


def apply_widths(table, widths):
    """同时写入 tblGrid / tblW / 每个 tcW，保证 Word 与 LibreOffice 一致。"""
    table.autofit = False
    tbl = table._tbl
    tblPr = tbl.tblPr
    for tag in ("w:tblW", "w:tblLayout"):
        for el in tblPr.findall(qn(tag)):
            tblPr.remove(el)
    tblW = OxmlElement("w:tblW")
    tblW.set(qn("w:w"), str(int(sum(w.twips for w in widths))))
    tblW.set(qn("w:type"), "dxa")
    tblPr.append(tblW)
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    tblPr.append(layout)
    grid = tbl.tblGrid
    for gridCol, w in zip(grid.findall(qn("w:gridCol")), widths):
        gridCol.set(qn("w:w"), str(int(w.twips)))
    for row in table.rows:
        for cell, w in zip(row.cells, widths):
            cell.width = w


apply_widths(table, widths)
headers = ["序号", "项目", "工作事项", "状态", "完成时间"]

hdr = table.rows[0]
repeat_header(hdr)
for i, text in enumerate(headers):
    cell = hdr.cells[i]
    cell.text = ""
    p = cell.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = 1.15
    set_font(p.add_run(text), CN_FONT, 9.5, bold=True, color=RGBColor(0xFF, 0xFF, 0xFF))
    shade(cell, "1F3864")

for idx, (no, proj, item, status, when) in enumerate(rows):
    r = table.add_row()
    for i, text in enumerate((no, proj, item, status, when)):
        cell = r.cells[i]
        cell.text = ""
        p = cell.paragraphs[0]
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.15
        align = WD_ALIGN_PARAGRAPH.CENTER if i in (0, 3, 4) else WD_ALIGN_PARAGRAPH.LEFT
        p.alignment = align
        if i == 3:
            set_font(p.add_run(text), CN_FONT, 9, bold=True, color=status_color[text])
        else:
            set_font(p.add_run(text), BODY_FONT, 9.5)
        if idx % 2 == 1:
            shade(cell, "F2F5FA")

apply_widths(table, widths)

doc.add_paragraph().paragraph_format.space_after = Pt(0)
note("统计：已完成 / 已上线 10 项，进行中 3 项，待确认 1 项，合计 14 项。")

# ---------- 四、问题与风险 ----------
doc.add_heading("四、问题与风险", level=1)
risks = [
    ("数据口径一致性", "曙光医院电量、冷量数据经多轮调整，5—8 月历史数据已重新出数，需与项目经理确认最终口径后再同步台账与报表，避免下游数据不一致。"),
    ("点位比对结论缺失", "新旧系统 10 月设备点位数据已完成比对取数，差异清单与修复方案尚未正式输出，影响后续数据可信度评估。"),
    ("需求闭环风险", "用量记录筛选条件顺序调整（用量范围前置）自 11.2 提出后未见完成记录，存在需求遗漏风险。"),
    ("上线后观察", "冷站告警类功能刚上线，误报、漏报情况需持续观察，并收集现场反馈迭代阈值策略。"),
]
for i, (title_, desc) in enumerate(risks, 1):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(18)
    p.paragraph_format.first_line_indent = Pt(-18)
    p.paragraph_format.space_after = Pt(4)
    p.paragraph_format.line_spacing = 1.45
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    set_font(p.add_run(f"{i}. "), CN_FONT, 10.5, color=NAVY)
    set_font(p.add_run(f"{title_}："), CN_FONT, 10.5, bold=True, color=NAVY)
    set_font(p.add_run(desc), BODY_FONT, 10.5)

# ---------- 五、下周计划 ----------
doc.add_heading("五、下周工作计划（建议）", level=1)
plans = [
    ("曙光医院数据收尾", "完成电量数据最终确认与台账更新，输出 5—8 月电量 / 冷量调整说明，与项目经理对齐口径。"),
    ("点位数据比对输出", "形成新旧系统 10 月设备点位差异清单及修复方案，跟进修复验证。"),
    ("告警功能跟踪", "跟踪 SCOP 告警、冷站电量 / 冷量超额上线效果，配合现场验证并调整阈值。"),
    ("双汇一体联调", "完成算法参数调优与联调验证，输出联调结论。"),
    ("需求闭环确认", "确认用量记录筛选条件顺序调整是否上线，未上线则排期处理。"),
]
for i, (title_, desc) in enumerate(plans, 1):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(18)
    p.paragraph_format.first_line_indent = Pt(-18)
    p.paragraph_format.space_after = Pt(4)
    p.paragraph_format.line_spacing = 1.45
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    set_font(p.add_run(f"{i}. "), CN_FONT, 10.5, color=NAVY)
    set_font(p.add_run(f"{title_}："), CN_FONT, 10.5, bold=True, color=NAVY)
    set_font(p.add_run(desc), BODY_FONT, 10.5)

# ---------- 备注 ----------
doc.add_heading("六、说明", level=1)
note("1. 本报告依据 11 月 2 日至 11 月 6 日的每日进度记录整理，状态以记录中明确标注“已完成 / 已上线”为准，未标注者按进行中或待确认归集。")
note("2. 11.4 记录中“冷战支持告警配置”按“冷站支持告警配置”理解。")
note("3. 下周计划为基于本周遗留事项提出的建议安排，最终以项目组排期为准。")

out = "能效项目周报_2026W45_1102-1106.docx"
# PackLeader 技能插件：--out 指定输出路径；--data 传 JSON 覆盖标题/周次/日期/作者与三段内容
import sys as _sys, json as _json
_argv = _sys.argv[1:]
if "--out" in _argv:
    out = _argv[_argv.index("--out") + 1]
if "--data" in _argv:
    _d = _json.loads(_argv[_argv.index("--data") + 1])
    # 重建文档内容：清空 body 后按 data 重排（版式函数复用上面的 set_font/note）
    for _el in list(doc.element.body):
        doc.element.body.remove(_el)
    _title = doc.add_paragraph()
    _title.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_font(_title.add_run(_d.get("title", "能效项目组周报")), CN_FONT, 18, bold=True, color=NAVY)
    _sub = doc.add_paragraph()
    _sub.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_font(_sub.add_run(f'{_d.get("week", "")}（{_d.get("dates", "")}）  汇报人：{_d.get("author", "")}'), CN_FONT, 10.5, color=GRAY)
    doc.add_heading("一、本周工作", level=1)
    for _sec in _d.get("this_week", []):
        doc.add_heading(_sec.get("title", ""), level=2)
        for _it in _sec.get("items", []):
            _p = doc.add_paragraph()
            _p.paragraph_format.left_indent = Pt(18)
            set_font(_p.add_run("• " + _it), BODY_FONT, 10.5)
    doc.add_heading("二、问题与风险", level=1)
    for _i, _it in enumerate(_d.get("issues", []), 1):
        note(f"{_i}. {_it}")
    doc.add_heading("三、下周计划", level=1)
    for _sec in _d.get("next_week", []):
        doc.add_heading(_sec.get("title", ""), level=2)
        for _it in _sec.get("items", []):
            _p = doc.add_paragraph()
            _p.paragraph_format.left_indent = Pt(18)
            set_font(_p.add_run("• " + _it), BODY_FONT, 10.5)
doc.save(out)
print("saved:", out)
