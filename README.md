# Competitor Ops Uploader（竞品视频运营上传与管理台）

独立、单容器部署的竞品视频运营上传与管理后台（Node.js + 中文单页 Web UI + 内置 `ffmpeg` / `ffprobe`），用于在同 VPC 内通过 FileManager 预签名 PUT URL 向华为云 OBS 直传平台公共竞品视频，并读写 PostgreSQL `t_competitor_video` 预制数据。

## 核心特性

- **零静态 AK/SK 与预签名 PUT 直传**：通过 `POST /v1/file/internal/resource/presigned/url` 申请预签名上传地址，使用 Node.js 原生 `fetch` + 文件流直接 `PUT` 上传至对象键 `mcp-files/{appId}/{sha256}`（内容寻址）。列表预览同时兼容新记录（`mcp-files/`）与历史记录（`vgee/competitor/`）。
- **双协议 JWT 签名**：
  - `POST /v1/file/internal/resource/presigned/url`：JWT `payload.sub` 为对象 `{ userId, appId, authType: 2 }`，`iat` 为 epoch 毫秒；
  - `POST /v1/file/internal/resource/temp-access-url/batch`（异常回退单键 `/temp-access-url`）：JWT `payload.sub` 为 JSON 字符串 `JSON.stringify({ userId, authType: 2 })`；
  - 密钥 `FILE_MANAGER_INTERNAL_APP_SECRET` 按标准 Base64 解码为非空字节（兼容 `fakeTokenKey` 等短测试密钥及正式长密钥）。
- **严格媒体探测与入库约束**：
  - 流式落临时目录并在 `finally` 清理，计算 64 位小写 hex `video_sha256`；
  - `ffprobe` 校验真实 MP4 容器、单视频流、文件大小 `1..50,000,000` 字节、精确毫秒时长 `1..120,000ms`（超时长明确拒绝并提示实际秒数）；
  - 未上传封面时自动调用 `ffmpeg` 截取第 1 秒（若不足 1 秒则第 0 秒）生成高质量 `cover.jpg` 一并上传；
  - 严格对齐 `t_competitor_video` 全部 `CHECK` 约束与唯一索引（`app_id='__platform__'`, `source_type='preset'`, `visibility='public'`, `create_user_id='__platform__'`, 软删除同时写入 `deleted_at` 与 `delete_user_id='__platform__'`）。

## 同 VPC 一键启动

```bash
# 1. 复制并填写环境变量
cp .env.example .env

# 2. 启动单容器服务
docker compose up -d --build

# 3. 检查健康状态
curl -fsS http://127.0.0.1:3800/healthz
```

或使用 `docker run` 直接启动：

```bash
docker build -t competitor-ops-uploader:latest .
docker run -d --name competitor-ops-uploader \
  --env-file .env \
  -p 3800:3800 \
  competitor-ops-uploader:latest
```

本地开发 / 测试（需本机已安装 Node 22+ 与 `ffmpeg` / `ffprobe`）：

```bash
npm install
npm run typecheck
npm test
npm run dev
```

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `FILE_MANAGER_BASE_URL` | 否 | `http://inner-elb:5010` | FileManager 内网地址（纯 HTTP/HTTPS origin） |
| `FILE_MANAGER_INTERNAL_APP_ID` | 是 | - | FileManager 内部应用标识，**禁止包含 `_`** |
| `FILE_MANAGER_INTERNAL_APP_SECRET` | 是 | - | HS256 签名密钥（标准 Base64 解码非空即可，兼容短密钥如 `fakeTokenKey`） |
| `FILE_MANAGER_USER_ID` | 否 | `aigc-service` | 调用 FileManager 时透传的 `userId` |
| `OBS_ENDPOINT` | 否 | - | 可选 OBS 端点（不参与预签名上传，不做协议/格式强校验，可留空或填纯域名/`http://`/`https://`） |
| `OBS_BUCKET` | 是 | - | 目标 OBS 桶名（用于 `resolveTempAccessUrls` 换取列表预览链接） |
| `OBS_REGION` | 否 | `cn-north-4` | OBS 区域（不参与预签名上传，保留作部署配置兼容） |
| `OBS_PATH_STYLE` | 否 | `true` | 路径风格开关（不参与预签名上传，保留作部署配置兼容） |
| `OBS_CA_BUNDLE` | 否 | - | CA 证书路径配置（不参与预签名上传，保留作部署配置兼容） |
| `DATABASE_URL` | 条件必填 | - | 同 VPC PostgreSQL 连接串（支持不含账密如 `postgres://postgres-host:5432/aigc` 搭配 `DB_USER`/`DB_PASSWORD`，也兼容完整带账密 URL；支持 `?options=` 查询参数透传给 `pg.Pool`） |
| `DB_USER` | 条件必填 | - | 数据库用户名（与无账密 `DATABASE_URL` 或全拆分变量搭配；若同时存在则优先覆盖 `DATABASE_URL` 中的用户名） |
| `DB_PASSWORD` | 条件必填 | - | 数据库密码（直接结构化传入 `pg.Pool`，含 `@`/`#`/`%`/`?`/`:` 等特殊字符无需 URL 转义；若存在则优先覆盖 `DATABASE_URL` 中的密码） |
| `DB_HOST` | 条件必填 | - | 全拆分模式数据库主机（未提供 `DATABASE_URL` 时必填） |
| `DB_PORT` | 否 | `5432` | 数据库端口（默认 `5432`） |
| `DB_NAME` | 条件必填 | - | 全拆分模式数据库名（未提供 `DATABASE_URL` 时必填） |
| `DB_SSL` | 否 | - | 是否启用 TLS（`true` / `false`，优先于 `DATABASE_URL` 中的 `sslmode`） |
| `DATABASE_SCHEMA` | 否 | - | 自定义 PostgreSQL schema（如 `aigc_creation_service`，合法标识符 `/^[a-z_][a-z0-9_]{0,62}$/`）。无需数据库 `ALTER ROLE`，自动向 `pg.Pool` 传入 `options: "-c search_path=<schema>,public"`；若 `DATABASE_URL` 含不含 `search_path` 的 `?options=` 则自动拼接保留两者 |
| `PORT` | 否 | `3800` | HTTP 服务监听端口 |
| `BASE_PATH` | 否 | - | 子路径挂载前缀（默认留空或 `/` 表示根路径 `/`）。例如外层网关剥离 `/vgee`、Ingress `path: /poc-uploader` 不剥离前缀时设为 `/poc-uploader` |
| `ADMIN_PASSWORD` | 否 | - | 可选后台访问口令（设置后启用 HttpOnly Cookie 登录态） |

