# new-api Go → Node.js 移植审查

- 审查日期：2026-11-25
- Go 基线：`51a1ceeaec14ede2130ade924dcc46a6316a49a5`
- Node 实现：`server-node/`（NestJS + TypeScript + Prisma）
- 审查方式：当前源码静态盘点、Go/Node 行为对照、OWASP ASVS 5.0.0 核对，以及类型检查、构建、单测、真实 HTTP 和真实数据库 e2e 结果复核。

## 1. 总体结论

**核心 AI 网关已经形成三条协议的端到端纵向链路，但 Node 仍不能完整替代 Go。**

与上一版审查相比，当前不再只是基础库和认证会话切片：OpenAI 兼容协议、Anthropic Messages、Gemini 原生协议都已接入真实上游 HTTP/SSE，并串联 Token 鉴权、模型授权、渠道选择、限流、预扣、请求转换、usage 归并、差额结算、退款和消费日志。SQLite 与 PostgreSQL 上的真实 HTTP 回归已通过。

但“可转发请求”不等于“全量产品替代”。Node 目前只选择 OpenAI（类型 1）、Anthropic（类型 14）、Gemini（类型 24）三类渠道；没有移植其余供应商适配器、完整渠道重试与健康体系、WebSocket/Realtime、task/plugin 宿主、登录及完整认证体系和控制面 API。未移植路由仍由 Node 自身返回真实 `501 api_not_implemented`，没有代理给 Go。

**当前结论：核心协议网关从“未接线”进入“有限可用”，距离全量替代仍有阻断级缺口。不能宣称完整 Go replacement，也不能宣称三数据库兼容或 ASVS 合规。**

## 2. 分层完成度

| 层 | 状态 | 已完成 | 关键缺口 |
| --- | --- | --- | --- |
| 工程骨架 | 基本完成 | NestJS、Express、启动/关闭、全局中间件、异常过滤、静态前端/NoRoute | Redis、定时任务和完整业务初始化尚未接线 |
| 配置/日志/i18n | 基本完成 | 环境变量、日志、启动提示、后端文案资源 | 完整认证审计事件、运行任务和缓存链路未完成 |
| quota/billingexpr/tokenkit/relaykit | 库层较完整 | 表达式、配额饱和、token 估算、多协议 DTO/wire、usage 归并 | 仍需更多供应商真实响应向量和全协议行为对照 |
| Prisma 数据层 | schema 广、部署链路不完整 | 三方言 main/log schema、ClickHouse DDL、SQLite pragma、64 位 quota 检查 | 无版本化 migration；启动不迁移主库；三数据库真机矩阵未完成 |
| 认证 token/session | 部分完成 | JWT、refresh HMAC/CAS、会话 model/service、5 个会话 HTTP 端点 | 登录、2FA、passkey、OAuth、PAT、Casbin、Redis deny fence、 abuse gate 未移植 |
| relay 鉴权/渠道/限流 | 已形成主链路 | 多来源 relay 凭据、IP/模型限制、auto group、pin、优先级/权重选择 | 仅三类渠道；缺多渠道重试、健康检查、affinity、多 key 和完整缓存语义 |
| relay 协议 | 三条协议闭环 | OpenAI 11 路、Claude Messages、Gemini 原生 chat/embedding、模型列表/查询 | 其余 Go relay 格式、WebSocket/Realtime、部分 host protocol 未实现 |
| 计费/结算/消费日志 | 主链路已接通 | 表达式/比例/固定价、预扣、结算、退款、图片数量、工具附加费、饱和审计 | task usage 宿主结算缺失；尚未覆盖全部 attempt/retry 和供应商 usage 变体 |
| 渠道适配器 | 少量类型可用 | 协议型 OpenAI/Claude/Gemini transport | 其余供应商协议、签名、认证和特殊转换未移植 |
| task/plugin | 未移植 | 仅有 schema/配置/文案 | 无调度、轮询、退款、JS VM/sandbox、Plugin API v1 dispatcher/native route |
| 控制面 | 未移植 | 无 | 用户、渠道、模型、价格、日志、设置、支付等管理 API 缺失 |

## 3. 当前真实 HTTP 能力

当前注册了 **24 个不同的业务方法 + 路径**，另有 Gemini `countTokens` / `predictLongRunning` 两个动作拦截分支。该数量只描述路由规模，不代表整体完成百分比；Go 侧还有大量动态路由、通配路由和插件注册路由。

### 3.1 会话管理（5 个）

