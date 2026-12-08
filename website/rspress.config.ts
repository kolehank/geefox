import { defineConfig } from '@rspress/core';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('./docs', import.meta.url)),
  siteOrigin: 'https://daoshengtech.com',
  title: 'DsCrawler',
  description: 'DsCrawler 是面向 Agent 时代的可视化网页采集工作台。用画布编排流程，试跑调试，按计划运行并管理结构化数据。',
  icon: '/media/dscrawler.ico',
  logo: '/media/dscrawler.png',
  logoText: 'DsCrawler',
  lang: 'zh',
  themeConfig: {
    darkMode: 'auto',
    nav: [
      { text: '产品', link: '/', activeMatch: '^/$' },
      { text: '使用文档', link: '/guide/', activeMatch: '^/guide/' },
      { text: '下载', link: '/download', activeMatch: '^/download(?:/|\\.html)?$' },
    ],
    sidebar: {
      '/guide/': [
        {
          text: '使用指南',
          items: [
            { text: '快速开始', link: '/guide/' },
            { text: 'DsCrawler Agent', link: '/guide/agent' },
            { text: '编排与调试', link: '/guide/workflows' },
            { text: '计划任务', link: '/guide/scheduling' },
            { text: '数据管理', link: '/guide/data' },
          ],
        },
      ],
    },
    socialLinks: [{ icon: 'github', mode: 'link', content: 'https://github.com/gee-fox/geefox' }],
  },
});
