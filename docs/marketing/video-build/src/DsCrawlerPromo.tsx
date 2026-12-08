import React from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import timeline from "./timeline.json";

/* ---------------- palette(与 PPT/材料包同族) ---------------- */
const C = {
  bgA: "#053B5C",
  bgB: "#065A82",
  bgC: "#0D6E9E",
  light: "#F4F9FD",
  card: "#EDF4FA",
  ink: "#16324F",
  body: "#4A5A72",
  accent: "#1C7293",
  mist: "#9AC7E8",
  pale: "#D5E7F5",
  white: "#FFFFFF",
  green: "#21805A",
  red: "#D64541",
  gold: "#F5B940",
};

const FONT = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif';

/* ---------------- timeline helpers ---------------- */
type Sent = { id: string; group: number; text: string; start: number; duration: number; end: number };
const sents = timeline.sentences as Sent[];
const TOTAL: number = timeline.total;

/* 固定分镜(秒)——对齐 05-视频脚本.md 七镜 */
const SCENES = [
  { id: "s1", from: 0, to: 8 },   // 深色开场:品牌 + 标签
  { id: "s2", from: 8, to: 16 },  // 痛点打字机
  { id: "s3", from: 16, to: 27 }, // 工作台截图 + AI 输入
  { id: "s4", from: 27, to: 38 }, // 节点拼装动画
  { id: "s5", from: 38, to: 47 }, // 真机试跑
  { id: "s6", from: 47, to: 52 }, // 数据中心出数
  { id: "s7", from: 52, to: 60 }, // 片尾 + 口播二
];

const useClock = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  const scene = SCENES.find((s) => t >= s.from && t < s.to) || SCENES[SCENES.length - 1];
  const lf = Math.max(0, frame - Math.round(scene.from * fps));
  const span = Math.max(0.001, scene.to - scene.from);
  const p = Math.min(1, Math.max(0, (t - scene.from) / span));
  return { frame, fps, t, scene, lf, p };
};

const sp = (lf: number, fps: number, delay = 0, damping = 20) =>
  spring({ frame: lf - Math.round(delay * fps), fps, config: { damping, mass: 0.9 } });

/* ---------------- shared chrome ---------------- */
const DarkBackdrop: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill
    style={{
      background: `linear-gradient(160deg, ${C.bgA} 0%, ${C.bgB} 55%, ${C.bgC} 100%)`,
      fontFamily: FONT,
      color: C.white,
    }}
  >
    <AbsoluteFill
      style={{
        backgroundImage:
          "repeating-linear-gradient(0deg, rgba(255,255,255,0.04) 0 1px, transparent 1px 110px), repeating-linear-gradient(90deg, rgba(255,255,255,0.04) 0 1px, transparent 1px 110px)",
      }}
    />
    {children}
  </AbsoluteFill>
);

const LightBackdrop: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ background: C.light, fontFamily: FONT, color: C.ink }}>
    <AbsoluteFill
      style={{
        backgroundImage:
          "repeating-linear-gradient(0deg, rgba(6,90,130,0.04) 0 1px, transparent 1px 110px), repeating-linear-gradient(90deg, rgba(6,90,130,0.04) 0 1px, transparent 1px 110px)",
      }}
    />
    {children}
  </AbsoluteFill>
);

const Brand: React.FC<{ dark?: boolean }> = ({ dark }) => (
  <div style={{ position: "absolute", top: 40, left: 56, display: "flex", alignItems: "center", gap: 16 }}>
    <Img src={staticFile("logo.png")} style={{ width: 56, height: 56 }} />
    <div style={{ fontSize: 30, fontWeight: 700, color: dark ? C.white : C.ink, letterSpacing: 1 }}>
      DsCrawler
    </div>
  </div>
);

const Heading: React.FC<{ text: string; dark?: boolean }> = ({ text, dark }) => {
  const { lf, fps } = useClock();
  const v = sp(lf, fps, 0.1, 18);
  return (
    <div
      style={{
        position: "absolute",
        top: 52,
        left: 0,
        right: 0,
        textAlign: "center",
        fontSize: 46,
        fontWeight: 800,
        color: dark ? C.white : C.ink,
        opacity: interpolate(v, [0, 1], [0, 1]),
        transform: `translateY(${interpolate(v, [0, 1], [26, 0])}px)`,
      }}
    >
      {text}
    </div>
  );
};

