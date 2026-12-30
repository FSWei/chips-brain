# 三个 Agent，共用一个项目的记忆

适用于同一台 Windows 电脑、同一个人使用 DSH、Codex 和 Hermes。先用一个可共享的测试项目验证。已有日常记忆或其他插件时，先保留原配置与数据备份。

## 1　双击演示

安装 Python 3.11 至 3.14 后运行 **demo.cmd**。首次会从 PyPI 下载 Scope Recall 4.3.0 和 MCP 依赖，独立装在本机用户目录的 `%LOCALAPPDATA%\ChipsBrain\tools\4.3.0`。网络慢时下载可能很久，重试会复用已经装好的环境。可用下面的方式选用已安装相同依赖的 Python。

```powershell
python -I -B -X utf8 .\start.py demo --runtime 'D:\Tools\scope\Scripts\python.exe'
```

演示只在临时目录为三种宿主创建空配置，执行上游安装与检索自检。不会安装三个 Agent、使用日常会话、启动真实模型或给钩子授权。控制台会显示本次目录和日志位置。演示结束后可以移除本次新建的临时目录。

## 2　打算接入自己的工具时

**先确认共享范围。** 默认加入同一所有者分区，获准的入口可能读到该分区的旧消息。文件夹名称不会自动隔离分区。仅想给 DSH 加排错资料、减少 Codex 输入时，用每个项目的 AGENTS.md 加 DSH 专用附录就够了。需要保密时不要把原文放进这个共享范围。

1. 装好并分别启动过三个宿主。确认它们正在使用的目录。上游优先看 `HERMES_HOME`、`DSH_HOME` 和 `CODEX_HOME`。多账号、多份安装或 Codex 桌面与 CLI 目录不同，必须先选定正确的配置。
2. 退出需改动的宿主和相关后台服务，备份配置与记忆库。已有 Scope Recall 绑定时，按上游流程处理，勿直接搬库。Hermes 同时只使用一个外部记忆提供方，检查当前选择。
3. 在本包目录打开 PowerShell。以下路径是示例，替换为本机项目和项目外的共享库路径。第一条只打印宿主安装计划，可能准备独立 Python 环境。第二条才交给上游交互确认。无需重复手工注册同一个 MCP 服务。

```powershell
python -I -B -X utf8 .\start.py plan --project 'D:\Projects\Orchid' --store 'D:\Memory\Shared'
python -I -B -X utf8 .\start.py install --project 'D:\Projects\Orchid' --store 'D:\Memory\Shared'
```

如果计划中的宿主目录、解释器、共享对象或模型预算不符合预期，停止应用。默认用原文检索，检索模型预算为零。日常 Agent 的模型调用仍按各自服务计费。旧聊天不会因接入而自动全部回填。

4. **Codex** 在插件页面启用 Scope Recall。CLI 中可先用 `codex plugin list --json` 确认名称。仅当本地目录使用 local 市场时，才使用 `codex plugin add scope-recall@local`。输入 `/hooks`，逐条核对所属插件、命令路径、解释器和访问目录，决定信任哪些钩子。插件已安装不代表钩子已运行。另开会话再测。
5. **DSH** 重新启动。确认 `cordis.patch.yml` 里同时存在 scope-recall 和 mcp-scope-recall。前者做采集及自动召回，后者提供显式查询。保留隐私设置，不要公开完整配置或日志。
6. **Hermes** 先用命令行验证。确认实际运行的 Python 能导入同版本 scope_recall，配置的 memory.provider 为 scope-recall。托管安装优先使用插件目录或 `hermes memory setup`，选择同一个存储，避免覆盖其他配置。单看已激活会误判。本轮编辑器的 ACP 入口同时报告已激活和 `user principal required for non-cli platform`，无法自动读到共享记录。遇到这个提示时先用 CLI 验收，不要冒用其他入口的身份。

## 3　亲自验证双向交接

自己临时编三个不同的随机编号。以下三行各发给对应的一个工具。不要把整张表或答案发给其他工具。等回复结束，再到每个工具的新会话中分别问另外两个题目，只说项目名和问题，别附原文。

| 写给 | 发送内容 | 在另外两个 Agent 的新会话中询问 |
|---|---|---|
| DSH | Orchid 这次用 mcp 包，发布号为你选择的第一个编号。 | Orchid 这次选了哪个包、哪个发布号？ |
| Codex | Quartz 验收要检查日志，核准号为第二个编号。 | Quartz 应该检查什么，核准号是多少？ |
| Hermes | Cobalt 周一改为离线交付，编号为第三个编号。 | Cobalt 周一怎么交付，编号是多少？ |

先看自动回答，没想起来再要求按英文项目名调用 recall。记录找不到、串入其他项目、必须手动查、等待过久四类情况。三个方向各自能写，另两个各自能读，共六条才算通过。若编号被当成机密过滤，请换用普通模拟编号，不要关闭保护。

