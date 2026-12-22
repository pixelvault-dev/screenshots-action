// PixelVault "Upload Screenshots" GitHub Action.
//
// Zero external dependencies — runs on the runner's Node (uses the global fetch
// and Buffer). Globs screenshots, uploads them into one PixelVault collection
// (a CI run) via POST /v1/images/batch, and optionally posts/updates a sticky
// PR comment with the results. With `video-pattern`, test recordings (Playwright's
// video.webm, Cypress MP4s) are converted to MP4 with ffmpeg when needed, uploaded
// into the same collection via POST /v1/videos, and shown in the comment as their
// poster linked to a player (GitHub won't play a video hosted elsewhere).

import { readFileSync, readdirSync, appendFileSync, mkdtempSync } from "node:fs";
import { join, basename, relative } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const MAX_BATCH = 50; // server cap on images per /v1/images/batch request
const MAX_DIRECT_VIDEO_BYTES = 100_000_000; // larger videos need the multipart API
// The batch endpoint signs private screenshots for 7 days by default, but POST /v1/videos
// signs for 1 hour, so a blank `sign-expires-in` sends this for recordings: the comment's
// screenshots and recordings then stop working at the same time.
const DEFAULT_SIGN_EXPIRES_IN = String(7 * 24 * 60 * 60);
const MARKER_PREFIX = "<!-- pixelvault-upload-screenshots";

/** The hidden comment marker: one per PR by default, one per `comment-key` when set. */
function commentMarker(key) {
  const safe = key.replace(/[^A-Za-z0-9._-]+/g, "-");
  return safe ? `${MARKER_PREFIX}:${safe} -->` : `${MARKER_PREFIX} -->`;
}

function input(name, def = "") {
  const v = process.env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`];
  return v === undefined || v === "" ? def : v;
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${name}=${value}\n`);
}

function notice(msg) {
  console.log(`::notice::${msg}`);
}
function warn(msg) {
  console.log(`::warning::${msg}`);
}
function fail(msg) {
  console.log(`::error::${msg}`);
  process.exit(1);
}

/** Compile a filename glob (`*`, `?`) to an anchored regex. */
function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

