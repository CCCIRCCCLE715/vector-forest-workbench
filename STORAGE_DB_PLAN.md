# 向量森林工作台 · 分层存储与数据库改造计划

> **分支**：`huangshaoshuai123/workbench-storage-db`（基于七模块合并基线 `huangshaoshuai123/workbench-integration-test`）
> **状态**：本地和模拟对象存储已测试，真实桶联调与上线待完成。
> **预计月均新增云成本**：约 `30 ～ 60 元 / 月`（含审片、全年选题参考视频库、定稿封面与立项样片）

---

## 一、改造背景与要解决的三个核心痛点

1. **突破服务器小硬盘与 5 兆带宽瓶颈**
   - 线上主机（`118.196.95.140`，华东 2·上海，2 核 4G）仅有 **40G 系统盘**（剩余可用约 20G）且公网固定带宽仅 **5 兆（约 0.6 兆/秒）**。
   - 多人同时在线看审片视频、拖进度条或播放参考视频会直接占满主机小水管，导致看片转圈、工作台网页卡顿。
2. **按“存活周期 + 读写速度”把不同类型数据拆开存**
   - **短命高频大视频**（审片过审 **3 天**即删、立项移除的废样片 **7 天**即删、封面落选草稿 **2～30 天**即删）：活着的那几天要求极速上传、内网免流量压流畅版、全员秒开，到期清理媒体文件和相应审片批注。
   - **永久保留的高频文字数据**（审核结论、项目排期、商单、选题文字介绍、看板指标）：体积极小但多人并发读写频繁，媒体删掉后文字记录也必须永久可查。
   - **中长期沉淀的参考视频与定稿封面**：近半年高频点播与调取，超过半年未立项的老参考视频可自动转低频冷存省钱。
3. **打通 AI 助手「先一秒扫全库文字、再满速拉候选视频看画面」两步通道**
   - AI 助手（`huangbai-script` / `huangbai-topic-library`）找选题灵感时，第一步需要先**毫秒级读完全库几千条标题、原帖文案、热度、推荐理由和选题描述**完成文字初筛；
   - 第二步对挑出的 10～15 条候选，需要**高速拉取原片核对开头画面、听口播或上传回飞书选题文档**。把参考短视频在收录时直接转存一份到自家上海标准存储桶并在数据库记录固定内链，彻底解决原帖直链几小时过期、作者删帖以及去抖音/小红书高频抓片触发验证码风控的问题。

---

## 二、「3 + 1」分层存储总架构与对号入座表

| 对象类型 | 存活周期与单件体积 | 读写与速度要求 | 目标存储位置与策略 |
| :--- | :--- | :--- | :--- |
| **1. 审片视频本体（原片 + 流畅版）** | **过审满 3 天即删**（100 兆～1G+） | 剪辑高速直传、服务器内网拉取压片、全员异地拖动进度条秒开 | **火山云上海标准存储桶** `review-videos/`（直传 + 内网免流量转码 + 临时签名直链播放；过审满 3 天清理视频及批注） |
| **2. 审片文字批注与审核记录** | **批注随视频删除，保留版号与审核结论** | 多人同时打点勾选防覆盖 | **云服务器本地 SQLite 数据库**（每日自动备份快照到存储桶 `backups/db/`） |
| **3. 选题库与参考视频库的「文字索引」** | **永久保留**（几千条仅几十兆） | 网页筛选秒出；AI 助手按页扫描全库介绍做初筛 | **云服务器本地 SQLite 数据库**（建索引表，支持分页查询和匹配总数） |
| **4. 选题库与参考视频库的「视频 & 封面」** | **半年标准热存 → 自动沉降**（单条 15～40 兆） | 开会点封面秒播；AI 助手筛出候选后按内链每秒几十兆满速拉片看画面 | **火山云上海标准存储桶** `topic-media/`（入库异步抓取落盘并写回数据库键名；满 180 天未立项由桶规则自动转低频存储） |
| **5. 立项临时参考样片 & 封面落选草稿** | **2～30 天自动删**（几兆～500 兆） | 制作周期内对比预览，移除或定稿后无需保留 | **火山云上海标准存储桶** `studio-temp/`（移除满 7 天删）、`covers/drafts/`（定稿后落选版 2 天删，未定稿草稿 30 天删） |
| **6. 正式定稿封面（三画幅）与人脸底图** | **永久保留**（一年仅 1～2G） | 打开项目页、手机端与微调改图时瞬间加载 | **火山云上海标准存储桶** `covers/final/` |
| **7. 排期、商单、数据看板、通知与 Skill 包** | **永久保留**（Skill 留近 3 版，共 <100 兆） | 高频并发修改防撞期、服务端实时计算目录哈希做三端同步 | **云服务器本地 SQLite 数据库 + 本地 `skills/` 目录**（随每日快照备份入桶） |
| **8. 终版成片母带、相机实拍原卡与剪映工程** | **按年长期归档**（单工程几十 G，全年数 T） | 成片随脚本查阅；实拍原素材与剪映工程仅线下电脑高速读写 | **终版成片归飞书知识库**；飞书瘦身历史冷包归已有低频桶；**实拍原卡与剪映工程留给线下本地 NAS / 硬盘，不上云** |

