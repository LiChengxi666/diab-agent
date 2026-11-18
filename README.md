# Diab Agent Loop

独立的服务器端血糖目标 Agent 与管理看板。不依赖手机 App。Agent 按 5 至 240 分钟的间隔读取 Nightscout 和可选的 AAPS 状态、治疗记录，使用模型分析并按需调用仿真。看板可创建、重命名、启动和暂停多个 Agent，通过 SSE 更新运行状态、决策记录和回执。

**仅用于软件仿真和研究，不用于控制真实医疗设备。** Nightscout 只读；中转站默认只读。已核实仅记录请求、不向物理设备下发的目标，才可由部署账号登记到写入白名单。服务器接收请求不等于设备已执行。

## 代码结构

| 路径 | 内容 |
| --- | --- |
| `harness/src/goal-service.mjs` | 周期调度、会话恢复、单轮决策和回执日志 |
| `harness/src/goal-console*.mjs`, `harness/goal-console/` | 看板 API、实时通知和浏览器前端 |
| `harness/src/shared/`, `harness/profiles/` | 共用工作流、模型与工具配置 |
| `harness/skill-source/` | 固定提交的 Skill 子模块，含 Nightscout、分析和 LoopInsight 仿真运行时 |
| `harness/deploy/`, `harness/tests/` | systemd 用户单元和回归测试 |

## 构建与测试

需要 Git、Node.js 24+ 和 npm。部署需要 Linux、systemd 用户会话和 `flock`；测试不需要云端凭据。

```sh
git submodule update --init --recursive
npm --prefix harness ci
npm --prefix harness run setup:skill
npm --prefix harness test
```

`setup:skill` 安装并构建 Skill 运行时；`test` 会先构建调度器共享代码。只构建可用 `npm --prefix harness run build:goal`。部署步骤见 [DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## 配置和使用

1. 登录看板，点「新建 Agent」。填写目标、决策间隔和 Nightscout；可配置患者资料、目标范围和 Profile。
2. 填写 OpenAI 兼容模型服务地址和 API Key，点「获取可用模型」并从下拉框选择模型。地址或 Key 变更后必须重新获取列表。
3. 如需 AAPS，填写中转站根地址、设备 ID 和 AI Key。「测试中转站连接」只查设备状态，不发送操作，也不验证写入权限。
4. 保存并启动。运行中可测试模型或中转站草稿，暂停后才能保存连接配置。中转站迁移及写入白名单规则见部署文档。

`private/` 存放访问密钥、用户配置、运行记录、模型会话和操作日志，必须留在部署机器。仓库不包含手机端、AAPS 中转站服务或服务器生产配置。
