# chips-brain

> 一个宿主无关的 agent 记忆内核。Hermes、DeepSeek Harness、Claude Code、Codex 都只是壳，记忆是共用的那一份。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)
![deps](https://img.shields.io/badge/dependencies-0-blue)

## 问题

每个 agent 都有自己的记忆：Hermes 有 `MEMORY.md`，DSH 抄了一份，Claude Code 用 `CLAUDE.md`，Codex 用另一个文件。
结果是同一个你，在四个地方被记成四个人；规则也各写一遍，慢慢漂移。

提示词约束不住这件事——模型会"合理化"绕过。规则必须在代码里，而且只能有一份。

## 做法

```
                  文件即唯一真相
        ┌──────────────────────────────┐
        │  <brain>/memories/MEMORY.md  │  一行索引，≤150 字
        │  <brain>/memories/USER.md    │  用户画像
        │  <brain>/SOUL.md             │  身份（只读）
        │  <brain>/memories/archive/   │  超限自动归档
        └──────────────┬───────────────┘
                       │  唯一写入路径
                 ┌─────▼─────┐
                 │  brain.js │  锁 + 规则 + 审计 + 归档
                 │ policy.js │  索引级 / 结构 / 相似度 / 死引用
                 └─────┬─────┘
        ┌──────────────┴──────────────┐
   adapters/hermes              adapters/dsh
   MemoryStore 写闸              MemoryProvider 写闸
```

三个不变式：

1. **文件是唯一真相**——没有数据库、没有中间层，`cat MEMORY.md` 就是全部。
2. **规则只有一份**——`kernel/policy.js`，两个宿主都调它，谁也不能自己发明一套。
3. **写入必须过闸**——不合规的写入进不去，而不是"写进去再告警"。

## 快速开始

```bash
# 1. 建一个脑目录
mkdir -p ~/agent-brain/.brain/bin ~/agent-brain/.brain/prompts ~/agent-brain/memories
cp kernel/bin/*.js ~/agent-brain/.brain/bin/
cp kernel/prompts/*.md ~/agent-brain/.brain/prompts/
cp kernel/rules.example.yaml ~/agent-brain/.brain/rules.yaml

# 2. 写第一条（默认读 $BRAIN_ROOT，未设置时按 bin/ 上两级推断）
export BRAIN_ROOT=~/agent-brain
node ~/agent-brain/.brain/bin/brain.js append --file MEMORY \
  --text "记忆规则：一行索引、详情进 skill，见 skill chips-brain"

# 3. 看看状态
node ~/agent-brain/.brain/bin/brain.js status
```

不合规的写入会被拒，并告诉你为什么：

```json
{
  "ok": false,
  "error": "structured_content",
  "message": "结构化内容（bullet list）应写进 skill｜可选：shorten/create_skill/force",
  "suggestions": [
    { "action": "shorten", "hint": "压到一行索引（≤150 字），细节写进 skill" },
    { "action": "create_skill", "hint": "用 skill_manage 建 skill 放细节" },
    { "action": "force", "hint": "确认必须留在记忆里→强写（不推荐）" }
  ],
  "pending_id": 3
}
```

## CLI

| 命令 | 作用 |
|---|---|
| `status` | 各文件字符数 / 条数 / 余量 |
| `check` | 只判定不写，返回 `{ok, reason, detail, suggestions}` |
| `append` | 追加一条（超限自动归档最老条目，而非拒写） |
| `replace` / `remove` | 按 `--match` 片段替换 / 删除 |
| `list` / `search` | 列出 / 检索（含归档层） |
| `pending` | 查看被拒的写入（落盘，不随进程丢失） |
| `resolve --id N --choice force\|drop` | 处理待定违规 |
| `applyOps --ops-json '<[ops]>'` | 原子批量：同一把锁内全部校验通过才落盘，任一条失败整批不改 |
| `audit` / `doctor` | 看审计尾部 / 只读体检（预算、每条形状、技能体积） |
| `classify --text '…' [--reason R] [--file MEMORY]` | 被拒后让 LLM 分诊：这条该进哪个 skill / scope / 契约 / 该丢弃，并给出可落盘的改写（需配 key，见下） |

所有命令输出 JSON，`--file MEMORY|USER` 指定目标，`--force` 跳过策略（仍绕不过密钥与预算）。

## 一条记忆的三种合法形状

写入闸只接受这三种，其余一律拒绝并给出 `suggestions`：

| 形状 | 判据 | 例子 |
|---|---|---|
| **短事实** | 单行、自包含、≤ `short_fact_max`（默认 80 字） | `Git 提交身份统一 …` |
| **指针行** | 一句话结论 + 一个指针，指针必须真实存在且在 `pointer.roots` 下 | `… 见 skill chips-brain` / `… → memories/records/hw/pinout.md` |
| **画像** | 仅 `USER.md`，`short_fact_max=200` 的自包含描述 | 一段人设/偏好 |

多行、bullet、箭头链、表格、一个以上指针 → `structured_content` / `unindexed_detail`；正文去 `references/` 或 `memories/records/`，记忆只留一行。

## 拦截后怎么走（可选 LLM 分诊）

被闸拒绝的条目会落进 `.brain/pending.json`。除了人工 `resolve`，也可以让模型先判去处：

```bash
export BRAIN_LLM_KEY=sk-…          # 也接受 DEEPSEEK_API_KEY
node ~/agent-brain/.brain/bin/brain.js classify --file MEMORY \
  --reason scope_leak --text '那条被拒的原文'
```

返回固定字段的 JSON：`decision`（`skill|skill_new|scope|contract|user|memory|drop`）、`target`、可直接落盘的 `index_line`、`why`、`confidence`。技能候选由调用方按相关度裁剪后传入，模型不参与检索；提示词在 `.brain/prompts/classify.md`，**不配 key 就只做拒绝、不联网**。

## 可选：按需 sidecar + 注入开关

`ops/` 是可选组件，不装也能只用 kernel；装了之后 DSH/Hermes 可通过一个按需启动的本地 sidecar 调 LLM 兜底，并把 key 从 adapter 中移出去。

```bash
# 1) 复制 ops 脚本到脑根
mkdir -p ~/agent-brain/ops
cp ops/*.py ~/agent-brain/ops/

# 2) 需要 PyYAML（audit 兜底读取 rules.yaml）
#    pip install pyyaml

# 3) key 只放本地（不要提交）
mkdir -p ~/agent-brain/.brain/secrets
printf '%s' 'sk-…' > ~/agent-brain/.brain/secrets/llm.key
chmod 600 ~/agent-brain/.brain/secrets/llm.key

# 4) 手动起/停（adapter 也会按需拉起）
python3 ~/agent-brain/ops/brain_sidecar.py --serve
```

读取顺序：`BRAIN_LLM_KEY` → `DEEPSEEK_API_KEY` → `BRAIN_LLM_KEY_FILE` → `.brain/secrets/llm.key` → `.brain/llm.key`。  
sidecar 只绑 `127.0.0.1`，默认 120 秒无 lease 自动退出。

### 注入开关

非 Hermes 宿主默认注入；可以按 host 关闭，不改配置文件：

```bash
python3 ~/agent-brain/ops/brain_inject.py off --host dsh
python3 ~/agent-brain/ops/brain_inject.py status --host codex
```

- 状态：`.brain/runtime/injection.json` 的 `hosts.<name>`；
- 关闭只停 system prompt 注入，memory/scope 写入、doctor、audit、sidecar 均继续；
- Hermes 保持始终注入。

### 被拒写入的 LLM 建议

`ops/write_review.py` + sidecar `/v1/review` 可在 `brain.applyOps` 拒绝一条写入后，给一次 target/needs_review 建议（不自动写、不覆盖确定性拒绝）。`route_required` 直接用确定性 route，不调 LLM。

## 配套脚本

| 脚本 | 作用 |
|---|---|
| `kernel/bin/skill-log.js` | 给非 DSH 宿主（Hermes）的技能写入补 DSH 兼容记录：blob + 索引 + 审计 |
| `kernel/bin/skill-split.js` | 把 SKILL.md 的 H2 章节搬进 `references/`，带快照与标题保真检查、支持 `--dry-run` |
| `scripts/churn-report.py` | 技能改动体检：近 N 小时每技能写入数 / 后台次数 / 整篇重写迹象，超阈值 WARN/ALERT |

## 规则（`rules.yaml`）

```yaml
files:
  MEMORY.md: { char_limit: 2200, entry_max: 150 }
  USER.md:   { char_limit: 1375, entry_max: 200 }
  SOUL.md:   { char_limit: 4000, writable: false }   # 人格文件只由人改
separator: "\n§\n"
forbid_patterns: [ "sk-[A-Za-z0-9]{20,}", "ghp_[A-Za-z0-9]{30,}", ... ]
lock:  { dir: .brain/lock, stale_seconds: 60 }
audit: .brain/audit.jsonl
```

改这一份，两个宿主同时生效。

## 适配器

### DSH（DeepSeek Harness）

`adapters/dsh` 是一个 `MemoryProvider`：`read / applyBatch / snapshot / renderContext` 全部委托 `brain.js`。
配合社区的 `@lmzhen/dsh-evolution-all` 外壳，在 `cordis.patch.yml` 里把 `memory.provider` 钉到 `chips-brain`。
细节见 [`adapters/dsh/README.md`](adapters/dsh/README.md)。

### Hermes

`adapters/hermes` 是一个小插件：包装 `MemoryStore.add` / `apply_batch`，写前调 `brain.js check`，
不合规直接返回错误。**不能**用 `pre_tool_call` 钩子——`memory` 是 agent-loop 内联工具，钩子不触发；
也不能靠 provider 注册同名工具——会被 `_HERMES_CORE_TOOLS` 过滤。踩坑记录见
[`docs/WRITE-GATE.md`](docs/WRITE-GATE.md)。

## 为什么是"索引级"

实测：一个 1800 字符的记忆文件约 1.3K token，全量注入比"先检索再注入"更便宜；真正贵的是技能库
（几百个 `SKILL.md`，几 MB）。所以策略是：

- **记忆层**：一行索引 + 指针，永远全量注入；
- **技能层**：按需加载；
- **细节**：`SKILL.md` 里，记忆只留"见 skill X"。

这也是 MIS（Memory-Index-Skill）的核心，chips-brain 把它从 Hermes 插件里抽成了宿主无关的内核。

## 实测

| 项目 | 结果 |
|---|---|
| 并发写 | 20 进程同写，零丢失，0.5s |
| 规则单测 | 9/9（结构/多点/细节/长度/死引用/相似度） |
| 跨语言锁 | 20 Python + 20 Node 同写，40/40 |
| 写闸 | Hermes / DSH 两侧均真机验证：违规被拒，合法放行 |
| 真实记忆开销 | 1628 字符 / 19 条，约 1.2K token |

## 已知边界

- **Hermes 侧的写不进 `audit.jsonl`**（只过 `check`），审计完整的是 DSH 与 CLI 路径。
- 每次写会起一个 node 进程（约 80ms）。
- 归档策略是"最老优先"，还没有访问频率加权。
- 没有内置加密；脑目录该放私有盘，别提交到公开仓库。

## 路线图

- [ ] 访问日志 + stale 检测（哪些索引长期没被读）
- [ ] 写闸放行时补 audit（补齐 Hermes 审计）
- [ ] npm 发包 `@chips/brain`，`npx chips-brain init`
- [ ] 适配器：Claude Code（`CLAUDE.md` 桥）、Codex

## License

MIT © FSWei