/* 底部口播字幕条 */
const Subtitle: React.FC = () => {
  const { t } = useClock();
  const cur = sents.find((s) => t >= s.start - 0.1 && t <= s.end + 0.6);
  if (!cur) return null;
  const a = interpolate(t, [cur.start - 0.1, cur.start + 0.25], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const b = interpolate(t, [cur.end + 0.2, cur.end + 0.6], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return (
    <div
      style={{
        position: "absolute",
        bottom: 54,
        left: 0,
        right: 0,
        display: "flex",
        justifyContent: "center",
        opacity: Math.min(a, b),
      }}
    >
      <div
        style={{
          background: "rgba(4,32,50,0.82)",
          color: C.white,
          fontSize: 34,
          fontWeight: 600,
          padding: "18px 44px",
          borderRadius: 999,
          letterSpacing: 1,
        }}
      >
        {cur.text}
      </div>
    </div>
  );
};

const KenBurns: React.FC<{ src: string; from: number; zoom?: number }> = ({ src }) => {
  const { lf, fps } = useClock();
  const v = sp(lf, fps, 0, 24);
  return (
    <div
      style={{
        position: "absolute",
        top: 180,
        left: 140,
        right: 140,
        bottom: 150,
        borderRadius: 24,
        overflow: "hidden",
        boxShadow: "0 30px 80px rgba(6,50,80,0.28)",
        border: "1px solid rgba(6,90,130,0.18)",
        background: C.white,
        opacity: interpolate(v, [0, 1], [0, 1]),
        transform: `translateY(${interpolate(v, [0, 1], [40, 0])}px)`,
      }}
    >
      <Img
        src={staticFile(src)}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "contain",
          objectPosition: "center center",
        }}
      />
    </div>
  );
};

/* ---------------- S1 深色开场 ---------------- */
const SceneIntro: React.FC = () => {
  const { lf, fps } = useClock();
  const logo = sp(lf, fps, 0.15, 16);
  const title = sp(lf, fps, 0.5, 18);
  const kick = sp(lf, fps, 0.9, 18);
  const chips = ["画布编排", "AI 协驾", "真机执行", "定时出数据"];
  return (
    <DarkBackdrop>
      <Brand dark />
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 30 }}>
        <Img
          src={staticFile("logo.png")}
          style={{
            width: 190,
            height: 190,
            transform: `scale(${interpolate(logo, [0, 1], [0.55, 1])})`,
            filter: "drop-shadow(0 22px 44px rgba(0,0,0,0.4))",
          }}
        />
        <div
          style={{
            fontSize: 128,
            fontWeight: 900,
            letterSpacing: 4,
            transform: `translateY(${interpolate(title, [0, 1], [36, 0])}px)`,
            opacity: title,
          }}
        >
          DsCrawler
        </div>
        <div style={{ fontSize: 44, fontWeight: 600, color: C.mist, opacity: kick, letterSpacing: 6 }}>
          可视化爬虫工作台
        </div>
        <div style={{ display: "flex", gap: 22, marginTop: 14 }}>
          {chips.map((c, i) => {
            const cv = sp(lf, fps, 1.3 + i * 0.18, 20);
            return (
              <div
                key={c}
                style={{
                  fontSize: 30,
                  fontWeight: 600,
                  color: C.white,
                  background: "rgba(255,255,255,0.12)",
                  border: "1px solid rgba(255,255,255,0.25)",
                  borderRadius: 999,
                  padding: "12px 34px",
                  opacity: interpolate(cv, [0, 1], [0, 1]),
                  transform: `translateY(${interpolate(cv, [0, 1], [20, 0])}px)`,
                }}
              >
                {c}
              </div>
            );
          })}
        </div>
      </div>
    </DarkBackdrop>
  );
};

