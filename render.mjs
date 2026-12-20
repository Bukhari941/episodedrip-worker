#!/usr/bin/env node
// Audiogram renderer for background workers (Fly.io / Railway).
// Vertical 1080x1920: brand-color background, episode art, animated waveform,
// burned-in captions from Whisper word timestamps (muted-feed friendly).
//
// Usage:
//   node worker/render.mjs --audio ep.mp3 --start 42.1 --end 88.4 \
//     --captions clip.ass --art cover.jpg --brand '#6C4CF1' --accent '#FFD166' \
//     --title 'Why Most Creators Quit' --out clip.mp4 [--upload s3key]
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
const { audio, captions, art, out = "clip.mp4", title = "" } = args;
const start = parseFloat(args.start ?? "0");
const end = parseFloat(args.end ?? "45");
const brand = (args.brand ?? "#6C4CF1").replace("#", "0x");
const accent = (args.accent ?? "#FFD166").replace("#", "0x");
if (!audio || !existsSync(audio)) { console.error("Missing --audio file"); process.exit(2); }
if (captions && !existsSync(captions)) { console.error("Missing --captions file"); process.exit(2); }
const duration = Math.max(1, end - start);

const esc = (s) => s.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
const filters = [];
const inputs = ["-ss", String(start), "-t", String(duration), "-i", audio];
if (art && existsSync(art)) {
  inputs.push("-loop", "1", "-t", String(duration), "-i", art);
  filters.push(
    `[1:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=40:2,eq=brightness=-0.25[bg]`,
    `[1:v]scale=760:760:force_original_aspect_ratio=decrease[cover]`,
    `[bg][cover]overlay=(W-w)/2:180[base]`,
  );
} else {
  inputs.push("-f", "lavfi", "-t", String(duration), "-i", `color=c=${brand}:s=1080x1920:r=30`);
  filters.push(`[1:v]null[base]`);
}
filters.push(
  `[0:a]volume=2.5,showwaves=s=920x260:mode=cline:rate=30:draw=full:colors=${accent}[wave]`,
  `[base][wave]overlay=(W-w)/2:1080[withwave]`,
);
let last = "withwave";
if (title) {
  filters.push(`[${last}]drawtext=text='${esc(title.slice(0, 60))}':fontcolor=white:fontsize=52:x=(w-text_w)/2:y=1000:box=1:boxcolor=black@0.35:boxborderw=18[titled]`);
  last = "titled";
}
if (captions) {
  filters.push(`[${last}]ass=${esc(captions)}[vout]`);
} else {
  filters.push(`[${last}]null[vout]`);
}

const cmd = [
  "-y", ...inputs,
  "-filter_complex", filters.join(";"),
  "-map", "[vout]", "-map", "0:a",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "30",
  "-c:a", "aac", "-b:a", "160k",
  "-t", String(duration), "-movflags", "+faststart", out,
];
console.log("ffmpeg", cmd.join(" "));
const ff = spawn("ffmpeg", cmd, { stdio: "inherit" });
ff.on("close", async (code) => {
  if (code !== 0) { console.error(`ffmpeg exited ${code}`); process.exit(code ?? 1); }
  console.log(`Rendered ${out} (${duration.toFixed(1)}s, 1080x1920)`);
  if (args.upload) {
    const { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3");
    const { readFile } = await import("node:fs/promises");
    const s3 = new S3Client({
      region: process.env.S3_REGION ?? "auto",
      endpoint: process.env.S3_ENDPOINT || undefined,
      credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
    });
    await s3.send(new PutObjectCommand({
      Bucket: process.env.S3_BUCKET, Key: args.upload,
      Body: await readFile(out), ContentType: "video/mp4",
    }));
    console.log(`Uploaded s3://${process.env.S3_BUCKET}/${args.upload}`);
  }
});
