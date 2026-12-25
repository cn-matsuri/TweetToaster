# 夏色祭工坊 TweetToaster 烤推机

[中文](README.md) | [English](README.en.md)

<p align="center">
  <img src="Matsuri_translation/frontend/img/brand-logo.png" width="112" alt="夏色祭工坊">
</p>

## 简介
这个烤肉机，其实是个推特嵌字机。  
出现的初衷因该是，嵌字这件事儿，大家都爱不动了。  
来回p图一样的东西，有些伤不起啊。  

于是，为了解决重复性工作，工坊招了程序员，也终于搞出来了这个项目。  

此项目主要感谢以下贡献者  
[FzXiao](https://github.com/fzxiao233) [b站](https://space.bilibili.com/2387011)  
[飞雪](https://github.com/wudifeixue) [b站](http://space.bilibili.com/739848)  
[鱼鱼](https://github.com/yuyuyzl) [b站](https://space.bilibili.com/1534590)  

## 功能

- 界面支持 EN / 中文切换，并在当前浏览器记住语言选择；不会改写翻译内容、Logo 或模板素材
- 桌面是并排的工作区：左边选推文、写翻译，中间是图片，右边是落款、字号和下载，都不用滚动去找；图片会跟随正在翻译的推文，点图片里的推文也能回到对应的翻译框
- 手机首页直接输入链接，编辑与预览一键切换；预览按屏幕缩放（桌面可选显示整张或固定比例），不改变下载尺寸
- 误点“重新开始”或删错 Logo 都能撤销；桌面可用 ⌘S / Ctrl+S 直接下载
- 接受 `7216_2nd`、`@7216_2nd`、`x.com/7216_2nd` 等主页输入
- 接受带或不带 `https://` 的 `x.com/.../status/...`、`twitter.com/.../status/...` 单推链接；夹在一句话里的分享链接、`x.com/i/web/status/...` 以及 fxtwitter / vxtwitter / fixvx 等镜像域名同样识别
- 主页模式只列出该账号本人发布的近期公开推文，不把转推的其他作者混入列表；本人推文中的引用仍保留。默认预览前三条，可任意勾选
- 单推模式同时列出上下文、目标推文和其他用户回复，可逐条选择、逐条翻译
- 保留旧版翻译组 Logo 和 `{T}` HTML 模板，并内置、逐份验证 [toastTemplates](https://github.com/cn-matsuri/toastTemplates) 的 49 个可见模板
- 全部落款可搜索，以接近实际效果的大图挑选；只有加入常用的才进入日常下拉菜单
- 常用模板、最近选择、自定义 Logo、高级 HTML 草稿和命名模板均保存在浏览器本地，刷新后继续使用
- Logo 按素材原始 CSS 像素等比显示，仅在超过 568px 出图内容区时防溢出，不再统一压小
- 预览和下载共用 Chromium 渲染面；导出为 640 CSS px / 1280 实际像素的 2x PNG
- 下载图片中的推文时间沿用预览的浏览器时区，包括跨日与夏令时；不受服务器时区影响
- 兼容旧 Bot 的 `/api/auto` + `/api/get_task=<id>` 异步协议
- 默认使用免费公开的 FxTwitter/FxEmbed API，可切换到自建实例
- 网页下载使用查询时的短期快照，主页更新不会漏掉已选推文；上游用户名读取暂时失败时会校验账号后尝试 ID 接口
- 译文按推文自动保存在浏览器：刷新页面、手机浏览器回收标签页、快照过期或服务器重启后都会自动找回，不必再手动复制粘贴；地址栏会带上当前查询，刷新即回到同一批推文
- 导出完成后提供“分享 / 存相册”（系统分享面板）和“打开图片”，在微信等无法下载文件的内置浏览器里也能长按保存
- 超长图按完整高度正确截取；高度超过上限时明确提示减少推文，而不是输出错乱的图片

## 直接部署预构建镜像

镜像由 GitHub Actions 发布到 GHCR，不需要在服务器现场构建：

```bash
docker run -d \
  --name tweettoaster \
  --restart unless-stopped \
  --shm-size=512m \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --pids-limit=1024 \
  --memory=2g \
  -p 127.0.0.1:8082:8082 \
  -v tweet-cache:/app/Matsuri_translation/frontend/cache \
  ghcr.io/cn-matsuri/tweettoaster:latest
```

仓库内的 Compose 文件同样只拉镜像：

```bash
docker compose pull
docker compose up -d
curl http://127.0.0.1:8082/api/health
```

每个同仓库 PR 还会发布 `pr-<编号>` 测试标签；合并到 `master` 后发布 `latest`，版本 tag 会发布同名镜像标签。

镜像清单同时包含 `linux/amd64` 与 `linux/arm64`。它可以直接运行在 Linux Docker，以及 macOS/Windows 的 Docker Desktop；这是 Linux 容器，不是 Windows 原生容器。

在 Nginx、Caddy 或 Cloudflare Tunnel 中把域名反代到 `127.0.0.1:8082` 即可。默认只监听本机，避免绕过反向代理直接暴露端口。

### 公开部署须知

程序自带面向公网的保护：按访客限流、每个访客的并发任务上限、相同查询的缓存与合并、图片代理的白名单与缓存、请求体内存预算、出图高度上限，以及拒绝其他网站发起的跨站请求。要让它们按“每个访客”生效，需要注意三件事：

1. **反向代理必须传递访客地址。** Cloudflare 会自动带上 `CF-Connecting-IP`；Nginx 需要加上
   `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 和 `proxy_set_header Host $host;`。
   只有来自本机或内网的代理（回环、Docker 网桥等）传来的这些头才会被信任，直连公网的客户端无法伪造。
   Nginx 默认只接受 1 MB 的请求体，较大的自定义 Logo 会在到达程序之前被它拒绝（413）；需要支持大 Logo 时请设置 `client_max_body_size 40m;`。
   如果代理没有传递访客地址，日志会给出一次提示，此时只有全局上限生效，按访客的限流不会生效。
2. **不要让源站绕过代理被直接访问。** 端口只绑定 `127.0.0.1`（见上），或在防火墙里只放行 Cloudflare 的地址段。
3. **定期更新镜像。** Chromium 在构建镜像时从 Debian 安全源安装，`latest` 每周一会从零重建一次。
   服务器上执行 `docker compose pull && docker compose up -d` 即可拿到最新的浏览器安全修复。

同一台机器上的 Bot 通过 `http://127.0.0.1:8082` 调用时不受限流；部署在别处的 Bot 可以把它的出口 IP 写进 `RATE_LIMIT_ALLOWLIST`。HTTPS 与 HSTS 请在 Cloudflare 或反向代理上开启。

### 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PORT` | `8082` | HTTP 端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `CHROMIUM_PATH` | 自动发现 | Bot/下载截图使用的 Chromium；镜像内已配置 |
| `TWEET_PROVIDER_URL` | `https://api.fxtwitter.com/2` | 免费推文数据源根地址；也可指向自建 FxEmbed |
| `TWEET_PROVIDER_TIMEOUT_MS` | `15000` | 数据源超时毫秒数 |
| `TWEET_TIMELINE_COUNT` | `12` | 主页最多显示的本人近期推文数，范围 1–20；过滤上游转推后可能少于此数，不自动翻页补齐 |
| `TWEET_REPLY_COUNT` | `20` | 单推最多显示的回复数，范围 0–30 |
| `TEMPLATE_ALLOWED_HOSTS` | `x.wudifeixue.com,tweet.wudifeixue.com,raw.githubusercontent.com` | Bot 可下载模板的 HTTPS 域名白名单 |
| `TRUST_PROXY` | `auto` | 是否采信反向代理传来的访客地址。`auto`：仅当直接对端是本机或内网地址时采信；`true`：始终采信；`false`：从不采信 |
| `RATE_LIMIT_QUERY` | `40` | 每个访客每分钟的查询次数（`/api/tweet`、`/api/tasks`）；`0` 为不限 |
| `RATE_LIMIT_RENDER` | `30` | 每个访客每分钟的出图次数（`/api/render`、`/api/auto`）；`0` 为不限 |
| `RATE_LIMIT_MEDIA` | `600` | 每个访客每分钟的图片代理请求数；`0` 为不限 |
| `RATE_LIMIT_ALLOWLIST` | 空 | 不受限流的 IP 或 CIDR，逗号分隔，例如 Bot 服务器的地址 |
| `MAX_JOBS_PER_CLIENT` | `3` | 每个访客同时处理中的任务数；`0` 为不限 |
| `TWEET_CACHE_SECONDS` | `30` | 相同查询结果的缓存秒数；`0` 只合并同时发生的相同查询 |
| `TWEET_PROVIDER_CONCURRENCY` | `8` | 同时向数据源发出的请求数上限 |
| `SNAPSHOT_TTL_MINUTES` / `SNAPSHOT_MAX_ENTRIES` / `SNAPSHOT_MAX_MB` | `180` / `2000` / `64` | 查询快照的保留时间、数量和内存上限 |
| `MEDIA_CACHE_MB` | `64` | 图片代理的内存缓存上限；`0` 关闭缓存 |
| `REQUEST_MEMORY_MB` | `128` | 读取中和排队中的出图请求体（主要是自定义 Logo）合计可占用的内存 |
| `RENDER_MAX_HEIGHT` | `20000` | 出图的最大高度（CSS 像素，PNG 为其两倍）；超过时返回 `IMAGE_TOO_TALL` |

## Bot API 兼容

创建任务：

```http
POST /api/auto
Content-Type: application/json

{
  "tweet": "https://x.com/user/status/123",
  "translate": "翻译文字",
  "template": "https://tweet.wudifeixue.com/template/matsuri.txt",
  "noLikes": false,
  "logo": "official"
}
```

返回 `200 {"task_id":"..."}`。轮询 `GET /api/get_task=<task_id>`；成功时 `state` 为 `SUCCESS`，`result` 是文件名，图片位于 `/cache/<result>.png`。文件名是不可猜测的随机串，请原样使用，不要假定它的格式。

轮询时可以加上 `?wait=<秒>`（最多 25）：服务器会在任务结束的那一刻立即应答，等待时间用完则返回当前状态。不带该参数的旧客户端行为不变。

任务从提交起最多处理 **45 秒**，包括排队、获取推文、模板和截图。超时返回 `state: "FAILURE"`、`code: "JOB_TIMEOUT"`，`error` / `result` 为可读错误信息；Bot 应在 `SUCCESS` 或 `FAILURE` 时停止轮询。不存在或已过期的任务返回 `FAILURE` / `JOB_NOT_FOUND`，不会无限停留在 `PENDING`。

单进程最多接纳 50 个未释放资源的任务，Chromium 串行截图；满载时创建任务返回 `503 QUEUE_FULL`。来自公网的调用方还受按访客的限制：超过每分钟次数返回 `429 RATE_LIMITED`（带 `Retry-After`），同时处理中的任务超过上限返回 `429 TOO_MANY_JOBS`；本机调用和 `RATE_LIMIT_ALLOWLIST` 中的地址不受这两项限制。超时会取消网络请求、移除等待中的截图，并终止正在卡住的浏览器进程。**只有实际工作清理完成才归还名额**，不能通过删除任务记录绕过容量限制。进程内最多保留 500 条任务记录，已完成结果通常保留 1 小时（从完成时计时，容量满时提前淘汰旧结果）；重启后任务记录不保留，需要重新提交。

旧 Bot 的多条翻译格式继续可用：

```text
##1
第一条翻译
##2
第二条翻译
```

`tweet` 现在也可以传主页或用户名。`template` 可留空、直接传模板 HTML、传 `/template/name.txt` 本地路径，或传白名单内的 HTTPS 模板地址。远程模板限制为 64 KB，并拒绝内网地址。指向本部署自身域名的模板地址会直接读取内置文件；旧配置里的 `http://` 地址会按 HTTPS 获取。

多条翻译时，非目标推文沿用模板的第二个样式；但内置模板的第二个样式（“回复覆盖”）是为旧版网页截图设计的绝对定位覆盖层，在现在的卡片上会被裁掉，因此这类样式会改用第一个样式，保证译文完整显示。图片高度超过 `RENDER_MAX_HEIGHT` 时任务以 `IMAGE_TOO_TALL` 失败。

Bot 可选传入 `timeZone`（例如 `Asia/Shanghai`、`Asia/Tokyo`、`America/New_York`）指定图片中的时区；省略时保留旧版的服务器默认时区。网页下载会自动传入预览所用的浏览器时区。无效时区返回 `400 INVALID_TIME_ZONE`。

网页查询 `/api/tweet` 会返回 `snapshotId`，随后 `/api/render` 携带它，确保原文、计数和选择与预览一致，不在下载时重新抓取主页。快照只包含公开推文，不包含翻译或自定义 Logo；默认在内存中最多保留 2000 份 / 64 MiB、3 小时，重启后失效。过期或被容量淘汰时接口返回 `409 SNAPSHOT_EXPIRED`，网页会自动重新读取同一查询并保留译文与勾选：内容没有变化就直接完成下载；推文正文有变化或有选中项消失时，会更新预览并请用户确认后再下载。旧客户端不传该字段仍兼容；任何选中项缺失都会明确报错，不会静默少出几条。

经过整理的 [toastTemplates](https://github.com/cn-matsuri/toastTemplates) 已随程序和预构建镜像发布，无需在服务器再 clone。`/template/*.txt`、`/templates/*.txt`、`?template=/template/*.txt` 和旧模板的多样式注释格式继续兼容。维护者可以在相邻源码目录运行 `pnpm templates:sync` 重新导入上游目录；生成的 `frontend/templates/` 不包含废弃的 25 MB 远程字体。

## 个人模板与 Logo

“全部落款”会打开完整的落款库：点一下卡片就使用，点星标加入常用后才会出现在日常下拉菜单。上传 Logo 和保存高级 HTML 模板后也会自动加入常用，并写入浏览器 IndexedDB。

- 自定义 Logo 仅接受 PNG、JPEG、WebP，保留原图尺寸和比例。
- 本地素材没有 50 KB 的产品限制，实际容量由浏览器配额决定；服务器不会建立用户素材库副本。
- 下载 PNG 时，当前 Logo 会临时随出图请求送入同一台 TweetToaster 的 Chromium 进程，任务结束后不保留。为防止单次请求耗尽公共服务内存，临时出图数据上限为 32 MB（约合 23 MB 的图片文件，上传时即会提示），所有请求合计受 `REQUEST_MEMORY_MB` 约束。
- 如果未来实现账户/服务端同步，服务端持久化 Logo 应另行执行 50 KB 限制；当前版本没有服务端同步。
- 高级模板必须包含 `{T}`，写到出现 `{T}` 时才会生效，在那之前图片保持原来的落款。输入会自动保存草稿，也可以命名保存多份模板；危险标签、事件属性和远程资源会在出图前移除，模板内容只能绘制在自己的落款区域内，无法覆盖推文原文。
- 译文草稿按推文保存在浏览器的 localStorage 中（最多 300 条、30 天）；只有下载图片时，选中推文的译文才会随出图请求发送。清除站点数据即可删除草稿。

## 本地开发与测试

需要 Node.js 22+ 和 Chrome/Chromium：

```bash
corepack enable
pnpm install
pnpm test
pnpm start
```

打开 <http://localhost:8082>。真实免费数据源回归测试单独运行：

```bash
pnpm test:live
```

PR 会执行单元测试、浏览器下载回归、依赖审计，以及 amd64/arm64 镜像构建。回归测试会用 Chromium 逐一真实渲染全部 51 个模板入口，并检查素材加载、原始尺寸、宽高比和 640px 出图面溢出；另有超过 2 MB 的浏览器本地 Logo 与模板刷新持久化测试。

任务生命周期回归覆盖：队列满载、超时后的真实资源释放、响应内容读取卡住、浏览器渲染卡住后恢复、终止任务不产生迟到的 PNG，以及旧 Bot 的失败轮询协议。

公开部署相关的回归覆盖：畸形请求不会使进程退出、跨站请求与图片盗链被拒绝、限流与并发上限、请求体内存预算、图片代理的错误码与缓存、超长图完整截取与高度上限、模板无法覆盖推文、译文在刷新后恢复，以及快照过期后的自动恢复。WebKit 套件（`pnpm test:webkit`）在 iPhone 尺寸下重复其中的浏览器部分。

桌面工作区的回归（`test/workspace-browser.mjs`）在 Chromium 和 WebKit 中各跑一遍：各种窗口宽度下落款、字号和下载都不需要滚动、预览跟随编辑、撤销、全程键盘操作，以及界面样式的改动不会影响导出的图片。

镜像发布前还会用 `compose.yaml` 中的容器限制启动一次真实镜像，经 Bot API 完成一次 Chromium 出图（`scripts/smoke-test.mjs`）。对任意正在运行的实例也可以执行 `pnpm test:smoke http://127.0.0.1:8082`，它会真实请求一条推文并生成一张图片。

## 数据源与费用

默认数据来自免费的 [FxEmbed/FxTwitter](https://github.com/FxEmbed/FxEmbed) 公开 API，不需要 API Key，不接入任何付费 X API。公共实例可能调整限流或可用性；长期部署可自建 FxEmbed，再修改 `TWEET_PROVIDER_URL`，TweetToaster 本身无需改代码。

---

## 旧版项目记忆（保留）

![旧版使用演示](tt_how_to_use.gif)

### 发布文章 / Blog

[庆贺吧，这是集数码暴龙与嵌字 man 力量于一身的烤推机](https://www.bilibili.com/read/cv3081959)

旧版使用方法：打开烤肉机后，输入需要查询的推特永久链接；查询、输入翻译内容，满意后下载图片。模板可以完全自定义，自己写 HTML 即可。

烤肉机模板源码地址：[cn-matsuri/toastTemplates](https://github.com/cn-matsuri/toastTemplates)

### 使用感想 / Testimonial

![茶铺使用感想](testimonial.png "茶铺使用感想")
