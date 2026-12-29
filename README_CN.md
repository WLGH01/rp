<h1 align="center">RP-Hub</h1>

<p align="center">
  <strong>自托管的 AI 角色扮演与创作平台</strong><br>
  导入角色卡，试试不同的故事开局，在手机和电脑之间接着聊。
</p>

<p align="center">
  <a href="./README.md">English</a> &nbsp; / &nbsp; <strong>简体中文</strong>
  <br>
  <a href="#快速部署">快速部署</a> &nbsp; · &nbsp; <a href="#角色与对话">角色与对话</a> &nbsp; · &nbsp; <a href="#参考文档">参考文档</a>
</p>

| 功能 | 可以做什么 |
| :--- | :--- |
| **角色与剧情** | 导入酒馆 PNG / JSON 角色卡，用世界书补充设定，通过 MVU 追踪每条分支的角色状态。 |
| **图像与语音** | 用 NovelAI 网关或官方 API、Forge / A1111、ComfyUI 生图，用 MiniMax、NovelAI、GPT-SoVITS-V2 或小米 MiMo 朗读回复。 |
| **模型与用量** | 通过服务端代理调用模型，或用容器和桌面桥接两种方式接入 [Google Antigravity ACP](./docs/ANTIGRAVITY-ACP_CN.md)。按聊天、模型和时间查看消耗。 |
| **多人共用** | 账号各自保存对话、媒体和 ACP 登录信息。管理员可以发放邀请码、重置密码和管理登录设备。 |

Node.js 服务端用 SQLite（WAL）保存数据，通过 SSE 同步设备。前端资源随应用分发，无需访问公共 CDN。使用远程模型时，服务端仍需连接对应服务。

## 快速部署

在安装了 Docker Compose 的主机上，首次部署运行以下命令。

```bash
git clone https://github.com/WLGH01/rp.git
cd rp
cp .env.example .env
docker compose up -d
```

