# -*- coding: utf-8 -*-
"""DsCrawler 60s 品牌片:MiMo TTS 五段合成 -> 48k 重采样 -> 60s 定长时间轴 -> 拼接口播音轨。

口播结构(方案一,2026-12 改):钩子 1 句 + 中段引导 3 句 + 片尾 1 句,消灭中段无旁白空白。
  seg1 0.8s(镜1-2 钩子) seg2 ~16.8s(镜3 说需求) seg3 ~38.6s(镜5 真机跑)
  seg4 ~47.4s(镜6 出数据) seg5 ~52.3s(镜7 片尾句)
"""
import json, os, subprocess, sys, wave, shutil
from pathlib import Path

SKILL = Path.home() / ".zcode/skills/mimo-tts/scripts/mimo_tts.py"
VOICE = "茉莉"
STYLE = "产品品牌宣传解说：轻快清晰，利落有节奏，句尾干净。"
SR = 48000
HEAD = 0.8
TAIL = 3.0
TOTAL = 60.0
WANT = [0.8, 16.8, 38.6, 47.4, 52.3]  # 各句期望起点,实际起点 = max(期望, 上一句结束+0.6)
ROOT = Path(__file__).resolve().parent
RAW = ROOT / "audio/segments/raw"
SEG = ROOT / "audio/segments"
AUD = ROOT / "audio"
for p in (RAW, SEG, AUD):
    p.mkdir(parents=True, exist_ok=True)


def load_key():
    if os.environ.get("MIMO_API_KEY"):
        return
    env = Path("/Users/huangke/source2026/bookmuse/.env")
    for line in env.read_text().splitlines():
        if line.strip().startswith("MIMO_API_KEY="):
            os.environ["MIMO_API_KEY"] = line.split("=", 1)[1].strip().strip('"').strip("'")


def synth(text, out_wav):
    for _ in range(3):
        r = subprocess.run([sys.executable, str(SKILL), "--text", text, "--voice", VOICE,
                            "--style", STYLE, "--format", "wav", "--out", str(out_wav)],
                           capture_output=True, text=True)
        if r.returncode == 0 and out_wav.exists() and out_wav.stat().st_size > 2000:
            return
    raise RuntimeError("mimo failed: " + r.stderr[-400:])


def decode(src, dst):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src),
                    "-ar", str(SR), "-ac", "1", str(dst)], check=True)


def wav_duration(p):
    with wave.open(str(p), "rb") as w:
        return w.getnframes() / w.getframerate()


def silence(path, dur):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi",
                    "-i", f"anullsrc=r={SR}:cl=mono", "-t", f"{dur:.3f}",
                    "-c:a", "pcm_s16le", str(path)], check=True)


def main():
    load_key()
    lines = [l.strip() for l in (ROOT / "script.txt").read_text().splitlines() if l.strip()]
    assert len(lines) == len(WANT), f"script lines={len(lines)} want={len(WANT)}"
    segs = [{"id": f"s{i+1}", "text": txt, "want": WANT[i]} for i, txt in enumerate(lines)]
    for s in segs:
        raw = RAW / f"seg_{s['id']}.wav"
        if not raw.exists() or raw.stat().st_size < 2000:
            synth(s["text"], raw)
        fin = SEG / f"seg_{s['id']}.wav"
        if not fin.exists() or fin.stat().st_size < 2000:
            decode(raw, fin)
        s["duration"] = round(wav_duration(fin), 3)

    # 时间轴:各句锚定在期望起点(防重叠则顺延)
    t = HEAD
    for s in segs:
        s["start"] = round(max(s["want"], t), 3)
        s["end"] = round(s["start"] + s["duration"], 3)
        t = s["end"] + 0.6
    assert segs[-1]["end"] <= TOTAL - TAIL + 1.2, f"last sentence too long: end={segs[-1]['end']}"

    tl = {"total": TOTAL, "fps": 30, "voice": f"mimo:{VOICE}",
          "gaps": {"head": HEAD, "tail": TAIL},
          "sentences": segs}
    (AUD / "timeline.json").write_text(json.dumps(tl, ensure_ascii=False, indent=2))
    shutil.copy(AUD / "timeline.json", ROOT / "src/timeline.json")

    # 按时间轴拼 narration.wav(中段静音补齐)
    lst = AUD / "concat.txt"
    with open(lst, "w") as f:
        h = SEG / "sil_head.wav"; silence(h, HEAD); f.write(f"file '{h}'\n")
        prev_end = HEAD
        for s in segs:
            gap = s["start"] - prev_end
            if gap > 0.01:
                sp = SEG / f"sil_before_{s['id']}.wav"; silence(sp, gap); f.write(f"file '{sp}'\n")
            f.write(f"file '{SEG / f'seg_{s['id']}.wav'}'\n")
            prev_end = s["end"]
        tail_dur = TOTAL - prev_end
        if tail_dur > 0.01:
            tp = SEG / "sil_tail.wav"; silence(tp, tail_dur); f.write(f"file '{tp}'\n")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0",
                    "-i", str(lst), "-c:a", "pcm_s16le", str(AUD / "narration.wav")], check=True)
    pub = ROOT / "public"; pub.mkdir(exist_ok=True)
    shutil.copy(AUD / "narration.wav", pub / "narration.wav")
    nd = wav_duration(AUD / "narration.wav")
    print(f"total={TOTAL}s narration.wav={nd:.2f}s speech={sum(x['duration'] for x in segs):.1f}s")
    for s in segs:
        print(f"  {s['id']} start={s['start']} end={s['end']}  {s['text'][:18]}")
    assert abs(nd - TOTAL) < 0.2, "audio/timeline mismatch"


if __name__ == "__main__":
    main()
