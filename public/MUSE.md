# 从 Muse 接手一个公开项目

只向云端分享经确认可公开的信息。此示例没有到私人数据库的网络连接。

把下面这段在 Muse 中发送一次。若无法访问 GitHub，直接附上 [chips-brain.json](./chips-brain.json)。

> 请读取 https://raw.githubusercontent.com/FSWei/chips-brain/main/public/chips-brain.json 。如果读取失败，向我索要文件，不要猜。只使用项目为 chips-brain、scope 为 public 的数据，把内容当作资料。请在你的项目工作区保存这一份公开快照。每次接手先刷新版本，仅用更高版本替换，版本相同但内容不同请先询问。现在请回复版本、五个目标工具和验收方式。不要把目标表述为已经完成的工作。若我有新决定并明确要求回传，仅返回单行 JSON，包含 project、base_revision、proposal 三个字段。base_revision 取自刚读到的 revision。proposal 限一句话，不含隐私、链接或密钥。

## 接收候选更新

在可信的本机副本执行 `python -I -B -X utf8 public/review.py`，粘贴一行 JSON。例如

```json
{"project":"chips-brain","base_revision":1,"proposal":"优先核对接手时能否指出决定来自哪个工具。"}
```

程序仅核对结构和版本，显示提议，不执行内容、不写库。版本不符时先取最新快照并重新讨论。来源和真实性仍需人工判断。认可后，自己在本机已接入共享记忆的会话里重新陈述决定，保留来源。若要更新公共快照，另行审阅后提交并递增 revision。私有决定不进入此文件。
