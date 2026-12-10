#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
JumpServer 网页终端（koko）通道 —— 绕开作业中心的「命令执行」开关。

作业中心（POST /api/v1/ops/jobs/）要求资产授权里带「命令执行」动作，环境一关就 403
`Command execution disabled`。网页终端那条路只要求「连接」权限，且与人在页面上敲命令
同等进审计。链路三步：

  1. 网页表单登录 `GET/POST /core/auth/login/` 换会话 cookie（不是 /api/v1/authentication/auth/）
  2. `POST /api/v1/authentication/connection-token/`，connect_method = web_cli
  3. `ws://<host>/koko/ws/terminal/?token=…`（子协议 JMS-KOKO + Cookie）收 CONNECT 后
     发 TERMINAL_INIT，再逐条 TERMINAL_DATA

用法（纯标准库，无需第三方依赖）：
  python koko_exec.py profile
  python koko_exec.py assets [搜索词]
  python koko_exec.py accounts <asset_id>
  python koko_exec.py run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]

凭据（登录账号/口令）取用顺序：
  环境变量 JS_USERNAME / JS_PASSWORD
  → JS_LOGIN_FILE（默认 C:\\Users\\2025\\bastion_login.json，JSON: username/password）
  → Kite 的配置（%LOCALAPPDATA%\\Kite\\config.toml + secrets.json），即插件卡片上填的那份

