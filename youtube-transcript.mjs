#!/usr/bin/env node
// Worker transcript path for YouTube videos (your own / authorised content).
// 1) yt-dlp fetches captions (ur/hi/en auto or manual) when available.
// 2) If no captions: yt-dlp downloads audio, Whisper transcribes it
//    (needs OPENAI_API_KEY) — then captions or not, every video works.
//
// Usage: node worker/youtube-transcript.mjs <youtube-url> [lang]
// Output: JSON {videoId, source: "captions"|"whisper", words:[{word,start,end}]}
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = process.argv[2];
const lang = process.argv[3] ?? "ur";
if (!url) { console.error("Usage: youtube-transcript.mjs <youtube-url> [lang]"); process.exit(2); }
const videoId = (url.match(/(?:v=|youtu\.be\/|shorts\/|live\/)([A-Za-z0-9_-]{11})/) ?? [])[1];
if (!videoId) { console.error("Not a YouTube video link."); process.exit(2); }

const dir = mkdtempSync(join(tmpdir(), "ed-yt-"));
const yt = process.env.YTDLP_BIN ?? "yt-dlp";
const base = ["--js-runtimes", "node", "--no-playlist", "-o", join(dir, "%(id)s")];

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
    parts.forEach((w, i) => words.push({
      word: w, start: +(start + i * step).toFixed(2), end: +(start + (i + 1) * step).toFixed(2),
    }));
    if (words.length && !/[۔؟.!?]$/.test(words[words.length - 1].word)) words[words.length - 1].word += "۔";
  }
  return words;
}

// 1) Captions first (free, instant).
for (const l of [lang, "hi-orig", "en"]) {
  spawnSync(yt, [...base, "--skip-download", "--write-auto-subs", "--write-subs",
    "--sub-langs", l, "--sub-format", "vtt", url], { stdio: "ignore", timeout: 120_000 });
  const file = readdirSync(dir).find((f) => f.endsWith(".vtt"));
  if (file) {
    const words = parseVtt(readFileSync(join(dir, file), "utf8"));
    if (words.length) { console.log(JSON.stringify({ videoId, source: "captions", lang: l, words })); process.exit(0); }
  }
}

// 2) No captions: audio + Whisper.
if (!process.env.OPENAI_API_KEY) {
  console.error("No captions found and OPENAI_API_KEY is not set for the Whisper path.");
  process.exit(3);
}
const dl = spawnSync(yt, [...base, "-x", "--audio-format", "mp3", url], { stdio: "inherit", timeout: 600_000 });
if (dl.status !== 0) { console.error("Audio download failed."); process.exit(4); }
const audioFile = readdirSync(dir).find((f) => f.endsWith(".mp3"));
const form = new FormData();
form.append("file", new Blob([readFileSync(join(dir, audioFile))]), "audio.mp3");
form.append("model", "whisper-1");
form.append("response_format", "verbose_json");
form.append("timestamp_granularities[]", "word");
const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
  method: "POST", headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form,
});
if (!res.ok) { console.error(`Whisper HTTP ${res.status}`); process.exit(5); }
const json = await res.json();
console.log(JSON.stringify({ videoId, source: "whisper", words: json.words ?? [] }));