/* ---------------- S2 痛点打字机 ---------------- */
const ScenePain: React.FC = () => {
  const { lf, fps } = useClock();
  const words = ["网页一改版，脚本全白干", "脚本一报错，环境重新配", "写脚本的人一走，全部成黑盒"];
  const win = 2.5; // 每条窗口(秒)
  return (
    <DarkBackdrop>
      <Brand dark />
      <div style={{ position: "absolute", top: 200, left: 0, right: 0, display: "flex", flexDirection: "column", alignItems: "center", gap: 66 }}>
        {words.map((w, i) => {
          const start = i * win;
          const local = lf / fps - start;
          const chars = Math.round(Math.max(0, Math.min(1, local / 0.8)) * w.length);
          const strike = Math.max(0, Math.min(1, (local - 1.1) / 0.35));
          const dim = interpolate(local, [1.5, 1.9], [1, 0.45], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
          if (local < -0.01) return <div key={i} style={{ height: 76 }} />;
          return (
            <div key={i} style={{ position: "relative", height: 76, opacity: dim }}>
              <div style={{ fontSize: 62, fontWeight: 800, color: C.white, letterSpacing: 2 }}>
                {w.slice(0, chars)}
                <span style={{ opacity: local > 0 && local < 0.8 && chars < w.length ? 1 : 0, color: C.mist }}>▌</span>
              </div>
              <div
                style={{
                  position: "absolute",
                  top: "52%",
                  left: "-2%",
                  width: `${strike * 104}%`,
                  height: 8,
                  background: C.red,
                  borderRadius: 4,
                }}
              />
            </div>
          );
        })}
      </div>
      <div style={{ position: "absolute", bottom: 170, left: 0, right: 0, textAlign: "center", fontSize: 38, color: C.mist, fontWeight: 600 }}>
        这些时间，本来可以不用花
      </div>
    </DarkBackdrop>
  );
};

/* ---------------- S3 工作台 + AI 输入 ---------------- */
const SceneStudio: React.FC = () => {
  const { lf, fps } = useClock();
  const query = "抓招标公告的标题和截止时间";
  const typed = query.slice(0, Math.round(Math.max(0, Math.min(1, (lf / fps - 1.0) / 1.4)) * query.length));
  const sent = sp(lf, fps, 0.5, 20);
  return (
    <LightBackdrop>
      <Brand />
      <Heading text="说出你要什么" />
      <div
        style={{
          position: "absolute",
          top: 128,
          left: 0,
          right: 0,
          display: "flex",
          justifyContent: "center",
          opacity: sent,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 18,
            background: C.ink,
            color: C.white,
            fontSize: 32,
            fontWeight: 600,
            borderRadius: 999,
            padding: "16px 40px",
            boxShadow: "0 16px 40px rgba(6,50,80,0.25)",
          }}
        >
          <span style={{ color: C.gold }}>AI 助手</span>
          <span>{typed}</span>
          <span style={{ color: C.mist }}>▌</span>
        </div>
      </div>
      <KenBurns src="shot-studio.png" from={16} />
    </LightBackdrop>
  );
};

/* ---------------- S4 节点拼装 ---------------- */
const SceneNodes: React.FC = () => {
  const { lf, fps } = useClock();
  const nodes = [
    { t: "打开导航页", d: "进入列表页" },
    { t: "结构化提取", d: "标题 / 日期 / 链接" },
    { t: "翻页循环", d: "自动翻到底" },
    { t: "增量去重", d: "只留新数据" },
  ];
  const badge = sp(lf, fps, 3.4, 16);
  return (
    <LightBackdrop>
      <Brand />
      <Heading text="AI 自动搭流程，画布可编辑" />
      <div style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 0 }}>
        {nodes.map((n, i) => {
          const v = sp(lf, fps, 0.4 + i * 0.55, 18);
          return (
            <React.Fragment key={n.t}>
              {i > 0 && (
                <div style={{ width: 90, height: 6, background: C.accent, borderRadius: 3, transform: `scaleX(${sp(lf, fps, 0.75 + i * 0.55, 18)})`, transformOrigin: "left center", margin: "0 8px" }} />
              )}
              <div
                style={{
                  width: 300,
                  background: C.white,
                  border: "2px solid " + C.accent,
                  borderRadius: 20,
                  padding: "30px 28px",
                  boxShadow: "0 18px 46px rgba(6,50,80,0.16)",
                  opacity: interpolate(v, [0, 1], [0, 1]),
                  transform: `translateY(${interpolate(v, [0, 1], [50, 0])}px) scale(${interpolate(v, [0, 1], [0.85, 1])})`,
                }}
              >
                <div style={{ fontSize: 20, fontWeight: 800, color: C.accent, marginBottom: 10 }}>{"0" + (i + 1)}</div>
                <div style={{ fontSize: 34, fontWeight: 800, color: C.ink, marginBottom: 8 }}>{n.t}</div>
                <div style={{ fontSize: 22, color: C.body }}>{n.d}</div>
              </div>
            </React.Fragment>
          );
        })}
      </div>
      <div
        style={{
          position: "absolute",
          bottom: 190,
          left: 0,
          right: 0,
          display: "flex",
          justifyContent: "center",
          opacity: interpolate(badge, [0, 1], [0, 1]),
          transform: `scale(${interpolate(badge, [0, 1], [0.7, 1])})`,
        }}
      >
        <div style={{ background: "#E7F4EC", color: C.green, fontSize: 34, fontWeight: 800, borderRadius: 999, padding: "16px 44px", border: "2px solid #BFE0CE" }}>
          ✓ 真机试跑通过 · 样本当场验收
        </div>
      </div>
    </LightBackdrop>
  );
};

