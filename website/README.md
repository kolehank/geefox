# DsCrawler 官网

DsCrawler 的 Rspress 官网源码。首页使用自定义 React 布局，文档和下载页使用 Rspress 的 Markdown 和 MDX。

## 本地开发

需要 Node.js 20.19+（20.x）或 22.12+。

```powershell
npm ci
npm run dev
```

使用终端输出的本地地址预览。运行 `npm run typecheck` 检查类型，运行 `npm run build` 生成 `doc_build/`，再用 `npm run preview` 预览生产构建。

## 修改内容

- `theme/HomeLayout.tsx` 是首页内容，`theme/FlowDemo.tsx` 是采集流程演示。
- `theme/index.css` 是首页布局和全站浅色、深色主题。
- `docs/guide/` 是使用指南，`docs/download.md` 是下载页。
- `rspress.config.ts` 管理站点设置、导航和侧边栏。

品牌图标来自 [DsCrawler 主仓库](https://github.com/gee-fox/geefox)。全站色板和演示的节点样式取自桌面端 Studio 主题。首页以提供的「百度首页实时热搜榜采集」流程为例，按原画布和五个节点顺序本地循环播放，并使用示例数据预览输出。
