# pstack → dsh-xlink 映射表

pstack 技能正文用的是 Cursor 的名字。读完这份表，把正文里的每个 Cursor 名字换成 dsh-xlink 上真实存在的东西。表里没有的字段，丢掉并在回复里说明一句，不要把工具 schema 不认的值传进去。

本仓是只读镜像，安装地址（dsh-xlink 技能商店，完整 URL）：`https://github.com/July-X/pstack-mirror`。中央库目录名因此是 `github.com__July-X__pstack-mirror`（用简写安装会得到另一个 id，不要混用）。

## 包根路径

包根 = 技能商店中央库里这个包的目录。不要按安装 spec 硬编码：简写安装是 `<owner>__pstack-mirror`，URL 安装是 `github.com__<owner>__pstack-mirror`。用下面的命令定位，正常只有一个命中；命中多个说明混用了两种 spec 写法。

Windows（`pwsh`）：

```powershell
# 优先：按包名找中央库目录（两种 spec 形式都能命中）
Get-ChildItem "$env:USERPROFILE\.dsh-xlink\skills\packages" -Directory -Filter '*__pstack-mirror' |
  Select-Object -ExpandProperty FullName

# 备选：从活动视图条目的 junction 目标向上两级；复制模式下 Target 为空，退回上面一条
(Get-Item "$env:USERPROFILE\.dsh-xlink\skills\active\poteto-mode").Target
```

macOS / Linux：

```sh
# 优先
ls -d ~/.dsh-xlink/skills/packages/*__pstack-mirror

# 备选：活动视图条目的真实路径向上两级（复制模式下没有链接，退回上面一条）
readlink -f ~/.dsh-xlink/skills/active/poteto-mode
```

默认 `DSH_XLINK_HOME = ~/.dsh-xlink`。内核只保证注入 `DSH_HOME` 等变量，`DSH_XLINK_HOME` 不一定在模型侧的 shell 里，所以命令用 `$env:USERPROFILE\.dsh-xlink` / `~/.dsh-xlink` 兜底；用户确实重定向过再替换。内置快照种出的包与 URL 安装是同一个 id，这些命令同样适用。

拿到包根后：`<包根>/skills/<name>/SKILL.md`、`<包根>/agents/<name>.md`、`<包根>/docs/...`、`<包根>/README.md`、`<包根>/pstack-version.json`。

## 工具

| Cursor | dsh-xlink | 证据或状态 |
| --- | --- | --- |
| `Task`（起子代理） | `subagent`：`description` 必填（3–5 词），brief 放 `prompt`，可选 `name`；继续对话用 `send_message` | 当前工作台会话可用 |
| `AskQuestion` | `ask_user_question` | 当前工作台会话可用 |
| todolist 工具（`TodoWrite` 一类） | 优先用内核的 `todo_write`：整表替换，参数 `todos: [{ content, status }]`，`status` 取 `pending` / `in_progress` / `completed`（并行时可有多条 `in_progress`）；若当前会话或预设不可用，再把清单写进回复并逐阶段更新 | 证据：`@deepseek-ai/dsh-tool-todo` 注册 `todo_write`（`src/index.ts`、`src/reminder.ts`），`dsh-sdk-preset/presets/{standard,ptc,cordis}.patch.yml` 与 `dsh-base/cordis.patch.yml` 均列有 `- id: tool-todo`，壳端未屏蔽 |
| `Grep` / `Glob` | 优先用内核的 `grep` / `glob`；不可用时回退 shell `rg` | 当前会话有 `grep` / `glob` |
| 跑另一个 pstack 技能（`/name` 或「the **name** skill」） | `read <活动视图>/<name>/SKILL.md` 并照做；活动视图里没有该条目时读 `<包根>/skills/<name>/SKILL.md` | 读工具的内核实名是 `read`（`@deepseek-ai/dsh-tool-fs` 的 `src/read.ts`），直接用这个名字，不要沿用 Cursor 的旧名；不要指望技能工具能直接调 pstack 技能 |
| 告诉用户敲命令 | 写 `/<name>`（本仓不加插件前缀，不是 `/pstack:<name>`） | dsh-xlink 的技能没有前缀 |

