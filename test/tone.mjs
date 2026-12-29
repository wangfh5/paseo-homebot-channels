import { execFileSync } from "node:child_process";

/** A tone of `seconds` as an MP3, in base64: what the fake speech plugin "says". Needs ffmpeg. */
export const tone = (seconds) =>
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `sine=duration=${seconds}`, "-b:a", "64k", "-f", "mp3", "-"]).toString("base64");
