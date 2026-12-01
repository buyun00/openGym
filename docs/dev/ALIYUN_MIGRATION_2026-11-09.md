# openGym 阿里云迁移

2026-11-09 已将实际运行的 API、网页及全部业务数据从 H3 迁到用户现有阿里云服务器。访问地址保持 `https://h3.lin0.org/gym`，iOS 安装包、Keychain、同步缓存和凭据不需变更。H3 的 openGym 两个容器已停止，原镜像和数据保留作回退基线；后续不要再向 H3 部署或直接启动旧实例。

## 入口与运行

- Cloudflare Worker `opengym-aliyun-router` 绑定 `h3.lin0.org/gym*`，代码见 `scripts/deploy/opengym-cloudflare-router.mjs`。只有 `/gym` 和 `/gym/` 下请求覆盖源站解析，其他匹配路径仍使用原源站。
- `opengym-origin.lin0.org` 指向新隧道 `opengym-aliyun`。Worker 保留原 URL、Host、请求体和认证头，不跟随重定向，不覆盖源站缓存策略。原 H3 DNS 与其他服务入口不变。
- 阿里云 `cloudflared-opengym.service` 已启用开机启动，使用本机配置，4 条连接健康。隧道回源仅监听 loopback 的网页端口；API 没有发布公网端口。
- 服务目录 `/srv/opengym`，启动配置 `compose.json`。API 内存上限 256 MiB、网页 64 MiB，日志轮转 10 MiB × 3，Docker 重启策略为 `unless-stopped`。
- 使用 H3 当时实际运行的 API 镜像和网页容器文件系统快照，未用仓库 HEAD 重建，以保留已上线但尚未提交的 Token Gate 等行为。运行标签为 `opengym-api-migration:20261109`、`opengym-web-migration:20261109`。
- 原服务端环境、账户和 Token 保持不变。未复制空的 AI 登录状态；本实例未使用 AI Coach。现有训练 webhook 目标可解析为公网地址；未发送真实训练或邮件测试。

## 验证证据

1. 停止 H3 API 后制作最终一致性快照，再传输、启动阿里云服务。49 个业务数据文件逐一 SHA-256 校验一致。
2. 新隧道入口与本机入口的个人凭据 `/api/me`、`/api/data` 返回 200；匿名业务请求返回 401。
3. 切换 Worker 后停止 H3 网页。原访问地址的账户、训练数据响应与阿里云本机响应完全一致；网页返回 200、匿名请求拒绝、OPTIONS 返回 204。
4. API 与网页的原容器健康探针手动执行均成功。镜像原健康检查间隔为 5 分钟，刚启动阶段 Docker 显示 starting 不代表探针失败。
5. 切换后采样 API 约 42 MiB、网页约 4 MiB，CPU 接近空闲，主机可用内存约 400 MiB。此为低负载采样，不代表峰值。
6. 阿里云原有 AstrBot 和 TeslaMate 容器保持运行。发现 Aegis systemd 单元原已有启动失败，历史日志在 11 月 6 日、7 日均存在；AliYunDun 等进程仍运行，本次未改其配置。

没有向生产账户写测试训练；手机真机同步、真实训练完成 webhook/邮件仍需日常使用验收。未改 iOS 代码或发布新包。迁移记录与 Worker 源码尚未提交。

## 回退与维护

在阿里云执行 `sudo docker compose -f /srv/opengym/compose.json ps` 查看服务；用 `systemctl status cloudflared-opengym` 检查隧道。业务数据与认证材料须通过私有备份渠道保存，勿加入版本库或输出到日志。

切换后阿里云是唯一写入源。回退时先停阿里云 API 并保存最新一致性快照，把最新数据同步回 H3，确认一致后启动 H3 的原服务，再删除该 Worker 路由。不能直接用迁移前旧数据恢复写入，否则会丢失迁移后的记录。保留其他 Worker 路由、H3 DNS 和隧道配置。

用户最初要求 IP 直连，后改为保留原域名。此前临时准备的 IP 证书已删除，Caddy 配置恢复原状；实际入口完全使用 Cloudflare，不需要 IP 证书或公网业务端口。
