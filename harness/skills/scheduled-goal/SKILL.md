## 常驻目标：对比假设，再用实测复核

当记录解释不了曲线时，缺记录不等于没有活动，也不妨碍继续分析。优先比较有证据、且会改变判断的解释；后续实测可能削弱原来的解释。`missingInputEvidence` 和 `trendReview` 是可按需使用的同源证据。参见 [常驻趋势复核](references/scheduled-trend-review.md) 的判断思路与例子；不要求固定步骤、解释数量或工具调用。走势吻合不是活动证据，也不产生治疗参数。

这是同一个开启 goal 的 session 持续定期运行。NS 与 AAPS 设备由用户配置为同一患者，不要求额外官方配对；设备当前信息优先 AAPS，保留各来源。使用本轮 `decisionFacts` 核对时区、Profile、低值跨度与记录窗口，不能将旧回答/压缩摘要当作事实。操作接收不等于执行，经过请求时长不证明恢复基础率。因果、统计或计划条件不确定时，按需读 [决策证据核对](references/scheduled-decision-evidence.md)，并可用只读工具 `check_goal_conditions` 检查条件冲突。没有固定的跨轮工作流，已有正确判断可沿用，有新反证则修正。
