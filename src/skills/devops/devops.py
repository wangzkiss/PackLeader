#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
DevOps (Redmine) 客户端 — 表单登录 + HTML 解析（REST JSON API 未开放）
用法:
  python devops.py login                            登录并缓存 session
  python devops.py mine [--status open|closed|all] [--limit N]
                                                    指派给我的问题（默认未关闭）
  python devops.py reported [--status ...] [--limit N]
                                                    我报告的问题
  python devops.py search <关键词> [--status ...] [--limit N]
                                                    按标题关键词搜问题
  python devops.py issue <id> [--comments N]        问题详情 + 最近 N 条备注（默认 5）
  python devops.py statuses <id>                    该问题当前可切换的状态列表
  python devops.py update <id> [--status 名或id] [--assignee 名或id或me]
                             [--priority 名或id] [--done 0-100] [--notes 备注]
                             --allow-mutating       修改问题（需用户逐条同意）
  python devops.py comment <id> <备注> --allow-mutating
                                                    只加备注
凭据: 环境变量 RM_URL / RM_USERNAME / RM_PASSWORD（由宿主注入，不走命令行）
退出码: 0 成功 / 1 失败 / 2 用法错误 / 3 门禁拒绝（修改类未带 --allow-mutating）
"""
import sys, os, re, json, http.cookiejar
from urllib import request, parse, error
from html import unescape

BASE = os.environ.get('RM_URL', 'http://devops.lab.everhomes.com').rstrip('/')
USERNAME = os.environ.get('RM_USERNAME', '')
PASSWORD = os.environ.get('RM_PASSWORD', '')
COOKIE_FILE = os.path.join(os.environ.get('TEMP', '/tmp'), 'packleader_devops_session.json')


def die(msg, code=1):
    print(msg, file=sys.stderr)
    sys.exit(code)


def strip_tags(html):
    """去标签 + 实体解码 + 压缩空白"""
    t = re.sub(r'<br\s*/?>', '\n', html)
    t = re.sub(r'</p>', '\n', t)
    t = re.sub(r'<[^>]+>', '', t)
    return unescape(t).strip()


def squeeze(s):
    return re.sub(r'\s+', ' ', s).strip()


class SessionExpired(Exception):
    pass


class RedmineClient:
    def __init__(self):
        if not USERNAME or not PASSWORD:
            die('凭据未配置：在 设置 → 技能插件 → DevOps 里填账号密码。')
        self.opener = request.build_opener(request.HTTPCookieProcessor())
        self.opener.addheaders = [('User-Agent', 'PackLeader-DevOps-Skill')]
        self._load_cookies()

    # ── cookie 缓存（跨调用免重复登录） ─────────────────────
    def _jar(self):
        for h in self.opener.handlers:
            if hasattr(h, 'cookiejar'):
                return h.cookiejar
        return None

    def _save_cookies(self):
        jar = self._jar()
        cookies = [{'name': c.name, 'value': c.value, 'domain': c.domain, 'path': c.path}
                   for c in jar] if jar else []
        try:
            with open(COOKIE_FILE, 'w', encoding='utf-8') as f:
                json.dump({'base': BASE, 'user': USERNAME, 'cookies': cookies}, f)
        except OSError:
            pass

    def _load_cookies(self):
        if not os.path.exists(COOKIE_FILE):
            return
        try:
            with open(COOKIE_FILE, encoding='utf-8') as f:
                d = json.load(f)
            if d.get('base') != BASE or d.get('user') != USERNAME:
                return
            jar = self._jar()
            for c in d.get('cookies', []):
                jar.set_cookie(http.cookiejar.Cookie(
                    version=0, name=c['name'], value=c['value'], port=None, port_specified=False,
                    domain=c['domain'], domain_specified=True, domain_initial_dot=c['domain'].startswith('.'),
                    path=c['path'], path_specified=True, secure=False, expires=None,
                    discard=True, comment=None, comment_url=None, rest={}, rfc2109=False))
        except Exception:
            pass

    # ── HTTP ────────────────────────────────────────────────
    def _open(self, path, data=None, timeout=30):
        url = BASE + path
        body = parse.urlencode(data).encode('utf-8') if data is not None else None
        req = request.Request(url, data=body, method='POST' if data is not None else 'GET')
        try:
            with self.opener.open(req, timeout=timeout) as resp:
                return resp.read().decode('utf-8', errors='replace'), resp.geturl()
        except error.HTTPError as e:
            raw = e.read().decode('utf-8', errors='replace')
            if e.code in (401, 403):
                raise SessionExpired()
            die('HTTP %d %s\n%s' % (e.code, url, squeeze(strip_tags(raw))[:300]))
        except error.URLError as e:
            die('无法连接 %s：%s' % (url, e.reason))

    def get(self, path):
        html, url = self._open(path)
        if '/login' in url or 'id="login-form"' in html:
            raise SessionExpired()
        return html

    def get_auth(self, path):
        try:
            return self.get(path)
        except SessionExpired:
            self.login()
            return self.get(path)

    def token_of(self, html):
        m = re.search(r'name="authenticity_token"[^>]*value="([^"]+)"', html)
        if not m:
            m = re.search(r'name="csrf-token"\s+content="([^"]+)"', html)
        if not m:
            die('页面里找不到 authenticity_token（可能不是 Redmine 或页面结构变了）')
        return unescape(m.group(1))

    def login(self):
        html, _ = self._open('/login')
        token = self.token_of(html)
        html2, url2 = self._open('/login', {
            'utf8': '\u2713', 'authenticity_token': token,
            'username': USERNAME, 'password': PASSWORD,
            'back_url': BASE + '/my/page', 'login': 'Login',
        })
        if 'id="login-form"' in html2 or 'errorExplanation' in html2 or '/login' in url2:
            m = re.search(r'id="errorExplanation"[^>]*>(.*?)</div>', html2, re.S)
            die('登录失败：%s' % (squeeze(strip_tags(m.group(1))) if m else '账号或密码错误'))
        self._save_cookies()
        return html2

    def post_form(self, path, fields):
        """带 token 的表单 POST；token 从目标页现取（Redmine 每页 token 不同但同 session 通用）"""
        html = self.get_auth(path)
        token = self.token_of(html)
        data = {'utf8': '\u2713', 'authenticity_token': token}
        data.update(fields)
        try:
            out, url = self._open(path, data)
        except SessionExpired:
            self.login()
            return self.post_form(path, fields)
        return out, html

    # ── 问题列表解析 ────────────────────────────────────────
    def list_issues(self, filters, limit=50):
        q = {'set_filter': '1', 'sort': 'priority:desc,updated_on:desc', 'per_page': str(min(limit, 100))}
        q.update(filters)
        html = self.get_auth('/issues?' + parse.urlencode(q))
        total_m = re.search(r'class="items">\((\d+)-(\d+)/(\d+)\)', html)
        total = int(total_m.group(3)) if total_m else None
        rows = []
        for tr in re.findall(r'<tr[^>]*class="[^"]*\bissue\b[^"]*"[^>]*>.*?</tr>', html, re.S):
            cells = re.findall(r'<td[^>]*>(.*?)</td>', tr, re.S)
            vals = [squeeze(strip_tags(c)) for c in cells]
            id_m = re.search(r'/issues/(\d+)', tr)
            if not id_m or len(vals) < 6:
                continue
            # 列顺序随主题配置变化：按表头对齐
            rows.append({'id': int(id_m.group(1)), 'cells': vals, 'row': tr})
        headers = [squeeze(strip_tags(h)) for h in
                   re.findall(r'<th[^>]*>(.*?)</th>', html.split('<tbody')[0] if '<tbody' in html else html, re.S)]
        headers = [h for h in headers if h and h not in ('', '\u2713')]
        issues = []
        for r in rows[:limit]:
            item = {'id': r['id']}
            # cells 与 headers 对齐（第一列是勾选框，无表头文本）
            cs = r['cells']
            if len(cs) == len(headers) + 1:
                cs = cs[1:]
            for h, v in zip(headers, cs):
                item[h] = v
            issues.append(item)
        return issues, total

    def print_issues(self, issues, total, title):
        shown = len(issues)
        if total is not None:
            print('%s：共 %d 条%s' % (title, total, '（显示前 %d 条）' % shown if shown < total else ''))
        else:
            print('%s：%d 条' % (title, shown))
        if not issues:
            print('（无）')
            return
        for it in issues:
            parts = ['#%d' % it['id']]
            for k, v in it.items():
                if k in ('id', '#') or not v:
                    continue
                parts.append('%s:%s' % (k, v))
            print(' | '.join(parts))
            print('    %s/issues/%d' % (BASE, it['id']))


# ── 详情 ────────────────────────────────────────────────────
def cmd_issue(client, iid, n_comments=5):
    html = client.get_auth('/issues/%s' % iid)
    subject = re.search(r'<div[^>]*class="subject"[^>]*>.*?<h3[^>]*>(.*?)</h3>', html, re.S)
    print('#%s %s' % (iid, squeeze(strip_tags(subject.group(1))) if subject else '(标题解析失败)'))
    # 属性区：class="status attribute" 这种「字段名 + attribute」结构
    for m in re.finditer(r'<div[^>]*class="[^"]*\battribute\b[^"]*"[^>]*>\s*<div[^>]*class="label"[^>]*>(.*?)</div>\s*<div[^>]*class="value"[^>]*>(.*?)</div>', html, re.S):
        label = squeeze(strip_tags(m.group(1))).rstrip(':：')
        value = squeeze(strip_tags(m.group(2)))
        if label and value:
            print('%s: %s' % (label, value))
    desc = re.search(r'<div[^>]*class="description"[^>]*>.*?<div[^>]*class="wiki"[^>]*>(.*?)</div>', html, re.S)
    if desc:
        raw = desc.group(1)
        text = strip_tags(raw)
        imgs = re.findall(r'<img[^>]*src="([^"]+)"', raw)
        if text or imgs:
            print('\n=== 描述 ===')
            if text:
                print(text[:3000])
            for src in imgs:
                print('[图片] %s%s' % (BASE, src) if src.startswith('/') else '[图片] %s' % src)
    # 备注（journal）：h4 是「#N 由 谁 更新于 …」，ul.details 是字段变更，wiki 是备注正文
    notes = []
    blocks = re.split(r'<div[^>]*id="change-\d+"', html)
    for blk in blocks[1:]:
        h4 = re.search(r'<h4[^>]*>(.*?)</h4>', blk, re.S)
        head = squeeze(strip_tags(h4.group(1))) if h4 else ''
        details = re.search(r'<ul class="details">(.*?)</ul>', blk, re.S)
        changes_txt = ''
        if details:
            changes_txt = '；'.join(squeeze(strip_tags(li)) for li in re.findall(r'<li>(.*?)</li>', details.group(1), re.S))
        wm = re.search(r'<div[^>]*id="journal-\d+-notes"[^>]*>(.*?)</div>\s*</div>', blk, re.S)
        body = ''
        if wm:
            raw = re.sub(r'<div[^>]*class="contextual"[^>]*>.*?</div>', '', wm.group(1), flags=re.S)
            body = strip_tags(raw)
        if body or changes_txt:
            seg = head
            if changes_txt:
                seg += '\n[变更] ' + changes_txt[:500]
            if body:
                seg += '\n' + body[:1500]
            notes.append(seg)
    if notes:
        print('\n=== 最近 %d 条动态（共 %d 条） ===' % (min(n_comments, len(notes)), len(notes)))
        for n in notes[-n_comments:]:
            print('---')
            print(n)


# ── 编辑页：可选状态 / 指派人 ────────────────────────────────
def edit_page(client, iid):
    return client.get_auth('/issues/%s/edit' % iid)


def select_options(html, select_id):
    """返回 [(value, text, selected)]"""
    m = re.search(r'<select[^>]*id="%s"[^>]*>(.*?)</select>' % select_id, html, re.S)
    if not m:
        return []
    out = []
    for om in re.finditer(r'<option([^>]*)>(.*?)</option>', m.group(1), re.S):
        attrs, text = om.group(1), squeeze(strip_tags(om.group(2)))
        vm = re.search(r'value="([^"]*)"', attrs)
        out.append((vm.group(1) if vm else '', text, 'selected' in attrs))
    return out


def resolve_option(options, want, what):
    """按 id 或名称（含模糊）匹配下拉选项"""
    if not options:
        die('页面上找不到 %s 下拉框（可能无权限编辑该问题）' % what)
    for v, t, _ in options:
        if v == str(want) or t == want:
            return v, t
    hits = [(v, t) for v, t, _ in options if want in t]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        die('%s「%s」匹配到多项：%s；请写全名或 id' % (what, want, ' / '.join('%s(%s)' % (t, v) for v, t in hits)))
    die('%s「%s」不在可选项里。可选：%s' % (what, want, ' / '.join('%s(%s)' % (t, v) for v, t, _ in options if v)))


def cmd_statuses(client, iid):
    html = edit_page(client, iid)
    opts = select_options(html, 'issue_status_id')
    if not opts:
        die('拿不到状态列表（可能无权限编辑 #%s）' % iid)
    print('#%s 可切换状态：' % iid)
    for v, t, sel in opts:
        print('- %s (id=%s)%s' % (t, v, '  ← 当前' if sel else ''))


def cmd_update(client, iid, args, allow):
    if not allow:
        die('[拒绝] update/comment 是修改类操作：先向用户展示 问题号+要改的字段+新值+影响，'
            '得到本次明确同意后带 allowMutating=true 重发。', 3)
    status = args.get('--status')
    assignee = args.get('--assignee')
    priority = args.get('--priority')
    done = args.get('--done')
    notes = args.get('--notes')
    if not any([status, assignee, priority, done, notes]):
        die('update 至少要给一个改动：--status / --assignee / --priority / --done / --notes', 2)
    html = edit_page(client, iid)
    fields = {}
    changes = []
    if status:
        v, t = resolve_option(select_options(html, 'issue_status_id'), status, '状态')
        fields['issue[status_id]'] = v
        changes.append('状态 → %s' % t)
    if assignee:
        opts = select_options(html, 'issue_assigned_to_id')
        if assignee == 'me':
            # 当前登录用户的 id：从「指派给我」链接或 my/account 拿
            my = client.get_auth('/my/account')
            m = re.search(r'/users/(\d+)', my)
            if not m:
                die('拿不到当前用户 id，请直接写姓名')
            assignee = m.group(1)
        v, t = resolve_option(opts, assignee, '指派人')
        fields['issue[assigned_to_id]'] = v
        changes.append('指派 → %s' % (t or '(取消指派)'))
    if priority:
        v, t = resolve_option(select_options(html, 'issue_priority_id'), priority, '优先级')
        fields['issue[priority_id]'] = v
        changes.append('优先级 → %s' % t)
    if done:
        opts = select_options(html, 'issue_done_ratio')
        if opts:
            v, t = resolve_option(opts, str(done), '完成度')
            fields['issue[done_ratio]'] = v
            changes.append('完成度 → %s%%' % t)
        else:
            fields['issue[done_ratio]'] = str(done)
            changes.append('完成度 → %s%%' % done)
    if notes:
        fields['notes'] = notes
        changes.append('附备注 %d 字' % len(notes))
    # 保留锁版本，避免冲突报错
    lv = re.search(r'name="issue\[lock_version\]"[^>]*value="(\d+)"', html)
    if lv:
        fields['issue[lock_version]'] = lv.group(1)
    fields['commit'] = '提交'
    token = client.token_of(html)
    fields['authenticity_token'] = token
    fields['utf8'] = '\u2713'
    out, url = client._open('/issues/%s' % iid, fields)
    if 'errorExplanation' in out:
        m = re.search(r'id="errorExplanation"[^>]*>(.*?)</div>', out, re.S)
        die('提交失败：%s' % (squeeze(strip_tags(m.group(1))) if m else '未知错误'))
    print('#%s 已更新：%s' % (iid, '；'.join(changes)))
    # 回读当前状态确认
    html2 = client.get_auth('/issues/%s' % iid)
    sm = re.search(r'<div[^>]*class="attribute"[^>]*>\s*<div[^>]*class="label"[^>]*>\s*(?:状态|Status).*?</div>\s*<div[^>]*class="value"[^>]*>(.*?)</div>', html2, re.S)
    if sm:
        print('当前状态: %s' % squeeze(strip_tags(sm.group(1))))
    print('%s/issues/%s' % (BASE, iid))


# ── 参数解析 ────────────────────────────────────────────────
def parse_args(argv):
    pos, opts = [], {}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith('--'):
            if a == '--allow-mutating':
                opts[a] = True
                i += 1
            else:
                if i + 1 >= len(argv):
                    die('参数 %s 缺值' % a, 2)
                opts[a] = argv[i + 1]
                i += 2
        else:
            pos.append(a)
            i += 1
    return pos, opts


def status_filter(opts):
    s = opts.get('--status', 'open')
    return {'status_id': 'o' if s == 'open' else ('c' if s == 'closed' else '*')}


def main():
    pos, opts = parse_args(sys.argv[1:])
    if not pos:
        print(__doc__)
        sys.exit(2)
    cmd = pos[0]
    client = RedmineClient()
    limit = int(opts.get('--limit', '50'))
    allow = opts.get('--allow-mutating') is True

    if cmd == 'login':
        client.login()
        print('登录成功（%s @ %s），session 已缓存' % (USERNAME, BASE))
    elif cmd == 'mine':
        issues, total = client.list_issues(dict(status_filter(opts), assigned_to_id='me'), limit)
        client.print_issues(issues, total, '指派给我的问题（%s）' % opts.get('--status', 'open'))
    elif cmd == 'reported':
        issues, total = client.list_issues(dict(status_filter(opts), author_id='me'), limit)
        client.print_issues(issues, total, '我报告的问题（%s）' % opts.get('--status', 'open'))
    elif cmd == 'search':
        if len(pos) < 2:
            die('用法: search <关键词>', 2)
        issues, total = client.list_issues(dict(status_filter(opts), subject='~' + pos[1]), limit)
        client.print_issues(issues, total, '搜索「%s」' % pos[1])
    elif cmd == 'issue':
        if len(pos) < 2:
            die('用法: issue <id>', 2)
        cmd_issue(client, pos[1], int(opts.get('--comments', '5')))
    elif cmd == 'statuses':
        if len(pos) < 2:
            die('用法: statuses <id>', 2)
        cmd_statuses(client, pos[1])
    elif cmd == 'update':
        if len(pos) < 2:
            die('用法: update <id> [--status ...] [--assignee ...] [--priority ...] [--done N] [--notes ...]', 2)
        cmd_update(client, pos[1], opts, allow)
    elif cmd == 'comment':
        if len(pos) < 3:
            die('用法: comment <id> <备注>', 2)
        cmd_update(client, pos[1], {'--notes': pos[2]}, allow)
    else:
        die('未知命令: %s' % cmd, 2)


if __name__ == '__main__':
    main()