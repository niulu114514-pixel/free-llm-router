<div align="center">

# free-llm-router

**[English](./README.md) | 简体中文**

**把 18 家大模型供应商的账号池，汇成统一的 OpenAI + Anthropic 兼容 API 网关。**

智能选号 · 冷却与容灾 · 11-128 抢救与 6004 降级链 · SQLite 索引日志与真实扣分账本 · 签到与自动任务 · 生图 / 视频 / 混元 3D / 语音 / 联网检索 · 现代化管理面板

![OpenAI & Anthropic 兼容](https://img.shields.io/badge/API-OpenAI%20%2B%20Anthropic-412991)
![18 家供应商](https://img.shields.io/badge/%E4%BE%9B%E5%BA%94%E5%95%86-18%20%E5%AE%B6-orange)
![本地版支持](https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E7%89%88-Windows%20%7C%20macOS%20%7C%20Linux-0078D4)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933)
![双运行时](https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E6%97%B6-Node.js%20%7C%20Cloudflare%20Workers-F38020)
![License MIT](https://img.shields.io/badge/License-MIT-blue)

</div>

> [!WARNING]
> **仅限本人授权的账号自用。** 不支持、也不鼓励批量注册、账号出租或商业转售 API，详见 [使用边界](#使用边界)。

![管理面板：供应商与账号（深色）](docs/screenshots/providers-dark.png)

## 目录

- [核心特性](#核心特性)
- [支持的 18 家供应商](#支持的-18-家供应商)
- [快速开始](#快速开始)
  - [方式 A：本地版（无需服务器）](#方式-a本地版无需服务器)
  - [方式 B：VPS / NAS / Docker](#方式-bvps--nas--docker)
  - [方式 C：裸跑 Node.js / Cloudflare Workers](#方式-c裸跑-nodejs--cloudflare-workers)
- [客户端接入](#客户端接入)
- [媒体、混元 3D、语音与 MCP](#媒体混元-3d语音与-mcp)
- [SQLite 索引日志与积分账本](#sqlite-索引日志与积分账本)
- [可选国内分流出口代理](#可选国内分流出口代理)
- [API 一览](#api-一览)
- [上游参考项目与维护索引](#上游参考项目与维护索引)
- [使用边界](#使用边界)

---

## 核心特性

### 网关与协议兼容
- **三协议原生入口**：`/v1/models`、`/v1/balance-summary`、`/v1/chat/completions`、`/v1/responses`、`/v1/messages`（含 `/v1/messages/count_tokens`），完整支持流式 SSE、思考链、视觉图片输入和工具调用；兼容 `Bearer` 与 `x-api-key` 鉴权。
- **严格客户端流式兼容**：所有合成尾部 usage 帧与上游透传空 `choices: []` 壳帧统一补齐占位 delta（`choices: [{ index: 0, delta: {}, finish_reason: null }]`），杜绝严格 OpenAI 客户端报 `no choices in chunk`。
- **`11-128` 三阶渐进内容抢救 + LRU 缓存**：遇上游渠道拦截（`11-128` / `unapproved channel`）时不换号、不罚账号，独立预算按 `split_system → strip_system → neutral_minimal` 三阶渐进抢救，成功后写入 30 分钟 TTL / 1024 条 LRU 缓存。
- **`6004 / 14003` 模型逐级降级链**：面板可配（默认关闭，最多 3 跳，自动过滤 `auto`/`deep-model` 抽象别名、防成环、严格遵守子 API Key 模型白名单），降级成功附带 `X-FLR-Fallback-From` / `X-FLR-Served-Model` 头并精准归因计费。
- **出口感知统一模型映射 & 跨渠道聚合**：自定义统一别名（如 `claude-sonnet`、`coder-pro`）按在线可用出口自动路由；`aggregate/<规范模型名>` 跨多家供应商按临期优先自动调度与容灾。
- **出站清洗与高可用保护**：自动修复断裂工具配对、归一工具 Schema、流式截断自动续写（`AUTO_CONTINUATION=true`）；无业务码 HTTP 500 触发 5 分钟去重的 60 秒后台 OAuth 刷新。

### 账号池、防风控与自动化
- **四维正交状态机**：账号级冷却（`soft`/`hard`）、模型级冷却（`6004`/`14003`/`11102`）、熔断（`breakerUntil`）、降权（`degradeUntil`）严格正交；明确区分手动停用与 `needsRelogin` / `nonRenewable` / `refreshRevoked`（`invalid_grant` 自动停刷并展示「不可续期」徽章）。
- **零成本免费模型动态豁免**：自动叠加实时 `/v3/config` 中的 `x0.00` 免费模型，豁免永久积分锁与余额耗尽 `hard` 冷却。
- **WorkBuddy v2.5.2 协议同步**：国际版桌面身份升级至 `5.11.7 / CLI 2.176.0` 并规范携带 `workbuddy-ai` 三头；`deepseek-v4.1-flash` ↔ `-sg` 实时目录自适应；剔除已下线 `hy3` 与非对话媒体模型；修复无时区到期时间 UTC+8 偏差 Bug。
- **智能任务剪枝与防风控巡检**：成长任务根据 `listTasks` 实时快照自动 **0 请求跳过**老号未下发/已领任务；国内签到支持瞬时错误 `5–10s` 单次退避重试；整点余额刷新跳过停用/吊销号并降频至 `≥ 2 小时`；支持 `cnTaskJitter`（`08:00–10:00` 错峰执行）。

### SQLite 原生索引与真实扣分账本
- **原生索引表 `request_logs`**：取代传统 200 条整块 JSON 覆写，单行 `INSERT` 保留最近 **10,000 条**日志，按 `(realm, time)`、`(realm, model, time)`、`(realm, uid, time)` 建立索引，支持 `/admin/logs` 秒级多维筛选与分页。
- **真实积分账本 `credit_snapshots`**：自动沉淀余额快照，通过 `/admin/credits/analytics` 精确区分每号「真实扣分（`burned`）」与「签到增分（`gained`）」，并按模型实测计算 **每 100M Token 消耗积分**。
- **生产级 SQLite PRAGMA 调优**：Node 运行时自动启用 `WAL`、`synchronous=NORMAL`、`busy_timeout=5000`、`cache_size=16MB`、`temp_store=MEMORY`。

---

## 支持的 18 家供应商

全部 18 家供应商均采用 **100% 纯 Web Standard API** 实现（`src/providers/` 零 `node:*` 依赖），一套源码同时运行于 Node.js 与 Cloudflare Workers。

| # | 供应商 ID | 平台名称 | 登录 / 导入方式 | 余额 | 签到 / 任务 | 协议与模型亮点 |
|---:|---|---|---|---|---|---|
| 1 | `buddy` | CodeBuddy / WorkBuddy（国内版） | 设备码 / 粘贴凭据 | 支持 | 支持（动态剪枝） | 默认渠道，完整成长任务/旅行/盲盒，支持 3D/语音/检索 |
| 2 | `workbuddy` | WorkBuddy（国际版） | 设备码 / 粘贴凭据 | 支持 | 支持（网页活跃） | `5.11.7` 桌面身份、`-sg` 实时自适应、生图/视频/3D |
| 3 | `doubaowork` | **字节豆包工作（DoubaoWork）** | 扫码登录 / Cookie 导入 | 支持 | 只读查询（防作废） | `0.01x` DeepSeek V4.1 Flash / 豆包 2.1 Lite、HTTP 200 额度墙拦截 |
| 4 | `croli` | **鳄鱼头 Croli AI** | Clerk OAuth PKCE / `auth.json` / `csk_` | 支持 | 支持（+300/天） | 零桌面端、纯 Web Crypto P-256 DER 设备自注册与签名、签到+首聊 |
| 5 | `raccoon` | 商汤小浣熊（Raccoon） | 微信扫码 / 凭据导入 | 支持 | 支持（+300/天） | `v1.1.0` 桌面头、自动 `iam/confirm`、20% 寿命续期、`max_tokens` 夹紧 |
| 6 | `zcode` | 智谱 ZCode（`z.ai`） | 凭据导入 / OAuth | 支持 | — | `4.1.2` + 4.0 同代身份块防 3012、CDN `GLM-5.4`（512K/128K） |
| 7 | `qoder` | 阿里 Qoder（国际版） | PKCE 设备码 | 支持 | 可选 | COSY `1.1.79`、合并 `app` 场景解锁 `QoDuck`/`HungerG`、身份句清洗 |
| 8 | `qodercn` | 阿里 Qoder（中国版） | PKCE 设备码 | 支持 | 支持 | 真实国内目录键（`qfmodel`/`qmodel_38max`/`dfmodel`/`gmodel`） |
| 9 | `codearts` | 华为云 CodeArts | 凭据导入 / STS+DPoP | 支持 | 支持（含活动 34） | 官方 UA 防 WAF、DPoP `iat-60s`、9.5 MiB 图片/上下文护栏、5xx 重试 |
| 10 | `trae` | 字节 TRAE SOLO（国内版） | 凭据导入 | 支持 | 支持 | 补 `session_id` 修 `2001`、工具 Schema 根级 `object` 修 `4027` |
| 11 | `minimax` | MiniMax Code（国内版） | 用户码 / 导入 | 支持 | 支持 | `page_size=100` 修复余额分页截断少算 |
| 12 | `lobsterai` | 有道龙虾（LobsterAI） | 凭据导入 | 支持 | 支持 | 动态版本、Agentic 能力头、三步签到 |
| 13 | `loomy` | 讯飞办公助手（Loomy） | 短信 / 微信扫码 | 支持 | 支持 | `deepseek-v4.1-flash-1017` wire ID 对齐与下线模型清理 |
| 14 | `cline` | Cline（WorkOS） | 用户码 / `workos:` | 支持 | — | 免费模型含 `cline-free/minimax-m3.1-flash`（128K 输出） |
| 15 | `opencode` | OpenCode Zen | 匿名 / API Key | — | — | 迁移 `/inference` + `opencode/latest/2.1.1/cli` UA、清理废弃模型 |
| 16 | `gemini` | Google Gemini / Code Assist | API Key（`AIza...`）/ OAuth | — | — | 官方 OpenAI 兼容 + Cloud Code Assist 双线 |
| 17 | `modelscope` | 魔搭社区（国内 / 国际） | Token（`ms-...`） | 支持 | — | 过滤 8 条僵尸模型、补 `include_usage`、支持 `.cn` 与 `.ai` 站 |
| 18 | `meoo` | 阿里秒悟（Meoo） | AK（`meoo_...`）/ Cookie | 支持 | Cookie / 只读 | 清理不兼容模型，仅保留兼容网关真实支持模型 |

---

## 快速开始

### 方式 A：本地版（无需服务器）

1. 安装 **Node.js 22.13+**（使用原生内置 `node:sqlite`，免编译零外部依赖）。
2. 前往 [GitHub Releases](https://github.com/NandaNg314/free-llm-router/releases) 下载 `free-llm-router-local-vX.Y.Z.zip` 并解压。
3. 启动：
   - **Windows**：双击 `start-windows.bat`
   - **macOS / Linux**：`chmod +x start-mac-linux.sh && ./start-mac-linux.sh`
4. 启动后自动弹出浏览器面板并打印登录口令。后续升级可直接把新 `.zip` 拖到 `update-windows.bat` 上（或执行 `./update-mac-linux.sh`），`.env` 与 `data/router.db` 逐字节无损保留。

### 方式 B：VPS / NAS / Docker

```bash
git clone https://github.com/NandaNg314/free-llm-router.git
cd free-llm-router
npm install
npm run build:web
npm run build:node

# 准备环境变量（API_KEY 与可选 CREDENTIAL_KEY）
cp .env.example .env

# 启动容器（建议容器仅监听回环端口，由 Caddy/Nginx 提供 HTTPS）
docker compose up -d
```

### 方式 C：裸跑 Node.js / Cloudflare Workers

```bash
# 单文件 Node 服务（零运行时外部 npm 依赖）
PORT=11451 API_KEY=sk-your-admin-key AUTO_TASK_CRON=true node dist/server.mjs

# Cloudflare Workers（Durable Object SQLite）
npm run build:check
npm run deploy
```

---

## 客户端接入

适用于 Claude Code、OpenCode、Codex CLI、Cursor、Cline、Cherry Studio、AstrBot 等所有主流客户端：

- **OpenAI Base URL**：`http://127.0.0.1:11451/v1`（或 `https://你的域名/v1`）
- **Anthropic Base URL**：`http://127.0.0.1:11451`（自动走 `/v1/messages`）
- **鉴权头**：`Authorization: Bearer <主密钥或子密钥>` 或 `x-api-key: <密钥>`
- **模型命名规范**：
  - 裸模型名 → 默认走国内 `buddy`（如 `deepseek-v4.1-flash`）
  - 指定渠道 → `<供应商>/<模型名>`（如 `workbuddy/kimi-k3`、`doubaowork/seed-lite-7b`、`croli/gpt-6.1-sol`、`zcode/GLM-5.4`）
  - 跨渠道聚合 → `aggregate/deepseek-v4-1-flash`、`aggregate/auto`
  - 统一模型别名 → 在面板「配置 → 统一模型映射」中自定义

---

## 媒体、混元 3D、语音与 MCP

- **生图 / 改图**：`POST /v1/images/generations`、`POST /v1/images/edits`（支持 JSON 与 OpenAI SDK multipart；国际版 `hy-image-3.5`、国内版 `hunyuan-image-alpha` / 改图自动 `hunyuan-image-alpha-edit`；支持 `response_format=b64_json`）
- **视频生成**：`POST /v1/videos/generations`、`GET /v1/videos/tasks`
- **混元 3D**：`POST /v1/3d/generations`、`GET /v1/3d/tasks`、`GET /v1/3d/:jobId`（支持 `GLB` / `OBJ` / `FBX` / `STL` / `USDZ`）
- **语音合成 / 识别**：`POST /v1/audio/speech`（TTS）、`POST /v1/audio/transcriptions`（ASR）
- **联网检索与抓取**：`POST /v1/search`、`POST /v1/fetch`、伪模型 `wb-search` / `wb-fetch` / `wb-search-fetch`，及 Anthropic / Responses 托管网页工具自动预检索注入
- **MCP 服务**：`/mcp` 原生暴露 8 项工具供 Agent 自动发现调用

---

## SQLite 索引日志与积分账本

- **统一存储表结构（`src/store/db.ts`）**：`accounts`、`credentials`（AES-GCM 加密落盘）、`sessions`、`task_progress`、`login_sessions`、`request_logs`（万条索引日志表）与 `credit_snapshots`（30 天积分快照账本）。
- **日志多维筛选与分页接口**：
  ```http
  GET /admin/logs?realm=cn&limit=100&offset=0&model=glm-5.4&status=error&q=6004
  ```
- **真实扣分与模型烧分换算接口**：
  ```http
  GET /admin/credits/analytics?realm=cn&days=1
  ```
  直接返回各号区间 `{ startCredits, endCredits, burned, gained, netDelta }` 与各模型 `creditsPer100MTokens`（每 100M Token 实测耗分）。

---

## 可选国内分流出口代理

如果在海外 VPS 同时托管国内版（`workbuddy.cn`）与国际版（`workbuddy.ai`）账号，可通过环境变量仅将国内上游域名分流至国内 HTTP CONNECT 代理（例如经 SSH 隧道映射的国内机本地端口），国际版保持海外直连零绕路：

```bash
CN_UPSTREAM_PROXY=http://127.0.0.1:18118
```

仅对 `*.workbuddy.cn`、`*.codebuddy.cn`、`copilot.tencent.com`、`acc.tencent.com` 生效；国际服与本机回环流量始终直连。

---

## API 一览

| 分类 | 核心端点 |
|---|---|
| **数据面** | `GET /v1/models`、`GET /v1/balance-summary`、`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages`、`POST /v1/messages/count_tokens` |
| **媒体与工具** | `/v1/images/*`、`/v1/videos/*`、`/v1/3d/*`、`/v1/audio/*`、`/v1/search`、`/v1/fetch`、`/mcp` |
| **管理与观测** | `/admin/accounts`、`/admin/accounts/balance`、`/admin/packages`、`/admin/logs`、`/admin/credits/analytics`、`/admin/usage`、`/admin/apikeys`、`/admin/config/routing`、`/admin/config/unified-models`、`/admin/permanent-locks`、`/admin/checkin/all`、`/admin/campaign` |
| **健康探测** | `GET /health`、`GET /healthz`、`GET /version` |

---

## 上游参考项目与维护索引

本项目各渠道的协议适配、风控对策与模型目录持续追踪以下开源项目，汇总于此便于后续版本巡检与维护：

| 对应渠道 / 模块 | GitHub 上游参考仓库 | 同步基线与参考要点 |
|---|---|---|
| **WorkBuddy / Buddy / 网关 / 小浣熊** | [`niyouqianma/workbuddy2api-hub`](https://github.com/niyouqianma/workbuddy2api-hub) | 已同步至 `v2.5.2`（2026-12-10）：`5.11.7` 国际版头、`11-128` 三阶抢救、`6004` 降级链、`invalid_grant` 诊断、去 `choices:[]`、HTTP 500 延迟刷新、去 `hy3`、`-sg` 自适应、小浣熊 `v1.1.0` |
| **多供应商核心母本** | [`iJetLi/dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub) | 已同步至 2026-12-09：Raccoon `iam/confirm` 与 `setting_info` 签到、ZCode `4.1.2` + CDN `GLM-5.4`、Qoder `1.1.79` + `app` 场景、CodeArts UA/DPoP/TM 错误码、TRAE `session_id`/tools 归一、MiniMax `page_size=100`、ModelScope `.ai` 与僵尸模型过滤、OpenCode `/inference`、Cline 与 Loomy 更新 |
| **字节豆包工作（DoubaoWork）** | [`niyouqianma/doubaowork2api`](https://github.com/niyouqianma/doubaowork2api)<br>[`miaocell/magpie-doubao-work-auth`](https://github.com/miaocell/magpie-doubao-work-auth)<br>[`yyydsz/doubao2api`](https://github.com/yyydsz/doubao2api) | 已同步至 2026-12-17：Cookie 导入默认 web 档（`aid=497858`）、扫码 `2156` 频控可重试、`launch` 补齐 `web_id`/`ttwid`、`brief_list` + `/chat/` SSR `modeSelectData` 目录、工具调用桥接、SSE `10040/10000` 分离、HTTP 200 额度墙拦截、三接口额度聚合、只读签到（`requiresManual`） |
| **鳄鱼头 Croli AI** | [`DaBinBinah/croli-bridge`](https://github.com/DaBinBinah/croli-bridge)<br>[`quinn929/magpie-croli-free`](https://github.com/quinn929/magpie-croli-free)<br>[`MYCF711/magpie-croli`](https://github.com/MYCF711/magpie-croli)<br>[`qaz139688/magpie-croli`](https://github.com/qaz139688/magpie-croli) | 已同步至 `croli-bridge v0.1.7` / `magpie-croli-free v0.6.3`（2026-12-10）：Clerk OAuth PKCE、零客户端纯 Web Crypto P-256 DER 设备自注册与请求签名、`Croli/0.0.22` UA、每日签到+首聊（+300/天） |
| **阿里 Qoder / QoderCN** | [`shuishuipingan/qoder2api-hub`](https://github.com/shuishuipingan/qoder2api-hub)<br>[`EchoPing07/Qoder-2API-Go`](https://github.com/EchoPing07/Qoder-2API-Go)<br>[`Zhengyuuuui/qoder2api`](https://github.com/Zhengyuuuui/qoder2api) | 已同步至 2026-12-17：`112`/`pricingUrl` 归额度族（不再误触发续期）、排队预算 300s 且不封顶单次等待、`Cosy-Version: 0.4.8`、国际版最小机器头重试 + 国内版 `/daily-check-in` 兜底 |
| **智谱 ZCode** | [`dengyie/zcode2api`](https://github.com/dengyie/zcode2api)<br>[`D3-vin/Zcode2Api`](https://github.com/D3-vin/Zcode2Api) | `v2.7.96` / `v1.1.3`（2026-12-06）：`4.1.2` 三段版本、CDN `GLM-5.4`、`3012` 分类 |
| **华为云 CodeArts** | [`HITZY2002/codearts2api`](https://github.com/HITZY2002/codearts2api)<br>[`hulibuld/dsh-get-it-for-free`](https://github.com/hulibuld/dsh-get-it-for-free) | `2026-12-09`：活动 ID `34`、`deepseek-v4.1-flash-1017`、`maas_type: benefit` 回退 |
| **字节 TRAE** | [`NextAgentX/qoder-trae-workbuddy-switch`](https://github.com/NextAgentX/qoder-trae-workbuddy-switch)<br>[`shuishuipingan/trae2api-hub`](https://github.com/shuishuipingan/trae2api-hub) | `2026-12-10` / `v1.9.0`：SOLO 通道扩展与下线模型过滤 |
| **阿里秒悟 Meoo** | [`rsfree/meoo2api`](https://github.com/rsfree/meoo2api)<br>[`LazyBonesLZY/meoo2api`](https://github.com/LazyBonesLZY/meoo2api) | `v0.0.27`（2026-11-23）：兼容网关模型白名单与 Cookie/AK 签到边界 |
| **Loomy / OpenCode / Gemini** | [`xingluoyuankong/loomy2api`](https://github.com/xingluoyuankong/loomy2api)<br>[`Nystic-Shadow/Opencode2api`](https://github.com/Nystic-Shadow/Opencode2api)<br>[`router-for-me/CLIProxyAPI`](https://github.com/router-for-me/CLIProxyAPI) | `2026-12-10`：Loomy `1017` wire ID、OpenCode `/inference`、Gemini 流式 usage 兼容 |

第三方协议声明详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## 使用边界

- 仅接入本人拥有且合法授权的账号。
- 严禁把同一套带一次性 OAuth `refreshToken` 的账号同时跑在多个开启自动续期的实例上（会互相吊销会话）。
- 严禁向公开仓库提交 `.env`、`data/router.db`、API 密钥或真实服务器隐私信息。
- 本项目基于 **MIT License** 开源。
