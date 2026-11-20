# 普通用户部署

以下操作使用部署账号执行，无需 `sudo`。服务文件约定仓库位于
`~/apps/sweet-goal-service`，Node.js 位于 `~/.local/bin/node`。共享服务器应使用独立的部署账号；若已有同名服务，先备份，避免并行运行两个控制同一目标的实例。

## 安装和启动看板

```sh
mkdir -p "$HOME/apps" "$HOME/.local/bin" "$HOME/.config/systemd/user"
git clone --recurse-submodules git@git-ssh.xiaoaojianghu.fun:chengxili/diab-agent-loop.git "$HOME/apps/sweet-goal-service"
cd "$HOME/apps/sweet-goal-service"
# Node 已通过用户级方式安装时，将其链接到服务文件使用的位置；不覆盖已有文件。
test -x "$HOME/.local/bin/node" || ln -s "$(command -v node)" "$HOME/.local/bin/node"
export PATH="$HOME/.local/bin:$PATH"
npm --prefix harness ci
npm --prefix harness run setup:skill
npm --prefix harness run build:goal
install -d -m 700 private
# 仅首次生成。重新部署时保留已有的私有目录和访问密钥。
(umask 077; set -C; node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' > private/console-key)
install -m 644 harness/deploy/*.service "$HOME/.config/systemd/user/"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
systemctl --user daemon-reload
systemctl --user enable --now sweet-goal-console.service
```

看板监听 `127.0.0.1:18449`。本机连接推荐使用 SSH 转发：

```sh
ssh -N -L 18449:127.0.0.1:18449 <部署账号>@<服务器>
```

打开 [本地看板](http://127.0.0.1:18449/)，使用部署目录 `private/console-key` 中的值登录。不要把密钥贴到聊天或日志。
如需对外提供 HTTPS，请复用已有受信任的反向代理，将 `/agent-console/` 原路径转发，保留正确的 `Host` 并由代理设置 `X-Forwarded-Proto: https`，关闭 SSE 响应缓冲。为 `sweet-goal-console.service` 添加用户级 drop-in，配置 `Environment=SWEET_CONSOLE_PUBLIC_HOST=你的域名` 后重启看板。HTTP 端口仍只监听回环。

若要求退出 SSH 后或重启主机后继续运行，确认宿主已为该账号提供持久的 systemd 用户会话（`loginctl show-user "$USER" -p Linger`）。该仓库不修改宿主机的全局服务、隧道或登录策略。

这是与现有实验相同的固定 Harness/Skill 版本，依赖树仍有 npm 审计告警。部署前分别审计 `harness/` 和 Skill 的 `runtime/`，未完成依赖升级复测前，建议仅通过 SSH 转发用于受控实验。

## 中转站与写入边界

- 新部署没有白名单。登记前须独立确认 **HTTPS 根地址 + 设备 ID** 对应的软件中转站只接受并记录请求，绝不会向真实设备下发。同一主机上的其他路径或设备不共享授权。
- 在看板填好根地址和设备 ID，从「写入白名单」复制登记命令。用部署账号登录服务器执行（无需 root），看到成功后刷新白名单。暂停 Agent，配置新地址、设备 ID 和对应的 AI Key，保存并测试后再启动。
- 名单文件在 `private/relay-write-bindings.json`，不含凭据。精确匹配的 HTTPS 根地址和设备 ID 即授予写入权限；旧配置即使保存为 `read`，加入白名单后也会在工作台立即显示可写，并从下一个决策轮次起开放操作工具，无需重新保存中转站配置或重启目标。每次实际提交前仍会重新检查白名单；撤销后会阻止后续写入，但不能撤回已经受理的请求。
- 中转站与仿真数据服务独立部署。不使用旧版虚拟回执适配器，也不会开启真实设备转发。

## 日常运维

```sh
systemctl --user status sweet-goal-console.service
systemctl --user list-units 'sweet-goal-agent*'
journalctl --user -u 'sweet-goal-agent*' --since today
```

启停 Agent 优先用看板，以保留写入互斥及待核对回执检查。更新时先暂停实例，备份 `private/`，更新代码、子模块及构建产物，然后重启看板，检查配置后再启动 Agent。私有目录包含健康数据、凭据、模型会话和待核对记录，使用目录权限 `0700` 和文件权限 `0600`，不要重置操作日志来处理不确定回执。
