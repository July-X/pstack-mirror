---
name: pstack-dsh
description: dsh-xlink 上运行任何 pstack 技能之前先读这份映射。Use before running /poteto-mode or any pstack skill in dsh-xlink, to map Cursor tool names, subagent fields, model slugs and paths onto what this workbench actually has.
---

# pstack 在 dsh-xlink 上的适配层

pstack 的技能正文按 Cursor 的工具名和路径写成。本技能只做一件事：告诉你那些名字在 dsh-xlink 上对应什么。它不改上游 60 个技能的任何字节。

## 会话约定

- 新会话第一次用 pstack 之前，先打 `/pstack-dsh`，再打 `/poteto-mode`（或别的 pstack 技能）。
- 本文件每个会话读一次即可；读过之后按 [references/mapping.md](references/mapping.md) 的表做映射，不必反复重读。
- 不要把本文件当成任务说明：它不替你选技能，只负责把名字换对。

## 包根

pstack 正文里的 `../../docs/...`、`../<name>/SKILL.md` 依赖物理路径解析，在链接模式与复制模式之间行为不一致。**本适配层一律用绝对包根路径，不依赖 `../../`。**

包根是技能商店中央库里这个包的目录，不是活动视图条目。定位命令写在 [references/mapping.md](references/mapping.md) 的「包根路径」一节；两平台都有，正常只有一个命中。拿到包根后：

- 上游技能正文：`<包根>/skills/<name>/SKILL.md`
- agent 定义：`<包根>/agents/<name>.md`
- 文档与 README：`<包根>/docs/...`、`<包根>/README.md`
- 语义版本与上游提交：`<包根>/pstack-version.json`

## 映射不到的东西

统一规则：**在回复里写一行 `Skipped in dsh-xlink: <这一步>. <原因>.`，然后继续下一步。** 不要停下来问、不要重试。后面的步骤需要这一步的产物（一个 URL、一把 key、一份 transcript）时，留占位符并在那行里点名。

具体到 Cursor 独有的能力（Automations、Bugbot 云端步骤、`agent-transcripts/`、`cursor-team-kit` 的 `/deslop`、custom mode 常驻等），处置表在 [references/mapping.md](references/mapping.md) 的「映射不到的项目」。

## 不要做的事

- 不要改写、补写或"顺手修好"上游技能正文；需要修的东西写进本技能的映射表。
- 不要因为某一步在 dsh-xlink 上做不到就整体停下；按上面的规则跳过并继续。
- 不要把 Cursor 的模型 slug（`claude-*`、`gemini-*`、`auto`、`inherit-parent`）传给子代理工具；省略 `model`，跟随当前会话模型。
- 不要假设子代理有只读标志、自定义类型或云端环境；这三项在 dsh-xlink 上都降级处理，见映射表。
