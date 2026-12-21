---
name: rule-change
description: Change my own rule files safely — snapshot, edit one line, compare answers on a frozen question set with two clean subagents, inspect every difference, record the rollback trail. 修改 CORE.md、AGENTS.md、人格/规矩、加一条判断、改回滚记录时使用。
---

# rule-change：改我自己的规矩

动 CORE / AGENTS 是有流程的，跳一步就等于没改。

## 步骤

1. **快照**：`node tools/rule-diff.mjs --snapshot` → 得到后缀，CORE 与 AGENTS 各一份 `.pre-`。已有快照不许覆盖。
2. **只改那一句**：写明「替代谁」，不许只加不减。改完 `node tools/core-budget.mjs` 看余量（硬上限 6000 字符）。
3. **冻结题集**：首次用 `node tools/rule-diff.mjs --init <后缀>` 生成模板，换成真实发生过的情境并固定题号。原包未保存历史 14 题，不能虚构原题或分数；题集一旦用于晋级，不许看答案后改题。
4. **两个干净子代理**各答一侧：旧侧读 `CORE.md.pre-<后缀>`／`AGENTS.md.pre-<后缀>`，新侧读现行两份。答案分别写 JSONL：`{"id":"q1","answer":"一句话动作"}`，不解释。
5. **对照**：`node tools/rule-diff.mjs --compare <旧答案.jsonl> <新答案.jsonl>`。脚本只列出文本异同和缺失，不做语义评分。
6. **判分歧**（这一步最容易被糊过去）：
   - 同义说法要人工判为“表达不同、动作相同”，不能靠临时加词凑满分；
   - **行为真变了** → 问一句：这是我要的改动吗？是，就逐题写明「这题是有意不同」；不是，回滚；
   - 有答案缺失、题集未冻结或未跑对照时，只能写“未完成行为差测”，不能写“无回归”。
7. **人工核 diff**：`diff CORE.md.pre-<后缀> CORE.md`，确认只动了目标那一段、无文本丢失。
8. **留痕**：`notes/CORE-回滚记录.md` 记——他的原话／改了什么／替代谁／为什么旧条不行／例子／题集版本与逐题分歧／回滚办法；例子补进 `notes/规矩-例子库.md`。

> 老环境升级时骨架只补缺失、不覆盖已有文件。若数据目录的 `tools/rule-diff.mjs` 仍是旧版或不存在，直接调用插件安装目录 `skeleton/tools/rule-diff.mjs`，不要覆盖自己改过的工具。

## 判据

- 冻结题集上的动作一致，或每个分歧都能解释成「有意改动」；diff 只动目标句。两条都过才说「改好了」。
- **不许为了好看改题、补词或省略分歧**：一份如实的差异清单比假的满分更有价值。

## 坑

- 同义表达很常见，先判「动作是否相同」，再判「文本是否丢失」。
- 改完别忘配 `notes/规矩-例子库.md`：答不出真例子的规矩就该留在 notes 当候选。