| 方法 | 路径 | 能力 |
| --- | --- | --- |
| POST | `/api/user/auth/refresh` | 刷新 access token，轮换 refresh token |
| POST | `/api/user/auth/logout` | 按 access token 或 refresh cookie 撤销会话 |
| GET | `/api/user/sessions` | 列当前用户活动会话 |
| DELETE | `/api/user/sessions/:sid` | 撤销指定会话 |
| POST | `/api/user/sessions/revoke-others` | 撤销当前用户其他会话 |

证据：`server-node/src/controller/auth-session.ts:154-358`、`server-node/src/auth.module.ts:53-70`。

登录不在上述端点内。会话 e2e 通过 `AuthSessionService.createLoginSession` 建立真实会话，验证的是 refresh/logout/session 生命周期，不是密码登录、Turnstile 或 MFA。

### 3.2 模型列表与查询（4 个）

- `GET /v1/models`：按请求头/查询参数返回 OpenAI、Anthropic 或 Gemini 形状。
- `GET /v1/models/:model`
- `GET /v1beta/models`
- `GET /v1beta/openai/models`

证据：`server-node/src/controller/relay-model.ts:14-60`。

### 3.3 OpenAI 兼容协议（11 个）

- `POST /v1/chat/completions`
- `POST /v1/completions`
- `POST /v1/moderations`
- `POST /v1/rerank`
- `POST /v1/responses`
- `POST /v1/embeddings`
- `POST /v1/images/generations`
- `POST /v1/images/edits`
- `POST /v1/audio/speech`
- `POST /v1/audio/transcriptions`
- `POST /v1/audio/translations`

包含 JSON/SSE、multipart 音频与图像编辑、图像 JSON-as-SSE、completion/moderation 缺失 usage 补齐、rerank 响应规范化、usage 观察、错误脱敏和中止处理。四类新增端点均接入原始模型估算、预扣、结算、退款与消费日志。证据：`server-node/src/controller/relay-openai.ts:77-130`、`server-node/src/relay/upstream/openai-transport.ts`、`server-node/test/relay-chat.e2e-spec.ts`。

### 3.4 Anthropic Messages（1 个）

- `POST /v1/messages`

包含 Messages JSON/SSE、cache/reasoning usage、系统提示设置、beta headers 和消费日志。证据：`server-node/src/controller/relay-claude.ts:27-41`、`server-node/src/relay/upstream/claude-transport.ts`。

### 3.5 Gemini 原生协议（3 个路径注册）

- `POST /v1beta/models/*path`
- `POST /v1/models/*path`
- `POST /v1/engines/:model/embeddings`

支持 `generateContent`、`streamGenerateContent`、`embedContent`、`batchEmbedContents` 和 engine embeddings；`countTokens` 在鉴权/选渠道前返回 404，`predictLongRunning` 返回真实 501。证据：`server-node/src/controller/relay-gemini.ts:28-73`。

### 3.6 relay 主链路

已实现并接入三条协议：

1. `RelayAuthGuard` 解析 Authorization、Anthropic/model `x-api-key`、Gemini query `key`、`x-goog-api-key`。
2. `RelayAccessService` 校验 Token/用户状态、IP、模型限制、分组和 pin 权限。
3. `ModelRequestRateLimitService` 做模型请求准入；支持 Redis 或数据库后备路径。
4. `selectRelayChannel` 按 ability、渠道状态、协议类型、优先级和权重选择渠道。
5. 使用**原始客户端模型/请求**估算 prompt 并 prepare/reserve。
6. 模型映射后转换请求并调用上游。
7. 观察 JSON/SSE usage，settle 差额或 refund，写消费日志。

证据：`server-node/src/relay/relay-auth.guard.ts`、`server-node/src/service/relay-access.ts`、`server-node/src/model/channel-select.ts`、`server-node/src/service/billing-session.ts`。

## 4. 核心网关仍存在的阻断缺口

### P0-A：仅支持三类渠道类型，不能替代供应商适配层

渠道选择明确按类型过滤：

- OpenAI：`CHANNEL_TYPE_OPENAI = 1`
- Anthropic：`CHANNEL_TYPE_ANTHROPIC = 14`
- Gemini：`CHANNEL_TYPE_GEMINI = 24`

证据：`server-node/src/common/constants.ts:43-45`、`server-node/src/model/channel-select.ts:20-88`。

Go 的 `constant/channel.go:144-205` 定义了远多于这三类的命名渠道类型。Node 不能因为某个供应商“兼容 OpenAI 格式”就自动接管其已有渠道行，因为数据库中的 `type` 不同，会在选择阶段被排除。AWS、Azure、Vertex、Baidu、Xunfei、Zhipu、Ali、Tencent、Cohere、MiniMax、Dify、Jina、Cloudflare、SiliconFlow、DeepSeek、xAI、Coze、Kling、Jimeng、Vidu、Sora、Replicate、Codex、Task Plugin 等仍缺适配或宿主。