---

## 三、模块与代码改造清单

### 1. 服务器本地数据库层（新增 `db.mjs`，升级 `storage.mjs`）
- **零外部编译依赖**：直接采用项目容器（`FROM node:24-slim`）与本机 Node 24/25 原生内置的 `node:sqlite`（`DatabaseSync`），开启 `WAL` 并发读写模式与 `NORMAL` 同步级别，杜绝 `better-sqlite3` 跨平台编译故障。
- **表结构设计**：
  - `kv_documents (key TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL, etag TEXT NOT NULL, updated_at TEXT NOT NULL)`：100% 兼容现有 `readJson(path, empty, forWrite)` / `writeJson(path, data, etag)` 乐观锁契约，所有现有模块零破坏平滑切换。
  - `topics_index` 结构化索引表（同步维护 `id, library_kind, platform, source_post_id, title, source_author, source_description, topic_description, reasons_text, tags_json, likes, published_at, collected_on, media_key, thumb_key, media_status, linked_project_ids, updated_at`）：供前端多维筛选与 AI 助手极速扫库。
  - `media_objects` 媒体台账表（记录存储桶 `object_key, category, owner_id, size_bytes, status, expire_after_at, created_at`）：支撑工作台右上角实时统计「各类型云存储占用」与精准到期清理。
- **无感自动迁移与每日备份**：
  - 首次启动检测到 `WORKBENCH_DATA` 下已有 `*.json` 且数据库为空时，在单事务内完成全量导入并校验条数一致，原 JSON 文件改名为 `*.json.migrated-bak` 留底。
  - 内置每日定时快照：将 SQLite 在线一致性备份压缩后上传至存储桶 `backups/db/workbench-YYYY-MM-DD.sqlite.gz`，自动保留最近 14 份。

### 2. 火山云上海对象存储适配层（新增 `volc-tos.mjs`，替换旧 `oss.mjs` 阿里云硬编码）
- **双端点架构（公网直连 + 同城内网免流量）**：
  - 公网端点（`VOLC_TOS_PUBLIC_ENDPOINT=tos-s3-cn-shanghai.volces.com`）：生成带有效期的 S3 V4 预签名上传 URL（含大视频分片直传签名）与预签名播放/下载 URL（自动透传 `Range` 实现拖动进度条秒定位，完全绕开主机 5 兆带宽）。
  - 内网端点（`VOLC_TOS_INTERNAL_ENDPOINT=tos-s3-cn-shanghai.ivolces.com` 同区私网路由或内网域名）：供上海云服务器后台免流量拉取原片跑 `ffmpeg` 转码、上传流畅版与转存选题参考视频。