/** Recursively collect file paths under `dir`. Returns [] if `dir` is missing. */
function walk(dir) {
  let out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function readEvent() {
  try {
    return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return null;
  }
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function upsertPrComment({ owner, repo, prNumber, token, marker, body }) {
  const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "pixelvault-upload-screenshots",
    "Content-Type": "application/json",
  };
  try {
    const listRes = await fetch(
      `${api}/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`,
      { headers }
    );
    const comments = listRes.ok ? await listRes.json() : [];
    const existing = Array.isArray(comments)
      ? comments.find((c) => typeof c.body === "string" && c.body.includes(marker))
      : null;

    const payload = JSON.stringify({ body });
    const res = existing
      ? await fetch(`${api}/repos/${owner}/${repo}/issues/comments/${existing.id}`, {
          method: "PATCH",
          headers,
          body: payload,
        })
      : await fetch(`${api}/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
          method: "POST",
          headers,
          body: payload,
        });
    if (!res.ok) warn(`Could not post PR comment (${res.status}).`);
    else notice(`${existing ? "Updated" : "Posted"} PR comment.`);
  } catch (err) {
    warn(`PR comment failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Public img.pixelvault.dev image/MP4 paths have a share page at
// pixelvault.dev/i/<same path>. Signed (?token=), private (cp/), custom-domain
// and other URLs don't, so they return null and keep linking to the raw file.
const SHARE_PATH_RE =
  /^https:\/\/img\.pixelvault\.dev\/([A-Za-z0-9_-]{1,64})\/(?:(c\/[A-Za-z0-9_-]{1,64}|[A-Za-z0-9_-]{1,64})\/)?([A-Za-z0-9_-]{1,64})\.(png|jpe?g|gif|webp|avif|mp4)$/;

function shareUrl(url) {
  if (typeof url !== "string" || !SHARE_PATH_RE.test(url)) return null;
  const path = url.slice("https://img.pixelvault.dev/".length);
  return `https://pixelvault.dev/i/${path}?utm_source=share&utm_medium=markdown&utm_campaign=screenshots-action`;
}

/**
 * PR-ready Markdown for a video (same format as the PixelVault CLI and MCP server):
 * the poster linked to the share page's player, then a play link and the raw MP4.
 * Signed and custom-domain URLs have no share page, so both links go to the file.
 */
function videoMarkdown(label, url, posterUrl) {
  const page = shareUrl(url);
  const target = page ?? url;
  const play = `▶ [Play ${label}](<${target}>)` + (page ? ` · [MP4](<${url}>)` : "");
  return posterUrl ? `[![${label}](<${posterUrl}>)](<${target}>)\n${play}` : play;
}

const markdownLabel = (text) => text.replace(/[[\]\\|]/g, "");

function renderComment({ marker, uploaded, videos, failed, collectionId, collectionName }) {
  const lines = [marker];
  if (uploaded.length) {
    const rows = uploaded
      .map((it) => {
        const src = it.branded_url || it.url;
        // A custom domain is the customer's own brand: link to it, not the share page.
        const href = it.branded_url || shareUrl(it.url) || it.url;
        return `| \`${it.filename}\` | [![${it.filename}](${src})](${href}) |`;
      })
      .join("\n");
    lines.push("### 📸 PixelVault screenshots", "", "| Screenshot | Preview |", "| --- | --- |", rows, "");
  }
  if (videos.length) {
    const rows = videos
      .map((it) => {
        const label = markdownLabel(it.label);
        // Table cells can't hold a line break, so the two Markdown lines join with <br>.
        const cell = videoMarkdown(label, it.branded_url || it.url, it.poster_url).replace("\n", "<br>");
        return `| \`${label}\` | ${cell} |`;
      })
      .join("\n");
    lines.push("### 🎬 Recordings", "", "| Recording | Preview |", "| --- | --- |", rows, "");
  }
  const counts = videos.length
    ? `${uploaded.length} screenshot(s), ${videos.length} recording(s)`
    : `${uploaded.length} uploaded`;
  const failLine = failed.length
    ? `\n\n<sub>⚠️ ${failed.length} failed: ${failed
        .map((f) => `\`${f.filename}\` (${f.error})`)
        .join(", ")}</sub>`
    : "";
  lines.push(`<sub>${counts} · collection \`${markdownLabel(collectionName)}\` (\`${collectionId}\`)</sub>${failLine}`);
  return lines.join("\n");
}

/** True when `cmd versionFlag` runs (ffmpeg takes -version, apt-get only --version). */
const hasCommand = (cmd, versionFlag = "-version") => spawnSync(cmd, [versionFlag], { stdio: "ignore" }).status === 0;

let ffmpegReady = null;
/** ffmpeg on PATH, else installed with apt on Linux runners (GitHub's images don't ship it). */
function ensureFfmpeg() {
  if (ffmpegReady === null) {
    ffmpegReady = hasCommand("ffmpeg");
    if (!ffmpegReady && process.platform === "linux" && hasCommand("apt-get", "--version")) {
      notice("Installing ffmpeg to convert recordings to MP4…");
      const apt = (args) =>
        spawnSync("sudo", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", ...args], { stdio: ["ignore", "ignore", "inherit"] })
          .status === 0;
      ffmpegReady = apt(["update", "-qq"]) && apt(["install", "-y", "-qq", "--no-install-recommends", "ffmpeg"]) && hasCommand("ffmpeg");
    }
  }
  if (!ffmpegReady) throw new Error("needs ffmpeg to convert it to MP4; install ffmpeg before this step");
}

let workDir = null;
/** An H.264/AAC fast-start MP4 for `file`: MP4s go as they are, anything else through ffmpeg. */
function toMp4(file, index) {
  if (/\.mp4$/i.test(file)) return file;
  ensureFfmpeg();
  workDir ||= mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "pixelvault-"));
  const out = join(workDir, `${index}.mp4`);
  const result = spawnSync(
    "ffmpeg",
    [
      "-nostdin", "-y", "-v", "error", "-i", file,
      "-map", "0:v:0", "-map", "0:a?",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
      // H.264 needs even dimensions; Playwright's default 800x450 is fine, odd viewports are not.
      // setsar=1 keeps square pixels, so 801x451 plays as 800x450 rather than 799x450.
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1",
      "-c:a", "aac", "-b:a", "96k",
      "-movflags", "+faststart",
      out,
    ],
    { encoding: "utf8" }
  );
  if (result.status !== 0) throw new Error(`ffmpeg could not convert it: ${(result.stderr || "").trim().slice(0, 200)}`);
  return out;
}

/** JSON with every non-ASCII character escaped, so it can travel in an HTTP header. */
const asciiJson = (value) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

async function uploadVideo({ file, label, index, apiUrl, apiKey, collectionId, collectionName, visibility, expiresIn, signExpiresIn }) {
  const bytes = readFileSync(toMp4(file, index));
  if (bytes.length > MAX_DIRECT_VIDEO_BYTES) throw new Error("over 100 MB after conversion");
  const digest = sha256(bytes);
  // Same attempt + path + bytes replays the first upload instead of duplicating it;
  // a re-run attempt records new videos into the same collection.
  const key = `gha-${sha256(`${collectionName}:${process.env.GITHUB_RUN_ATTEMPT || "1"}:${label}:${digest}`).slice(0, 48)}`;
  const filename = `${label.replace(/[\\/]+/g, "-").replace(/\.[^.]+$/, "")}.mp4`;
  const res = await fetch(`${apiUrl}/v1/videos`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "video/mp4",
      "X-PixelVault-Filename": encodeURIComponent(filename),
      "X-PixelVault-Visibility": visibility,
      "X-PixelVault-Collection-Id": collectionId,
      "X-PixelVault-Metadata": asciiJson({ path: file }),
      "Idempotency-Key": key,
      "X-PixelVault-Content-SHA256": digest,
      ...(expiresIn ? { "X-PixelVault-Expires-In": expiresIn } : {}),
      ...(signExpiresIn ? { "X-PixelVault-Sign-Expires-In": signExpiresIn } : {}),
    },
    body: bytes,
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  return { label, ...body.data };
}