### P0-B：task/plugin 宿主缺失

`server-node/src` 没有 task service、plugin runtime、JS sandbox 或 Plugin API v1 dispatcher。依赖 BullMQ/moego 风格插件能力、异步任务轮询和 `openai_image` 等 host protocol 的模型无法工作；相关 `/api/plugin/task`、`/mj`、任务端点由 501 兜底。

这不是“配置未打开”，而是运行时能力不存在。

### P0-C：控制面 API 缺失

当前没有用户/渠道/Token/模型/价格/日志/设置等管理 Controller。Node 可以处理预先写入数据库的 relay 流量，但不能独立完成注册、登录、开户、发放 Token、配置渠道、调整价格和查看日志的完整产品闭环。

### P1-A：Go 中仍有多个已实现 relay 格式未移植

包括但不限于：

- `POST /v1/responses/compact`
- `POST /v1/alpha/search`
- `POST /v1/tools/search`、`/v1/tools/fetch`
- `POST /v1/edits`
- `GET /v1/realtime`
- `GET /v1/responses` WebSocket
- `POST /pg/chat/completions`

依据：`router/relay-router.go:64-180`。这些路径当前不是“已移植但返回空”，而是没有对应业务实现。

### P1-B：transport/渠道行为尚未对齐

当前三条 transport 主要使用 Node `fetch` + HTTP/1.1 + 静态 header override。仍缺：

- 渠道代理、SOCKS、自定义 TLS、HTTP/2 分片。
- Responses WebSocket、OpenAI Realtime。
- 多 key 轮换、完整重试/换渠、渠道健康检查、affinity 和缓存失效。
- 完整通配/客户端 header 透传及凭据 header 排除规则。
- 宿主 reasoning suffix/modifier 等模型行为。
- 出站/入口 request-plugin hook。
- Gemini `imagen` 的完整 predict 请求体转换；当前只选择了 `predict` action，不能据此声称 imagen 已完成。

证据：`server-node/src/relaykit/dto/channel-settings.ts:31-45` 有配置 DTO，但 transport 未消费完整能力；`server-node/src/relay/upstream/gemini-transport.ts:410-435` 仅负责 action/URL。

## 5. 计费链路审查

### 已完成并真链接入

- 原始模型/请求先 prepare，再做渠道 model mapping。
- 表达式、比例、固定价和分组倍率接入预扣与结算。
- 用户/token 预扣使用条件更新，余额不足时失败。
- settle 计算差额；失败路径 refund；同一 session 不重复结算/退款。
- OpenAI、Claude、Gemini usage 已进入真实结算。
- 图片按有效 payload 数量结算，客户端中止不降低已观察到的图像数量。
- Gemini 搜索/自定义工具计数与工具附加费已接入。
- quota 转换使用 checked/saturating 路径，饱和信息写入 `other.admin_info.quota_saturation`，不会把溢出变成负账单。
- 消费日志包含请求/上游 request id、模型映射、缓存、工具附加费和计费 trace。

证据：`server-node/src/service/billing-session.ts:92-399`、`server-node/src/service/consume-log.ts:93-151`、`server-node/src/service/billing-session.spec.ts`。

### 仍未完成

- task usage（seconds/count/token/credit）的宿主边界、轮询结算和任务退款不存在，因为 task 宿主尚未移植。
- 没有完整多渠道 attempt 链，因此尚未覆盖 Go 式换渠/重试中的补预扣与多次结算语义。
- 尚未逐个验证所有供应商的 usage 变体、音频时长、图像非标准结构和错误流。
- 当前测试使用本地假上游与已知账单真值，**没有调用付费供应商**，不能把测试通过等同于生产供应商全兼容。

## 6. 数据库与部署审查

### 已完成

- 生成 SQLite/MySQL/PostgreSQL × main/log 六套 schema。
- 数据源由 DSN 决定；ClickHouse 仅用于日志库。
- SQLite 使用 better-sqlite3，并设置 WAL/busy timeout。
- PostgreSQL/MySQL 使用 64 位 quota 列；SQLite 按 Go 行为跳过宽度检查。
- 真实 SQLite 与 PostgreSQL e2e 已验证 client/schema/HTTP 主链路。
- ClickHouse DDL 有实现和单测，但未连接真实服务。

### P0-D：迁移脚本可能把真实库当作 shadow database

