function parseFrame(frame: string): { event: string | undefined; data: ReturnType<typeof JSON.parse> } | null {
  const lines = frame.split(/\r?\n/);
  const dataLines = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""));
  if (!dataLines.length) return null;
  const raw = dataLines.join("\n").trim();
  if (!raw || raw === "[DONE]") return null;
  try {
    return {
      event: lines.find((line) => line.startsWith("event:"))?.slice(6).trim(),
      data: JSON.parse(raw),
    };
  } catch {
    return null;
  }
}

export async function* readSse(body: ReadableStream<Uint8Array<ArrayBuffer>>) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        const trailing = buffer.trim();
        if (trailing) {
          const parsed = parseFrame(trailing);
          if (parsed) yield parsed;
        }
        return;
      }
      buffer += value;
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const parsed = parseFrame(frame);
        if (parsed) yield parsed;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