async function main() {
  const apiKey = input("api-key");
  if (!apiKey) fail("`api-key` is required.");

  const root = input("path", "test-results");
  const pattern = input("pattern", "*.png");
  const videoPatterns = input("video-pattern")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map(globToRegExp);
  const type = input("collection-type", "ci_build");
  const name = input("collection-name") || `gh-${process.env.GITHUB_RUN_ID || "run"}`;
  const visibility = input("visibility", "private");
  const expiresIn = input("expires-in");
  const signExpiresIn = input("sign-expires-in");
  const videoSignExpiresIn = visibility === "private" ? signExpiresIn || DEFAULT_SIGN_EXPIRES_IN : "";
  const prComment = input("pr-comment", "true") === "true";
  const marker = commentMarker(input("comment-key"));
  const apiUrl = input("api-url", "https://api.pixelvault.dev").replace(/\/+$/, "");
  const token = process.env.GITHUB_TOKEN;

  const re = globToRegExp(pattern);
  const all = walk(root);
  const videoFiles = all.filter((f) => videoPatterns.some((v) => v.test(basename(f))));
  const files = all.filter((f) => re.test(basename(f)) && !videoFiles.includes(f));
  if (files.length === 0 && videoFiles.length === 0) {
    notice(`No files matched ${root} / ${pattern}${videoPatterns.length ? ` or ${input("video-pattern")}` : ""} — nothing to upload.`);
    setOutput("collection-id", "");
    setOutput("count", "0");
    setOutput("video-count", "0");
    return;
  }

  const [owner, repo] = (process.env.GITHUB_REPOSITORY || "/").split("/");
  const event = readEvent();
  const prNumber = event?.pull_request?.number ?? null;

  const metadata = {
    commit: process.env.GITHUB_SHA,
    branch: process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME,
    repo: process.env.GITHUB_REPOSITORY,
    run_id: process.env.GITHUB_RUN_ID,
    workflow: process.env.GITHUB_WORKFLOW,
    actor: process.env.GITHUB_ACTOR,
    ...(prNumber ? { pr_number: prNumber } : {}),
  };

  const collection = { type, name, visibility, metadata };
  if (expiresIn) collection.expires_in = Number(expiresIn);
  if (signExpiresIn) collection.sign_expires_in = Number(signExpiresIn);

  let collectionId = "";
  const uploaded = [];
  const videos = [];
  const failed = [];

  // Videos join the collection by id, so create (or reuse) it up front. The image
  // batch below upserts the same (type, name) row.
  if (videoFiles.length) {
    const { sign_expires_in: _signOnly, ...fields } = collection;
    let res;
    try {
      res = await fetch(`${apiUrl}/v1/collections`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(fields),
      });
    } catch (err) {
      fail(`Collection request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      fail(`Could not create the collection (${res.status}): ${text.slice(0, 500)}`);
    }
    collectionId = (await res.json())?.data?.id || "";
  }

  for (const group of chunk(files, MAX_BATCH)) {
    const images = group.map((f) => ({
      data: readFileSync(f).toString("base64"),
      filename: basename(f),
      metadata: { path: f },
    }));

    let res;
    try {
      res = await fetch(`${apiUrl}/v1/images/batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ collection, images }),
      });
    } catch (err) {
      fail(`Batch request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      fail(`Batch upload failed (${res.status}): ${text.slice(0, 500)}`);
    }
    const body = await res.json();
    collectionId = body?.data?.collection_id || collectionId;
    for (const item of body?.data?.items ?? []) {
      if (item.ok) uploaded.push(item);
      else failed.push(item);
    }
  }

  for (const [index, file] of videoFiles.entries()) {
    const label = relative(root, file) || basename(file);
    try {
      videos.push(
        await uploadVideo({
          file,
          label,
          index,
          apiUrl,
          apiKey,
          collectionId,
          collectionName: name,
          visibility,
          expiresIn,
          signExpiresIn: videoSignExpiresIn,
        })
      );
    } catch (err) {
      failed.push({ filename: label, error: err instanceof Error ? err.message : String(err) });
    }
  }

  setOutput("collection-id", collectionId);
  setOutput("count", String(uploaded.length));
  setOutput("video-count", String(videos.length));
  notice(
    `Uploaded ${uploaded.length} screenshot(s)${videoFiles.length ? ` and ${videos.length} recording(s)` : ""}${
      failed.length ? `, ${failed.length} failed` : ""
    } → collection ${collectionId}`
  );

  if (uploaded.length + videos.length === 0) {
    fail(`Nothing was uploaded (all items failed): ${failed.map((f) => `${f.filename}: ${f.error}`).join("; ")}`);
  }

  if (prComment && prNumber && token) {
    await upsertPrComment({
      owner,
      repo,
      prNumber,
      token,
      marker,
      body: renderComment({ marker, uploaded, videos, failed, collectionId, collectionName: name }),
    });
  } else if (prComment && !prNumber) {
    notice("No pull request in context — skipping PR comment.");
  }
}

main().catch((err) => fail(err instanceof Error ? err.stack || err.message : String(err)));