`server-node/scripts/prisma-multi-dialect.mjs:211-222` 在未设置 `SHADOW_DATABASE_URL` 时，直接把真实数据源 URL 传给 `--shadow-database-url`。脚本没有显式要求独立 shadow DSN，也没有规范化后的源/影子相等检查。

**在任何有数据的数据库上运行 `migrate` 前必须修复并验证。** 不能把“Prisma 可能拒绝相同 URL”当作数据安全保证。

### P1-C：没有可重复升级链路

- `server-node/prisma/` 当前没有 migration 链。
- `DatabaseService.onModuleInit()` 只连接数据库、执行 ClickHouse DDL、SQLite pragma 和 quota 列检查，不迁移主库。
- e2e 通过 `prisma-multi-dialect.mjs push` 建库，不能证明版本化 fresh install。
- 未验证 latest released schema → 当前 schema 的升级、已有数据保留、双启动幂等性和唯一约束保留。

证据：`server-node/src/db/database.ts:114-157`、`model/main.go:325-411`。

### P2-A：SQLite 多进程写竞争

Prisma adapter 没有等价于 Go DSN `_txlock=immediate` 的设置。单进程测试通过不能证明多个 Node 进程共享同一 SQLite 文件的安全性；代码已记录 `SQLITE_BUSY_SNAPSHOT` 风险。证据：`server-node/src/db/database.ts:198-219`。

## 7. 认证与安全审查

审查基准：**OWASP ASVS 5.0.0（2025-05-30）**，并参考 Authentication、Session Management、CSRF Prevention、Logging Cheat Sheet。**本报告不声称 ASVS 合规。**

### 已实现的核心控制

- refresh token CSPRNG/HMAC 摘要、CAS 轮换、宽限期重放和超窗撤销。
- JWT 声明校验、每请求数据库会话/用户校验、跨用户归属隔离。
- 会话敏感响应 `no-store`；refresh cookie 为 HttpOnly、SameSite=Strict。
- refresh/logout 的 Origin 守卫在 secure 模式启用。
- `X-Auth-Session` 约束防止操作另一个会话。
- 会话管理要求浏览器会话身份。
- 认证错误不输出 refresh/access token。

### 未闭环项

| 控制 | 状态 | ASVS 参考与说明 |
| --- | --- | --- |
| 反自动化/暴力破解 | 缺失 | refresh/logout 未接 `CriticalRateLimit`；登录尚未实现。对应 V2.4.1，登录还需 V6.3.1 |
| CSRF/Origin | 部分 | secure 模式有 Origin 校验；非 secure 模式直接放行，对应 V3.5.1 |
| cookie 前缀 | 缺失 | 当前无 `__Secure-`/`__Host-` 前缀，对应 V3.3.1/V3.3.3；改名还需处理 `Path=/` 约束 |
| HttpOnly/SameSite | 已实现 | 对应 V3.3.2/V3.3.4 |
| 空闲超时 | 未证明 | access 请求不刷新活动时间，对应 V7.3.1 |
| 敏感操作前重新认证 | 缺失 | 批量撤销/管理操作没有近期 step-up 证明，对应 V7.5.2 |
| 日志不泄露秘密 | 核心路径已避免 | 对应 V16.2.5；仍需完整日志清单验证 |
| 认证操作审计 | 部分/未验证 | 成功/失败认证决策的结构化审计仍需核对，对应 V16.3.1 |
| 登录/MFA/OAuth/PAT/Passkey | 未实现 | 无法审计，不能视为通过 |
| Redis deny fence | 未实现 | 缓存撤销的拒绝围栏缺失；当前每请求查库不等价于完整 Redis 语义 |

### 仍需修复的具体问题

1. 会话行缺失时，dashboard middleware 漏掉 `UserSessionNotFoundError`，会落到 500，而 Go 对应行为是 401。证据：`server-node/src/middleware/dashboard-auth.ts:185-203`。
2. relay API Token 密钥仍按 Go 兼容方式明文存储/查询。这与既有数据库兼容，但属于凭据存储风险，不能声称满足安全基线。证据：`server-node/src/model/relay-token.ts:22-52`。
3. 登录、2FA、passkey、OAuth/OIDC、PAT/legacy access token、Casbin 均未移植，完整认证体系无法验收。

## 8. 验证结果

### 环境版本

- Node.js：`v26.4.0`
- Bun：`1.3.5`
- Prisma CLI/client：`7.10.1`
- TypeScript：`5.9.3`
- SQLite：`3.53.2`
- PostgreSQL：`16.9 (Homebrew)`
- 本机未发现 MySQL、ClickHouse、Go 工具链；Docker 无可用 daemon。

### 已执行

