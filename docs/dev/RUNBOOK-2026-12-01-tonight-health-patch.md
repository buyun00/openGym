# 今晚补丁上线执行单 v1.0（2026-12-01 21:00，Lin0 拍板「今晚直接搞定」）

服务器：root@8.163.53.156，私钥 C:\\Users\\win11\\.ssh\\aliyun_8_163_53_156_rsa
服务目录：/srv/opengym，Compose 文件 /srv/opengym/compose.json（project=opengym）

## 一、已核实基线（2026-12-01 20:52~20:55 实测）

| 项 | 实测值 |
| --- | --- |
| compose api.image | `opengym-api-migration:20261109`（config --images api 同值，无 build 段，mem_limit 256m） |
| 容器 opengym-api-1 | Image `sha256:94603e1a61d9b7ed…`，Running=true，RestartCount=0，WorkingDir=/app，Entrypoint=docker-entrypoint.sh，Cmd=["node","server.js"] |
| 容器内 /app/server.js | sha256 `752a32d039864e10…`，177048 B，REQUIRE_API_TOKEN 在（匿名 POST /api/hook/body 返 **401**），weight_source **0** |
| 容器内 /app/body-hook.js | sha256 `fc703999c10153a9…`，15346 B，feel **0** |
| 工作树 api/server.js | sha256 `24546e89a83f148c…`，178065 B |
| 工作树 api/body-hook.js | sha256 `565026cc25040607…`，15494 B |
| 逐行 diff（去 CRLF 后 LCS） | server.js 仅 1 处连续区（health.daily 事件构建段，净 +27 行）；body-hook.js 仅 1 处（feel 2 行）。**无其他差异** → 工作树 = 现网 + 健康补丁，COPY 两文件不会带入无关改动 |
| 宿主 | Docker 29.9.2 / Compose v5.6.1；内存 available ≈518MB；/ 40G 用 10G |
| 鉴权 | REQUIRE_API_TOKEN=1 且闸代码在，口令登录与 INVITE_ONLY 均在 → **不动闸，不改 env** |

## 二、执行步骤（逐条执行；任一条与预期不符 → 立即停手，不执行后续，原样回执）

记 `stamp=$(date +%Y%m%dT%H%M%S)`，以下同一次 Bash 会话。

### S1 备份（私有目录，0700）
`/root/opengym-backups/<stamp>/`
- `cp /srv/opengym/compose.json`、`docker inspect` 容器与镜像记录、`docker image ls`
- `docker exec opengym-api-1 tar -C /data -czf - . > data.tar.gz`
- 容器内全部 JSON sha256 → `all-json-before.sha256`；`docker logs --timestamps` → `api-before.log`
- 预期：`tar -tzf` 能列出 `./state-*.json`、`./health-*.json`、`./workout-events-*.json`、`./db.json`；sha256 文件非空

### S2 回滚锚点
- `docker image tag 94603e1a61d9b7ed6528d053cb092ac01a7c3ba4dea81fbf68ff54c366beb0d7 opengym-api-rollback:<stamp>`
- 预期：`docker image inspect -f '{{.Id}}' opengym-api-rollback:<stamp>` = 94603e1a61d9…

### S3 构建候选镜像（不动现网 tag）
- stage 目录 `/root/og-stage-<stamp>/api/` 放本机 `api/server.js`、`api/body-hook.js`（scp 上传，保持 api/ 相对路径）；同目录上传 `scripts/deploy/opengym-health-event-smoke.cjs`
- Dockerfile：`FROM opengym-api-rollback:<stamp>` + `COPY api/server.js /app/server.js` + `COPY api/body-hook.js /app/body-hook.js`
- `DOCKER_BUILDKIT=0 docker build --pull=false --network=none -f <Dockerfile> -t opengym-api-candidate:<stamp> <stage>`
- 预期：exit 0；候选 ID ≠ 94603e1a61d9…；`Config.Cmd=["node","server.js"]`、`WorkingDir=/app` 与现网一致

### S4 隔离五帧验收（不挂真 data、不连网、不发真钩子）
- `docker run --rm -i --network none --pull never --no-healthcheck --entrypoint node -e OPENGYM_SMOKE_API_DIR=/app opengym-api-candidate:<stamp> - < smoke.cjs`
- 预期：5 行 JSONL（weight-only / sleep-only / sleep-weight-feel / sleep-only-carry / sleep-only-carry-lb），每帧 HTTP 200、events=1；第 ④ 帧 weight_kg=84.9 且 weight_source=carry；第 ⑤ 帧 187.2lb→84.9kg；exit 0

### S5 候选镜像补丁特征
- `docker run --rm --entrypoint sh opengym-api-candidate:<stamp> -c 'grep -c weight_source /app/server.js; grep -c feel /app/body-hook.js; grep -c health.daily /app/server.js'`
- 预期：`2 / 2 / 1`

### S6 停写 + 备份一致性 + 切换（唯一有停机窗口的一步，秒级）
- 切换前再取一次宿主 `/srv/opengym/data` 全部 JSON sha256 → `all-json-before.sha256`
- `docker compose -f /srv/opengym/compose.json stop api`；确认 `Running=false`
- 停机后再取一次 sha256 → `cmp` 两次结果，必须一致
- `docker image tag opengym-api-candidate:<stamp> opengym-api-migration:20261109`
- `docker compose -f /srv/opengym/compose.json up -d --no-deps --pull never --force-recreate api`
- 预期：opengym-api-1 的 Image ID = 候选 ID；opengym-web-1 容器 ID 不变（不 touch web）

### S7 切后只读验收
- API 镜像 ID = 候选；web 容器 ID = 切换前
- env 指纹 `docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}'` 排序 sha256 与切换前一致；容器内 `REQUIRE_API_TOKEN` = 1
- 容器内 `fetch http://127.0.0.1:$PORT/api/health` → `{status:200, ok:true, writable:true}`
- 匿名 `POST /api/hook/body {}` → 401；容器内 `grep -c weight_source /app/server.js` = 2、`grep -c feel /app/body-hook.js` = 2
- 业务 JSON（state-/health-/workout-events-/db.json）sha256 与切换前完全一致；`RestartCount` = 0
- 日志出现 `gym-api on :3000`

### S8 回滚（任一验收失败立即执行）
- `docker logs --timestamps opengym-api-1 > api-candidate.log`
- `docker compose -f /srv/opengym/compose.json stop api`；确认 Running=false
- `docker image tag opengym-api-rollback:<stamp> opengym-api-migration:20261109`
- `docker compose -f /srv/opengym/compose.json up -d --no-deps --pull never --force-recreate api`
- 预期：镜像 ID 回到 94603e1a61d9…，重跑 S7 只读验收（镜像 ID 断言换成旧值）

## 三、明令禁止
- 不动 web / Caddy / coach-auth / data 内容；不改 compose.json 任何字段；不 `docker pull`；不 `kill -9`
- 不 commit / 不 push（工作树改动另议）；不向真钩子发测试帧（会打乱分析师今天的健康数据）
- 不删 rollback / candidate / 迁移旧镜像（迁移旧镜像 `opengym-api-migration:20261109` 的旧内容仅由 rollback tag 保底，切换前先确认 rollback tag 存在）
- 隔离验收一律 `--network none` + 合成 DATA_DIR；任何要挂 `/srv/opengym/data` 的临时容器都不许起
