# 本机运维命令

仅通过受控 SSH 登录大陆主机运行 `node dist/admin.mjs`，不增加公网管理 API。使用独立、可追溯的 SSH 账号；`--actor` 是操作人的明确标识，不代替 SSH 身份认证。每个读取、处置和状态查询都必须填写 `--actor` 与 `--purpose`，运维记录加密保存。

运行时使用与服务一致的 `PIGEON_DATA_DIR`、`PIGEON_PUBLIC_ORIGIN`、`PIGEON_MODE`、`PIGEON_REGISTRATION_ENABLED`，以及 `PIGEON_AUDIT_KEY_FILE`、`PIGEON_DATA_KEY_FILE`。仅通过权限受限的绝对路径读取密钥，不接受命令行或 stdin 中的密钥，不需要 APNs 或短信供应商密钥。数据库目录须为私有目录，数据库必须已存在、无符号链接且无组/其他用户读写权限。命令不会创建空业务库。

```sh
node dist/admin.mjs list-cases --actor operator-name --purpose '每日检查举报队列'
node dist/admin.mjs read-case --case-id CASE_ID --actor operator-name --purpose '核查该举报的必要证据'
node dist/admin.mjs resolve-case --case-id CASE_ID --status reviewing --response '已受理，正在核实' --actor operator-name --purpose '开始核查举报'
node dist/admin.mjs resolve-case --case-id CASE_ID --status resolved --response '已完成处置，如有异议可申请复核' --actor operator-name --purpose '记录已实际完成的处置'
node dist/admin.mjs suspend-account --account-id ACCOUNT_ID --actor operator-name --purpose '根据已核实的举报暂停发布'
node dist/admin.mjs restore-account --account-id ACCOUNT_ID --actor operator-name --purpose '复核完成后恢复账号'
node dist/admin.mjs overdue --actor operator-name --purpose '检查超时待办'
node dist/admin.mjs verify-audit --actor operator-name --purpose '核验本地审计链'
node dist/admin.mjs status --actor operator-name --purpose '检查本地运行配置和待办'
```

`list-cases` 默认最多列出最近 100 条的编号、通道、群主、状态和时限，不输出正文。`may_have_more=true` 表示可能还有更早记录。`read-case` 才显式解密举报证据及历史，**stdout 可能含个人信息和消息原文，只在管理员私有终端查看，不转发至共享日志、公开工单或聊天**。不要把手机号、密钥或私密证据写入 `--purpose`、`--response` 等可能进入 shell 历史的参数；`--response` 是会提供给举报人的处置说明。

`resolve-case` 仅接受 `reviewing`、`resolved`、`dismissed`。设置结论本身不执行账号停用；需要停用时另行执行并验证 `suspend-account`。不要把尚未完成的措施写成已完成。

`verify-audit` 校验本地链和密文认证，返回该命令记录之前的检查点；不等于已比对独立保存的外部检查点，也不能证明未发生整个数据库及密钥同时回滚。失败时不输出证据、堆栈或原始错误。应按事件处置流程保全现场并核查，不通过重建空库绕过。

`status` 只反映本次 CLI 环境配置及数据库状态，不检查正在运行的进程或短信供应商是否就绪，不开启注册，**不代表安全评估已获批准**。`registration_configured=false` 表示本次加载的注册配置关闭。公众开放须另按正式验收和审批流程进行。
