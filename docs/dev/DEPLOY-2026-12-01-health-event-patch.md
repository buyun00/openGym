# openGym 健康事件补丁上线与回滚

## 现网与变更范围

阿里云 8.163.53.156，Compose project 为 opengym，现网配置为 /srv/opengym/compose.json。旧 deploy.py 指向的 /srv/ai/opengym 属于原 H3 实例。宿主 /srv/opengym/data bind mount 到 API 容器 /data。opengym-api-1 无宿主端口映射，mem_limit 为 256m。opengym-web-1 继续通过 Docker 网络访问 API。现网标签为 dev，重建前禁止 pull。公网入口为 https://h3.lin0.org/gym。

候选镜像继承当前运行的 API 镜像，只覆盖 api/server.js 和 api/body-hook.js。仓库 api/Dockerfile 的 WORKDIR 是 /app，两文件均 COPY 到工作目录，入口执行 node server.js。当前线上镜像的实际路径待运维上机核对。现场以运行容器、镜像 ID 和现网 Compose 为准。

## 本次完整源码 diff

基线为本轮编辑前、已包含 1105 令牌闸的两份源码。这个补丁涵盖 `api/server.js` 与 `api/body-hook.js` 的全部健康事件改动。`feel` 接受 1–5 的整数，事件始终带 `feel` 与 `weight_kg` 两个键。未提交 `feel` 时沿用当天已存值，没有已存值时发 `null`。

本次 POST 提交的体重优先。事件缺体重时，从当天 `state.bodyweight` 中取时间戳最大的条目。kg 原样使用，lb 换算为 kg 并保留一位小数。仅回填帧带 `weight_source: "carry"`。state 缺失、无法读取或无法解析时，健康写入照常完成，事件体重为 `null`。`occurred_at` 使用本次上传时间。

```diff
diff --git a/api/body-hook.js b/api/body-hook.js
index 532a76b345dd50f5cbec0013c0e21f16e5981b95..0e1a8064ed586fba9aebedcc249b7f347bb7bb9c 100644
--- a/api/body-hook.js
+++ b/api/body-hook.js
@@ -247,6 +247,8 @@ export function parseHealth(b) {
   const hr = intOf(b.resting_hr, 20, 250); if (hr != null) out.resting_hr = Math.round(hr);
   const hv = intOf(b.hrv_ms ?? b.hrv, 1, 1000); if (hv != null) out.hrv_ms = r1(hv);
   const st = intOf(b.steps, 0, 300000, true); if (st != null) out.steps = Math.round(st);
+  const feel = typeof b.feel === 'string' ? Number(b.feel) : b.feel;
+  if (Number.isInteger(feel) && intOf(feel, 1, 5) === feel) out.feel = feel;
   return out;
 }
 export function healthLines(h) {
diff --git a/api/server.js b/api/server.js
index 1314c78280a5cc5b3456b4c3b230b2a554565aa7..496a66252d824a3e0490ba0419ed84cd5d5b2bc8 100644
--- a/api/server.js
+++ b/api/server.js
@@ -2437,9 +2437,36 @@ const routes = {
       Object.assign(result, health);
       const lines = result.message ? result.message.split('\n') : [bodyHook.dateLine(date)];
       result.message = [...lines, ...bodyHook.healthLines(health)].join('\n');
-      const data = { date, sleep_hours: null, deep_min: null, rem_min: null, core_min: null, awake_min: null, resting_hr: null, hrv_ms: null, steps: null, ...hdb[date] };
+    }
+    if (!del && (hasHealth || result.weight_kg != null)) {
+      const day = hdb[date] ?? {};
+      const data = {
+        date, sleep_hours: null, deep_min: null, rem_min: null, core_min: null, awake_min: null, resting_hr: null, hrv_ms: null, steps: null,
+        ...day, feel: day.feel ?? null, weight_kg: result.weight_kg ?? null,
+      };
       delete data.t;
-      for (const k of ['weight_kg', 'lean_mass_kg', 'body_fat_pct']) data[k] = result[k] ?? null;
+      delete data.weight_source;
+      if (data.weight_kg == null) {
+        // The health write has already succeeded. State is only an optional event field here.
+        const state = readState(uid);
+        let latest;
+        let latestTime = -Infinity;
+        if (Array.isArray(state?.bodyweight)) {
+          for (const entry of state.bodyweight) {
+            if (entry?.d !== date) continue;
+            const time = Number.isFinite(entry.t) ? entry.t : -Infinity;
+            if (!latest || time > latestTime) {
+              latest = entry;
+              latestTime = time;
+            }
+          }
+        }
+        if (Number.isFinite(latest?.w)) {
+          data.weight_kg = state.unit === 'lb' ? Number((latest.w * 0.45359237).toFixed(1)) : latest.w;
+          data.weight_source = 'carry';
+        }
+      }
+      for (const k of ['lean_mass_kg', 'body_fat_pct']) data[k] = result[k] ?? null;
       const ev = wh.envelope('health.daily', huser, data);
       result.event_id = ev.id;
       if (wh.config().url) wh.deliver(ev).catch(e => console.error('[webhook]', e));
```

