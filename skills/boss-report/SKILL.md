---
name: boss-report
description: 向 BOSS AI 汇报用户授权任务的完成情况、产出和下一步，或查询令牌绑定成员的本人日报。用户提到 boss-report、上报 BOSS AI、主动汇报或查询 BOSS AI 日报时使用。普通写作、代码开发和采集器同步不触发。
---

# BOSS AI 主动汇报

优先使用已配置的 `boss-report` MCP 工具，或直接调用本 Skill 内置的零依赖独立脚本 `node ~/.agents/skills/boss-report/scripts/boss-report.mjs`（若安装在 `~/.claude/skills/boss-report` 则使用对应路径）。详细安装、个人令牌与 MCP 配置见 [接入说明](references/setup.md)。

1. 确认用户已要求向 BOSS AI 汇报本次工作；只提交实际发生的标题、项目、状态、产出链接与下一步。
2. 调用 `report_task`。同一任务保留 `external_id`，本次更新使用稳定 `idempotency_key`，网络重试保留两个标识。已知采集会话 UUID 时填写 `session_id`，以沿用会话统计并覆盖对应推断标题。
3. 查询日报时调用 `get_my_digest`，日期按组织业务日；省略日期使用组织时区的今天。
4. 返回接受或重复状态及任务 ID。遇到 409，核对日报是否已确认、任务是否已人工编辑或幂等键是否用于不同内容。失败时报告错误码并保留原幂等键。

令牌只代表绑定成员。只发送脱敏摘要和公开或组织内有权限访问的产出链接，不发送密钥、原始对话、代码正文或文件内容。已确认日报保留冻结状态。评分由服务端后续评估生成，汇报成功只代表记录已接收。

触发边界用例见 [evals/trigger-cases.json](evals/trigger-cases.json)。