1. **创建管理员**　打开 [localhost:18080](http://localhost:18080)。从其他设备访问时，将 `localhost` 换成主机 IP。首个注册账号成为超级管理员，默认随后关闭公开注册。
2. **开始聊天**　在设置中配置模型服务，导入角色卡，选择开场白并发送第一条消息。
3. **邀请其他人**　进入 **设置 → 高级设置 → 超级管理员后台**，创建账号或生成 72 小时内有效的一次性邀请码。

> [!IMPORTANT]
> **升级前请备份**整个 `./data` 目录和 `.env`。如果一直使用自动生成的密钥，请保留 `/data/.secret.key` 并让 `APP_SECRET_KEY` 留空。更换密钥会导致已保存的凭据无法解密。更新后刷新已打开的页面。

<details>
<summary><strong>其他部署方式 · Docker Run、Unraid 和本地开发</strong></summary>

```bash
docker run -d \
  --name rp-hub \
  -p 18080:80 \
  -v /path/to/rp-hub/data:/data \
  -e TZ=Asia/Shanghai \
  -e ALLOW_REGISTRATION=false \
  -e TRUST_PROXY=true \
  --restart unless-stopped \
  ghcr.io/wlgh01/rp:latest
```

Unraid 用户可直接使用 [docker/unraid/my-RP-Hub.xml](./docker/unraid/my-RP-Hub.xml) 模板；容器仅暴露 `80` 单端口，站点、API、SSE 与 ACP 全部同源访问。

#### 本地开发 · Node.js 22+

```bash
# 终端 1：启动多租户服务端
PORT=8791 HOST=127.0.0.1 DATA_DIR=./data node server/index.js

# 终端 2：启动静态前端并反代 /api
SYNC_PORT=8791 node tools/serve.mjs 8788
```

浏览器访问 `http://127.0.0.1:8788/`。

#### 前端构建与离线缓存

仓库已包含生成好的 CSS 和离线清单，可以直接启动。修改页面、样式、脚本或预缓存资源后，运行 `node tools/build-frontend.mjs`，将更新的 `assets/css/*utilities.css` 和 `sw.js` 随源码一起发布。构建使用仓库内的 Tailwind，无需安装依赖。新增工具类请写出完整类名，方便构建时扫描。

运行 `node tools/build-frontend.mjs --check` 可检查产物是否最新。`node tools/test-frontend-browser.mjs` 使用临时浏览器配置验证离线重载和面板按需加载，可用 `CHROME_PATH` 指定 Chromium。首次安装 PWA 会在后台缓存面板文件，后续版本复用内容未变的文件。

运行 `node tools/test-release.mjs` 可在本地执行 Docker 发布前的构建检查和离线回归测试。GitHub Actions 在 Node.js 22.20 和 24 上全部通过后才会构建和推送镜像。手动选择仅清理旧镜像时跳过测试和构建。

</details>

## Google AI Studio

在 [Google AI Studio](https://aistudio.google.com/apikey) 创建 Gemini API Key。在设置中选择 **Google AI Studio (Gemini)**，填入密钥并保存。获取模型列表后选择支持文本对话的 Gemini 模型。内置地址已配置好，无需追加 `/v1`，也无需登录 Antigravity ACP。

## 角色与对话

**切换开局**　点击聊天顶部的角色名，在「切换开局」中选择开场白。首次发送前也可以用消息下方的左右箭头切换。手动修改的楼层变量随开场白分别保存。已有后续消息时，确认后会从所选开场白创建新分支，原对话仍可通过分支列表返回。

**编辑变量**　导入酒馆 PNG 或 JSON 卡后，打开一段聊天，在 **工具 → 酒馆助手 → 变量管理 → 最新楼层 · MVU** 查看 `stat_data`。保存会覆盖最新楼层的变量，后续楼层从这里继续计算。原卡的初始值保持不变。

**查看用量**　先在上方选择「全部」「对话」「记忆系统」或「变量分析」。第二行左侧切换视图，右侧按聊天、模型和时间筛选。「用量概览」显示总用量、请求数和缓存命中率。「调用明细」可以展开查看单次请求参数。

**工具调用**　各项工具可单独开关，启用后按需调用。旧版的“强制”设置已停用。

<details>
<summary><strong>MVU 变量语法与状态栏排查</strong></summary>

| 位置 | 支持的写法 |
| --- | --- |
| 角色世界书 | 条目名含 `[InitVar]`，内容为 JSON 或 YAML 对象。即使条目关闭也会读取，初始化内容不会发给模型。 |
| 助手回复 | `<UpdateVariable>` 中的 `_.set`、`_.add`、`_.delete` 语句，或 `<JSONPatch>` 数组中的 `add`、`replace`、`remove`、`delta` 等操作。按当前分支的消息顺序计算。 |
| 世界书、预设和回复 | `<%= getvar('stat_data.人物.生命') %>`、`<%= variables.stat_data.人物.生命 %>`、`{{get_message_variable::stat_data.人物.生命}}`，以及简单的 `if / else` 条件。 |
| RP-Hub UI 模板 | 用 `{{stat_data.人物.生命}}` 读取对应楼层。模板自有的同名变量优先。 |
| HTML 状态栏 | `Mvu.getMvuData({type:'message', message_id:getCurrentMessageId()}).stat_data`。没有专用美化正则时，`<StatusPlaceHolderImpl/>` 会显示可展开的角色状态。 |

世界书可用 `{{format_message_variable::stat_data}}` 插入当前楼层的格式化 JSON。开局选择器可通过 `getChatMessages(0)` 和 `setChatMessage` 切换预设开局。状态栏可以监听 `Mvu.events.VARIABLE_UPDATE_ENDED`。角色脚本列表会标注内置 MVU 和已跳过的外部 Zod 校验。

**状态栏空白时**，先刷新最新楼层变量。若没有 `stat_data`，检查初始条目和回复里的更新块。若有数据，核对变量路径、角色正则和酒馆助手的 iframe 注入选项。这里只支持部分 [MVU 接口](https://github.com/N0VI028/JS-Slash-Runner/blob/main/%40types/iframe/exported.mvu.d.ts) 和 [EJS 模板语法](https://github.com/zonde306/ST-Prompt-Template)。依赖任意 JavaScript、完整 Lodash、外部模块或 Zod 校验的卡仍可能需要改写。仅运行来源可信的卡片脚本。

</details>

## 小说书库与用量

小说保存在当前浏览器中，按服务地址和账号分开，本地模式也有独立书库。书库不会自动同步到其他设备。同一浏览器配置下的本地数据没有加密，共用电脑时建议使用不同的浏览器配置文件。

旧版书库没有账号信息。确认旧书都属于你后，在原浏览器、原站点单独打开 [小说页面](./novel/index.html)，在「数据操作」中选择「导出旧版书库备份」。再从主界面进入目标账号的小说页，在「数据操作」中选择「导入旧版书库备份」。导入会追加书籍，重复导入会产生副本，原始书库保留。

服务端按账号保留最近 1,000 条用量。清空后请刷新其他已打开的页面再使用。升级时请同时更新前端和服务端。

## 生图风格管理

打开 **设置 → 生图设置 → 画面设置**，点击「生图风格」旁的 **批量管理**。编辑完成后点 **保存全部**，或点 **保存全部并使用此风格** 直接切换。

- **编辑预设**　展开风格卡片，修改名称、画师串和负面提示词。内置风格跨模型共享，可恢复默认。勾选多个风格可批量替换负面提示词，留空会清除所选风格的负面词。只有自定义预设可以删除。
- **调整顺序**　拖动卡片左侧的 ⠿，或展开卡片点「上移」「下移」。排序按模型分组保存，同步到风格下拉菜单。搜索时先清空搜索框再排序。
- **添加参考图**　点「添加参考图」多选图片，或从 Windows 文件资源管理器直接拖到对应卡片上。支持 JPG、PNG 和 WebP，每张最大 20 MB。选中缩略图后点「设为封面」。
- **查看大图**　设置页最多显示 4 张缩略图，封面排在第一张。点击图片才加载原图，手机上左右滑动切换，电脑上可用左右方向键。旧版只保存了缩略图，需要重新上传才能查看原图。

参考图仅供对照风格，生图时不会发送给模型。保存时，原图单独存入当前账号的媒体归档，离线模式下存入当前浏览器。移除参考图会解除预设关联，已归档的原图仍会保留。

## 历史图与待归档图片

在「高级设置 → 历史图缓存」里调整保留条数。服务端记录和浏览器热缓存共用这个上限，默认 20000 条。服务端按账号已保存的设置清理索引，调低上限并保存后会优先淘汰最久未使用的记录。

服务端模式下，生图前会向服务器申请版本号，避免设备时钟偏差导致旧图覆盖新图。请同时更新前端和服务端，升级后刷新已打开的页面。历史图查询失败时，点击「重新查询」只会查找已有图片。确认缺图后，可点击「生成这张图」。

服务端模式下，已下载的原图按账号暂存在当前浏览器的 IndexedDB 中。原图和索引都上传成功后，本地待归档副本会自动清理。网络异常时会分别等待 10 秒、30 秒、120 秒再试。超出配额时会暂停，腾出空间或调高配额后点「重试上传」，不会重新生图。清除浏览器数据前，请确认没有待归档图片。

## 参考文档

[服务端与 API](./server/README_CN.md) · [ACP 接入指南](./docs/ANTIGRAVITY-ACP_CN.md) · [旧版同步服务](./sync-server/README_CN.md) · [环境变量示例](./.env.example)

<details>
<summary><strong>数据目录与密钥</strong></summary>

| 容器内路径 | 说明 |
| --- | --- |
| `/data/rphub.db` | SQLite WAL 主数据库（账号、会话、加密配置、角色卡、聊天消息、分支、记忆、用量、审计日志） |
| `/data/users/<user_id>/avatars/` | 按用户隔离的角色卡头像文件（强制鉴权读取） |
| `/data/users/<user_id>/images/` | 按用户隔离的生图归档文件（SHA-256 去重，强制鉴权读取） |
| `/data/users/<user_id>/acp-home/` | 按用户隔离的官方 `agy` 配置与登录目录（严禁跨账号共享） |
| `/data/.secret.key` | 未配置 `APP_SECRET_KEY` 时首次启动自动生成的 32 字节主密钥（权限 `0600`） |

</details>

<details>
<summary><strong>环境变量</strong></summary>

完整示例见 [.env.example](./.env.example)：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 服务端监听端口与网卡 |
| `DATA_DIR` | `/data` | 统一持久化目录 |
| `APP_SECRET_KEY` | 首次自动生成 | JWT 签发与 API Key AES-256-GCM 静态加密主密钥 |
| `ALLOW_REGISTRATION` | `false` | 首账号初始化后是否开放公开自助注册 |
| `SESSION_TTL_DAYS` | `30` | 登录态有效期（天） |
| `DEFAULT_STORAGE_QUOTA_MB` | `0` | 新账号媒体配额（MB），0 表示无限制。管理员可在账号列表单独调整并查看已用和剩余空间。 |
| `CORS_ORIGINS` | 空（仅同源） | 逗号分隔的允许跨域前端源列表 |
| `TRUST_PROXY` | `true` | 信任上游反代头 `X-Forwarded-For` / `X-Forwarded-Proto` |
| `ACP_BINARY` | `/usr/local/bin/agy` | 官方 Google Antigravity CLI 路径 |

首次升级时，如果默认配额为 0，原配额恰好为 1024 MB 的账号会一次性改为无限制，其他额度保持不变。若要保留旧限制，请在升级前显式设置 `DEFAULT_STORAGE_QUOTA_MB=1024`。管理员可在升级后重新指定任意账号的配额。无限制仍受磁盘可用空间和单文件大小限制。

</details>

<details>
<summary><strong>自检与回归测试</strong></summary>

```bash
node tools/verify-offline.mjs          # 离线化自检：无远程 CDN 引用
node tools/test-server-multitenant.mjs # 多租户认证、IDOR 防越权、AES-256-GCM、SSE、代理与迁移
node tools/test-acp-provider.mjs       # 原生 Google Antigravity ACP Provider 与桌面桥接
node tools/test-image-pipeline.mjs     # 生图链路（词典、世界书、预设）
node tools/test-image-archive.mjs      # 生图任务释放、热缓存、待归档恢复与重试
node tools/test-chat-model-slots.mjs   # 聊天槽位、预设与 ACP 开关
node tools/test-chat-presets.mjs       # 预设集与酒馆预设导入
node tools/test-tavern-helper.mjs      # 酒馆助手接口
node tools/test-mvu.mjs                # 初始变量、楼层回放、EJS 和状态栏
node tools/test-usage-quota.mjs        # 用量统计与额度
node tools/test-reasoning-effort.mjs   # 推理强度透传
node tools/test-tts-voice.mjs          # TTS 语音标记与合成契约
```

</details>

## 协议与许可

CC BY-NC 4.0，见 [LICENSE](./LICENSE)。本项目基于上游 [STA1N156/RP-Hub](https://github.com/STA1N156/RP-Hub)。
