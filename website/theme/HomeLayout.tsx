import {
  BookOpen, Bot, Boxes, Braces, CalendarClock, Check, Database, Download, FlaskConical, Github,
  Globe2, Laptop, ListChecks, Plug, Waypoints,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { FlowDemo } from './FlowDemo';

const repository = 'https://github.com/gee-fox/geefox';

type Feature = {
  title: string;
  icon: LucideIcon;
  description: string;
  capabilities: string[];
  guide?: string;
};

const creation: Feature[] = [
  {
    title: 'DsCrawler Agent',
    icon: Bot,
    description: '用自然语言说明采集范围、所需字段和输出目标，让 Agent 起草一份能继续编辑的节点图。',
    capabilities: ['兼容 OpenAI 格式的模型接口', '按流程隔离对话', '样本验收与计划建议'],
    guide: '/guide/agent',
  },
  {
    title: '可视化流程画布',
    icon: Waypoints,
    description: '拖拽和连接节点，把浏览器操作、字段提取与数据输出组织成一份可保存的流程。',
    capabilities: ['页面交互与等待条件', '分支和循环容器', 'CSS / XPath 字段定位', '草稿保存与流程导入导出'],
    guide: '/guide/workflows',
  },
  {
    title: '样本试跑与调试',
    icon: FlaskConical,
    description: '先用少量记录验证流程，再查看每个节点的耗时、输入输出和采集结果。',
    capabilities: ['浏览器画面预览', '逐节点执行轨迹', '样本数据检视', '人工检查点'],
    guide: '/guide/workflows#检查试跑结果',
  },
];

const operations: Feature[] = [
  {
    title: '任务中心',
    icon: ListChecks,
    description: '统一查看手动执行和定时下发的任务，按需暂停、恢复或中断运行。',
    capabilities: ['并发和队列管理', '历史快照回放', '执行进度与错误记录'],
    guide: '/guide/workflows#回放历史任务',
  },
  {
    title: '计划任务',
    icon: CalendarClock,
    description: '为成熟的流程设置定时规则，按任务选择运行环境和输入参数。',
    capabilities: ['单次、间隔、时间窗口与 Cron', '并发重叠策略', '错过触发后确认补跑'],
    guide: '/guide/scheduling',
  },
  {
    title: '浏览器运行环境',
    icon: Laptop,
    description: '在桌面端集中管理可用浏览器，按流程选择运行环境与浏览器数据目录。',
    capabilities: ['本机 Chrome 和 Edge', 'Playwright Chromium 与 CloakBrowser', '有头与无头运行', '本地环境检测'],
    guide: '/guide/#安装并检查运行环境',
  },
  {
    title: '代理网络',
    icon: Globe2,
    description: '在同一面板管理工作区内的网络出口，便于按任务选择合适的连接。',
    capabilities: ['HTTP、HTTPS 与 SOCKS5', '分组与批量导入', '连通性与延迟检测'],
  },
];

const dataAndExtensions: Feature[] = [
  {
    title: '数据中心',
    icon: Database,
    description: '将输出记录集中到数据集，按字段筛选，在详情中检查原始 JSON。',
    capabilities: ['结构化表格与 JSON 树', 'CSV、JSON、JSONL 导出', '数据与去重缓存关联'],
    guide: '/guide/data',
  },
  {
    title: '存储与外部投递',
    icon: Plug,
    description: '根据工作区需求配置数据存储和投递目标，在记录详情中追踪投递回执。',
    capabilities: ['SQLite、MySQL、PostgreSQL', 'HTTP Webhook、Kafka、RabbitMQ、Redis Stream', '投递回执与失败补推'],
    guide: '/guide/data#导出或投递数据',
  },
  {
    title: '复合节点与复用',
    icon: Boxes,
    description: '把重复使用的流程片段封装成带输入和输出的复合节点，迁移到其他流程或工作区。',
    capabilities: ['.gfn 节点包', '节点管理器', 'SQLite / Redis 去重节点'],
  },
];

function HeroArt() {
  return (
    <div className="gf-hero-art" role="img" aria-label="DsCrawler 将网页、计划任务和结构化数据连接起来">
      <span className="gf-art-grid" />
      <span className="gf-art-wire gf-wire-input" />
      <span className="gf-art-wire gf-wire-schedule" />
      <span className="gf-art-wire gf-wire-output" />
      <span className="gf-art-tile gf-art-input"><Globe2 size={21} /> 网页</span>
      <span className="gf-art-tile gf-art-schedule"><CalendarClock size={21} /> 计划任务</span>
      <span className="gf-art-fox"><img src="/media/dscrawler.png" width="94" height="94" alt="" /></span>
      <span className="gf-art-tile gf-art-output"><Database size={21} /> 结构化数据</span>
    </div>
  );
}

function FeatureList({ features }: { features: Feature[] }) {
  return (
    <div className="gf-feature-list">
      {features.map(({ title, icon: Icon, description, capabilities, guide }) => (
        <article className="gf-feature" key={title}>
          <span className="gf-feature-icon"><Icon size={20} aria-hidden="true" /></span>
          <div>
            <h3>{guide ? <a href={guide}>{title}</a> : title}</h3>
            <p>{description}</p>
            <ul>{capabilities.map((capability) => <li key={capability}>{capability}</li>)}</ul>
          </div>
        </article>
      ))}
    </div>
  );
}

function FeatureStory({ id, title, description, features, variant, children }: {
  id: string;
  title: string;
  description: string;
  features: Feature[];
  variant: 'author' | 'run' | 'data';
  children: ReactNode;
}) {
  return (
    <section className="gf-story" data-variant={variant} aria-labelledby={id}>
      <div className="gf-wrap gf-story-inner">
        <div className="gf-story-copy">
          <div className="gf-section-intro"><h2 id={id}>{title}</h2><p>{description}</p></div>
          <FeatureList features={features} />
        </div>
        <div className="gf-story-visual">{children}</div>
      </div>
    </section>
  );
}

function AuthorVisual() {
  return (
    <div className="gf-author-visual">
      <div className="gf-visual-prompt">
        <strong><Bot size={20} aria-hidden="true" /> DsCrawler Agent</strong>
        <p>帮我采集列表里的标题和链接。</p>
      </div>
      <div className="gf-visual-chain">
        <span><Globe2 size={18} aria-hidden="true" /> 页面导航</span>
        <span><Database size={18} aria-hidden="true" /> 提取字段</span>
        <span><FlaskConical size={18} aria-hidden="true" /> 样本试跑</span>
      </div>
      <div className="gf-visual-validation"><Check size={17} aria-hidden="true" /> 字段检查通过 <code>title · url</code></div>
    </div>
  );
}

function ScheduleVisual() {
  const days = ['一', '二', '三', '四', '五', '六', '日'];
  return (
    <div className="gf-schedule-visual">
      <div className="gf-schedule-head"><CalendarClock size={21} aria-hidden="true" /><span>计划示例<strong>工作日 · 09:00</strong></span></div>
      <div className="gf-week" aria-label="周一至周五运行，周六和周日休息">
        {days.map((day, index) => <span key={day} data-active={index < 5} aria-hidden="true">{day}</span>)}
      </div>
      <ul className="gf-visual-runs">
        <li><Check size={16} aria-hidden="true" /><span>上次运行</span><strong>已完成</strong></li>
        <li><CalendarClock size={16} aria-hidden="true" /><span>下次触发</span><strong>09:00</strong></li>
      </ul>
    </div>
  );
}

function DataVisual() {
  return (
    <div className="gf-data-visual">
      <div className="gf-data-head"><Database size={20} aria-hidden="true" /> 数据记录</div>
      <div className="gf-data-code">
        <span><Braces size={16} aria-hidden="true" /> JSON</span>
        <pre><code>{'{\n  "title": "冬日图书交换活动",\n  "url": "https://example.com/topic/01"\n}'}</code></pre>
      </div>
      <div className="gf-export-formats" aria-label="导出格式"><span>CSV</span><span>JSON</span><span>JSONL</span></div>
    </div>
  );
}

export function HomeLayout() {
  return (
    <div className="gf-home">
      <section className="gf-hero" aria-labelledby="dscrawler-title">
        <div className="gf-wrap gf-hero-inner">
          <div className="gf-intro">
            <p className="gf-product-name">DsCrawler Desktop</p>
            <h1 id="dscrawler-title">在画布上搭建<br /><span>网页采集流程</span></h1>
            <p className="gf-lead">和 DsCrawler Agent 一起编排，试跑验证后定时执行。采集结果可在数据中心查看、导出或投递。</p>
            <div className="gf-actions">
              <a className="gf-button gf-button-primary" href="/download"><Download size={18} aria-hidden="true" /> 下载</a>
              <a className="gf-button gf-button-secondary" href="/guide/"><BookOpen size={18} aria-hidden="true" /> 文档</a>
            </div>
          </div>
          <HeroArt />
        </div>
      </section>

      <section className="gf-wrap gf-demo-section" id="workflow" aria-labelledby="dscrawler-workflow">
        <div className="gf-section-intro"><h2 id="dscrawler-workflow">看一次采集如何执行</h2><p>从打开首页到输出榜单。点选任意节点，查看当步的配置与结果。</p></div>
        <FlowDemo />
      </section>

      <div id="product-features">
        <FeatureStory id="dscrawler-creation" variant="author" title="从描述到可验证的流程" description="在同一个工作台搭建节点、检查样本和定位问题。" features={creation}>
          <AuthorVisual />
        </FeatureStory>
        <FeatureStory id="dscrawler-operations" variant="run" title="让流程按计划运行" description="浏览器、网络、任务记录与调度规则都从桌面端管理。" features={operations}>
          <ScheduleVisual />
        </FeatureStory>
        <FeatureStory id="dscrawler-data" variant="data" title="交付数据，复用流程" description="核对结构化输出，然后导出、投递或封装常用步骤。" features={dataAndExtensions}>
          <DataVisual />
        </FeatureStory>
      </div>

      <footer className="gf-footer">
        <div className="gf-wrap gf-footer-inner">
          <a className="gf-footer-brand" href="/">
            <img src="/media/dscrawler.png" width="26" height="26" alt="" /> DsCrawler
          </a>
          <nav aria-label="页脚导航">
            <a href="/guide/">使用文档</a>
            <a href="/download">下载</a>
            <a href={repository}><Github size={16} aria-hidden="true" /> GitHub</a>
            <a href={`${repository}/blob/main/LICENSE`}>许可协议</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