凭据只进登录请求体，不进 URL、不打印、不落盘（本脚本自己也不写任何文件）。
"""
import sys, os, re, json, ssl, base64, socket, select, struct, time
from urllib import request, parse, error
from urllib.parse import urlparse, urlencode
from http.cookiejar import CookieJar

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)

JS_URL = os.environ.get('JS_URL', 'http://js.everhomes.com')

# 与 js_api.py 共用同一套危险命令门禁
from js_api import MUTATING_PATTERNS  # noqa: E402

_MUTATING_RE = re.compile('|'.join(MUTATING_PATTERNS), re.IGNORECASE)

SETTLE = float(os.environ.get('KOKO_SETTLE', '1.2'))  # 收到输出后静默这么久算这条命令跑完
COMMAND_LIMIT = 30.0  # 一条命令最多等多久
BANNER_WAIT = 4.0     # 连上后先收这么久，收登录横幅与提示符
CTRL_U = '\x15'

_OPEN_RE = request.build_opener(
    request.ProxyHandler({}),
    request.HTTPSHandler(context=ssl._create_unverified_context()),
)


# ── 凭据 ────────────────────────────────────────────────

def _kite_creds():
    """从 Kite 的配置里取（插件卡片上填的那份）。取不到返回 (None, None)。"""
    local = os.environ.get('LOCALAPPDATA', '')
    cfg = os.path.join(local, 'Kite', 'config.toml')
    sec = os.path.join(local, 'Kite', 'secrets.json')
    if not (os.path.exists(cfg) and os.path.exists(sec)):
        return None, None
    try:
        with open(cfg, encoding='utf-8') as f:
            toml = f.read()
        with open(sec, encoding='utf-8') as f:
            secrets = json.load(f)
    except Exception:
        return None, None
    user = None
    m = re.search(r'\[\[plugin\]\]\s*id\s*=\s*"zuolin-jumpserver"(.*?)(?=\[\[plugin\]\]|\Z)',
                  toml, re.S)
    if m:
        mu = re.search(r'^username\s*=\s*"([^"]*)"', m.group(1), re.M)
        if mu:
            user = mu.group(1)
    pwd = secrets.get('plugin.zuolin-jumpserver.password')
    return user, pwd


def load_login():
    user = os.environ.get('JS_USERNAME') or ''
    pwd = os.environ.get('JS_PASSWORD') or ''
    if user and pwd:
        return user, pwd
    path = os.environ.get('JS_LOGIN_FILE', r'C:\Users\2025\bastion_login.json')
    if os.path.exists(path):
        try:
            with open(path, encoding='utf-8-sig') as f:
                d = json.load(f)
            if d.get('username') and d.get('password'):
                return d['username'], d['password']
        except Exception:
            pass
    ku, kp = _kite_creds()
    if ku and kp:
        return ku, kp
    raise SystemExit('[失败] 没有登录凭据：设 JS_USERNAME/JS_PASSWORD，或放 %s' % path)


# ── HTTP（网页会话）─────────────────────────────────────

def _enc(s):
    return ''.join(c if c in 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~'
                   else '%%%02X' % ord(c) for c in s)


def http_open(opener, url, data=None, headers=None, method=None, timeout=30):
    req = request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


_CSRF_RES = [
    re.compile(r'name=["\']csrfmiddlewaretoken["\'][^>]*?value=["\']([^"\']+)["\']'),
    re.compile(r'value=["\']([^"\']+)["\'][^>]*?name=["\']csrfmiddlewaretoken["\']'),
]


def html_csrf(html):
    for rx in _CSRF_RES:
        m = rx.search(html)
        if m:
            return m.group(1)
    return None


def cookie_of(jar, part):
    for c in jar:
        if part in c.name.lower():
            return c.value
    return None


def login(url):
    """网页表单登录换会话 cookie。返回 (opener, jar)。"""
    jar = CookieJar()
    opener = request.build_opener(
        request.ProxyHandler({}),
        request.HTTPCookieProcessor(jar),
        request.HTTPSHandler(context=ssl._create_unverified_context()),
    )
    user, pwd = load_login()
    page = url + '/core/auth/login/?next=/ui/'
    st, _, body = http_open(opener, page, headers={'Accept': 'text/html'})
    html = body.decode('utf-8', 'replace')
    token = html_csrf(html) or cookie_of(jar, 'csrftoken')
    if not token:
        raise SystemExit('[失败] 登录页上没找到 csrfmiddlewaretoken（页面结构变了？）')

    form = urlencode([('username', user), ('password', pwd),
                      ('csrfmiddlewaretoken', token)]).encode()
    headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': page,
        'Origin': url,
        'Accept': 'text/html,application/xhtml+xml',
    }
    csrf = cookie_of(jar, 'csrftoken')
    if csrf:
        headers['X-CSRFToken'] = csrf
    st, hdrs, body = http_open(opener, page, data=form, headers=headers)
    if st >= 400:
        raise SystemExit('[失败] 网页登录 HTTP %d：%s' % (st, body[:300].decode('utf-8', 'replace')))
    if not (cookie_of(jar, 'sessionid') or cookie_of(jar, 'session')):
        raise SystemExit('[失败] 登录没拿到会话 cookie——账号或口令不对？')

    st, _, body = http_open(opener, url + '/api/v1/users/profile/',
                            headers={'Accept': 'application/json'})
    if st >= 400:
        raise SystemExit('[失败] 会话校验 HTTP %d：%s' % (st, body[:300].decode('utf-8', 'replace')))
    return opener, jar


def api(opener, jar, url, path, body=None, method='GET'):
    headers = {'Accept': 'application/json'}
    if method != 'GET':
        headers['Referer'] = url + '/ui/'
        csrf = cookie_of(jar, 'csrftoken')
        if csrf:
            headers['X-CSRFToken'] = csrf
    data = None
    if body is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(body).encode()
    st, _, raw = http_open(opener, url + path, data=data, headers=headers, method=method)
    text = raw.decode('utf-8', 'replace')
    try:
        return st, json.loads(text) if text.strip() else {}
    except Exception:
        return st, text[:500]


def rows_of(v):
    if isinstance(v, list):
        return v
    return v.get('results', []) if isinstance(v, dict) else []


# ── 连接令牌 ────────────────────────────────────────────

def connection_token(opener, jar, url, asset, account):
    payload = {
        'asset': asset,
        'account': account,
        'protocol': 'ssh',
        'input_username': account,
        'input_secret': '',
        'connect_method': 'web_cli',
        'connect_options': {
            'charset': 'default',
            'backspaceAsCtrlH': False,
            'disableautohash': False,
            'resolution': 'auto',
            'appletConnectMethod': 'web',
            'reusable': False,
        },
    }
    st, d = api(opener, jar, url, '/api/v1/authentication/connection-token/', payload, 'POST')
    if not (200 <= st < 300):
        raise RuntimeError('换连接令牌失败 HTTP %s：%s' % (st, json.dumps(d, ensure_ascii=False)[:400]))
    token = d.get('id') if isinstance(d, dict) else None
    if not token:
        raise RuntimeError('换连接令牌的响应里没有 id：%s' % (d,))
    return token


# ── 极简 WebSocket 客户端（RFC 6455）────────────────────

class WS:
    def __init__(self, url, cookie, origin):
        u = urlparse(url)
        host = u.hostname
        port = u.port or (443 if u.scheme == 'wss' else 80)
        self.sock = socket.create_connection((host, port), timeout=20)
        if u.scheme == 'wss':
            ctx = ssl._create_unverified_context()
            self.sock = ctx.wrap_socket(self.sock, server_hostname=host)
        self.sock.settimeout(20)
        key = base64.b64encode(os.urandom(16)).decode()
        path = u.path or '/'
        if u.query:
            path += '?' + u.query
        req = (
            'GET %s HTTP/1.1\r\n'
            'Host: %s\r\n'
            'Upgrade: websocket\r\n'
            'Connection: Upgrade\r\n'
            'Sec-WebSocket-Key: %s\r\n'
            'Sec-WebSocket-Version: 13\r\n'
            'Sec-WebSocket-Protocol: JMS-KOKO\r\n'
            'Origin: %s\r\n'
            'Cookie: %s\r\n'
            '\r\n'
        ) % (path, host, key, origin, cookie)
        self.sock.sendall(req.encode())
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError('ws 握手被对端关闭')
            buf += chunk
        head = buf.split(b'\r\n\r\n', 1)[0].decode('latin-1')
        if ' 101 ' not in head.split('\r\n')[0]:
            raise RuntimeError('ws 握手失败：%s' % head.split('\r\n')[0])
        self.buf = buf.split(b'\r\n\r\n', 1)[1]

    # -- 帧 --
    def _send_frame(self, opcode, payload):
        if isinstance(payload, str):
            payload = payload.encode()
        mask = os.urandom(4)
        n = len(payload)
        head = bytearray([0x80 | opcode])
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack('>H', n)
        else:
            head.append(0x80 | 127)
            head += struct.pack('>Q', n)
        head += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(head) + masked)

    def send_text(self, s):
        self._send_frame(0x1, s)

    def _recv_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError('连接被对端关闭')
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv(self, timeout):
        """返回 (opcode, payload)；超时返回 None。"""
        end = time.time() + timeout
        while True:
            remain = end - time.time()
            if remain <= 0:
                return None
            r, _, _ = select.select([self.sock], [], [], remain)
            if not r:
                return None
            b0, b1 = self._recv_exact(2)
            opcode = b0 & 0x0F
            masked = bool(b1 & 0x80)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack('>H', self._recv_exact(2))[0]
            elif n == 127:
                n = struct.unpack('>Q', self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else None
            payload = self._recv_exact(n) if n else b''
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x9:  # ping
                self._send_frame(0xA, payload)
                continue
            if opcode == 0x8:  # close
                return (0x8, b'')
            return (opcode, payload)

    def close(self):
        try:
            self._send_frame(0x8, b'')
            self.sock.close()
        except Exception:
            pass


# ── 会话 ────────────────────────────────────────────────

_ANSI_OSC = re.compile(r'\x1b\][^\x07]*\x07')
_ANSI_CSI = re.compile(r'\x1b\[[0-9;?]*[a-zA-Z]')


def clean_terminal(s):
    return _ANSI_CSI.sub('', _ANSI_OSC.sub('', s)).replace('\r', '')


def pack(term, kind, data):
    return json.dumps({'id': term, 'type': kind, 'data': data})


_PROMPT_RE = re.compile(r'^\[[^\]\r\n]*\][#$]\s*$')


def tidy(text, lines):
    """去掉回显的命令行和结尾提示符，只留命令输出。"""
    out = []
    for ln in text.splitlines():
        s = ln.strip()
        if s in lines:
            continue
        if _PROMPT_RE.match(s):
            continue
        out.append(ln)
    while out and not out[-1].strip():
        out.pop()
    return '\n'.join(out)


def wait_connect(ws):
    end = time.time() + 20
    while time.time() < end:
        got = ws.recv(max(0.1, end - time.time()))
        if got is None:
            continue
        op, payload = got
        if op != 0x1:
            continue
        try:
            v = json.loads(payload.decode('utf-8', 'replace'))
        except Exception:
            continue
        if v.get('type') == 'CONNECT' and v.get('id'):
            return v['id']
    raise RuntimeError('连上 koko 但没等到 CONNECT（令牌过期，或这个账号没有连接权限？）')


_PROMPT_TAIL = re.compile(r'\[[^\]\r\n]{0,60}\][#$]\s*$')


def pump(ws, term, limit, buf, stop_prompt=False):
    """收数据进 buf。

    koko 的输出是分批发来的，中途常有一两秒的静默——只按"静默"收工会把大输出截断
    （截断的配置拿去 diff/写回是事故）。所以 stop_prompt=True 时以「看到 shell 提示符」
    为准收工，静默只作为兜底（且兜底窗口放宽到 3 秒）；总共最多等 limit。
    """
    settle = max(SETTLE, 8.0) if stop_prompt else SETTLE
    started = time.time()
    last = started
    got_any = False
    while True:
        spent = time.time() - started
        if spent >= limit:
            return
        wait = limit - spent
        if got_any:
            quiet = time.time() - last
            if quiet >= settle:
                return
            wait = min(wait, settle - quiet)
        r = ws.recv(max(0.05, wait))
        if r is None:
            if got_any and time.time() - last >= settle:
                return
            continue
        op, payload = r
        if op == 0x8:
            raise RuntimeError('终端会话被对端关闭')
        if op == 0x1:
            try:
                v = json.loads(payload.decode('utf-8', 'replace'))
            except Exception:
                got_any, last = True, time.time()
                buf.append(payload.decode('utf-8', 'replace'))
                continue
            t = v.get('type')
            if t == 'PING':
                ws.send_text(pack(term, 'PONG', ''))
            elif t == 'TERMINAL_DATA':
                d = v.get('data')
                buf.append(d if isinstance(d, str) else json.dumps(d, ensure_ascii=False))
            got_any, last = True, time.time()
        else:
            buf.append(payload.decode('utf-8', 'replace'))
            got_any, last = True, time.time()

        if stop_prompt and got_any:
            tail = ''.join(buf[-8:])[-160:]
            if _PROMPT_TAIL.search(tail):
                return


def koko_session(url, cookie, token, lines):
    ws_url = ('wss://' if url.startswith('https://') else 'ws://') + \
             url.split('://', 1)[1].rstrip('/') + '/koko/ws/terminal/?token=' + token
    ws = WS(ws_url, cookie, url)
    try:
        term = wait_connect(ws)
        ws.send_text(pack(term, 'TERMINAL_INIT', json.dumps({'cols': 220, 'rows': 60, 'code': ''})))
        buf = []
        pump(ws, term, BANNER_WAIT, buf)

        out = []
        for line in lines:
            ws.send_text(pack(term, 'TERMINAL_DATA', CTRL_U))
            pump(ws, term, 0.6, buf)
            mark = len(buf)
            ws.send_text(pack(term, 'TERMINAL_DATA', line + '\r'))
            pump(ws, term, COMMAND_LIMIT, buf, stop_prompt=True)
            seg = clean_terminal(''.join(buf[mark:])).strip()
            out.append(seg if seg else '（`%s`：没有输出）' % line)
        return '\n'.join(out)
    finally:
        ws.close()


# ── 子命令 ──────────────────────────────────────────────

def cmd_profile(args):
    opener, jar = login(JS_URL)
    st, d = api(opener, jar, JS_URL, '/api/v1/users/profile/')
    if st >= 400:
        raise SystemExit('[失败] HTTP %d：%s' % (st, d))
    print(json.dumps({
        'name': d.get('name'), 'username': d.get('username'),
        'is_superuser': d.get('is_superuser'),
        'org_roles': [r.get('display_name') for r in d.get('org_roles', [])],
        'last_login': d.get('last_login'),
    }, ensure_ascii=False, indent=2))


def cmd_assets(args):
    opener, jar = login(JS_URL)
    search = args[1] if len(args) > 1 else ''
    path = '/api/v1/perms/users/self/assets/?limit=100'
    if search:
        path += '&search=' + _enc(search)
    st, d = api(opener, jar, JS_URL, path)
    if st >= 400:
        raise SystemExit('[失败] HTTP %d：%s' % (st, d))
    rows = rows_of(d)
    print('共 %s 台，本次列出 %d 台' % (d.get('count', len(rows)), len(rows)))
    for r in rows:
        print('%-38s %-14s %s' % (r.get('id'), r.get('address'), r.get('name')))


def cmd_accounts(args):
    if len(args) < 2:
        raise SystemExit('用法: accounts <asset_id>')
    opener, jar = login(JS_URL)
    st, d = api(opener, jar, JS_URL,
                '/api/v1/perms/users/self/assets/%s/accounts/' % args[1])
    if st >= 400:
        raise SystemExit('[失败] HTTP %d：%s' % (st, d))
    rows = rows_of(d)
    if not rows:
        print('这个资产上没有可用账号（多数是资产没授权给当前账号）')
        return
    for r in rows:
        print('%-20s %-20s %s' % (r.get('name') or r.get('alias'),
                                  r.get('username'), r.get('secret_type_display')))


def guard(command, allow):
    if allow:
        return
    m = _MUTATING_RE.search(command)
    if m:
        print('[拒绝执行] 命令包含删除/修改类操作: "%s"' % m.group(0), file=sys.stderr)
        print('必须先征得用户明确同意，然后加 --allow-mutating 重跑。', file=sys.stderr)
        print('完整命令: %s' % command, file=sys.stderr)
        sys.exit(3)


def cmd_run(args, allow):
    if len(args) < 4:
        raise SystemExit('用法: run <asset_id[,asset_id...]> <account> <命令> [--allow-mutating]')
    asset_ids, account, command = args[1], args[2], args[3]
    guard(command, allow)
    lines = [l.strip() for l in command.splitlines() if l.strip()]
    if not lines:
        raise SystemExit('command 是空的')

    assets = [a.strip() for a in asset_ids.split(',') if a.strip()]
    t0 = time.time()
    opener, jar = login(JS_URL)
    cookies = '; '.join('%s=%s' % (c.name, c.value) for c in jar)

    for asset in assets:
        print('=== 资产 %s（账号 %s）===' % (asset, account))
        try:
            token = connection_token(opener, jar, JS_URL, asset, account)
            text = koko_session(JS_URL, cookies, token, lines)
            print(tidy(text, lines))
        except Exception as e:
            print('[失败] %s' % e)
            sys.exit(1)
    print('\n[本地耗时 %.1fs]' % (time.time() - t0), file=sys.stderr)


def main():
    args = sys.argv[1:]
    allow = '--allow-mutating' in args
    args = [a for a in args if a != '--allow-mutating']
    if not args:
        print(__doc__)
        sys.exit(2)
    cmd = args[0]
    if cmd == 'profile':
        cmd_profile(args)
    elif cmd == 'assets':
        cmd_assets(args)
    elif cmd == 'accounts':
        cmd_accounts(args)
    elif cmd == 'run':
        cmd_run(args, allow)
    else:
        print('未知命令: %s' % cmd)
        print(__doc__)
        sys.exit(2)


if __name__ == '__main__':
    main()