## 给 Lin0 的快捷指令改法

在原有「获取 URL 内容」的 `POST /gym/api/hook/body` 中，打开「请求正文 → JSON」，和 `sleep`、`weight_kg` 同级加入小写 `feel`，类型选数字，值填 1–5 的整数。拆成两次 POST 会分别写体重和健康数据，并各发一条事件。仅上传睡眠时，事件从当天已保存的称重记录回填体重。仅上传体重时，事件沿用当天已保存的睡眠值。

## 五帧隔离验收

下列五行是 Windows Node v24.15.0 上运行 `scripts/deploy/opengym-health-event-smoke.cjs` 的原始标准输出。每帧启动实际 API，使用独立的临时 `DATA_DIR`、合成用户和临时 Token。API 与 stub 都使用 `127.0.0.1` 的动态端口。脚本逐帧验证 HTTP 200、stub 只收到一条事件、事件 ID 与响应一致、`occurred_at` 落在上传时段，以及 state 和 health 的落盘结果。

第 ② 帧只预置另一日期的体重，因此事件体重为 `null`。第 ④ 帧含两个同日时间戳和一个时间更晚的异日记录，事件取同日最新的 84.9 kg。第 ⑤ 帧确认 187.2 lb 转为 84.9 kg。附加本地验证覆盖 state 缺失、JSON 损坏和无法读取三种情况，健康写入均成功并发出体重为 `null` 的事件。缺少 `unit` 的旧档案仍按 kg 回填。

候选容器复测待执行。本机使用上述 Windows Node 进程验证，现场按后文的候选镜像命令复测。