- **本地无密钥自动回退**：未配置 `VOLC_TOS_BUCKET` 时（如本地开发和跑自动化测试），所有统一存储接口自动回退至本地 `data/` 目录读写，保证离线环境与全套单测 100% 原样运行。

### 3. 审片中台接入（改造 `review.mjs`、`src/review-upload.js`、`src/ReviewWorkspace.jsx`）
- **上传与断点续传**：开启火山云存储桶后，前端分片直接预签名直传 `review-videos/raw/<stageId>/<videoId>.<ext>`（保留本地盘模式作为无桶环境回退）。
- **同城内网免流量压流畅版**：上传合并完成后，服务端通过内网流拉取原片至临时目录压制 720p/1080p 高兼容流畅预览版，传回 `review-videos/smooth/<stageId>/<videoId>.mp4` 后**立即删除本地临时文件**，不占 40G 系统盘。
- **秒播与到期清理**：播放器默认获取流畅版临时签名直链（点「看原片」切原片签名直链）；**仅在阶段审核通过满 3 天后**删除存储桶中的 `raw` 与 `smooth` 视频对象，同时删除数据库中的文字批注，保留版号与审核结论。
- **存储状态条升级**：审片右上角实时展示「火山云存储桶审片占用 + 服务器本地盘剩余」。

### 4. 选题参考视频转存与 AI 助手极速通道（改造 `topics.mjs`、`topic-parser.mjs`、`server.mjs`、`src/TopicPlayer.jsx`）
- **入库异步转存原片与封面**：
  - 新增参考视频或手动提交为选题时，后台任务队列调用容器已内置的 `yt-dlp` + `ffmpeg` 下载并封装为标准 H.264/AAC MP4（单条限制上限 150MB，常规短视频 15～40MB）及封面图，存入 `topic-media/videos/<topicId>.mp4` 与 `topic-media/thumbs/<topicId>.jpg`。
  - 更新数据库 `media_status`（`pending` → `ready` / `link_only`）：转存成功后，工作台内点封面**一律走上海存储桶签名直链站内秒播**；遇到极个别需登录态无法自动抓取的帖子，支持在详情页顺手拖入本地视频补档，未补档前自动降级为原平台嵌入/原链接打开。
  - 删除或彻底排除选题卡片时，同步清理对应桶内媒体；正式立项关联的选题视频打标保护，不随半年规则转冷或清理。
- **AI 助手两阶段专属接口**：
  - `GET /api/topics/agent-index`：毫秒级返回全库有效记录的轻量文字索引（`id, libraryKind, title, platform, author, likes, publishedAt, collectedOn, sourceDescription, topicDescription, reasons, tags, linkedProjectIds, hasCachedVideo`），支持按分库、月份、成员、关键词过滤，AI 助手按 nextOffset 翻页，直到 hasMore 为 false。
  - `GET /api/topics/:id/media-url`：为已缓存原片的候选条目签发高速下载直链（含原帖链接与元数据），供本机 `huangbai-topic-library` / `huangbai-script` 技能高速拉片抽帧看画面、听口播或直接上传飞书选题文档。

### 5. 协作附件与封面图统一入桶（改造 `studio-files.mjs`、`cover.mjs`）
- `studio-files.mjs`：立项上传的选题/样片文件改存 `studio-temp/<fileId>`，保留「从项目移除或删项目满 **7 天**自动清理、在用项目永久保留」逻辑。
- `cover.mjs`：生成草稿存入 `covers/drafts/<imageId>`（定稿后落选版 **2 天**删、未定稿项目草稿 **30 天**删）；点「设为定稿」时将竖版及 `16:9`、`4:3` 横版转入 `covers/final/<projectId>/` **永久保留**。

---

## 四、分步执行顺序（开工后按此推进）

1. **第 1 步：落地 `db.mjs` 与 JSON 无损自动迁移**
   - 完成 SQLite 表结构、`storage.mjs` 适配与 `topics_index` / `media_objects` 同步索引，跑通并发读写与旧 JSON 数据零丢失迁移测试。
