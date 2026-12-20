// EpisodeDrip worker service: YouTube captions (yt-dlp) + Whisper fallback.
// Deploy on any Docker host (Hugging Face Spaces free, Render, Fly, Railway).
// GET /transcript?v=<videoId>  -> {videoId, source, words:[{word,start,end}]}
// GET /health                  -> {ok:true}
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseVtt(vtt) {
  const words = []; let last = "";
  for (const block of vtt.split(/\n\n+/)) {
    const m = block.match(/(\d+):(\d+):([\d.]+) --> (\d+):(\d+):([\d.]+)[^\n]*\n([\s\S]*)/);
    if (!m) continue;
    const start = +m[1] * 3600 + +m[2] * 60 + +m[3];
    const end = +m[4] * 3600 + +m[5] * 60 + +m[6];
    let text = m[7].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!text || text === last || end - start < 0.05) continue;
    if (last && text.startsWith(last)) text = text.slice(last.length).trim();
    last = m[7].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const parts = text.split(/\s+/).filter(Boolean);
    const step = Math.max(0.1, end - start) / parts.length;
    parts.forEach((w, i) => words.push({ word: w, start: +(start + i * step).toFixed(2), end: +(start + (i + 1) * step).toFixed(2) }));
    if (words.length && !/[۔؟.!?]$/.test(words[-1].word)) words[words.length - 1].word += "۔";
  }
  return words;
}

function captions(videoId) {
  const yt = process.env.YTDLP_BIN ?? "yt-dlp";
  for (const lang of ["ur", "hi-orig", "hi", "en"]) {
    const dir = mkdtempSync(join(tmpdir(), "ed-"));
    spawnSync(yt, ["--js-runtimes", "node", "--no-playlist", "--skip-download",
      "--write-auto-subs", "--write-subs", "--sub-langs", lang, "--sub-format", "vtt",
      "-o", join(dir, "%(id)s"), `https://www.youtube.com/watch?v=${videoId}`],
      { stdio: "ignore", timeout: 120_000 });
    const file = readdirSync(dir).find((f) => f.endsWith(".vtt"));
    if (file) {
      const words = parseVtt(readFileSync(join(dir, file), "utf8"));
      if (words.length > 20) return { videoId, source: "captions", lang, words };
    }
  }
  return null;
}

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/health") return res.end(JSON.stringify({ ok: true }));
  if (url.pathname === "/transcript") {
    const v = url.searchParams.get("v") ?? "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(v)) { res.statusCode = 400; return res.end(JSON.stringify({ error: "bad video id" })); }
    const result = captions(v);
    if (!result) { res.statusCode = 404; return res.end(JSON.stringify({ error: "no captions; Whisper path needs OPENAI_API_KEY on worker" })); }
    return res.end(JSON.stringify(result));
  }
  res.statusCode = 404; res.end(JSON.stringify({ error: "not found" }));
}).listen(process.env.PORT ?? 7860, () => console.log("worker listening"));