```jsonl
{"scenario":"weight-only","HTTP":200,"stubHTTP":204,"events":1,"health":{"sleep_hours":6.25,"feel":"<absent>","byteUnchanged":true},"state":{"unit":"kg","sameDay":[{"d":"2026-10-01","w":70.2,"t":1790816400000}],"byteUnchanged":false},"occurred_at":"2026-12-01T19:22:50.200+08:00","eventData":{"date":"2026-10-01","sleep_hours":6.25,"deep_min":48,"rem_min":null,"core_min":null,"awake_min":null,"resting_hr":61,"hrv_ms":33.2,"steps":5678,"feel":null,"weight_kg":70.2,"lean_mass_kg":null,"body_fat_pct":null},"otherDateUnchanged":true}
{"scenario":"sleep-only","HTTP":200,"stubHTTP":204,"events":1,"health":{"sleep_hours":7,"feel":4,"byteUnchanged":false},"state":{"unit":"kg","sameDay":[],"byteUnchanged":true},"occurred_at":"2026-12-01T19:22:51.047+08:00","eventData":{"date":"2026-10-01","sleep_hours":7,"deep_min":48,"rem_min":null,"core_min":null,"awake_min":null,"resting_hr":61,"hrv_ms":33.2,"steps":5678,"feel":4,"weight_kg":null,"lean_mass_kg":null,"body_fat_pct":null},"otherDateUnchanged":true}
{"scenario":"sleep-weight-feel","HTTP":200,"stubHTTP":204,"events":1,"health":{"sleep_hours":7.5,"feel":3,"byteUnchanged":false},"state":{"unit":"kg","sameDay":[{"d":"2026-10-01","w":70.3,"t":1790816400000}],"byteUnchanged":false},"occurred_at":"2026-12-01T19:22:51.812+08:00","eventData":{"date":"2026-10-01","sleep_hours":7.5,"deep_min":48,"rem_min":null,"core_min":null,"awake_min":null,"resting_hr":61,"hrv_ms":33.2,"steps":5678,"feel":3,"weight_kg":70.3,"lean_mass_kg":null,"body_fat_pct":null},"otherDateUnchanged":true}
{"scenario":"sleep-only-carry","HTTP":200,"stubHTTP":204,"events":1,"health":{"sleep_hours":7.2,"feel":"<absent>","byteUnchanged":false},"state":{"unit":"kg","sameDay":[{"d":"2026-10-01","w":84.9,"t":1790816400000},{"d":"2026-10-01","w":68.1,"t":1790816399999}],"byteUnchanged":true},"occurred_at":"2026-12-01T19:22:52.668+08:00","eventData":{"date":"2026-10-01","sleep_hours":7.2,"deep_min":48,"rem_min":null,"core_min":null,"awake_min":null,"resting_hr":61,"hrv_ms":33.2,"steps":5678,"feel":null,"weight_kg":84.9,"weight_source":"carry","lean_mass_kg":null,"body_fat_pct":null},"otherDateUnchanged":true}
{"scenario":"sleep-only-carry-lb","HTTP":200,"stubHTTP":204,"events":1,"health":{"sleep_hours":7.4,"feel":"<absent>","byteUnchanged":false},"state":{"unit":"lb","sameDay":[{"d":"2026-10-01","w":187.2,"t":1790816400000}],"byteUnchanged":true},"occurred_at":"2026-12-01T19:22:53.410+08:00","eventData":{"date":"2026-10-01","sleep_hours":7.4,"deep_min":48,"rem_min":null,"core_min":null,"awake_min":null,"resting_hr":61,"hrv_ms":33.2,"steps":5678,"feel":null,"weight_kg":84.9,"weight_source":"carry","lean_mass_kg":null,"body_fat_pct":null},"otherDateUnchanged":true}
```

## 上线前核对与构建

以下命令供运维在维护窗口执行。准备 stage_dir（仅含本次两份源码，保留 api/ 相对路径）和 backup_root（宿主私有目录，位于 /srv/opengym/data 之外）。在同一个 Bash 会话执行。

```bash
set -euo pipefail
umask 077
: "${stage_dir:?请指向候选源码的绝对目录}"
: "${backup_root:?请指向已建好的私有备份目录}"
backup_dir=$(mktemp -d "$backup_root/opengym-health-20261201.XXXXXXXX")
printf '本次备份目录 %s\n' "$backup_dir"

api_ref=$(docker compose -f /srv/opengym/compose.json config --images api)
[[ "$api_ref" == *:dev && "$api_ref" != *$'\n'* ]]
old_image=$(docker inspect -f '{{.Image}}' opengym-api-1)
test "$api_ref" = "$(docker inspect -f '{{.Config.Image}}' opengym-api-1)"
test "$old_image" = "$(docker image inspect -f '{{.Id}}' "$api_ref")"
docker inspect -f '{{.Config.WorkingDir}} {{.Path}} {{json .Args}}' opengym-api-1
docker exec opengym-api-1 sh -ec 'test -f /app/server.js; test -f /app/body-hook.js'
docker exec opengym-api-1 sh -ec 'test "$REQUIRE_API_TOKEN" = 1'

printf '%s\n' "$api_ref" > "$backup_dir/api-ref.txt"
printf '%s\n' "$old_image" > "$backup_dir/api-image-before.txt"
docker inspect -f '{{.Id}}' opengym-web-1 > "$backup_dir/web-id-before.txt"
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' opengym-api-1 \
  | LC_ALL=C sort | sha256sum > "$backup_dir/api-env-before.sha256"
```

对照现网服务设置核实 bind mount、端口和内存上限。确认 Compose 的 API 服务使用本地 dev 镜像，且未配置强制构建。将正在运行的两份源码用 docker cp 导出到私有备份目录，用 diff -u（如有 CRLF，可加 --strip-trailing-cr）和候选源码比较，确认差异仅有本单两处。若路径、启动文件、源文件基线或镜像引用对不上，暂停切换，先查清差异，避免覆盖线上独有改动。

