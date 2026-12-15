#!/usr/bin/python3
"""按扩展个人资料路由 Native Messaging，每份资料由浏览器启动一个主机。"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import socket
import struct
import sys
import time

ROOT = Path(os.environ.get('AGENT_EDGE_RUNTIME', Path.home() / 'Library/Caches/agent-edge-control'))
PROTOCOL = 3
LIMIT = 1048576
PAGE_OPS = ('status', 'frames', 'snapshot', 'read', 'wait', 'click', 'fill', 'select', 'scroll', 'hover', 'key')
PROFILE_ID = re.compile(r'[0-9a-f]{32}')


class ControlError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def read_exact(stream, size):
    data = bytearray()
    while len(data) < size:
        part = stream.read(size - len(data))
        if not part:
            raise EOFError('连接已关闭')
        data.extend(part)
    return data


def receive(stream, limit=LIMIT):
    size, = struct.unpack('=I', read_exact(stream, 4))
    if not 0 < size <= limit:
        raise ValueError('消息长度无效')
    return json.loads(read_exact(stream, size))


def send(stream, message):
    data = json.dumps(message, ensure_ascii=False).encode()
    stream.write(struct.pack('=I', len(data)) + data)
    stream.flush()


def publish(message, browser_id):
    name = message.get('name')
    windows = message.get('windows')
    product = message.get('product')
    if (message.get('browserId') != browser_id or not isinstance(name, str) or not name.strip()
            or len(name) > 40 or not name.isprintable() or not isinstance(product, str)
            or not product.isprintable() or len(product) > 40 or type(windows) is not int or windows < 0
            or type(message.get('paused')) is not bool):
        raise ValueError('个人资料信息无效')
    # 只登记路由信息，不保存标签、站点、账号、页面内容或原始会话标识。
    info = dict(browserId=browser_id, name=name.strip(), product=product, windows=windows, paused=message['paused'],
                version=message.get('version'), protocol=message.get('protocol'))
    tmp = ROOT / (browser_id + '.tmp')
    tmp.write_text(json.dumps(info), encoding='utf-8')
    tmp.replace(ROOT / (browser_id + '.json'))


def relay(server, source, browser_id):
    # 每条 CLI 连接只有一次请求。主机分配序号，按序号匹配乱序应答，独占标准输入输出。
    pending = {}
    sequence = 0
    try:
        while True:
            timeout = None
            if pending:
                timeout = max(0, min(deadline for _, deadline in pending.values()) - time.monotonic())
            ready, _, _ = select.select([server, source], [], [], timeout)
            if source in ready:
                reply = receive(source)
                if reply.get('type') == 'profile':
                    publish(reply, browser_id)
                else:
                    response_id = reply.pop('requestId', None)
                    if type(response_id) is not int or response_id not in pending:
                        raise ValueError('扩展返回了未知请求的应答')
                    client, _ = pending.pop(response_id)
                    with client:
                        try:
                            with client.makefile('wb') as stream:
                                send(stream, reply)
                        except (BrokenPipeError, ConnectionResetError, socket.timeout):
                            # 已取消的 CLI 不再接收结果，该应答不能交给其他会话。
                            continue
            if any(deadline <= time.monotonic() for _, deadline in pending.values()):
                raise TimeoutError('扩展响应超时，操作结果未知，请先回读')
            if server not in ready:
                continue
            client, _ = server.accept()
            try:
                client.settimeout(10)
                with client.makefile('rb') as stream:
                    request = receive(stream)
                if not isinstance(request, dict) or request.get('browserId') != browser_id:
                    with client.makefile('wb') as stream:
                        send(stream, dict(ok=False, code='BROWSER_MISMATCH', error='个人资料不匹配'))
                    client.close()
                    continue
            except (ValueError, EOFError, OSError):
                client.close()
                continue
            sequence += 1
            pending[sequence] = (client, time.monotonic() + 12)
            send(sys.stdout.buffer, {**request, 'requestId': sequence})
    finally:
        for client, _ in pending.values():
            client.close()


def host():
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    # 不预读下一帧，否则 select 看不到已经在 Python 缓冲区里的消息。
    source = sys.stdin.buffer.raw
    if not select.select([source], [], [], 10)[0]:
        raise ControlError('RELOAD_REQUIRED', '请重新加载 Agent 浏览器插件以注册个人资料')
    hello = receive(source)
    browser_id = hello.get('browserId')
    if hello.get('type') != 'profile' or not isinstance(browser_id, str) or not PROFILE_ID.fullmatch(browser_id):
        raise ValueError('无效的个人资料握手')
    if hello.get('protocol') != PROTOCOL:
        raise ControlError('RELOAD_REQUIRED', '请在此个人资料重载 1.6.0 扩展')
    endpoint = ROOT / (browser_id + '.sock')
    with (ROOT / (browser_id + '.lock')).open('a') as lock, socket.socket(socket.AF_UNIX) as server:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ControlError('PROFILE_BUSY', '同一身份已有连接，请核对个人资料后重连') from None
        endpoint.unlink(missing_ok=True)
        server.bind(str(endpoint))
        try:
            server.listen(8)
            publish(hello, browser_id)
            send(sys.stdout.buffer, dict(type='ready', browserId=browser_id, protocol=PROTOCOL))
            relay(server, source, browser_id)
        finally:
            endpoint.unlink(missing_ok=True)


def profiles():
    result = []
    for path in sorted(ROOT.glob('*.json')):
        if not PROFILE_ID.fullmatch(path.stem):
            continue
        info = json.loads(path.read_text(encoding='utf-8'))
        if info.get('browserId') != path.stem:
            raise ValueError('个人资料登记与文件名不匹配')
        # 进程异常退出可能留下旧套接字，以当前主机是否持锁判断在线状态。
        with path.with_suffix('.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                info['state'] = 'paused' if info['paused'] else 'online'
            else:
                info.update(state='offline', windows=None)
        result.append(info)
    return result


def choose(known, selector):
    if selector is None:
        matches = known
    else:
        matches = [p for p in known if selector == p['browserId']]
        if not matches:
            matches = [p for p in known if selector == p['name']]
    if not matches:
        raise ControlError('BROWSER_NOT_FOUND', '指定个人资料未登记，请用 browsers 核对')
    if len(matches) != 1:
        raise ControlError('BROWSER_AMBIGUOUS', '有多个候选，请用 browsers 核对并传 --browser 完整 ID')
    info = matches[0]
    if info['state'] != 'online':
        raise ControlError('BROWSER_' + info['state'].upper(), '目标个人资料已暂停或离线，请在目标侧栏核对连接')
    return info['browserId']


def dispatch(known, selector, args):
    if not known:
        raise ControlError('RELOAD_REQUIRED', '尚无个人资料登记，请在目标浏览器启用或重新加载插件')
    if not args.task or args.owner == 'terminal':
        args.browserId = choose(known, selector)
    else:
        # 首次绑定时串行核对回复，失败的窗口查找不会把任务锁到错误的资料。
        key = hashlib.sha256((args.owner + '\0' + args.task).encode()).hexdigest()
        directory = ROOT / 'tasks'
        directory.mkdir(mode=0o700, exist_ok=True)
        with (directory / key).open('a+') as binding:
            fcntl.flock(binding, fcntl.LOCK_EX)
            binding.seek(0)
            pinned = binding.read()
            if pinned and not PROFILE_ID.fullmatch(pinned):
                raise ValueError('任务绑定损坏')
            args.browserId = choose(known, selector if selector is not None else pinned or None)
            if pinned and pinned != args.browserId:
                raise ControlError('TASK_BROWSER_MISMATCH', '任务已绑定到其他个人资料，请使用原 ID 或新任务名')
            if not pinned and args.op in ('open', 'attach'):
                # 响应中断时保留目标，防止一次可能已完成的动作被改派到另一份资料。
                binding.write(args.browserId)
                binding.flush()
                try:
                    result = request(vars(args))
                except ControlError:
                    binding.truncate(0)
                    raise
                if not result.get('ok'):
                    binding.truncate(0)
                return result
    if args.op == 'batch':
        return batch(vars(args), json.load(sys.stdin))
    return request(vars(args))


def request(payload):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(16)
        try:
            client.connect(str(ROOT / (payload['browserId'] + '.sock')))
        except (ConnectionRefusedError, FileNotFoundError):
            raise ControlError('BROWSER_OFFLINE', '指定个人资料未连接，请检查目标侧栏') from None
        with client.makefile('rwb') as stream:
            send(stream, payload)
            return receive(stream)


def batch(scope, steps):
    if not isinstance(steps, list) or not 1 <= len(steps) <= 32:
        raise ValueError('batch 需要 1～32 个步骤')
    for step in steps:
        if not isinstance(step, dict) or step.get('op') not in PAGE_OPS or set(step) - {'op', 'ref', 'value'}:
            raise ValueError('batch 仅支持同一任务标签内的页面命令')
    completed = []
    for index, step in enumerate(steps):
        reply = request({**scope, **step})
        if not reply.get('ok') or (step['op'] == 'wait' and not reply['result']['matched']):
            return dict(ok=False, failedIndex=index, completed=completed, code=reply.get('code', 'WAIT_TIMEOUT'),
                        error=reply.get('error', '等待条件超时'))
        completed.append(reply['result'])
    return dict(ok=True, result=completed)


def cli():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('op', choices=['browsers', 'capabilities', 'windows', 'attach', 'open', 'close', 'release', 'batch', 'finish', 'handoff', *PAGE_OPS])
    parser.add_argument('--pi-tool', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--wait-for', dest='waitFor', help='动作后等待可见文字')
    parser.add_argument('--return-snapshot', dest='returnSnapshot', action='store_true')
    parser.add_argument('--browser', help='个人资料完整 ID 或唯一名称')
    parser.add_argument('--site', help='windows 仅返回指定 HTTP(S) 源的标签和简短标题')
    parser.add_argument('--window', type=int, dest='windowId')
    parser.add_argument('--task')
    parser.add_argument('--tab', type=int, dest='tabId')
    parser.add_argument('--url')
    parser.add_argument('--frame', type=int, dest='frameId', default=0)
    parser.add_argument('--value')
    parser.add_argument('--ref')
    args = parser.parse_args()
    known = profiles()
    if args.op == 'browsers':
        result = dict(ok=True, result=known, bridgeProtocol=PROTOCOL)
        if not known or (ROOT / 'edge.sock').exists():
            result['notice'] = '如有缺少的个人资料，请在该资料中启用或重新加载 Agent 浏览器插件'
        elif any(item['state'] != 'offline' and item.get('protocol') != PROTOCOL for item in known):
            result['notice'] = '存在旧版连接，请在对应个人资料重新加载 Agent 浏览器插件 1.6.0'
        return result
    if args.site is not None and args.op != 'windows':
        raise ValueError('--site 仅用于 windows')
    if args.op not in ('windows', 'capabilities'):
        args.task = (args.task or '').strip()
        if not args.task or len(args.task) > 80 or not args.task.isprintable() or args.windowId is None:
            raise ValueError('需要有效的 --window 和 1～80 字符的 --task')
    session = os.environ.get('PI_SESSION_ID')
    if not session and os.environ.get('PI_CODING_AGENT') == 'true' and args.op not in ('windows', 'capabilities'):
        raise ControlError('SESSION_REQUIRED', '当前 Pi 命令未提供会话标识，请检查终端版本')
    args.owner = hashlib.sha256(('pi:' + session).encode()).hexdigest() if session else 'terminal'
    selector = vars(args).pop('browser')
    # 普通 CLI 和 batch 不接收协作凭据。Pi 通过独立管道传值，避免进入进程参数。
    if vars(args).pop('pi_tool'):
        if not session or not selector or not PROFILE_ID.fullmatch(selector) or args.op == 'batch':
            raise ValueError('Pi 工具需要完整的会话和个人资料标识')
        target = next((p for p in known if p['browserId'] == selector), None)
        if target and target['state'] == 'online' and target.get('protocol') != PROTOCOL:
            raise ControlError('RELOAD_REQUIRED', '目标资料仍为旧协议，完成当前任务后重载该资料的 1.6.0 扩展')
        with os.fdopen(3, 'rb') as pipe:
            private = json.loads(pipe.read(LIMIT + 1))
        if not isinstance(private, dict) or private.get('protocol') != PROTOCOL:
            raise ControlError('RELOAD_REQUIRED', '当前 Pi 工具仍为旧协议，请在终端空闲时 /reload')
        if set(private) - {'protocol', 'channel', 'challenge', 'choice', 'resumed', 'value', 'mode', 'waitFor', 'returnSnapshot', 'view', 'query', 'offset', 'limit', 'bulkClose'}:
            raise ValueError('Pi 工具参数无效')
        args.bulkClose = private.get('bulkClose') is True
        args.view = private.get('view', 'auto')
        args.query = private.get('query', '')
        args.offset = private.get('offset', 0)
        args.limit = private.get('limit', 60)
        if (args.view not in ('auto', 'dialog', 'page', 'text') or not isinstance(args.query, str) or len(args.query) > 160
                or type(args.offset) is not int or args.offset < 0 or type(args.limit) is not int or not 1 <= args.limit <= 200):
            raise ValueError('快照范围、关键词或分页无效')
        if not isinstance(private.get('channel'), str) or not PROFILE_ID.fullmatch(private['channel']):
            raise ValueError('Pi 工具连接标识无效')
        args.channel = private['channel']
        args.mode = private.get('mode', 'background')
        args.challenge = private.get('challenge')
        args.choice = private.get('choice')
        args.resumed = private.get('resumed') is True
        args.value = private.get('value')
        args.waitFor = private.get('waitFor')
        args.returnSnapshot = private.get('returnSnapshot') is True
    elif args.op == 'fill':
        args.value = sys.stdin.read(100001)
    if args.value is not None and (not isinstance(args.value, str) or len(args.value) > 100000):
        raise ValueError('需要不超过 100000 个字符的文本')
    if args.waitFor is not None and (not isinstance(args.waitFor, str) or not args.waitFor.strip() or len(args.waitFor) > 500):
        raise ValueError('等待条件必须是 1～500 字符的可见文字')
    result = dispatch(known, selector, args)
    return {**result, 'browserId': args.browserId}


if __name__ == '__main__':
    os.umask(0o077)
    native = sys.argv[1:2] and sys.argv[1].startswith('chrome-extension://')
    try:
        if native:
            host()
            sys.exit(0)
        reply = cli()
    except (ControlError, OSError, EOFError, ValueError) as error:
        if isinstance(error, ControlError):
            code = error.code
        elif isinstance(error, ValueError):
            code = 'INVALID_ARGUMENT'
        else:
            code = 'CONNECTION_LOST'
        reply = dict(ok=False, code=code, error=str(error))
        if native:
            if not isinstance(error, (EOFError, BrokenPipeError)):
                send(sys.stdout.buffer, {**reply, 'type': 'hostError'})
            sys.exit(1)
    print(json.dumps(reply, ensure_ascii=False))
    sys.exit(0 if reply.get('ok') else 1)