2. **第 2 步：落地 `volc-tos.mjs` 火山云对象存储驱动（含本地回退驱动）**
   - 实现 S3 V4 预签名直传、分片续传、`Range` 签名直链、内网流读写与批量删除，编写模拟端点与本地回退单元测试。
3. **第 3 步：切换审片视频、立项附件与封面分层入桶**
   - 接通审片直传 + 内网转码删临时文件 + 过审满 3 天清理视频及批注；接通立项样片 7 天清理与封面草稿/定稿分目录管理。
4. **第 4 步：打通选题参考视频异步落盘与 AI 助手两阶段高速接口**
   - 接通 `topic-parser.mjs` 异步视频转存、站内播放器优先直链秒播，以及 `/api/topics/agent-index` 和 `/api/topics/:id/media-url` 接口。
5. **第 5 步：更新部署配置与全量回归验收**
   - 更新 `deploy/aliyun/.env.example` 与部署说明，跑通新增存储/数据库专项测试及原有 177 项全模块集成测试，构建前端生产包实测验证。

---

## 五、上线前火山云控制台 准备清单

1. 核对现有账户及服务区域。容量包按实际使用量另行评估，联调前无需预购。
2. **新建工作台专用存储桶**（勿与 `huangbai-feishu-archive` 低频桶混用）：
   - 地域：**华东 2（上海）**（部署前从服务器实测内网可达性）
   - 读写权限：**私有**
   - 分层命名空间：**关闭**
   - 默认存储类型：**标准存储（单可用区）**
3. **在桶内加 2 条免费生命周期规则 + 1 条跨域规则**：
   - 规则 1（清碎片）：全桶未合并完成的分片上传碎片，满 **2 天**自动清理；
   - 规则 2（老参考转冷）：前缀 `topic-media/videos/` 下满 **180 天**的对象自动沉降为「低频存储」；
   - 跨域设置：允许来源 `http://118.196.95.140:4173`，按实际启用情况增加 `https://work.huangbai.online` 和 `http://127.0.0.1:4173`，方法 `GET, PUT, POST, HEAD`，暴露响应头 `ETag, Content-Length, Content-Range, Accept-Ranges`。
4. **填入服务器 `.env` 的 6 个配置项**：
   ```ini
   VOLC_TOS_REGION=cn-shanghai
   VOLC_TOS_BUCKET=<新建的上海标准桶名称>
   VOLC_TOS_PUBLIC_ENDPOINT=tos-s3-cn-shanghai.volces.com
   VOLC_TOS_INTERNAL_ENDPOINT=tos-s3-cn-shanghai.ivolces.com
   VOLC_TOS_ACCESS_KEY_ID=<子账号AK>
   VOLC_TOS_SECRET_ACCESS_KEY=<子账号SK>
   ```

## 六、上线与恢复核对

- 先保留完整数据目录副本，停写后在副本上演练迁移。数据库快照不含原片。旧素材目录和迁移留底文件须一并保留。迁移跳过技能上传暂存区。
- 区分外网和内网地址。仅在服务器实测可达时使用内网地址。允许实际客户端来源、上传需要的请求头和 Range，确认分片响应可读取 ETag。用测试桶验证上传、续传、拖动播放、转码、删除失败重试及备份还原。
- 每日备份检查非空数据库。备份出错或空库时 30 分钟后重试。备份保留 14 份，可能包含到期前的批注。恢复时停服，解压到全新目录，执行 SQLite 完整性检查并核对项目、选题和批注，勿混用旧库的 WAL 文件。
- 技能包按内容保留最近三版。按时间从新到旧列出 backups/skills/<编号>/，校验文件名中的 SHA-256。恢复对应快照的包到 skill-packages/<编号>.zip，其他历史包按原名放到 skill-packages/versions/<编号>/。先在隔离副本核对下载内容再切换。
- 助手索引默认每页 5000 条，最多 20000 条。total 是所有匹配项的数量，下一次请求用 offset=nextOffset 并保持原筛选，直到 hasMore=false。