```bash
stamp=$(basename "$backup_dir")
old_tag="opengym-api-rollback:$stamp"
candidate_tag="opengym-api-candidate:$stamp"
docker image tag "$old_image" "$old_tag"
printf '%s\n' "$old_tag" > "$backup_dir/api-rollback-tag.txt"

cat > "$backup_dir/Dockerfile" <<EOF
FROM $old_tag
COPY api/server.js /app/server.js
COPY api/body-hook.js /app/body-hook.js
EOF
DOCKER_BUILDKIT=0 docker build --pull=false --network=none \
  -f "$backup_dir/Dockerfile" -t "$candidate_tag" "$stage_dir"
test "$(docker image inspect -f '{{.Id}}' "$old_tag")" = "$old_image"
```

这里使用本机镜像存储构建。若宿主不支持该本地构建方式，暂停构建。候选标签单独保留到隔离验收完成，先保留现网 dev 标签。

## 在候选容器中复测五帧

在验收机上把 `smoke_script` 指到仓库中 `scripts/deploy/opengym-health-event-smoke.cjs` 的绝对路径。命令把脚本经标准输入交给候选镜像中的 Node。脚本在容器内为每帧创建临时 `DATA_DIR`，并仅连接容器内的 loopback stub。容器不挂载宿主数据、没有外部网络，结束后自动删除。切换前保存实际五帧输出，确认退出码为零。

```bash
: "${smoke_script:?请指向 smoke 脚本的绝对路径}"
test -f "$smoke_script"
docker run --rm -i --network none --pull never --no-healthcheck --entrypoint node \
  -e OPENGYM_SMOKE_API_DIR=/app "$candidate_tag" - < "$smoke_script"
```

## 备份、停机与切换

安排短写入窗口，暂停客户端同步与快捷指令上传，等在途写请求结束。先通过旧容器导出日志、`/data` 全量 tar 和全部 JSON 的 SHA-256，再停止旧 API。退出后核对宿主 JSON 与容器内清单一致。数据盘点中的三份业务 JSON，即 `state-<uid>.json`、`health-<uid>.json` 和 `workout-events-<uid>.json`，均须包含在 tar 中，并取切换前 SHA-256。`db.json` 也随全量备份并纳入哈希比对。备份文件保持私有，tar 含业务及认证材料。

```bash
docker logs --timestamps opengym-api-1 > "$backup_dir/api-before.log" 2>&1
docker exec opengym-api-1 tar -C /data -czf - . > "$backup_dir/data.tar.gz"
tar -tzf "$backup_dir/data.tar.gz" > "$backup_dir/data-files.txt"
for family in state health workout-events; do
  grep -Eq "^\\./$family-.*\\.json$" "$backup_dir/data-files.txt"
done
docker exec opengym-api-1 sh -ec 'cd /data; find . -type f -name "*.json" -exec sha256sum {} +' \
  | LC_ALL=C sort > "$backup_dir/all-json-before.sha256"
test -s "$backup_dir/all-json-before.sha256"

docker compose -f /srv/opengym/compose.json stop api
test "$(docker inspect -f '{{.State.Running}}' opengym-api-1)" = false
docker logs --timestamps opengym-api-1 > "$backup_dir/api-before.log" 2>&1

(
  cd /srv/opengym/data
  find . -type f -name '*.json' -exec sha256sum {} +
) | LC_ALL=C sort > "$backup_dir/all-json-stopped.sha256"
cmp "$backup_dir/all-json-before.sha256" "$backup_dir/all-json-stopped.sha256"
awk '$2 ~ /^\.\/(state|health|workout-events)-.*\.json$/ || $2 == "./db.json"' \
  "$backup_dir/all-json-stopped.sha256" > "$backup_dir/business-json-before.sha256"
test -s "$backup_dir/business-json-before.sha256"

docker image tag "$candidate_tag" "$api_ref"
docker compose -f /srv/opengym/compose.json up -d --no-deps --pull never --force-recreate api
```

