# 清吾 · qingwu.ink

> 一个温馨二次元的个人博客 —— 写技术，也记生活。一块属于自己的小小角落。

## ✨ 简介
「清吾」是作者自己的小站，以主题形象 **爱弥斯** 的暖色调（玫瑰粉 / 绯红 / 奶油白 / 琥珀金 / 暖棕）为视觉基础，营造温馨、日常、二次元的氛围。全站采用玻璃拟态卡片 + 克制的动效。

## 🧩 功能
- **首页**：Hanzi Writer 笔顺问候（固定两行、随列宽收缩）+ 爱弥斯随滚动缩小；三栏布局（左：作者 / 音乐 / 分类，中：文章流，右：当前时间 / 访客城市 / 小数据 / 技术栈 / 运行时长），左右两栏在屏幕够高时吸顶。
- **文章**：分类切换（全部 / 技术 / 记录）+ 详情页（暖色排版 / 目录 / 阅读进度条）。
- **音乐馆**：旋转光盘播放器 + 歌词 / 歌单（歌词逐行高亮、搜索、音量、播放模式）；全局悬浮迷你播放器（可拖动）。
- **友链 / 分享 / 关于**：朋友卡片、收藏 + 语录、个人介绍与爱弥斯人设。

## 🛠 技术栈
- **Astro**（内容优先、静态输出）
- **Tailwind CSS**（暖色设计 tokens）
- **Motion**（motion/react，克制动效）
- **Hanzi Writer**（笔顺书写动画）
- **自建香港服务器**（nginx 服务静态产物 + 本地 Worker），Vercel 只留适配器产出 SSR 产物，不部署

## 🚀 本地运行

根目录和 Worker 有独立的依赖锁。使用 Node 24，分别执行 `npm ci`、`npm --prefix worker ci`。首次联调在 worker 目录执行 `npm run migrate:local` 创建本地测试库。用 `npm run dev:admin` 启动前端与本地 Worker，单独预览静态页可用 `npm run dev`。

- 前端检查运行 `npm run check`、`npm run lint:tokens` 和 `npm run build`。
- 后端运行 `npm --prefix worker run typecheck` 和 `npm --prefix worker test`。测试使用临时数据库及模拟外部服务。
- 发布测试运行 `python scripts/test_release.py`。Linux 上会实际交换两个测试目录，其他平台只模拟交换。

## 📦 自建部署

Nginx 读取 `/data/qingwu/dist/client`，后台页面在 `/admin/`。所有动态接口使用同源 `/api/`，Nginx 去掉前缀并转发给本机 8787 端口的 Worker。本站主库是本地 SQLite。远端 D1 仅作历史归档，不能用于生产迁移。友链申请需要同时提供构建变量 `PUBLIC_TURNSTILE_SITE_KEY` 和 Worker 密钥 `TURNSTILE_SECRET`，留空时保留邮件渠道。

### 首次切换发布流程

1. 在服务器暂停旧的部署定时器，等构建结束并备份现有站点、服务配置及主库。先更新代码，再按两份锁文件在独立目录安装并验证依赖。以后变更依赖或迁移时也要先验证，发布脚本不会替换运行中的依赖或自动迁移生产数据库。
2. 同步两份构建入口、`scripts/release.py`、systemd 单元及 Nginx 站点配置。手动发布服务用 Bash 执行 `scripts/build-only.sh`。检查配置差异，执行 `nginx -t` 通过后再重载。仓库内的配置副本不会自动生效。
3. 确认主机支持 Python 3、flock 和 Linux renameat2 目录交换。执行发布测试，检查站点根目录所在分区可容纳三套产物。完整 Git 历史可为每套产物提供约 60 MiB 备用音频。确认 Worker 可用，运行一次自动发布，核对首页、文章、接口和上传，再开启定时器。每分钟的 Worker 调度需单独配置，负责补发、互联和每日清理。

### 发布与恢复

自动入口每两分钟检查 main，仅允许快进。两个入口共用文件锁，在 `.dist-next` 中构建并检查关键页面。自动入口重启 API 并验证读库成功后才交换静态目录，保留上一版 `.dist-prev` 和上一代带哈希的资源。只有成功上线的版本才会写入线上目录的 `.deployed` 标记。失败后查看 `/var/log/qingwu-deploy.log`，同一提交可以重试。目录交换只覆盖静态产物，Worker 和数据库需独立恢复。

在隔离目录解密并解包异地备份，保留对应的 SQLite 日志文件。用 `python scripts/verify-backup.py 恢复副本.sqlite` 只读核验。再对照备份时间核对账号、留言、聊天及访问量，断开外部投递后启动恢复副本验证读取。对象存储和 Matrix 另行验证。

## 📝 内容
- 文章：`src/content/blog/*.md`（分类见 `src/data/categories.json`）
- 音乐：`src/data/music.json` + `public/music/`（改完跑 `node scripts/gen.mjs` 重新生成 `src/data/music.ts`）
- 友链：`src/data/links.json` ｜ 分享：`src/data/share.json` ｜ 关于：`src/data/about.json`
- 以上 JSON 在构建时会经 zod 校验，写错会在构建时报出「哪个文件、哪个字段」

> 这些内容文件都是纯 JSON，**直接编辑保存即可**（改完 `git push` 就会重新部署）；
> 对应的 `src/data/*.ts` 只是带校验的薄封装，改内容请改 JSON。

## 🎨 改外观前先看
**`docs/设计规范.md`** —— 颜色 / 字号 / 间距 / 动效的 token 定义与硬约束（对比度 ≥ 4.5:1、容器用 `.page-shell`、悬停位移用 `.card-lift`、图片给 webp 等）。
照着它改，就不会一页一页地跑偏。

## 🎨 主题形象
**爱弥斯**（《鸣潮》五星热熔共鸣者，《飞行雪绒》/《电子幽灵》，作者的小 IP）。她的配色即全站的方向。

## 🙏 致谢
- **光标主题**：全站鼠标指针取自 Windows 光标主题 **[Sunglasses] Aemeath by BLZ**，
  这套像素画版权归原作者 **BLZ** 所有。本站用 `scripts/extract-cursor.py` 把 `.ani` 抽帧
  导出成 PNG 后作为页面光标使用 —— 这属于对原素材的再分发，仅用于这个个人非商业博客，
  并在此注明出处；原作者如不希望被使用，告知后会立刻替换。
- **主题形象**：爱弥斯（《鸣潮》，© Kuro Games）。