/* ---------------- S5 真机试跑 ---------------- */
const SceneRun: React.FC = () => {
  const { lf, fps } = useClock();
  const blink = Math.sin(lf / 5) > 0 ? 1 : 0.25;
  return (
    <LightBackdrop>
      <Brand />
      <Heading text="真机在跑，不是演示动画" />
      <KenBurns src="shot-run.png" from={38} zoom={1.1} />
      <div
        style={{
          position: "absolute",
          right: 190,
          top: 210,
          display: "flex",
          alignItems: "center",
          gap: 14,
          background: C.ink,
          borderRadius: 999,
          padding: "12px 30px",
          boxShadow: "0 12px 30px rgba(6,50,80,0.3)",
        }}
      >
        <div style={{ width: 16, height: 16, borderRadius: 8, background: "#4CD97B", opacity: blink }} />
        <div style={{ color: C.white, fontSize: 26, fontWeight: 700 }}>真机执行中</div>
      </div>
    </LightBackdrop>
  );
};

/* ---------------- S6 数据出数 ---------------- */
const SceneData: React.FC = () => {
  const { lf, fps } = useClock();
  const chips = ["CSV 导出", "Webhook", "MySQL", "Kafka"];
  return (
    <LightBackdrop>
      <Brand />
      <Heading text="定时出数据，直接进你的系统" />
      <KenBurns src="shot-data.png" from={47} zoom={1.08} />
      <div style={{ position: "absolute", left: 190, top: 210, display: "flex", gap: 18 }}>
        {chips.map((c, i) => {
          const v = sp(lf, fps, 0.6 + i * 0.3, 20);
          return (
            <div
              key={c}
              style={{
                background: C.ink,
                color: C.white,
                fontSize: 26,
                fontWeight: 700,
                borderRadius: 999,
                padding: "12px 30px",
                opacity: interpolate(v, [0, 1], [0, 1]),
                transform: `translateY(${interpolate(v, [0, 1], [24, 0])}px)`,
              }}
            >
              {c}
            </div>
          );
        })}
      </div>
    </LightBackdrop>
  );
};

/* ---------------- S7 片尾 ---------------- */
const SceneEnd: React.FC = () => {
  const { lf, fps } = useClock();
  const logo = sp(lf, fps, 0.2, 16);
  const line = sp(lf, fps, 0.7, 18);
  const url = sp(lf, fps, 1.2, 18);
  return (
    <DarkBackdrop>
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 34 }}>
        <Img
          src={staticFile("logo.png")}
          style={{
            width: 170,
            height: 170,
            transform: `scale(${interpolate(logo, [0, 1], [0.6, 1])})`,
            filter: "drop-shadow(0 20px 44px rgba(0,0,0,0.4))",
          }}
        />
        <div style={{ fontSize: 108, fontWeight: 900, letterSpacing: 4, opacity: line, transform: `translateY(${interpolate(line, [0, 1], [30, 0])}px)` }}>
          DsCrawler
        </div>
        <div style={{ fontSize: 42, color: C.pale, fontWeight: 600, opacity: line }}>
          把网页采集，变成一条能管的管道
        </div>
        <div
          style={{
            marginTop: 12,
            display: "flex",
            gap: 26,
            opacity: interpolate(url, [0, 1], [0, 1]),
          }}
        >
          <div style={{ background: "rgba(255,255,255,0.12)", border: "1px solid rgba(255,255,255,0.3)", color: C.white, fontSize: 32, fontWeight: 700, borderRadius: 999, padding: "14px 40px" }}>
            daoshengtech.com
          </div>
          <div style={{ background: "rgba(255,255,255,0.12)", border: "1px solid rgba(255,255,255,0.3)", color: C.white, fontSize: 32, fontWeight: 700, borderRadius: 999, padding: "14px 40px" }}>
            pl@daoshengtech.com
          </div>
        </div>
      </div>
    </DarkBackdrop>
  );
};

/* ---------------- 主合成 ---------------- */
export const DsCrawlerPromo: React.FC = () => {
  const { scene } = useClock();
  return (
    <AbsoluteFill style={{ background: C.bgA, fontFamily: FONT }}>
      {scene.id === "s1" && <SceneIntro />}
      {scene.id === "s2" && <ScenePain />}
      {scene.id === "s3" && <SceneStudio />}
      {scene.id === "s4" && <SceneNodes />}
      {scene.id === "s5" && <SceneRun />}
      {scene.id === "s6" && <SceneData />}
      {scene.id === "s7" && <SceneEnd />}
      <Subtitle />
      <Audio src={staticFile("narration.wav")} />
    </AbsoluteFill>
  );
};
