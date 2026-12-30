![Chips Brain — Switch agents. Keep the context.](assets/continuity.svg)

<div align="center">

**换个 Agent，接着做同一个项目。**

[快速开始](#快速开始)　·　[接入自己的工具](examples/quickstart/README.md)　·　[修改决定](examples/quickstart/DECISIONS.md)　·　[Muse 交接](public/MUSE.md)　·　[MIT](LICENSE)

</div>

在 Codex 定下发布窗口，明天换到 Hermes，不必从头解释。临时改期后，DSH 应该能告诉你**新的时间、谁改的、从哪里查到的**。

Chips Brain 整理跨 Agent 记忆的安装方法、权限边界和验证步骤。默认复用 [Scope Recall](https://github.com/scope-recall/scope-recall-hermes) 保存与查询记录。保留每个工具的会话、技能和个性设置。旧版实验内核仍可[单独查看](https://github.com/FSWei/chips-brain/blob/fdeb094bb93936c0ecd47b7de3eff38c5bf94f36/README.md)。

## 快速开始

**只看一个例子**　打开[公开项目快照](public/chips-brain.json)。它只包含一条已选定的方向和验收方式，适合交给无法访问本机的云端助手。

**在 Windows 验证本机安装**　准备 Python 3.11–3.14，在仓库根目录运行

```powershell
python -I -B -X utf8 examples/quickstart/start.py demo --host codex --host dsh --host workbuddy --host hermes
```

首次会在用户目录创建独立 Python 环境，联网安装 Scope Recall 4.3.0 和 MCP 依赖。演示使用临时配置，结束后打印日志位置。已有相同依赖时可在命令末尾加 `--runtime` 和 Python 解释器路径。演示不使用模型，也不更改你的日常宿主配置。

**准备真实接入**　先读[安装与撤回说明](examples/quickstart/README.md)，备份原配置和记忆库，再检查安装计划。下面只预览两个入口，路径请换成自己的。

```powershell
python -I -B -X utf8 examples/quickstart/start.py plan --host codex --host workbuddy --project D:\Projects\Orchid --store D:\Memory\Shared
```

> [!IMPORTANT]
> 加入同一共享范围可能让新入口读到已有对话。只用自己有权共享的项目。文件夹名、提示词和检索预算都不能替代访问控制。请勿把原始聊天库、密钥或个人配置提交到 Git。

## 当前接入情况

下面记录一台 Windows 电脑上的验证范围。宿主版本、用户身份和批准的钩子都会影响实际结果。

| 入口 | 已验证 | 使用时还要检查 |
| --- | --- | --- |
| Codex | 用户原话可被其他入口查到，也能读回 WSL 的记录 | 在 `/hooks` 核对具体命令与信任状态 |
| DSH | 已配置的 MCP 服务可读取来自 Codex 和 WSL 的原话 | 在实际使用的配置中检查采集和检索 |
| WorkBuddy | 安装自检和 MCP 原文查询通过 | 桌面端重启后验证新会话的自动采集与回答 |
| Hermes | 在 WSL 的本机 CLI 中验证共享查询和显式写入 | 本机使用单独的连接配置。Windows 演示不会接管 WSL 或现有记忆插件 |
| Muse | 提供[公开快照和回传检查](public/MUSE.md) | 需在云端读取。私人库没有开放网络入口 |

## 用同一件事检验交接

1. 在第一个工具定下一个项目代号、发布日期和随机验收词。结束这一轮对话。
2. 在另一个工具的新会话里只提供代号，询问日期、验收词和来源。核对它是否真的找到了原文。
3. 在第二个工具更改日期，保留验收词。再用第一个工具的新会话查一次，记录旧日期是否仍被当成有效决定。
4. 分开记录接口是否找到原话、模型是否答对、是否需要手动提醒。答错或无法判断时保留失败结果。参考[更正与冲突处理](examples/quickstart/DECISIONS.md)。

这些步骤用于检验你自己的环境。它们不代表公开基准得分，也不能据此推断其他工具的表现。

## 参与改进

欢迎提交可复现的接入案例。请写清宿主版本、操作系统、存储范围、是否自动触发和实际失败的步骤。用虚构内容重现问题，提交前移除本机路径、账号和凭据。

[安装脚本](examples/quickstart/start.py) · [上游项目](https://github.com/scope-recall/scope-recall-hermes) · [云端提议检查器](public/review.py) · [许可证](LICENSE)