## 子代理字段

| Cursor | dsh-xlink | 说明 |
| --- | --- | --- |
| `Task` 的 `subagent_type` / `subagent_type: generalPurpose` | 不传这个字段；按普通子代理处理 | 内核的 `subagent` 工具只接受 `description` / `name` / `prompt`（及可选的 `agent_preset`、`model`、`provider`），没有 `subagent_type` |
| `poteto-agent`、`comment-sicko` 自定义类型 | 读 `<包根>/agents/<name>.md` 的正文，去掉 frontmatter 后整段贴进子代理的 `prompt` | 内核不能注册自定义 agent 类型；见下面「7.3 实测结论」 |
| `poteto-agent` 文件里的 `model:` 行 | 丢掉，不传 `model` | 那是 Cursor slug，传给内核会报错 |
| `readonly: true` | 内核没有只读子代理标志；在 brief 里写「不要改文件」，事后 `git status` 核一遍 | 见「7.3 实测结论」 |
| `environment: "cloud"` | 换成工作树隔离（branch / worktree），并在 brief 里写清检出哪个分支 | 壳侧有工作树概念 |
| `environment: "local"` | 省略 | 本地默认 |
| `cloud_base_branch: <b>` | 在 brief 里让子代理先检出 `<b>` | 没有对应字段 |
| `run_in_background: true` | 省略 | 子代理默认后台跑，结束会通知 |
| `resume` | 用 `send_message` 继续同一个子代理；上下文不够时新起一个并把上一轮结果贴进 `prompt` | 子代理可续聊 |
| `file_attachments` | 在 `prompt` 里列路径 | 没有附件对象，只能给路径 |

### 7.3 实测结论（0.3.0-rc.1）

只读检查本机已安装内核 `~/.dsh-xlink/dsh/desktop/kernels/0.3.0-rc.1/node_modules/@deepseek-ai/`（`dsh`、`dsh-subagent`、`dsh-tool-subagent`、`dsh-skill-filesystem` 等）：全树搜索 `subagent_type`、`customAgent` 均无命中；`readonly` 只出现在 TypeScript 的 `readonly` 修饰符上，不是运行时能力；也没有 `agent-transcripts` 这类目录约定。`dsh-tool-subagent` 的工具参数只有 `description`、`name`、`prompt`、`agent_preset`、`model`、`provider`。

所以：

1. 不支持自定义子代理类型 → 把 `<包根>/agents/<name>.md` 的正文（去掉 `---` frontmatter，含 `model:` 行）贴进 brief。
2. 不支持只读子代理 → brief 里明写「只读：不要改文件，不要提交」，结束后跑 `git status --short` 核验。
3. 不支持 `environment: "cloud"` → 用工作树/分支隔离代替，并在 brief 里写清分支名。

## 模型

| Cursor | dsh-xlink | 说明 |
| --- | --- | --- |
| `claude-<family>-<version>-<effort>[-fast]` | 省略 `model`，跑当前会话模型，并在回复里说明一句 | 内核不认 Cursor slug |
| `gemini-*` 等非 Claude slug | 省略 `model` | 同上 |
| `auto` / `inherit-parent` | 省略 `model` | 同上 |
| `~/.cursor/rules/pstack-models.mdc` | 没有对应物，按「映射不到的项目」处理 | 内核没有 always-apply 规则文件机制 |
| `/setup-pstack` 的角色模型配置 | 降级：不写任何规则文件，所有角色跟随当前会话模型 | 预算与角色确认照做，只用于展示 |

## 路径

| Cursor | dsh-xlink |
| --- | --- |
| `.cursor/skills/`、`~/.cursor/skills/` | 项目级 `<projectRoot>/.dsh/skills/`（rank 100）或 `<projectRoot>/.agents/skills/`（rank 200） |
| `../../docs/...`、`../../README.md` | `<包根>/docs/...`、`<包根>/README.md`（绝对路径，不依赖 `..` 解析） |
| `../<name>/SKILL.md` | `<活动视图>/<name>/SKILL.md`；活动视图里没有该条目时改读 `<包根>/skills/<name>/SKILL.md` |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | 本地 `<包根>/<path>` 存在就读本地，不要去 fetch |
| `~/.cursor/projects/<slug>/agent-transcripts/` | 没有对应物，按「映射不到的项目」跳过 |
| `~/.cursor/plugins/`（找 pstack 自身安装位置） | 用上面「包根路径」的定位命令，不要遍历 `.cursor/` |

