#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
Archery (v1.8.5) 查询客户端 — Session 认证, 模拟网页调用内部接口
用法:
  python archery_api.py login                          登录并缓存 session
  python archery_api.py instances [搜索词]              列可查询实例
  python archery_api.py dbs <实例名>                    列实例的数据库
  python archery_api.py tables <实例名> <库名>          列库里的表
  python archery_api.py desc <实例名> <库名> <表名>     查表结构(字段/类型/键/注释)
  python archery_api.py query <实例名> <库名> <SQL>     执行只读查询 (默认限100行)
  python archery_api.py query <实例名> <库名> <SQL> --limit N
配置: C:\\Users\\2025\\archery_config.txt  (JSON: url/username/password)
"""
import sys, os, json, re, http.cookiejar
from urllib import request, parse, error

CONFIG_FILE = os.environ.get('ARCHERY_CONFIG', r'C:\Users\2025\archery_config.txt')
COOKIE_FILE = os.path.join(os.environ.get('TEMP', '/tmp'), 'archery_session.pkl')

# ── 只读门禁: 只允许查询类语句 ──────────────────────────
_READONLY_START = ('select', 'show', 'desc', 'describe', 'explain', 'with')
_FORBIDDEN = re.compile(
    r'\b(insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|'
    r'rename|lock|unlock|call|exec|execute|set|use|load|outfile|dumpfile|'
    r'handler|install|uninstall|analyze|optimize|repair|check|flush|reset|kill)\b',
    re.IGNORECASE)

def guard_sql(sql):
    s = sql.strip().rstrip(';')
    if ';' in s:
        print('[拒绝] 不允许多语句执行', file=sys.stderr); sys.exit(3)
    first = s.split(None, 1)[0].lower() if s.split() else ''
    # SHOW CREATE TABLE/VIEW 是只读元数据查询, 豁免 create 关键字误杀
    checked = re.sub(r'^show\s+create\s+(table|view)\b', r'show \1', s,
                     flags=re.IGNORECASE) if first == 'show' else s
    if first not in _READONLY_START or _FORBIDDEN.search(checked):
        print('[拒绝] 只允许 SELECT/SHOW/DESC/EXPLAIN 只读语句', file=sys.stderr)
        print('  写操作请走 Archery 网页工单流程(需人工审批), 本工具不自动化', file=sys.stderr)
        sys.exit(3)

def load_config():
    with open(CONFIG_FILE, encoding='utf-8-sig') as f:
        return json.load(f)

class ArcheryClient:
    def __init__(self):
        cfg = load_config()
        self.base = cfg['url'].rstrip('/')
        self.username = cfg['username']
        self.password = cfg['password']
        self.opener = request.build_opener(request.HTTPCookieProcessor())
        self.csrf = None
        self._load_cookies()

    def _jar(self):
        for h in self.opener.handlers:
            if hasattr(h, 'cookiejar'):
                return h.cookiejar
        return None

    def _save_cookies(self):
        jar = self._jar()
        cookies = [{'name': c.name, 'value': c.value, 'domain': c.domain, 'path': c.path}
                   for c in jar] if jar else []
        with open(COOKIE_FILE, 'w', encoding='utf-8') as f:
            json.dump({'cookies': cookies, 'csrf': self.csrf}, f)

    def _load_cookies(self):
        if not os.path.exists(COOKIE_FILE):
            return
        try:
            with open(COOKIE_FILE, encoding='utf-8') as f:
                d = json.load(f)
            self.csrf = d.get('csrf')
            jar = self._jar()
            if jar is not None:
                for c in d.get('cookies', []):
                    jar.set_cookie(http.cookiejar.Cookie(
                        version=0, name=c['name'], value=c['value'], port=None, port_specified=False,
                        domain=c['domain'], domain_specified=True, domain_initial_dot=c['domain'].startswith('.'),
                        path=c['path'], path_specified=True, secure=False, expires=None,
                        discard=True, comment=None, comment_url=None, rest={}, rfc2109=False))
        except Exception:
            pass

    def _csrf_from_cookies(self):
        for h in self.opener.handlers:
            if hasattr(h, 'cookiejar'):
                for c in h.cookiejar:
                    if c.name == 'csrftoken':
                        self.csrf = c.value

    def _req(self, method, path, data=None, timeout=30):
        url = self.base + path
        headers = {'X-Requested-With': 'XMLHttpRequest'}
        body = None
        if data is not None:
            body = parse.urlencode(data).encode('utf-8')
            headers['Content-Type'] = 'application/x-www-form-urlencoded'
            if self.csrf:
                headers['X-CSRFToken'] = self.csrf
        req = request.Request(url, data=body, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode('utf-8', errors='replace')
        except error.HTTPError as e:
            raw = e.read().decode('utf-8', errors='replace')
            if e.code in (301, 302, 403) and 'login' in raw.lower():
                raise SessionExpired
            raise
        try:
            return json.loads(raw)
        except Exception:
            if '/login' in raw or 'login.html' in raw:
                raise SessionExpired
            return {'_raw': raw[:2000]}

    def login(self):
        # GET /login/ 拿 csrftoken (返回的是 HTML, 不走 _req 的 JSON 解析)
        req = request.Request(self.base + '/login/', method='GET')
        with self.opener.open(req, timeout=30) as resp:
            resp.read()
        self._csrf_from_cookies()
        r = self._req('POST', '/authenticate/', {
            'username': self.username, 'password': self.password})
        if r.get('status') != 0:
            print('登录失败:', json.dumps(r, ensure_ascii=False)[:300]); sys.exit(1)
        self._csrf_from_cookies()
        self._save_cookies()
        return True

    def ensure_login(self):
        try:
            r = self._req('GET', '/group/user_all_instances/?type=master&limit=1')
            if r.get('status') == 0:
                return
        except SessionExpired:
            pass
        self.login()

    def get(self, path):
        try:
            return self._req('GET', path)
        except SessionExpired:
            self.login()
            return self._req('GET', path)

    def post(self, path, data):
        try:
            return self._req('POST', path, data)
        except SessionExpired:
            self.login()
            return self._req('POST', path, data)

class SessionExpired(Exception):
    pass

def out(d):
    print(json.dumps(d, ensure_ascii=False, indent=2))

def cmd_instances(client, kw=''):
    r = client.get('/group/user_all_instances/?type=master')
    items = r.get('data') or []
    if kw:
        items = [i for i in items if kw.lower() in i['instance_name'].lower()]
    print('实例数: %d%s' % (len(items), ' (搜索: %s)' % kw if kw else ''))
    for i in items:
        print('- [%d] %s (%s, %s)' % (i['id'], i['instance_name'], i['db_type'], i['type']))

def cmd_dbs(client, instance):
    r = client.get('/instance/instance_resource/?' + parse.urlencode(
        {'instance_name': instance, 'resource_type': 'database'}))
    if r.get('status') != 0:
        print('失败:', r.get('msg')); sys.exit(1)
    for db in r.get('data') or []:
        print('-', db)

def cmd_tables(client, instance, db):
    r = client.get('/instance/instance_resource/?' + parse.urlencode(
        {'instance_name': instance, 'resource_type': 'table', 'db_name': db}))
    if r.get('status') != 0:
        print('失败:', r.get('msg')); sys.exit(1)
    data = r.get('data') or []
    print('表数:', len(data))
    for t in data:
        print('-', t)

def cmd_query(client, instance, db, sql, limit=100):
    guard_sql(sql)
    r = client.post('/query/', {
        'instance_name': instance, 'db_name': db,
        'sql_content': sql, 'limit_num': str(limit)})
    if r.get('status') != 0:
        print('查询失败:', r.get('msg')); sys.exit(1)
    d = r['data']
    if d.get('error'):
        print('SQL 错误:', d['error']); sys.exit(1)
    cols = d.get('column_list') or []
    rows = d.get('rows') or []
    masked = ' [脱敏命中]' if d.get('mask_rule_hit') else ''
    print('返回 %d 行 (%.2fs)%s' % (len(rows), d.get('query_time') or 0, masked), file=sys.stderr)
    out({'columns': cols, 'rows': rows})

def cmd_desc(client, instance, db, table):
    """查表结构: 字段/类型/键/可空/注释 (information_schema)"""
    safe_db = db.replace("'", '').replace('\\', '')
    safe_tb = table.replace("'", '').replace('\\', '')
    sql = ("SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_KEY, IS_NULLABLE, COLUMN_COMMENT "
           "FROM information_schema.columns "
           "WHERE table_schema='%s' AND table_name='%s' ORDER BY ORDINAL_POSITION"
           % (safe_db, safe_tb))
    r = client.post('/query/', {
        'instance_name': instance, 'db_name': db,
        'sql_content': sql, 'limit_num': '500'})
    if r.get('status') != 0:
        print('查询失败:', r.get('msg')); sys.exit(1)
    d = r['data']
    if d.get('error'):
        print('SQL 错误:', d['error']); sys.exit(1)
    rows = d.get('rows') or []
    if not rows:
        print('表不存在或无字段: %s.%s' % (db, table)); sys.exit(1)
    print('%s.%s 共 %d 个字段:' % (db, table, len(rows)))
    for name, ctype, key, nullable, comment in rows:
        print('%-32s %-18s %-4s %-4s %s' % (name, ctype, key or '', nullable or '', comment or ''))

def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__); sys.exit(2)
    client = ArcheryClient()
    cmd = args[0]
    if cmd == 'login':
        client.login(); print('登录成功, session 已缓存')
        return
    client.ensure_login()
    if cmd == 'instances':
        cmd_instances(client, args[1] if len(args) > 1 else '')
    elif cmd == 'dbs':
        cmd_dbs(client, args[1])
    elif cmd == 'tables':
        cmd_tables(client, args[1], args[2])
    elif cmd == 'desc':
        if len(args) < 4:
            print('用法: desc <实例名> <库名> <表名>'); sys.exit(2)
        cmd_desc(client, args[1], args[2], args[3])
    elif cmd == 'query':
        limit = 100
        if '--limit' in args:
            i = args.index('--limit'); limit = int(args[i + 1])
            args = args[:i] + args[i + 2:]
        cmd_query(client, args[1], args[2], args[3], limit)
    else:
        print('未知命令: %s' % cmd); print(__doc__); sys.exit(2)

if __name__ == '__main__':
    main()
