#!/usr/bin/python3
"""Register the local Chrome native hosts on macOS, without replacing an existing installation."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sidebar', action='store_true', help='also register the Pi sidebar chat host')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('This installer supports Google Chrome on macOS only.')
    root = Path(__file__).resolve().parent
    home = Path.home()
    directory = home / 'Library/Application Support/Google/Chrome/NativeMessagingHosts'
    cli = home / '.local/bin/agent-edge'
    hosts = {'dev.agent.browser_control': root / 'bridge.py'}
    if args.sidebar:
        if not os.access(home / '.pi/agent/bin/pi', os.X_OK):
            parser.error('Sidebar chat requires an executable ~/.pi/agent/bin/pi.')
        hosts['dev.agent.pi_chat'] = root / 'pi_chat.py'

    # 从扩展公钥计算唯一允许的来源，保持主机与解压扩展一致。
    manifest = json.loads((root / 'extension/manifest.json').read_text(encoding='utf-8'))
    digest = hashlib.sha256(base64.b64decode(manifest['key'], validate=True)).hexdigest()
    extension_id = ''.join('abcdefghijklmnop'[int(c, 16)] for c in digest[:32])
    if os.path.lexists(cli) and not (cli.is_symlink() and cli.resolve() == root / 'bridge.py'):
        parser.error(f'Existing CLI points elsewhere. Review {cli} before continuing.')
    pending = {}
    for name, program in hosts.items():
        if not os.access(program, os.X_OK):
            parser.error(f'Host is missing or not executable: {program}')
        path = directory / f'{name}.json'
        config = {'name': name, 'description': 'Pi Browser Use', 'path': str(program),
                  'type': 'stdio', 'allowed_origins': [f'chrome-extension://{extension_id}/']}
        if os.path.lexists(path):
            if path.is_symlink() or json.loads(path.read_text(encoding='utf-8')) != config:
                parser.error(f'Existing registration differs. Review {path} before continuing.')
        else:
            pending[path] = config

    os.umask(0o077)
    directory.mkdir(parents=True, exist_ok=True)
    cli.parent.mkdir(parents=True, exist_ok=True)
    if not cli.is_symlink():
        cli.symlink_to(root / 'bridge.py')
    for path, config in pending.items():
        with path.open('x', encoding='utf-8') as stream:
            json.dump(config, stream, indent=2)
            stream.write('\n')
    print('Chrome native hosts:', ', '.join(hosts))
    print('Load unpacked extension:', root / 'extension')
    print('Expected extension ID:', extension_id)


if __name__ == '__main__':
    main()
