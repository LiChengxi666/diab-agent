# 当前 Agent 部署交接

核验日期：2026-11-29，北京时间。本文记录当前 Docker 部署；DEPLOYMENT.md 中的 systemd 安装步骤属于旧部署方案，不要在此机器再启动第二套。

## 服务器与入口

| 项目 | 当前核验值 |
| --- | --- |
| 主机名 | einsia-gpu192-60 |
| 实际内网地址 | 10.0.0.109，SSH 端口 22 |
| 部署用户 | lichengxi |
| 本机 SSH 配置中的连接入口 | 10.0.0.38:22 |
| 公网跳板 | ubuntu@101.43.106.33:22 |
| 管理看板 | https://diabagent.xiaoaojianghu.fun/agent-console/ |

通过现有 SSH 配置入口连接成功后，远端 hostname -I 与 SSH_CONNECTION 均确认服务器地址为 10.0.0.109。不要将连接入口 10.0.0.38 与机器当前地址混为一谈；此次未修改或确定中间转发的实现。

沿用已验证入口、不使用别名的连接命令：

```sh
ssh -J ubuntu@101.43.106.33:22 -p 22 lichengxi@10.0.0.38
```

接手人需要获准使用的 SSH 密钥和网络访问权限。位于可访问该内网的机器时，目标服务器是 lichengxi@10.0.0.109:22；此次未独立测试该直连路线。

## 当前服务

- 宿主目录：`/data/home/lichengxi/apps/diab-agent-loop-20261119`
- 兼容链接：`/data/home/lichengxi/apps/sweet-goal-service` 指向上述目录。
- 容器：`lichengxi-diab-agent-loop-20261119`，本次核验 running。
- 宿主目录整体挂载到容器 `/service`。
- Docker 网络：`lichengxi-aaps-20261119`。
- 看板在容器内监听 `0.0.0.0:18449`，没有直接发布宿主端口；经现有代理访问上面的公网路径，本次 HTTP 200。
- 容器入口：`/service/ops/container-main.mjs`，持有 `ops/manager.lock`，通过 `ProcessUnits` 管理决策子进程。
- 期望运行状态：`ops/desired.json`；管理器日志目录：`ops/logs/`。
- 决策命令：`/service/runtime/bin/node src/goal-service.mjs /service/private/goal.json /service/private/state`，工作目录 `/service/harness`。
- 本次核验宿主 PID 568818，启动时间 2026-11-29 12:41:42 UTC；PID 只是定位信息，后续须重核实际命令、工作目录和启动时间。

## 配置、历史与凭据

以下路径相对宿主部署根目录：

- `private/goal.json`：当前配置，含凭据，禁止整份打印、入 Git 或附到交接消息。
- 当前 `stateRevision`：`9bc67cb0b65e1c53fa2a8814ff186fc2`。
- `private/state/<stateRevision>/goal.json`：轮次、决策、调度与动作结果。
- 同目录 `snapshots/`：原始快照；`dsh/sessions/--service-harness--/`：原生模型会话。
- `private/console-key`：看板登录密钥，仅授权人员在服务器本地读取。
- `private/relay-write-bindings.json`：写入绑定；不可为解决连接问题放宽或重建授权。

接手时以实际配置为准。最近核验为五分钟周期，绑定设备 `lixin-server`、中转站 `https://diabagent.xiaoaojianghu.fun/aapsserver`。不要复制旧配置覆盖新配置。

## 接手步骤

1. 登录服务器，确认容器、实际决策子进程和当前 revision；先读最新轮次及调度状态，不另起进程。
2. 从看板接管观察与启停。当前暂停的是 Codex 的监测目标，本次没有停止服务器上的 Agent。
3. 将模型回答与同轮快照、原生工具调用及中转站命令记录交叉核对。NS 治疗记录不等于本 Agent 发出的命令，模型说“已执行”也不能代替对应命令回执。
4. 若更新代码，先通过管理入口暂停目标并等在途轮次结束，备份代码和私有状态，再受控更新；保留动作日志、会话、凭据与绑定。不要手工启动第二个 goal-service。
5. 不因 SSH 或观察窗口超时直接重启。先核实际进程和请求状态；不通过发送治疗或测试命令探活。

## 已部署修改与已知问题

2026-11-29 20:41 北京时间上线证据/时间线热修复。服务器证据及回滚备份在 `ops/evidence-hotfix-20261129/`，清单 `manifest.json`、旧文件 `before/`。本地工作树另有未部署变更，不要直接上传整个本地 dist 覆盖线上。

已知残留：模型仍可能将 NS 记录推断成当前输注，混淆联系时间与采样时间、预测时距、计划时长与已过去时长。设备上报有间歇，当前基础率和逐字段采样时间仍缺失；不能据此伪造读数或清空为零。

逐轮观察和命令审计保留在受限的部署状态与本地报告中，不随源码提交；接手时应重新读取当前状态。

本地源码：`/Users/lichengxi/Documents/lab/tianxing/diab-agent-loop`。
详细过程：原本地工作树 `docs/HANDOFF.md` 的未提交监测记录（不包含在远程 Git 中）。
热修复报告：`/Users/lichengxi/Documents/lab/tianxing/output/diab-agent-evidence-hotfix-20261129/REPORT.md`。