若停机后的清单不同，暂停切换，查明写入来源并以退出后的宿主目录重新取得一致备份及校验基准。只重建 api，web 保持运行，data 保持原挂载。API 在停止和新进程就绪之间停机数秒，也可能等到停止超时。本次重建只丢旧容器日志，业务数据保存在宿主机挂载目录。12 月 1 日 17:56 已重建过一次，更早的 [webhook] 日志无法从当前容器追溯。

现有源码没有 SIGTERM 收尾处理。17:56 那次停止在等候 10 秒后触发 SIGKILL。若强杀发生在写 state JSON 期间，临时文件可能只写一半，跨文件更新也可能只完成一部分。当前仓库的 durable.js 对 state 使用临时文件、fsync 和原子 rename，正常情况下现有正式文件会保留完整版本。先 stop、确认已退出，再重建，勿用 kill -9。

## 生产只读验收

新进程启动后，在恢复客户端写入前核对容器、文件 SHA-256 与环境。匿名请求发空 JSON，确保即使认证异常也没有可写指标。容器内 `GET /api/health` 只创建并删除一个空探针文件来验证目录可写，业务 JSON 保持原样。

```bash
test "$(docker inspect -f '{{.Image}}' opengym-api-1)" \
  = "$(docker image inspect -f '{{.Id}}' "$candidate_tag")"
test "$(docker inspect -f '{{.Id}}' opengym-web-1)" = "$(cat "$backup_dir/web-id-before.txt")"
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' opengym-api-1 \
  | LC_ALL=C sort | sha256sum > "$backup_dir/api-env-after.sha256"
cmp "$backup_dir/api-env-before.sha256" "$backup_dir/api-env-after.sha256"
docker exec opengym-api-1 sh -ec 'test "$REQUIRE_API_TOKEN" = 1'
docker exec opengym-api-1 node -e '
  fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/health`, {
    signal: AbortSignal.timeout(5000),
  }).then(async res => {
    const { ok, writable } = await res.json();
    if (res.status !== 200 || ok !== true || writable !== true) process.exitCode = 1;
    console.log(JSON.stringify({ status: res.status, ok, writable }));
  }).catch(err => { console.error(err.message); process.exitCode = 1; });'
test "$(docker inspect -f '{{.RestartCount}}' opengym-api-1)" = 0

hook_status=$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' \
  --header 'Content-Type: application/json' --data '{}' 'https://h3.lin0.org/gym/api/hook/body')
test "$hook_status" = 401

(
  cd /srv/opengym/data
  find . -maxdepth 1 -type f \( -name 'state-*.json' -o -name 'health-*.json' \
    -o -name 'workout-events-*.json' -o -name 'db.json' \) -exec sha256sum {} +
) | LC_ALL=C sort > "$backup_dir/business-json-after.sha256"
cmp "$backup_dir/business-json-before.sha256" "$backup_dir/business-json-after.sha256"
```

确认三份业务 JSON 与 `db.json` 的 SHA-256 相同、匿名 Hook 返回 401、`/api/health` 返回 `ok=true` 且 `writable=true`、API `RestartCount=0`、web 容器 ID 和 API 环境指纹相同，再恢复客户端上传。带 Token 的 HTTP 200 和 `health.daily` 内容只在隔离验收中检查。

## 回滚

遇到启动失败、鉴权异常或只读断言失败时，继续暂停写入，保留候选容器日志，然后停止候选 API 并确认已经退出。在同一 Bash 会话执行，另开会话时从本次备份目录读取镜像引用和回滚标签。

```bash
docker logs --timestamps opengym-api-1 > "$backup_dir/api-candidate.log" 2>&1
docker compose -f /srv/opengym/compose.json stop api
test "$(docker inspect -f '{{.State.Running}}' opengym-api-1)" = false
docker image tag "$old_tag" "$api_ref" && docker compose -f /srv/opengym/compose.json up -d --no-deps --pull never --force-recreate api
```

核对 API 镜像 ID 等于 api-image-before.txt，重复生产只读验收，其中镜像 ID 断言以原镜像为准。保留原 data bind mount 和所有现有数据，回滚镜像不恢复数据备份。

如需在本地撤销本补丁的两份 API 源码改动，从仓库根目录执行。

```bash
sed -n '/^```diff$/,/^```$/p' docs/dev/DEPLOY-2026-12-01-health-event-patch.md | sed '1d;$d' | git apply --reverse
```