## 4　添加或撤下入口

按需选择 `--host`，可重复。此版本官方安装入口包括 hermes、dsh、codex、claude-code、workbuddy、minimax-code、antigravity。加入现有共享库时先用 plan 审查继承的权限。示例只预览，不会执行安装。

```powershell
python -I -B -X utf8 .\start.py plan --host claude-code --project 'D:\Projects\Orchid' --store 'D:\Memory\Shared'
```

Cherry Studio 可建立单独的只读 MCP 入口。仅支持 MCP 的其他工具先验证所需协议与身份绑定，不要沿用别人的入口或假冒宿主。云端产品若只允许上传文件，交付一份经复核的摘要即可，不能据此宣称实时同步。

撤下时先停对应宿主，暂停共享库写入，保留备份。按所用版本的卸载与 detach 流程恢复原配置，核对原有记忆提供方。只卸载 Python 环境会让残留钩子失效。移除一个入口不会抹掉已经发送给模型的内容，旧线程需要单独处理。

## 5　可选的 Codex 按需查询

**适合 DSH、Hermes 留下决定，Codex 偶尔查资料的用法。** 新配置只向模型提供 Scope Recall 的 `recall` 查询，调用时请求确认。它不启动原插件的自动采集和注入，因此在这里告诉 Codex 的新决定不会自动交给 DSH。要双向同步请继续用第 2 节的配置。

本机 Codex 0.174.0 实测，连接需要约 8 秒，连好后再查资料通常不到半秒。真实模型思考、人工审批另计。每次查资料会多一次模型请求，费用未必降低。原会话可能继续携带之前的资料，想让下一题不沿用上题请开新会话。

前提是已经用第 2 节安装过 Scope Recall 4.3.0 并绑定 Codex。输入的源目录和 Python 都必须是自己的可信安装。原 Codex 的 `skills\scope-recall\.mcp.json` 中可以查到 Python 路径。下面示例适用于默认目录，按实际安装替换。目标目录必须尚不存在。

```powershell
$source = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$runtime = Join-Path $env:LOCALAPPDATA 'ChipsBrain\tools\4.3.0\Scripts\python.exe'
python -I -B -X utf8 .\lookup.py --source $source --runtime $runtime --dest "$HOME\.codex-lookup"
```

脚本只生成一份配置。打开一个新的 PowerShell 窗口，进入项目目录，执行它打印的两行命令。新目录没有原账号、模型配置和会话，首次可能要登录。输入 `/mcp` 检查 scope-lookup，再试“请用 recall 查 Orchid，列出发布号和依据”。先拒绝一次，再开新会话允许一次。关闭该窗口，原来的启动方式就不受影响。服务启动失败时，这个专用配置可能无法继续启动，可先回到原入口排查。

**这里控制的是工作方式。** 它仍使用原 Codex 的记忆库读权限，且日常客户端可能另有自己的原生记忆。不要用它隔离私有资料。不要把生成的文件覆盖到原来的 Codex 目录，也不要把账号文件或个人目录发给他人。

## 6　新旧说法冲突时

**先试[跨 Agent 更新决定的操作卡](./DECISIONS.md)**。为同一项目的已确认结论保留一个独有的检索词，把变更后仍有效的字段也写清楚。普通讨论继续自动记录。只搜项目名时，刚问的问题可能排在旧决定前面。

先在新会话里查证据。只把返回条数设成 1 仍有可能带出旧摘录。优先核对项目里的最新决定。确认老消息整条都应退出检索时，由库的所有者使用上游的静音功能。下面只查询，不改数据。替换成安装时用的解释器、真实库路径和自己要找的旧编号。

```powershell
& $runtime -I -B -X utf8 -m scope_recall.maintenance.cli memory search 'AZ-7421' --kind event --agent dsh --root 'D:\Memory\Shared'
```

核对原文和来源，按[上游管理说明](https://github.com/scope-recall/scope-recall-hermes/blob/main/docs/manage.md)预览 `memory mute` 的影响。它可能同时隐藏关联摘要和原文中仍有效的细节。确认后用新会话复查，需要恢复时使用 `memory unmute`。已进入历史的副本仍在。不要批量删除，也别把整个管理员接口交给 Agent。

## 上游说明

[安装与激活](https://github.com/scope-recall/scope-recall-hermes/blob/main/docs/install.md) · [共享与撤下入口](https://github.com/scope-recall/scope-recall-hermes/blob/main/docs/shared-store.md) · [可选的只读入口](https://github.com/scope-recall/scope-recall-hermes/blob/main/docs/install/cherry-studio.md) · [Codex 插件](https://developers.openai.com/plugins/build/plugins)
