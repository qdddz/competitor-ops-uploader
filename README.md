# Competitor Ops Uploader（竞品视频运营上传与管理台）

独立、单容器部署的竞品视频运营上传与管理后台（Node.js + 中文单页 Web UI + 内置 `ffmpeg` / `ffprobe`），用于在同 VPC 内通过 FileManager 临时 STS 凭据向华为云 OBS 上传平台公共竞品视频，并读写 PostgreSQL `t_competitor_video` 预制数据。

## 核心特性

- **零静态 AK/SK**：通过 `POST /v1/file/internal/credential/obs` 动态获取临时 OBS 凭据（内存缓存提前 30s 刷新、并发去重），使用 `esdk-obs-nodejs`（`SourceFile` 原生二进制流）上传。若 OBS 上传成功但 PostgreSQL 写库失败，自动尽力清理刚上传的对象避免孤儿文件。
- **双协议 JWT 签名**：
  - `POST /v1/file/internal/credential/obs`：JWT `payload.sub` 为对象 `{ userId, appId, authType: 2 }`；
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
| `OBS_ENDPOINT` | 是 | - | OBS 端点（如 `https://obs.cn-north-4.myhuaweicloud.com`） |
| `OBS_BUCKET` | 是 | - | 目标 OBS 桶名 |
| `OBS_REGION` | 否 | `cn-north-4` | OBS 区域 |
| `OBS_PATH_STYLE` | 否 | `true` | 是否启用路径风格访问 |
| `OBS_CA_BUNDLE` | 否 | - | 自签名 CA 证书路径 |
| `DATABASE_URL` | 条件必填 | - | 同 VPC PostgreSQL 连接串（支持不含账密如 `postgres://postgres-host:5432/aigc` 搭配 `DB_USER`/`DB_PASSWORD`，也兼容完整带账密 URL） |
| `DB_USER` | 条件必填 | - | 数据库用户名（与无账密 `DATABASE_URL` 或全拆分变量搭配；若同时存在则优先覆盖 `DATABASE_URL` 中的用户名） |
| `DB_PASSWORD` | 条件必填 | - | 数据库密码（直接结构化传入 `pg.Pool`，含 `@`/`#`/`%`/`?`/`:` 等特殊字符无需 URL 转义；若存在则优先覆盖 `DATABASE_URL` 中的密码） |
| `DB_HOST` | 条件必填 | - | 全拆分模式数据库主机（未提供 `DATABASE_URL` 时必填） |
| `DB_PORT` | 否 | `5432` | 数据库端口（默认 `5432`） |
| `DB_NAME` | 条件必填 | - | 全拆分模式数据库名（未提供 `DATABASE_URL` 时必填） |
| `DB_SSL` | 否 | - | 是否启用 TLS（`true` / `false`，优先于 `DATABASE_URL` 中的 `sslmode`） |
| `PORT` | 否 | `3800` | HTTP 服务监听端口 |
| `ADMIN_PASSWORD` | 否 | - | 可选后台访问口令（设置后启用 HttpOnly Cookie 登录态） |

## 常见排障

1. **顶部「FileManager 临时凭据」显示失败**：
   - 检查 `FILE_MANAGER_BASE_URL` 是否为纯 origin（不可带尾部路径）且容器网络可达；
   - 检查 `FILE_MANAGER_INTERNAL_APP_ID` 是否包含 `_`，以及 `FILE_MANAGER_INTERNAL_APP_SECRET` 是否为合法标准 Base64。
2. **列表页提示预览链接换取失败**：
   - 不影响列表查看、元数据编辑和软删除下架；通常为 FileManager `/v1/file/internal/resource/temp-access-url[/batch]` 网络不可达或对象键在对应桶内不存在。
3. **OBS 上传报证书错误**：
   - 将自签名 CA 挂载进容器并通过 `OBS_CA_BUNDLE` 指定路径，必要时确认 `OBS_PATH_STYLE=true` 与 `OBS_REGION`。
4. **重复 `external_video_id` 提示 409**：
   - 同平台下 `(app_id, platform, external_video_id)` 存在未软删除唯一约束，更换外部 ID 或留空自动生成 ULID 即可。
