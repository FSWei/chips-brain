"""生成单独的 Codex 按需查询配置，保留原安装和原账号设置。"""
import argparse
import json
import sys
from pathlib import Path


def create(source, runtime, dest):
    # Generate a fixed command. Never execute or copy free-form content from a plugin.
    source = source.resolve(strict=True)
    runtime = runtime.resolve(strict=True)
    if not runtime.is_file():
        raise ValueError('请指定安装 Scope Recall 的 Python 可执行文件')
    attachment = json.loads((source/'scope-recall/attachment.json').read_text(encoding='utf8'))
    if (attachment.get('host') != 'codex'
            or attachment.get('schema') != 'scope-recall.attachment/1'
            or not attachment.get('entry_id') or not attachment.get('root')
            or not Path(attachment['root']).is_absolute()
            or not (Path(attachment['root'])/'installation.json').is_file()):
        raise ValueError('需要已绑定共享库的 Codex 入口')
    plugin = json.loads((source/'skills/scope-recall/.mcp.json').read_text(encoding='utf8'))
    server = plugin['mcpServers']['scope-recall']
    args = ['-I','-B','-m','scope_recall.adapters.codex.mcp_entry','--home',str(source),'--host','codex']
    if (not Path(server['command']).is_absolute() or not runtime.samefile(server['command'])
            or server['args'] != args):
        raise ValueError('Python 或参数与已验证的 Scope Recall 安装格式不一致')
    def literal(value):
        return json.dumps(value,ensure_ascii=False)
    text = f'''approval_policy = "on-request"

[mcp_servers.scope-lookup]
command = {literal(str(runtime))}
args = {literal(args)}
startup_timeout_sec = 45
tool_timeout_sec = 45
required = true
enabled_tools = ["recall"]

[mcp_servers.scope-lookup.tools.recall]
approval_mode = "prompt"
'''
    dest = dest.absolute()
    dest.mkdir(exist_ok=False)
    with (dest/'config.toml').open('x',encoding='utf8') as f:
        f.write(text)
    return dest


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source',type=Path,required=True,help='已有的 Scope Recall 所在 Codex 配置目录')
    parser.add_argument('--runtime',type=Path,required=True,help='原安装使用的可信 Python')
    parser.add_argument('--dest',type=Path,required=True,help='新建的独立 Codex 配置目录，父目录必须已存在')
    a = parser.parse_args()
    try:
        path = create(a.source,a.runtime,a.dest)
    except (OSError,ValueError,KeyError,TypeError) as error:
        sys.exit(f'未生成配置。{error}')
    print('已创建',path/'config.toml')
    print('未复制账号、会话或钩子。此入口只请求查询工具，沿用原 Codex 入口的共享范围。')
    print('请在单独的 PowerShell 窗口中切到项目目录，再运行下面两行。关闭该窗口即可结束切换。')
    print("$env:CODEX_HOME = '" + str(path).replace("'","''") + "'")
    print('codex')
