"""Small Windows launcher for upstream Scope Recall setup. No memory processing."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import venv

VERSION = '4.3.0'
PRIMARY = ['hermes','dsh','codex']

def run(args, **kwargs):
    return subprocess.run(list(map(str,args)), check=True, **kwargs)

def runtime(args):
    if args.runtime:
        py = args.runtime.resolve(strict=True)
    else:
        base = Path(os.environ.get('LOCALAPPDATA') or Path.home())/'ChipsBrain'/'tools'/VERSION
        py = base/('Scripts/python.exe' if os.name=='nt' else 'bin/python')
        if not py.exists():
            print('正在准备单独的 Python 环境。首次需要联网下载依赖。',flush=True)
            venv.EnvBuilder(with_pip=True).create(base)
        probe = subprocess.run([py,'-I','-B','-c',
            "import scope_recall,mcp;import importlib.metadata as m;sys_version=m.version('hermes-scope-recall');raise SystemExit(sys_version!='"+VERSION+"')"],
            stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if probe.returncode:
            run([py,'-I','-m','pip','install','--disable-pip-version-check','--timeout','180','--retries','3',
                 'hermes-scope-recall[codex]=='+VERSION])
    run([py,'-I','-B','-c',"import scope_recall,mcp;from mcp.server import Server;import importlib.metadata as m;print('Scope Recall',m.version('hermes-scope-recall'));raise SystemExit(m.version('hermes-scope-recall')!='"+VERSION+"')"])
    return py

def demo_env(py,folder,targets):
    # Host locations are supplied by the selected release. Never use the user's host directories in demo mode.
    hosts = json.loads(run([py,'-I','-B','-X','utf8','-c',
        'import json;from scope_recall.host_registry import HOSTS;print(json.dumps({n:r.home for n,r in HOSTS.items()}))'],
        capture_output=True,encoding='utf8').stdout)
    safe = {k:v for k,v in os.environ.items() if k.upper() in {
        'PATH','PATHEXT','SYSTEMROOT','WINDIR','SYSTEMDRIVE','COMSPEC','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS',
        'PROGRAMFILES','PROGRAMFILES(X86)'}}
    for key,foldername in dict(HOME='.',USERPROFILE='.',LOCALAPPDATA='local',APPDATA='roaming',
            XDG_CONFIG_HOME='config',XDG_CACHE_HOME='cache',XDG_DATA_HOME='data',TMP='tmp',TEMP='tmp').items():
        location=folder/foldername
        location.mkdir(parents=True,exist_ok=True)
        safe[key]=str(location)
    for host in targets:
        if not hosts.get(host):
            raise ValueError(f'{host} 无自动安装入口。支持 {", ".join(n for n,v in hosts.items() if v)}')
        key,_=hosts[host]
        (folder/host).mkdir(exist_ok=True)
        safe[key]=str(folder/host)
    safe.update(PYTHONUTF8='1',GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL=os.devnull,NO_COLOR='1',
                HTTP_PROXY='http://127.0.0.1:1',HTTPS_PROXY='http://127.0.0.1:1',NO_PROXY='localhost,127.0.0.1')
    return safe

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('mode',choices=['demo','plan','install'],nargs='?',default='demo')
    p.add_argument('--runtime',type=Path,help='使用已安装 Scope Recall 4.3.0 和 MCP 的 Python')
    p.add_argument('--host',action='append',help='可重复指定，默认 hermes、dsh、codex')
    p.add_argument('--project',type=Path,help='真实项目根目录，仅 plan 与 install 需要')
    p.add_argument('--store',type=Path,help='真实共享库目录，仅 plan 与 install 可用')
    a=p.parse_args()
    targets=list(dict.fromkeys(a.host or PRIMARY))
    demo=a.mode=='demo'
    if demo and (a.project or a.store):p.error('演示只允许新建临时目录')
    if not demo and not (a.project and a.project.is_dir()):p.error('请用 --project 明确指定已有项目目录')
    if not demo and a.store and not a.store.is_absolute():p.error('--store 需要绝对路径')
    if not a.runtime and not ((3,11)<=sys.version_info[:2]<(3,15)):p.error('请用 Python 3.11 至 3.14')
    py=runtime(a)
    if demo:
        folder=Path(tempfile.mkdtemp(prefix='chips-memory-')).resolve()
        env=demo_env(py,folder,targets)
        project=folder/'project'
        project.mkdir()
        store=folder/'store'
        print('演示目录',folder,flush=True)
    else:
        project=a.project.resolve()
        store=a.store
        env=None
    cmd=[py,'-I','-B','-X','utf8','-m','scope_recall.maintenance.cli','setup','--project',project]
    if store:cmd+=['--store',store]
    for host in targets:cmd+=['--host',host]
    # Only upstream setup may write real configuration, after its own interactive confirmation.
    if demo:
        result=run(cmd+['--dry-run','--plan-json'],cwd=project,env=env,capture_output=True,encoding='utf8')
        plan=json.loads(result.stdout)
        if plan.get('blockers') or {r['host'] for r in plan['hosts']}!=set(targets) or Path(plan['store']).resolve()!=store:
            raise ValueError('安装计划不符合隔离条件，已停止')
        for row in plan['hosts']:
            if (row['action']!='install' or row.get('package_command') or Path(row['python']).resolve()!=py.resolve()
                    or Path(row['home']).resolve()!=folder/row['host'] or not Path(row['target']).resolve().is_relative_to(folder)):
                raise ValueError('安装计划越出演示范围，已停止')
        print('将检查',', '.join(targets),'的共享库安装，模型预算为零。',flush=True)
        log=folder/'result.txt'
        with log.open('w',encoding='utf8') as f:
            rc=subprocess.run(list(map(str,cmd+['--yes'])),cwd=project,env=env,stdout=f,stderr=subprocess.STDOUT).returncode
        print('本次安装日志',log)
        report=log.read_text(encoding='utf8',errors='replace')
        if rc or '"status": "ready"' not in report:
            raise ValueError('演示安装未通过，请检查演示目录中的日志')
        print('隔离安装与上游检索自检通过。尚未启动日常 Agent，也未改变其配置。')
        print('要接入自己的工具，请阅读 README.md，先执行 plan。')
    else:
        if a.mode=='plan':cmd+=['--dry-run']
        elif not (sys.stdin.isatty() and sys.stdout.isatty()):raise ValueError('真实安装需要交互式终端核对上游计划')
        run(cmd,cwd=project,env=env)

if __name__=='__main__':
    try:
        main()
    except (OSError,ValueError,subprocess.CalledProcessError) as e:
        print('未完成。',e,file=sys.stderr)
        if getattr(e,'stderr',None):print(e.stderr,file=sys.stderr)
        sys.exit(1)
