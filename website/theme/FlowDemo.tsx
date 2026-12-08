import {
  ChevronDown, ChevronUp, CircleCheck, Database, Download, FileDown, Globe2, ListTree, Loader2,
  Pause, Play, RotateCcw, Table2, Timer, Waypoints,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

const dataset = 'baidu_hot_search';

const steps = [
  {
    type: 'flow.start', label: '流程入口与环境', caption: '1440 × 900', icon: Waypoints, tone: 'blue',
    interval: 950, duration: '0ms', details: [['浏览器启动', '按需启动'], ['视口', '1440 × 900']],
  },
  {
    type: 'page.navigate', label: '打开百度首页', caption: 'https://www.baidu.com', icon: Globe2, tone: 'blue',
    interval: 1550, duration: '1.2s', details: [['页面', 'https://www.baidu.com'], ['等待事件', 'DOMContentLoaded']],
  },
  {
    type: 'wait.until', label: '等待热搜榜渲染', caption: '等待元素可见', icon: Timer, tone: 'wait',
    interval: 1250, duration: '40ms', details: [['等待条件', '元素状态'], ['目标状态', '可见'], ['检测间隔', '300ms']],
  },
  {
    type: 'extract.structured', label: '提取热搜榜条目', caption: 'title · url', icon: Database, tone: 'extract',
    interval: 1700, duration: '190ms', details: [['提取模式', '列表'], ['输出字段', 'title · url'], ['空行处理', '跳过空行']],
  },
  {
    type: 'output.emit', label: '输出热搜数据', caption: `数据集 · ${dataset}`, icon: FileDown, tone: 'output',
    interval: 1200, duration: '39ms', details: [['目标数据集', dataset], ['输出模式', '批量']],
  },
];

const sampleRows = [
  '冬日图书交换活动', '城市公园观鸟指南', '周末社区市集预告', '市民中心推出夜间阅读活动',
  '城市步道更新开放', '社区举办旧物交换活动', '公共展馆推出冬季展览', '周末公共交通出行提示',
  '城市书房增设阅读座位', '滨河步道推出导览地图',
].map((title, index) => ({ title, url: `https://example.com/topic/${String(index + 1).padStart(2, '0')}` }));

type NodeStatus = 'pending' | 'running' | 'completed' | 'paused';
type DebugTab = 'traces' | 'dataset';

const statusText: Record<NodeStatus, string> = {
  pending: '待执行',
  running: '运行中',
  completed: '已完成',
  paused: '已暂停',
};

function StepStatus({ status }: { status: NodeStatus }) {
  if (status === 'running') return <Loader2 className="gf-run-spinner" size={13} aria-label="运行中" />;
  if (status === 'completed') return <CircleCheck className="gf-run-check" size={13} aria-label="已完成" />;
  if (status === 'paused') return <Pause size={13} aria-label="已暂停" />;
  return <span className="gf-step-waiting" aria-label="待执行" />;
}

function DatasetPreview({ ready }: { ready: boolean }) {
  if (!ready) return <p className="gf-dock-empty">等待输出节点完成，采集结果会显示在这里。</p>;
  const sampleJson = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(sampleRows, null, 2))}`;
  return (
    <div className="gf-dataset">
      <div className="gf-dataset-heading">
        <strong><code>{dataset}</code> · {sampleRows.length} 条示例记录</strong>
        <a href={sampleJson} download={`${dataset}.sample.json`}><Download size={15} aria-hidden="true" /> 下载 JSON</a>
      </div>
      <div className="gf-dataset-scroll">
        <table className="gf-sample">
          <caption className="gf-sr-only">示例采集数据集</caption>
          <thead><tr><th scope="col">序号</th><th scope="col">title</th><th scope="col">url</th></tr></thead>
          <tbody>{sampleRows.map(({ title, url }, index) => (
            <tr key={url}><td>{index + 1}</td><td>{title}</td><td><code>{url}</code></td></tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

export function FlowDemo() {
  const [cursor, setCursor] = useState(0);
  const [playRequested, setPlayRequested] = useState(false);
  const [inView, setInView] = useState(false);
  const [started, setStarted] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [debugTab, setDebugTab] = useState<DebugTab | null>(null);
  const [dockOpen, setDockOpen] = useState(true);
  const [cycle, setCycle] = useState(0);
  const demoRef = useRef<HTMLElement>(null);
  const playing = playRequested && inView;
  const completed = cursor === steps.length;
  const running = playing && !completed;
  const traceCount = started ? Math.min(cursor + 1, steps.length) : 0;
  const inspectedIndex = selected ?? Math.min(cursor, steps.length - 1);
  const inspected = steps[inspectedIndex];
  const tab = debugTab ?? (completed ? 'dataset' : 'traces');
  const PlaybackIcon = playRequested ? Pause : Play;
  const runState = completed ? 'completed' : running ? 'running' : started ? 'paused' : 'pending';

  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPlayRequested(!preference.matches);
    const stopMotion = (event: MediaQueryListEvent) => {
      if (event.matches) setPlayRequested(false);
    };
    preference.addEventListener('change', stopMotion);
    return () => preference.removeEventListener('change', stopMotion);
  }, []);

  useEffect(() => {
    const demo = demoRef.current;
    if (!demo) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { threshold: 0.18 });
    observer.observe(demo);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    setStarted(true);
    const timer = window.setTimeout(() => {
      if (completed) {
        setCursor(0);
        setSelected(null);
      } else {
        setCursor(cursor + 1);
      }
    }, completed ? 3600 : steps[cursor].interval);
    return () => window.clearTimeout(timer);
  }, [completed, cursor, cycle, playing]);

  function nodeStatus(index: number): NodeStatus {
    if (index < cursor) return 'completed';
    if (index !== cursor || !started) return 'pending';
    return running ? 'running' : 'paused';
  }

  function selectStep(index: number) {
    setSelected(index);
    setDebugTab('traces');
    setDockOpen(true);
  }

  function restart() {
    setCursor(0);
    setCycle((value) => value + 1);
    setSelected(null);
    setDebugTab(null);
    setPlayRequested(true);
  }

  return (
    <section className="gf-demo" ref={demoRef} aria-labelledby="dscrawler-demo-title" data-status={runState}>
      <header className="gf-demo-header">
        <div className="gf-demo-title">
          <img src="/media/dscrawler.png" width="27" height="27" alt="" />
          <div><h2 id="dscrawler-demo-title">百度首页实时热搜榜采集</h2><p>DsCrawler Desktop · 模拟执行</p></div>
          <span className="gf-demo-badge" data-status={runState}><StepStatus status={runState} />{runState === 'running' ? '执行中' : statusText[runState]}</span>
        </div>
        <div className="gf-demo-actions">
          <button type="button" onClick={() => setPlayRequested(!playRequested)}>
            <PlaybackIcon size={15} aria-hidden="true" />{playRequested ? '暂停演示' : '继续演示'}
          </button>
          <button type="button" className="gf-restart-button" onClick={restart}>
            <RotateCcw size={15} aria-hidden="true" />重新运行
          </button>
        </div>
      </header>

      <div className="gf-canvas">
        <ol className="gf-graph" aria-label="采集流程节点">
          {steps.map(({ type, label, caption, icon: Icon, tone, duration }, index) => {
            const status = nodeStatus(index);
            return (
              <li key={type} data-state={status}>
                <button type="button" className="gf-node" data-tone={tone} aria-pressed={inspectedIndex === index} onClick={() => selectStep(index)}>
                  <span className="gf-node-icon"><Icon size={16} aria-hidden="true" /></span>
                  <span className="gf-node-text"><strong>{label}</strong><small>{caption}</small></span>
                  <span className="gf-node-status"><StepStatus status={status} />{status === 'completed' && <small>{duration}</small>}</span>
                </button>
                {index < steps.length - 1 && (
                  <span className={index === steps.length - 2 ? 'gf-edge gf-edge-return' : 'gf-edge'} aria-hidden="true">
                    <i /><b /><em />
                  </span>
                )}
              </li>
            );
          })}
        </ol>
        <button type="button" className="gf-dock-toggle" aria-expanded={dockOpen} aria-controls="dscrawler-demo-dock" onClick={() => setDockOpen(!dockOpen)}>
          {dockOpen ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronUp size={15} aria-hidden="true" />} 调试台
        </button>
      </div>

      <div className="gf-dock" id="dscrawler-demo-dock" hidden={!dockOpen}>
        <div className="gf-dock-tabs" role="group" aria-label="调试台">
          <button type="button" aria-pressed={tab === 'traces'} onClick={() => setDebugTab('traces')}><ListTree size={16} aria-hidden="true" /> 执行轨迹 ({traceCount})</button>
          <button type="button" aria-pressed={tab === 'dataset'} onClick={() => setDebugTab('dataset')}><Table2 size={16} aria-hidden="true" /> 采集数据集 ({completed ? sampleRows.length : 0})</button>
        </div>
        {tab === 'traces' ? (
          <div className="gf-traces">
            <ol className="gf-trace-list">
              {steps.slice(0, traceCount).map(({ type, label, duration }, index) => (
                <li key={type}>
                  <button type="button" aria-pressed={inspectedIndex === index} onClick={() => selectStep(index)}>
                    <StepStatus status={nodeStatus(index)} /><span>{label}</span>
                    <small>{index < cursor ? duration : statusText[nodeStatus(index)]}</small>
                  </button>
                </li>
              ))}
              {traceCount === 0 && <li className="gf-dock-empty">等待示例流程运行。</li>}
            </ol>
            <div className="gf-trace-detail">
              <div className="gf-trace-heading"><strong>{inspected.label}</strong><code>{inspected.type}</code></div>
              <dl>{inspected.details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
            </div>
          </div>
        ) : <DatasetPreview ready={completed} />}
      </div>
    </section>
  );
}
