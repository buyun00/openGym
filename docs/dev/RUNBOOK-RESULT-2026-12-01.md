# 补丁上线结果记录（2026-12-01 21:02 已执行，独立复核通过）

执行人：openGym 工程维护（工作引擎 codex 跑命令，主责守门禁）；用户授权：Lin0 20:51「今晚直接搞定」。
执行单：`docs/dev/RUNBOOK-2026-12-01-tonight-health-patch.md`

## 切换结果（21:02:27 CST 起）
- `opengym-api-1` 运行镜像：`sha256:46ea0c3dfc127636db5c39f43ca0d2ce4d30c97de1da098667c19390736660209`
- `Config.Image` = `opengym-api-migration:20261109`（该 tag 已指向候选镜像 `opengym-api-candidate:20261201T210038`）
- 容器内 `/app/server.js` sha256 `24546e89a83f148c…`、`/app/body-hook.js` sha256 `565026cc25040607…` → 与本机工作树**完全一致**
- 补丁特征：`weight_source`=2 行、`feel`=2 行、`health.daily`=1
- 鉴权：容器内匿名 `POST /api/hook/body {}` → **401**（未回退）；`GET /api/health` → `{"ok":true,"users":1,"writable":true}`
- 数据：`/srv/opengym/data` 下 `state-*`/`health-*` mtime 仍为 18:03:52、`db.json` 11-24、`workout-events-*` 11-24 → 切换未写入业务数据；`RestartCount`=0，启动日志 `gym-api on :3000`
- 停机窗口：`stop api` → `up -d --no-deps --pull never --force-recreate api`，仅 API 重建，web 容器 ID 前后一致

## 回滚锚点（保留，别删）
- `opengym-api-rollback:20261201T210038` → `sha256:94603e1a61d9…`（原 11-05 镜像）
- 回滚：`docker compose -f /srv/opengym/compose.json stop api` → `docker image tag opengym-api-rollback:20261201T210038 opengym-api-migration:20261109` → `docker compose -f /srv/opengym/compose.json up -d --no-deps --pull never --force-recreate api`（预期 <1 分钟）

## 备份
`/root/opengym-backups/20261201T210038/`（0700）：compose.json、`data.tar.gz`、`all-json-{before,stopped,after}.sha256`、`business-json-{before,after}.sha256`、`api-{before,after}.log`、env 指纹前后、容器/镜像 inspect、`docker-image-ls.txt`

## 隔离验收（S4，不挂真 data、`--network none`）
五帧全过：weight-only / sleep-only / sleep-weight-feel / sleep-only-carry（同取同日最新 84.9kg，`weight_source:"carry"`）/ sleep-only-carry-lb（187.2lb→84.9kg）；每帧 HTTP 200、events=1。

## 遗留项
1. **工作树补丁版仍未进 git**（`api/server.js`、`api/body-hook.js` 改动 + 8 个未跟踪文件）。现在镜像 tag 已含补丁，但任何人按仓库 HEAD 重建一次就会盖回旧版。下次提交前先 `git status` 核对，提交范围需 Lin0 拍板。
2. 旧文档 `docs/dev/DEPLOY-2026-12-01-health-event-patch.md` 里 `[[ "$api_ref" == *:dev ]]` 断言与现网 tag 不符，仍会把后续执行卡在构建前，需随提交一并改成 `opengym-api-migration:20261109` 或「镜像存在 + 等于容器 Config.Image」三条式断言。
3. 公网探针：`/gym` 404、`/gym/` 200（切换前后一致，属入口口径，非故障）。