| 检查 | 结果 |
| --- | --- |
| `bun run lint` | 通过 |
| `bun run build` | 通过，复制 4 个 JSON 资产 |
| OpenAI transport 单测 | 10/10 全通过 |
| 完整单测 `bun run test -- --runInBand` | 46 suites / 1233 tests 全通过 |
| OpenAI 兼容核心网关真实 HTTP 回归 | 65/65 全通过 |
| 仅 SQLite 全量 e2e | 10 suites 通过、1 skipped；196 passed、5 skipped |
| SQLite + PostgreSQL 全量 e2e | 11 suites / 248 tests 全通过，无 skip |

完整双库命令：

```bash
PATH=/opt/homebrew/opt/postgresql@16/bin:$PATH \
TEST_PG_ADMIN_DSN='postgresql://roryyu@127.0.0.1:5432/postgres' \
bun run test:e2e -- --runInBand
```

relay e2e 使用真实 `createApp()`、真实 `http.Server.listen(0)`、真实 Prisma 数据库和本地真实 HTTP 上游，不用 mock handler，不用 Go 进程。覆盖鉴权、选渠、映射、请求转换、JSON/SSE、usage、预扣、结算、退款、消费日志和中止。

### 未完成/未验证

- MySQL ≥5.7.8 真机验证。
- PostgreSQL 最低支持版本 9.6；当前只验证 16.9。
- ClickHouse 真机验证；当前只有 DDL/分支单测。
- 三数据库 fresh install、历史版本升级和双启动幂等矩阵。
- 登录/MFA/OAuth/PAT/Casbin 真实 HTTP 回归。
- task/plugin/控制面端到端测试。
- 供应商付费 API 验证；未调用，未产生相关费用。
- 前端未修改，未进行浏览器功能回归。

## 9. Go 运行时依赖检查

- `server-node/src` 未发现启动 Go 进程、Go bridge 或把请求反向代理给 Go 的实现。
- 脚本/测试中的子进程仅用于 Node、Prisma 和数据库工具。
- 测试读取 Go fixture 属于规范对照，不是 Node 运行时依赖。
- 当前 `fetch` 用于把已实现协议转发到 AI 上游，不是转发给 Go 网关。
- 未移植路径由 Node 自身返回 501。

因此，**零 Go 运行时依赖在已实现代码范围内成立**；完整产品替代仍受上述功能缺口限制。

## 10. 推荐实施顺序

1. **先修迁移数据安全**
   - 要求显式独立 shadow DSN，规范化后拒绝源/影子同库。
   - 建立版本化 migration 和部署流程。
   - 在 SQLite、MySQL ≥5.7.8、PostgreSQL ≥9.6 上跑 fresh/upgrade/双启动矩阵，并覆盖 ClickHouse 日志库。

2. **补全核心 relay 格式和渠道能力**
   - 先扩大 OpenAI 兼容渠道类型覆盖，再实现需要签名/特殊协议的供应商。
   - 补 edits、compact、search/fetch、Realtime/Responses WebSocket。
   - 实现重试/换渠、健康检查、多 key、affinity、proxy/TLS/HTTP2 和 request hooks。

3. **完成认证闭环**
   - 登录、限流/Turnstile、2FA、passkey、OAuth、PAT、Casbin、Redis deny fence。
   - 修 CSRF/cookie 前缀、空闲超时、step-up、认证审计和 session 缺失 500→401。
   - 保留 failure/expiry/replay/bypass 回归测试并记录 ASVS 要求。

4. **移植控制面**
   - 用户、Token、渠道、模型、价格、日志、设置 API，使 Node 能独立配置和运营，而不是依赖预置数据。

5. **移植 task/plugin 宿主**
   - 调度、轮询、退款、插件凭据、sandbox、Plugin API v1 dispatcher/native route。
   - 保持 `docs/plugin-api/v1.md`、schema、d.ts 与实现一致。

6. **做全量替代验收**
   - Node 独立完成登录 → 配置渠道/Token → relay → 计费 → 日志 → task/plugin → 控制面闭环。
   - 501 只剩业务上确实不支持的路径，且没有 Go 进程或反向代理。

## 11. 最终判定

- **基础库与工程骨架：可用。**
- **认证会话切片：可用，但不是完整认证系统。**
- **核心 AI 网关：三条协议主链路已可用，但供应商覆盖、relay 格式和部署能力仍不足。**
- **数据库：SQLite/PostgreSQL 当前测试通过；MySQL/ClickHouse/最低版本和升级矩阵未证明。**
- **task/plugin/控制面：未移植。**
- **总体：仍不能替代 Go；下一步应优先补核心渠道/relay 能力和控制面，同时先修迁移脚本的数据安全风险。**
