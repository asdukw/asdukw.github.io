# notes/ — 文档站（Starlight + Astro）

## 运行环境

Bun + Astro + Starlight。命令都在 `notes/` 目录下跑，不要用根目录的脚本。

```bash
bun install
bun run build      # 验收：必须能构建通过，产物在 notes/dist
bun run dev        # 本地开发，默认 http://localhost:4321
```

开发服务器用后台模式：`astro dev --background`，用 `astro dev stop/status/logs` 管理。

## 内容约定

- 内容都在 `src/content/docs/`，Markdown / MDX。
- 笔记按 `notes/<系列>/<章>/<讲>.md` 组织；目录层级 = 侧栏分组 = 章节结构。
- 笔记总览页（`src/content/docs/notes/index.mdx`）用 `template: splash` + `LinkCard` 列出各系列：总览页不放侧栏，也不放维护者用的目录约定（那些只写在这里和 `README.md`）。
- 首页（`src/content/docs/index.mdx`）是 splash 模板（不渲染侧栏与 TOC）：自定义 Hero（`src/components/home/HomeHero.astro`，经 `components.Hero` 覆盖，仅首页生效）+ `<HomeContent />`。系列卡片与「最近更新」在构建期从内容集合生成（数据在 `src/lib/content-index.ts`，最近更新取 git 提交时间），新增系列 / 章 / 讲后首页自动跟上，不要手写数量。新系列要换图标时在 `SERIES_ICONS` 里登记，未登记的用 `document` 图标。
- 侧栏是**显式配置**，不是纯自动：新增「系列」要在 `astro.config.mjs` 的 `sidebar` 里加一个顶层分组（`label` + 「概览」的 `slug` + 各章的 `autogenerate`）；新增「章」只在对应系列下加一条 `autogenerate`。
- 侧栏与翻页的系列隔离靠组件覆盖实现（`src/components/Sidebar.astro`、`src/components/Pagination.astro`，在 `astro.config.mjs` 的 `components` 注册）：一个顶层分组 = 一个系列，组内指向 `/notes/<系列>/` 的链接是该系列入口。新增系列不用改这两个组件。
- 文档站是中文-only；不要擅自加 i18n locale。
- 正文页样式在 `src/styles/notes.css`，视觉参考 Biome Docs：H1 42px、H2 25px、H3 20.25px、H4 16px、正文 16px/1.75（数值直接取自 biomejs.dev 的计算样式）；侧栏与右侧 TOC 的选中态、Tabs、Aside 的定制都在这个文件里，改组件外观优先改这里，不要散落到页面。
- 这里只放笔记正文，不要放主站博客相关内容。

## 写作规范（对齐 Cloudflare 文档风格）

参考 <https://developers.cloudflare.com/style-guide/>，取其中和笔记站相关的部分：

- **标题用名词**：`Redis 笔记`、`1.1 架构：五个角色与一条消息的一生`，不要写「XX 教程」「XX 文档」或「介绍」。
- **概述页（概览）不是目录**：先一段话说清「这是什么、从哪开始」，再列章节链接。链接超过 5 条用列表，别硬塞卡片。
- **概览页不放这些东西**：Steps、代码块、折叠块——概览只负责引导方向。
- **卡片文案 = 名字 + 一行**：一句话说清"这个系列解决什么问题"，不要在卡片里写段落。
- **语气**：直接、可验证，避免营销腔；能给出可复现的命令或现象就别只给结论。
- 系列首页（`notes/<系列>/index.md`）承担概览页职责，`sidebar.order` 决定系列在侧栏里的顺序。
- **数据类型讲次要照抄官方结构**：顺序与 `https://redis.io/docs/latest/develop/data-types/` 一致，每篇的 h2 与官方页面一一对应（可译成中文，但不要增删小节）。内容以官方 Markdown 源（github.com/redis/docs/main/content/develop/data-types）为准，翻译 + 总结，不要凭记忆补命令或数字。
- **命令示例要给可切换的客户端版本**：用 Starlight 的 `<Tabs>` + `<TabItem>`，每个页面内统一 `syncKey`（Redis 系列用 `redis-client`），标签固定为 `redis-cli` / `Python`。新增示例两边都要给，不要只写 CLI。需要组件的页面用 `.mdx`。

## 与主站的关系

- 独立 Cloudflare Pages 项目 `asdukw-notes`，独立 workflow，独立依赖。
- 根仓库的 `tsconfig.json` / `eslint.config.js` 已把 `notes/**` 排除，两套构建互不干扰。

## 部署

- 生产站点是 `https://asdukw-notes.pages.dev`，对应 Cloudflare Pages 项目 `asdukw-notes`（direct upload，不使用 Git 集成）。
- 发布走 GitHub Actions：`.github/workflows/deploy-notes.yml`。推送 `notes/**` 到 `master` 会自动触发；也可以在 Actions 页面手动运行 `workflow_dispatch`。
- 本地先验收：`cd notes && bun run build`。CI 会先执行 `bun install --frozen-lockfile`，再执行 `bun run build`。
- CI 的发布命令是 `bun x wrangler pages deploy dist --project-name asdukw-notes --branch master`。本地不要直接部署 `dist`，避免绕过 CI 的构建和链接校验。
- 需要的 GitHub secrets：`CLOUDFLARE_API_TOKEN`（至少包含 Account → Cloudflare Pages: Edit）和 `CLOUDFLARE_ACCOUNT_ID`。
- 不提交 `notes/dist`；它是构建产物。
- 发布后验证：用 `gh run list --workflow deploy-notes.yml` / `gh run watch <run-id>` 确认 workflow 成功，再访问 `https://asdukw-notes.pages.dev/notes/` 或具体章节 URL 检查 200 和标题。

## 文档

- Starlight: https://starlight.astro.build
- Astro: https://docs.astro.build