## 子路径部署（如 `/vgee/poc-uploader`）

当服务运行在多层网关与不剥离前缀的 Ingress 之后（例如浏览器访问 `https://example.com/vgee/poc-uploader`，外层网关剥离 `/vgee` 转发到 CCE ELB Ingress，Ingress 按 `path: /poc-uploader` 原样转发到容器）：

1. 在容器环境变量中设置 `BASE_PATH=/poc-uploader`（会自动规范化为 `/poc-uploader`，`BASE_PATH` 留空或 `/` 时完全保持根路径 `/` 兼容）；
2. 根路径 `/healthz`（以及 `${BASE_PATH}/healthz`）始终返回 `200`，Dockerfile `HEALTHCHECK` 与 Kubernetes `livenessProbe` / `readinessProbe` 无需修改；
3. 访问无尾部斜杠的 `/poc-uploader`（或 `/poc-uploader?tab=1`）时，服务端返回 `302` 相对重定向 `Location: poc-uploader/`（不以 `/` 开头），避免丢失外层 `/vgee` 前缀；
4. 前端页面资源（`./styles.css`、`./app.js`）与接口请求（`./api/...`）均使用相对路径，登录 Cookie 保持 `Path=/`，确保外层前缀透传下所有静态资源、鉴权与 CRUD 操作正常。

## 运营演示操作与接口说明

管理台支持以下演示与数据生命周期接口（均严格限定 `app_id='__platform__' AND source_type='preset' AND visibility='public'`）：

- **`GET /api/competitors?status=active|archived|all`**：默认 `status=active`（仅上架中），可切换查看 `archived`（已下架）或 `all`（全部，上架中排在前面），返回记录均含 `deletedAt`。
- **`POST /api/competitors/:id/reset-analysis`（重置拆解，零 Redis 依赖）**：仅对上架中记录生效，在数据库内将记录 `id` 替换为新生成的 ULID（若 `external_video_id` 原值等于旧 `id` 也会同步更新为新 ID），无需重新上传视频即可绕过前端/工作台旧拆解缓存；演示时点击卡片「重置拆解」后刷新工作台竞品列表并点击「引用创作」即可重新触发拆解。
- **`POST /api/competitors/:id/restore`（恢复上架）**：仅对已下架记录生效，清空 `deleted_at` 与 `delete_user_id`；若与现存有效记录冲突 `(app_id, platform, external_video_id)` 返回 `409`。
- **`DELETE /api/competitors/:id`（软删除 / 硬删除）**：
  - 默认（无 `hard` 参数）执行软删除下架，返回 `{ ok: true, id, deleted: true, mode: 'soft' }`；
  - 传入 `?hard=true` 或 `?hard=1`，或调用显式别名 **`DELETE /api/competitors/:id/permanent`**，对上架中或已下架记录直接执行物理删除（仅删数据库行，不影响 OBS 内容寻址共享对象），返回 `{ ok: true, id, deleted: true, mode: 'hard' }`。

## 常见排障

1. **顶部「FileManager 预签名上传」显示失败**：
   - 检查 `FILE_MANAGER_BASE_URL` 是否为纯 origin（不可带尾部路径）且容器网络可达；
   - 检查 `FILE_MANAGER_INTERNAL_APP_ID` 是否包含 `_`，以及 `FILE_MANAGER_INTERNAL_APP_SECRET` 是否为合法标准 Base64。
2. **列表页提示预览链接换取失败**：
   - 不影响列表查看、元数据编辑和软删除下架；通常为 FileManager `/v1/file/internal/resource/temp-access-url[/batch]` 网络不可达或对象键在对应桶内不存在。
3. **预签名 PUT 直传报 403 或网络/TLS 错误**：
   - 确认 FileManager 返回的预签名 PUT URL 可在容器内直连且上传的 `Content-Type`（视频 `video/mp4` / 封面 `image/jpeg|png|webp`）与申请文件名扩展名一致；若内网使用自签名证书，可通过 Node `NODE_EXTRA_CA_CERTS` 挂载 CA 证书。
4. **重复 `external_video_id` 提示 409**：
   - 同平台下 `(app_id, platform, external_video_id)` 存在未软删除唯一约束，更换外部 ID 或留空自动生成 ULID 即可。
