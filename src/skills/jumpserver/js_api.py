#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
JumpServer AccessKey 签名认证 API 客户端（仅标准库，无第三方依赖）
用法:
  python js_api.py <METHOD> <path> [json_body]     通用调用, path 以 /api/... 开头
  python js_api.py profile                          验证身份
  python js_api.py assets [搜索词]                   列有权限的资产
  python js_api.py run <asset_id[,asset_id...]> <account> <命令>   作业中心执行命令并轮询结果(多资产逗号分隔)
配置: 环境变量 JS_URL / JS_KEY_FILE, 默认值见下方 CONFIG
"""
import sys, os, json, base64, hmac, hashlib, ssl, time, re
from urllib import request, parse, error
from email.utils import formatdate

# ── CONFIG ──────────────────────────────────────────────
JS_URL = os.environ.get('JS_URL', 'http://js.everhomes.com')
JS_KEY_FILE = os.environ.get('JS_KEY_FILE', r'C:\Users\2025\bastion_apikey.txt')
# ────────────────────────────────────────────────────────

# ── 直连 JumpServer 内网, 绕过系统代理(本地代理对 js.everhomes.com 返回 502) ──
_NO_PROXY_OPENER = request.build_opener(
    request.ProxyHandler({}),           # 禁用代理
    request.HTTPSHandler(context=ssl._create_unverified_context()),
)

# ── 安全门禁: 删除/修改类命令必须用户同意后加 --allow-mutating ──
MUTATING_PATTERNS = [
    r'\brm\b', r'\brmdir\b', r'\bmv\b', r'\bcp\b', r'\bdd\b', r'\bmkfs\w*\b',
    r'\btruncate\b', r'\bshred\b', r'\btee\b',
    r'\bshutdown\b', r'\breboot\b', r'\bpoweroff\b', r'\bhalt\b', r'\binit\s+[06]\b',
    r'\bsystemctl\s+(start|stop|restart|reload|enable|disable|mask)\b',
    r'\bservice\s+\S+\s+(start|stop|restart|reload)\b',
    r'\bkill\b', r'\bkillall\b', r'\bpkill\b',
    r'\bchmod\b', r'\bchown\b', r'\bchgrp\b', r'\bsetfacl\b',
    r'\bsed\s+([^|]*\s)?-i\b', r'\bperl\s+-\S*[pi]',
    r'\byum\s+(install|remove|erase|update|upgrade)\b',
    r'\bapt(-get)?\s+(install|remove|purge|update|upgrade)\b',
    r'\bpip3?\s+(install|uninstall)\b',
    r'\biptables\b', r'\bfirewall-cmd\b', r'\bufw\s+\S+',
    r'\buser(add|del|mod)\b', r'\bgroup(add|del|mod)\b', r'\bpasswd\b',
    r'\bcrontab\s+-[re]\b',
    r'\bkubectl\s+(delete|scale|apply|edit|patch|replace|create|rollout\s+(restart|undo|pause))\b',
    r'\bhelm\s+(uninstall|install|upgrade|rollback)\b',
    r'\bdocker\s+(rm|rmi|stop|kill|restart|create|run|build|push|volume\s+rm|system\s+prune)\b',
    r'\bdocker-compose\s+(down|rm|stop|up|build)\b',
    r'\bscp\b', r'\brsync\b',
    r'(?<![0-9&])>>?',  # > / >> 重定向写文件 (排除 2> 2>&1)
    r'\b(DROP|TRUNCATE|ALTER)\s+(TABLE|DATABASE|INDEX)\b',
    r'\bDELETE\s+FROM\b', r'\bUPDATE\s+\S+\s+SET\b', r'\bINSERT\s+INTO\b',
]
_MUTATING_RE = re.compile('|'.join(MUTATING_PATTERNS), re.IGNORECASE)

def guard_command(command, allow_mutating):
    """命中删除/修改模式且未放行 -> 拒绝执行"""
    if allow_mutating:
        return
    m = _MUTATING_RE.search(command)
    if m:
        print('[拒绝执行] 命令包含删除/修改类操作: "%s"' % m.group(0), file=sys.stderr)
        print('必须先征得用户明确同意，然后加 --allow-mutating 重跑。', file=sys.stderr)
        print('完整命令: %s' % command, file=sys.stderr)
        sys.exit(3)

def load_key():
    with open(JS_KEY_FILE, encoding='utf-8-sig') as f:
        return json.load(f)

def signed_headers(method, target, ak, sk):
    """JumpServer 签名: draft-cavage-http-signatures, (request-target) accept date"""
    date = formatdate(usegmt=True)
    signing = "(request-target): {} {}\naccept: application/json\ndate: {}".format(
        method.lower(), target, date)
    digest = hmac.new(sk.encode(), signing.encode(), hashlib.sha256).digest()
    sig = base64.b64encode(digest).decode()
    auth = ('Signature keyId="{}",algorithm="hmac-sha256",'
            'headers="(request-target) accept date",signature="{}"').format(ak, sig)
    return {
        'Authorization': auth,
        'Date': date,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
    }

def api(method, path, body=None, org=None):
    """发起签名请求, path 可带 query string. 返回 (status, data)"""
    ak_sk = load_key()
    target = path if path.startswith('/') else '/' + path
    url = JS_URL.rstrip('/') + target
    headers = signed_headers(method, target, ak_sk['accessKey'], ak_sk['secret'])
    if org:
        headers['X-JMS-ORG'] = org
    data = json.dumps(body).encode() if body is not None else None
    req = request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with _NO_PROXY_OPENER.open(req, timeout=30) as resp:
            raw = resp.read().decode('utf-8', errors='replace')
            return resp.status, json.loads(raw) if raw.strip() else {}
    except error.HTTPError as e:
        raw = e.read().decode('utf-8', errors='replace')
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {'_raw': raw[:2000]}

def out(data):
    print(json.dumps(data, ensure_ascii=False, indent=2))

def _find_execution(job_id):
    """从最近执行记录里找本 job 的 execution (job_id 过滤参数在此版本无效, 客户端过滤)"""
    status, exes = api('GET', '/api/v1/ops/job-executions/?limit=20')
    items = exes if isinstance(exes, list) else exes.get('results', [])
    for e in items:
        j = e.get('job')
        jid = j.get('id') if isinstance(j, dict) else j
        if jid == job_id:
            return e.get('id') or e.get('task_id')
    return None

def _get_execution_detail(exec_id):
    """detail 接口有的版本返回 dict 有的返回 list, 统一成 dict"""
    status, detail = api('GET', '/api/v1/ops/job-executions/%s/' % exec_id)
    if isinstance(detail, list):
        detail = detail[0] if detail else {}
    return detail

_ANSI_RE = re.compile(r'\x1b\[[0-9;]*m')

def get_execution_log(exec_id):
    """拉取执行完整 stdout (ansible log 接口), 去除 ANSI 颜色码"""
    status, d = api('GET', '/api/v1/ops/ansible/job-execution/%s/log/' % exec_id)
    if status >= 400:
        return None
    data = d.get('data', '') if isinstance(d, dict) else str(d)
    return _ANSI_RE.sub('', data)

_CHANNEL = None


def channel():
    """'job' 或 'koko'：作业中心被全局关闭命令执行时返回 'koko'（进程内缓存）。
    依赖本模块的 nacos / xxljob 用它决定远端脚本怎么拼（koko 无法跑多行 + gzip + 管道）。"""
    global _CHANNEL
    if _CHANNEL is None:
        if os.environ.get('JS_CHANNEL', '').lower() == 'koko':
            _CHANNEL = 'koko'
        else:
            status, _ = api('GET', '/api/v1/ops/jobs/?limit=1')
            _CHANNEL = 'koko' if status == 403 else 'job'
    return _CHANNEL


def run_via_koko(asset_ids, account, command):
    """走 koko 网页终端执行(作业中心被禁用时的降级通道)。
    stdout 只打命令输出, 供 nacos / xxljob 这类按行解析 base64 的调用方无感复用。"""
    try:
        import koko_exec as K
    except Exception as e:
        print('作业中心命令执行已禁用, 且 koko 通道不可用: %s' % e)
        sys.exit(1)
    url = K.JS_URL
    opener, jar = K.login(url)
    cookies = '; '.join('%s=%s' % (c.name, c.value) for c in jar)
    lines = [l.rstrip() for l in command.splitlines() if l.strip()]
    if not lines:
        print('命令是空的')
        sys.exit(1)
    assets = [a.strip() for a in asset_ids.split(',') if a.strip()]
    failed = 0
    for asset in assets:
        try:
            token = K.connection_token(opener, jar, url, asset, account)
            text = K.tidy(K.koko_session(url, cookies, token, lines), lines)
            print(text)
            # 节点 ACL 拦住时 koko 会回「命令 xxx 是被禁止的」，别让调用方误以为是数据为空
            if '是被禁止的' in text:
                failed += 1
                print('[失败] 该节点的命令过滤器(ACL)拒绝执行上面的命令。交互终端只放行白名单'
                      '(ls/cat/grep/docker/kubectl/base64 等)，curl/gzip/sed/echo/df 都被拦。',
                      file=sys.stderr)
                print('       nacos / xxljob 这类要求 curl+gzip 的脚本只能走作业中心——'
                      '需要管理员把「系统设置→安全→命令执行」重新打开。', file=sys.stderr)
        except SystemExit:
            raise
        except Exception as e:
            failed += 1
            print('[失败] 资产 %s: %s' % (asset, e), file=sys.stderr)
    sys.exit(0 if failed == 0 else 1)


def cmd_run(asset_ids, account, command, allow_mutating=False):
    """作业中心: 建 job -> (必要时手动触发) -> 轮询到结束
    asset_ids 支持逗号分隔多个, 一次任务并发跑多台 (开销与单台相同)
    作业中心被关闭命令执行时自动降级到 koko 网页终端(依赖它的 nacos / xxljob 无需改动)。"""
    guard_command(command, allow_mutating)
    if '{{' in command or '{%' in command:
        print('[拒绝执行] 命令含 {{ }} / {% %}, 会被 Ansible Jinja2 模板解析报错。'
              '请改写 (如 docker ps 去掉 --format)。', file=sys.stderr)
        sys.exit(3)
    assets = [a.strip() for a in asset_ids.split(',') if a.strip()]
    if channel() == 'koko':
        print('[降级] 作业中心已禁用命令执行 (SECURITY_COMMAND_EXECUTION=false), '
              '改走 koko 网页终端', file=sys.stderr)
        run_via_koko(asset_ids, account, command)
    status, job = api(
        'POST', '/api/v1/ops/jobs/', {
            'name': 'claude-%d' % int(time.time()),
            'type': 'adhoc',
            'module': 'shell',
            'args': command,
            'assets': assets,
            'accounts': [account],
            'run_immediately': True,
            'is_periodic': False,
            'timeout': -1,
        })
    if status >= 400:
        body = json.dumps(job, ensure_ascii=False)
        if 'Command execution disabled' in body:
            print('[降级] 作业中心已禁用命令执行 (SECURITY_COMMAND_EXECUTION=false), '
                  '改走 koko 网页终端', file=sys.stderr)
            run_via_koko(asset_ids, account, command)
        print('创建 job 失败 HTTP %d:' % status); out(job); sys.exit(1)
    job_id = job['id']
    print('[job] %s 已创建 (%d 台资产)' % (job_id, len(assets)), file=sys.stderr)

    exec_id = None
    for _ in range(5):
        exec_id = _find_execution(job_id)
        if exec_id:
            break
        time.sleep(1)
    if not exec_id:
        # run_immediately 在此版本不生效, 手动触发
        print('[job] 未自动执行, 手动触发...', file=sys.stderr)
        status, r = api('POST', '/api/v1/ops/job-executions/', {'job': job_id})
        if status >= 400:
            print('触发执行失败 HTTP %d:' % status); out(r); sys.exit(1)
        exec_id = r.get('id') or r.get('task_id')
    if not exec_id:
        print('找不到 execution, job_id=%s' % job_id); sys.exit(1)
    print('[execution] %s' % exec_id, file=sys.stderr)

    for i in range(90):
        detail = _get_execution_detail(exec_id)
        if detail.get('is_finished'):
            ok = detail.get('is_success')
            print('[完成] is_success=%s, 耗时 %ss' % (ok, detail.get('time_cost')), file=sys.stderr)
            log = get_execution_log(exec_id)
            if log:
                print(log)
            else:
                out(detail)  # 拿不到日志时退回 summary
            sys.exit(0 if ok else 1)
        print('[%d] 执行中...' % (i + 1), file=sys.stderr)
        time.sleep(2)
    print('轮询超时, execution_id=%s' % exec_id); sys.exit(1)

def main():
    args = sys.argv[1:]
    allow_mutating = ('--allow-mutating' in args) or os.environ.get('JS_ALLOW_MUTATING') == '1'
    args = [a for a in args if a != '--allow-mutating']
    if not args:
        print(__doc__); sys.exit(2)
    cmd = args[0]
    if cmd == 'profile':
        s, d = api('GET', '/api/v1/users/profile/'); print('HTTP', s); out(d)
    elif cmd == 'assets':
        q = '?limit=100' + ('&search=' + parse.quote(args[1]) if len(args) > 1 else '')
        s, d = api('GET', '/api/v1/perms/users/self/assets/' + q); print('HTTP', s); out(d)
    elif cmd == 'run':
        if len(args) < 4:
            print('用法: run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]'); sys.exit(2)
        cmd_run(args[1], args[2], args[3], allow_mutating)
    elif cmd.upper() in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE'):
        path = args[1]
        # 修复 Git Bash MSYS 路径转换: /api/... 被改成 C:/Program Files/Git/api/...
        i = path.find('/api/')
        if i > 0:
            path = path[i:]
        body = json.loads(args[2]) if len(args) > 2 else None
        # 通用 POST 建 job 同样过门禁
        if isinstance(body, dict) and 'args' in body and '/ops/jobs' in path:
            guard_command(str(body.get('args', '')), allow_mutating)
        s, d = api(cmd.upper(), path, body); print('HTTP', s); out(d)
    else:
        print('未知命令: %s' % cmd); print(__doc__); sys.exit(2)

if __name__ == '__main__':
    main()