### 具体落点

- `/poteto-mode` 要求把 `poteto-agent` 的绝对路径写进每个子代理的 kickoff：写 `<包根>/agents/poteto-agent.md`，并同时给出 `<包根>/skills/poteto-mode/SKILL.md`（`worker.md` 在同目录）。
- 面板关停某个技能后，活动视图里不再有它的条目，`../<name>/SKILL.md` 会断链：改读 `<包根>/skills/<name>/SKILL.md`，中央库保留全量内容。
- 语义版本不在 git tag 上：读 `<包根>/pstack-version.json` 的 `upstreamVersion` 与 `upstreamCommit`（短 hash 前 7 位即版本第二段）。

## 映射不到的项目

统一处置：在回复里写一行 `Skipped in dsh-xlink: <这一步>. <原因>.`，然后继续下一步；不要停下、不要重试。后续步骤需要产物（URL、key、文件）时留占位符并点名。

| 项目 | 处置 |
| --- | --- |
| `/setup-pstack` 写 `~/.cursor/rules/pstack-models.mdc` | 不写文件。说明「dsh-xlink 没有 always-apply 规则文件，pstack 的角色模型全部跟随当前会话模型」，其余步骤（预算、角色确认）照做但只用于展示 |
| Cursor Automations（routine、`update_state`、`api2.cursor.sh/automations` webhook、routine 唤醒、`SendToUser` 取密钥） | 跳过并说明 |
| Bugbot | 跳过并说明；PR 上的普通 review 线程照常处理 |
| Cursor cloud agents | `environment: "cloud"` 按工作树处理；需要云端看板或它自己机器的步骤跳过 |
| 内置 PR 工具 | 用 `gh` 命令，这不是跳过，不写那一行 |
| `cursor-team-kit` 的 `/deslop`、`control-ui`、`control-cli` | 跳过并说明（那是另一个插件，不在 pstack 里） |
| transcript 挖掘（`automate-me`、`recall`、`show-me-your-work` 读 `agent-transcripts/`） | 跳过并说明；这三处都要求只读本工作区的 transcript，没有对应目录就不猜 |
| custom mode（Option/Alt+Enter 常驻） | 没有对应物。说明「pstack 在 dsh-xlink 上不能常驻，需要时重新打 `/poteto-mode`」 |
| `.cursor/` 下的项目规则、`.cursor-plugin/plugin.json` | 不生效；项目级规则改用 `<projectRoot>/.dsh/` 或 `AGENTS.md` 的既有约定，插件清单只是镜像仓的版本来源 |
| Cursor 安装与内置命令：`/add-plugin pstack`、Customize 侧栏安装、`/plugin marketplace add cursor/plugins`、`/plugin install pstack@cursor-plugins`、`/loop`、`/create-skill`、Cursor Plan Mode | dsh-xlink 已经通过技能商店把 pstack 装好了（内置快照或完整 URL 安装），上述 Cursor 安装入口与内置命令都不存在。按 `Skipped in dsh-xlink: <这一步>. <原因>.` 跳过并继续，不要让用户去别处执行这些命令；需要新技能时用本仓已有的 `/reflect` 一类技能，而不是 Cursor 的 `/create-skill` |
| `AskQuestion` 在非交互会话（无 `ask_user_question`） | 改用普通文字提问，不写跳过行 |

## 交付形态提醒

- 本包在 dsh-xlink 上是一个普通技能包：61 个技能条目（60 个上游 + `pstack-dsh`），`disable-model-invocation` 的技能不进模型目录，只有用户打 `/` 或被 `poteto-mode` 路由时才进上下文。
- 上游内容层不要改；要补映射、补说明，改本文件与 `skills/pstack-dsh/SKILL.md`。
- 通过完整 URL 安装或更新，不要用 `owner/repo` 简写；两种写法算出的中央库 id 不同，更新会落到另一个目录。
