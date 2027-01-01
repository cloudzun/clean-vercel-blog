#!/usr/bin/env node
"use strict";

const https = require("https");
const http = require("http");
const dns = require("dns");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

// ========== CLI 参数解析 ==========
const args = process.argv.slice(2);
const FLAGS = {
  dryRun: args.includes("--dry-run"),
  ignoreSeen: args.includes("--ignore-seen"),
  noCommit: args.includes("--no-commit"),
  collectOnly: args.includes("--collect-only"),
};

// ========== 配置项 ==========
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const LOG_FILE = path.join(ROOT_DIR, ".github", "hn-digest.log");
const SEEN_FILE = path.join(ROOT_DIR, "data", "seen-urls.json");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const GEMINI_BRIEF_MODEL = process.env.GEMINI_BRIEF_MODEL || "gemini-3.5-flash-lite";
const GEMINI_THINKING_LEVEL = (process.env.GEMINI_THINKING_LEVEL || "LOW").toUpperCase();
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || "";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const USE_GEMINI = Boolean(GEMINI_API_KEY);
const AI_LABEL = USE_GEMINI
  ? `Gemini (${GEMINI_MODEL} / ${GEMINI_BRIEF_MODEL})`
  : "DeepSeek V4 Flash";

const MAX_BODY_SIZE = 1024 * 1024; // 1MB
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10000;
const SEEN_RETENTION_DAYS = 14;
const USER_AGENT = "Mozilla/5.0 (compatible; HuaQloudTechDigest/2.0)";

const BLOCKED_HN_DOMAINS = new Set([
  "xkcd.com",
  "www.xkcd.com",
  "imgur.com",
  "i.imgur.com",
  "i.redd.it",
  "smbc-comics.com",
  "www.smbc-comics.com",
]);

const CN_TECH_KEYWORD_RE =
  /DeepSeek|深度求索|通义|千问|Qwen|阿里云|钉钉|夸克|豆包|扣子|Coze|火山引擎|Trae|字节跳动|混元|元宝|腾讯云|微信|华为|盘古|昇腾|鸿蒙|文心|百度|智谱|GLM|Kimi|月之暗面|MiniMax|阶跃星辰|讯飞|大模型|智能体|Agent|AI|开源|MCP|具身|算力|编程|WorkBuddy|CodeBuddy|Cowork|FDE|前沿部署|前线部署|Claude Code|Cursor|Codex|OpenCode|Vibe Coding|SKILL|飞书|办公自动化|数字员工|评测|本体/i;
const ITHOME_EXCLUDE_RE =
  /逆水寒|王者荣耀|原神|拼豆|皮肤|手游|车展|新车|续航|手机壳|降价|优惠|促销|抽奖|外卖/i;
const OSCHINA_EXCLUDE_RE = /低代码|数据中台|接口发布平台|管理后台|建站/i;
const SSPAI_KEYWORD_RE = /AI|应用|自动化|效率|工具|Agent|开发|工作流|模型|智能体|MCP|Claude|Gemini|GPT|WorkBuddy|Cowork|Claude Code|Cursor|Vibe Coding|飞书|办公自动化|数字员工|SKILL|Notion|Excel|PPT/i;

const RSS_SOURCES = [
  // 国内实用性与原生大厂动态
  { name: "量子位", url: "https://www.qbitai.com/feed", region: "cn", maxItems: 6, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "IT之家", url: "https://www.ithome.com/rss/", region: "cn", maxItems: 8, windowHours: 48, filterRe: CN_TECH_KEYWORD_RE, excludeRe: ITHOME_EXCLUDE_RE },
  { name: "InfoQ 中国", url: "https://www.infoq.cn/feed", region: "cn", maxItems: 4, windowHours: 48, filterRe: CN_TECH_KEYWORD_RE, excludeRe: null },
  { name: "开源中国", url: "https://www.oschina.net/news/rss", region: "cn", maxItems: 5, windowHours: 48, filterRe: null, excludeRe: OSCHINA_EXCLUDE_RE },
  { name: "少数派", url: "https://sspai.com/feed", region: "cn", maxItems: 4, windowHours: 48, filterRe: SSPAI_KEYWORD_RE, excludeRe: null },
  { name: "阮一峰周刊", url: "https://www.ruanyifeng.com/blog/atom.xml", region: "cn", maxItems: 1, windowHours: 72, filterRe: null, excludeRe: null },
  // 国际 AI 实验室、深度前瞻与工程平台一手源
  { name: "OpenAI", url: "https://openai.com/news/rss.xml", region: "global", maxItems: 3, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "DeepMind", url: "https://deepmind.google/blog/rss.xml", region: "global", maxItems: 2, windowHours: 72, filterRe: null, excludeRe: null },
  { name: "Google AI", url: "https://blog.google/technology/ai/rss/", region: "global", maxItems: 3, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "Hugging Face", url: "https://huggingface.co/blog/feed.xml", region: "global", maxItems: 3, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "Vercel", url: "https://vercel.com/atom", region: "global", maxItems: 3, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "GitHub Blog", url: "https://github.blog/feed/", region: "global", maxItems: 3, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "Cloudflare", url: "https://blog.cloudflare.com/rss/", region: "global", maxItems: 3, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "Martin Fowler", url: "https://martinfowler.com/feed.atom", region: "global", maxItems: 2, windowHours: 96, filterRe: null, excludeRe: null },
  { name: "Eugene Yan", url: "https://eugeneyan.com/rss/", region: "global", maxItems: 2, windowHours: 96, filterRe: null, excludeRe: null },
  { name: "Hamel Husain", url: "https://hamel.dev/index.xml", region: "global", maxItems: 2, windowHours: 96, filterRe: null, excludeRe: null },
  { name: "Simon Willison", url: "https://simonwillison.net/atom/everything/", region: "global", maxItems: 4, windowHours: 48, filterRe: null, excludeRe: null },
  { name: "Latent Space", url: "https://www.latent.space/feed", region: "global", maxItems: 2, windowHours: 72, filterRe: null, excludeRe: null },
  { name: "Interconnects", url: "https://www.interconnects.ai/feed", region: "global", maxItems: 2, windowHours: 72, filterRe: null, excludeRe: null },
];

const GITHUB_RELEASE_REPOS = [
  { repo: "langgenius/dify", label: "Dify", region: "cn" },
  { repo: "CherryHQ/cherry-studio", label: "Cherry Studio", region: "cn" },
  { repo: "labring/FastGPT", label: "FastGPT", region: "cn" },
  { repo: "bytedance/deer-flow", label: "ByteDance DeerFlow", region: "cn" },
  { repo: "coze-dev/coze-studio", label: "Coze Studio", region: "cn" },
  { repo: "infiniflow/ragflow", label: "RAGFlow", region: "cn" },
  { repo: "n8n-io/n8n", label: "n8n", region: "global" },
  { repo: "anthropics/claude-code", label: "Claude Code", region: "global" },
  { repo: "openai/codex", label: "OpenAI Codex", region: "global" },
  { repo: "cline/cline", label: "Cline", region: "global" },
  { repo: "anomalyco/opencode", label: "OpenCode", region: "global" },
  { repo: "obra/superpowers", label: "Superpowers Skills", region: "global" },
  { repo: "promptfoo/promptfoo", label: "Promptfoo Evals", region: "global" },
  { repo: "browser-use/browser-use", label: "Browser Use", region: "global" },
  { repo: "modelcontextprotocol/servers", label: "MCP Servers", region: "global" },
  { repo: "ollama/ollama", label: "Ollama", region: "global" },
];

// ========== 时间工具 ==========
function getBeijingTimeInfo(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = map.hour === "24" ? "00" : map.hour;
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const timeStr = `${hour}:${map.minute}:${map.second}`;
  return {
    dateStr,
    isoTime: `${dateStr}T${timeStr}+08:00`,
    displayTime: `${dateStr} ${timeStr} (UTC+8)`,
  };
}

// ========== 日志工具 ==========
function log(level, message, data = null) {
  const prefix = { INFO: "ℹ️ ", WARN: "⚠️ ", ERROR: "❌", SUCCESS: "✅" }[level] || "";
  console.log(`${prefix} ${message}`);
  if (FLAGS.dryRun || FLAGS.collectOnly) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(
      LOG_FILE,
      JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...(data ? { data } : {}) }) + "\n",
      "utf8"
    );
  } catch (_) {}
}

// ========== 文本与 URL 清洗工具 ==========
function decodeHtmlEntities(str = "") {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

function stripHtmlToText(html = "") {
  return decodeHtmlEntities(String(html))
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(p|div|li|br|h[1-6]|tr|blockquote|section|article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\uFFFD/g, "")
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sanitizeMarkdown(text = "") {
  return String(text)
    .replace(/\uFFFD/g, "")
    // 修复部分模型偶发的中文字间插空格现象（如 "免 费 公 共" -> "免费公共"）
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, "$1")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeUrl(rawUrl = "") {
  try {
    const u = new URL(String(rawUrl).trim());
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const dropParams = ["ref", "spm", "from", "source", "fbclid", "gclid", "mc_cid", "mc_eid"];
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^utm_/i.test(k) || dropParams.includes(k.toLowerCase())) {
        u.searchParams.delete(k);
      }
    }
    const qs = u.searchParams.toString();
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${host}${pathname}${qs ? `?${qs}` : ""}`;
  } catch (_) {
    return String(rawUrl || "").trim().toLowerCase();
  }
}

// ========== 跨日去重存储 ==========
function loadSeenStore(todayStr) {
  let raw = { updatedAt: "", items: {} };
  try {
    if (fs.existsSync(SEEN_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"));
      if (parsed && typeof parsed.items === "object" && !Array.isArray(parsed.items)) {
        raw = parsed;
      }
    }
  } catch (_) {}

  const cutoffMs = Date.parse(`${todayStr}T00:00:00Z`) - SEEN_RETENTION_DAYS * 86400000;
  const pruned = {};
  for (const [key, dateVal] of Object.entries(raw.items || {})) {
    const ts = Date.parse(`${String(dateVal)}T00:00:00Z`);
    if (Number.isFinite(ts) && ts >= cutoffMs) {
      pruned[key] = String(dateVal);
    }
  }
  return pruned;
}

function saveSeenStore(seenMap, todayStr) {
  try {
    fs.mkdirSync(path.dirname(SEEN_FILE), { recursive: true });
    fs.writeFileSync(
      SEEN_FILE,
      JSON.stringify({ updatedAt: todayStr, items: seenMap }, null, 2) + "\n",
      "utf8"
    );
  } catch (err) {
    log("WARN", `保存去重记录失败: ${err.message}`);
  }
}

// ========== SSRF 防护与安全 HTTP 抓取 ==========
function isPrivateIP(ip) {
  if (!ip) return true;
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    return v === "::1" || v.startsWith("fc") || v.startsWith("fd") || /^fe[89ab]/.test(v) || v.startsWith("::ffff:");
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4) return true;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  return false;
}

function isSafeUrl(url) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return resolve(false);
      const h = u.hostname.toLowerCase();
      if (
        h === "localhost" ||
        h.endsWith(".localhost") ||
        h.endsWith(".local") ||
        h.endsWith(".internal") ||
        h.endsWith(".localdomain")
      ) {
        return resolve(false);
      }
      dns.lookup(u.hostname, { family: 4 }, (err, addr) => {
        if (err) return resolve(false);
        resolve(!isPrivateIP(addr));
      });
    } catch (_) {
      resolve(false);
    }
  });
}

async function fetchTextSafe(url, { timeoutMs = FETCH_TIMEOUT_MS, headers = {}, checkSsrf = true } = {}) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (checkSsrf && !(await isSafeUrl(current))) return null;
    const res = await fetch(current, {
      headers: { "User-Agent": USER_AGENT, ...headers },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) return null;
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) return null;
    const reader = res.body?.getReader();
    if (!reader) return (await res.text()).slice(0, MAX_BODY_SIZE);
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
      if (total >= MAX_BODY_SIZE) {
        reader.cancel().catch(() => {});
        break;
      }
    }
    return Buffer.concat(chunks).toString("utf8").slice(0, MAX_BODY_SIZE);
  }
  return null;
}

async function fetchJsonSafe(url, { timeoutMs = FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ========== 纯 Node RSS / Atom 解析器 ==========
function extractTagText(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
    const m = block.match(re);
    if (m && m[1]) {
      return decodeHtmlEntities(m[1]).trim();
    }
  }
  return "";
}

function extractAtomLink(block) {
  const linkTags = block.match(/<link\b[^>]*>/gi) || [];
  let fallback = "";
  for (const tag of linkTags) {
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const relMatch = tag.match(/\brel\s*=\s*["']([^"']+)["']/i);
    const rel = relMatch ? relMatch[1].toLowerCase() : "";
    if (!rel || rel === "alternate") return decodeHtmlEntities(hrefMatch[1]).trim();
    if (!fallback) fallback = decodeHtmlEntities(hrefMatch[1]).trim();
  }
  return extractTagText(block, ["link", "guid"]) || fallback;
}

function parseFeedXml(xml) {
  if (!xml) return [];
  const items = [];
  const rssMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  if (rssMatches.length > 0) {
    for (const block of rssMatches) {
      const title = stripHtmlToText(extractTagText(block, ["title"]));
      const link = decodeHtmlEntities(extractTagText(block, ["link", "guid"])).trim();
      const pubRaw = extractTagText(block, ["pubDate", "dc:date", "published", "updated"]);
      const rawBody = extractTagText(block, ["content:encoded", "description", "summary"]);
      const summary = stripHtmlToText(rawBody).slice(0, 2200);
      const ts = pubRaw ? Date.parse(pubRaw) : NaN;
      if (title && /^https?:\/\//i.test(link)) {
        items.push({ title, url: link, publishedAt: Number.isFinite(ts) ? ts : 0, summary });
      }
    }
    return items;
  }

  const atomMatches = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const block of atomMatches) {
    const title = stripHtmlToText(extractTagText(block, ["title"]));
    const link = extractAtomLink(block);
    const pubRaw = extractTagText(block, ["published", "updated"]);
    const rawBody = extractTagText(block, ["content", "summary"]);
    const summary = stripHtmlToText(rawBody).slice(0, 2200);
    const ts = pubRaw ? Date.parse(pubRaw) : NaN;
    if (title && /^https?:\/\//i.test(link)) {
      items.push({ title, url: link, publishedAt: Number.isFinite(ts) ? ts : 0, summary });
    }
  }
  return items;
}

// ========== Stage 1: 多源采集 ==========
async function fetchRssSource(src, nowMs) {
  const xml = await fetchTextSafe(src.url, { timeoutMs: 10000, checkSsrf: false });
  if (!xml) return [];
  const parsed = parseFeedXml(xml);
  const windowHrs = src.windowHours || 48;
  const cutoffPrimary = nowMs - windowHrs * 3600 * 1000;
  const cutoffFallback = nowMs - Math.max(windowHrs, 72) * 3600 * 1000;

  let filtered = parsed.filter((item) => item.publishedAt === 0 || item.publishedAt >= cutoffPrimary);
  if (filtered.length === 0) {
    filtered = parsed.filter((item) => item.publishedAt >= cutoffFallback).slice(0, 2);
  }
  if (src.filterRe) {
    filtered = filtered.filter((item) => src.filterRe.test(`${item.title} ${item.summary.slice(0, 300)}`));
  }
  if (src.excludeRe) {
    filtered = filtered.filter((item) => !src.excludeRe.test(`${item.title} ${item.summary.slice(0, 200)}`));
  }

  return filtered.slice(0, src.maxItems).map((item) => ({
    dedupKey: normalizeUrl(item.url),
    title: item.title,
    url: item.url,
    hnId: null,
    hnUrl: null,
    kids: [],
    score: 0,
    comments: 0,
    region: src.region,
    sources: [src.name],
    sourceUrls: { [src.name]: item.url },
    feedSummary: item.summary,
    publishedAt: item.publishedAt || nowMs,
  }));
}

async function fetchGitHubReleases(nowMs) {
  const cutoff72 = nowMs - 72 * 3600 * 1000;
  const headers = GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {};
  const results = await Promise.allSettled(
    GITHUB_RELEASE_REPOS.map(async ({ repo, label, region }) => {
      const releases = await fetchJsonSafe(`https://api.github.com/repos/${repo}/releases?per_page=5`, {
        timeoutMs: 8000,
        headers,
      });
      if (!Array.isArray(releases)) return null;
      const valid = releases.find((r) => {
        if (!r || r.draft || r.prerelease) return false;
        const tag = String(r.tag_name || "");
        if (/nightly|alpha|beta|rc\b/i.test(tag)) return false;
        const pub = Date.parse(r.published_at || "");
        return Number.isFinite(pub) && pub >= cutoff72;
      });
      if (!valid) return null;
      const url = valid.html_url;
      const bodyText = String(valid.body || "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/\r/g, "")
        .trim()
        .slice(0, 2200);
      return {
        dedupKey: normalizeUrl(url),
        title: `${label} 发布 ${valid.tag_name}${valid.name && valid.name !== valid.tag_name ? ` (${valid.name})` : ""}`,
        url,
        hnId: null,
        hnUrl: null,
        kids: [],
        score: 0,
        comments: 0,
        region,
        sources: ["GitHub Release"],
        sourceUrls: { "GitHub Release": url },
        feedSummary: bodyText,
        publishedAt: Date.parse(valid.published_at),
      };
    })
  );
  return results
    .filter((r) => r.status === "fulfilled" && r.value)
    .map((r) => r.value);
}

async function fetchHackerNewsCandidates(nowMs) {
  const ids = await fetchJsonSafe("https://hacker-news.firebaseio.com/v0/topstories.json", { timeoutMs: 10000 });
  if (!Array.isArray(ids)) return [];
  const top25 = ids.slice(0, 25);
  const items = await Promise.allSettled(
    top25.map((id) => fetchJsonSafe(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { timeoutMs: 8000 }))
  );

  const stories = [];
  for (const res of items) {
    if (res.status !== "fulfilled" || !res.value) continue;
    const s = res.value;
    if (!s.title || s.type === "job" || s.deleted || s.dead) continue;
    const hnUrl = `https://news.ycombinator.com/item?id=${s.id}`;
    const hasUrl = Boolean(s.url);

    if (hasUrl) {
      try {
        const host = new URL(s.url).hostname.toLowerCase();
        if (BLOCKED_HN_DOMAINS.has(host)) continue;
      } catch (_) {
        continue;
      }
    } else {
      // 保留高质量 Ask HN / Show HN 纯文本讨论贴
      if (!s.text || Number(s.score || 0) < 80) continue;
    }

    const targetUrl = s.url || hnUrl;
    stories.push({
      dedupKey: normalizeUrl(targetUrl),
      title: s.title,
      url: targetUrl,
      hnId: s.id,
      hnUrl,
      kids: Array.isArray(s.kids) ? s.kids.slice(0, 12) : [],
      score: Number(s.score || 0),
      comments: Number(s.descendants || 0),
      region: "global",
      sources: ["Hacker News"],
      sourceUrls: { "Hacker News": hnUrl },
      feedSummary: s.text ? stripHtmlToText(s.text).slice(0, 1500) : "",
      publishedAt: s.time ? s.time * 1000 : nowMs,
    });
  }

  stories.sort((a, b) => b.score - a.score);
  return stories.slice(0, 15);
}

async function fetchLobstersCandidates(nowMs) {
  const list = await fetchJsonSafe("https://lobste.rs/hottest.json", { timeoutMs: 10000 });
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && item.title && item.url)
    .slice(0, 8)
    .map((item) => ({
      dedupKey: normalizeUrl(item.url),
      title: item.title,
      url: item.url,
      hnId: null,
      hnUrl: null,
      kids: [],
      score: Number(item.score || 0),
      comments: Number(item.comment_count || 0),
      region: "global",
      sources: ["Lobste.rs"],
      sourceUrls: { "Lobste.rs": item.comments_url || item.short_id_url || item.url },
      feedSummary: Array.isArray(item.tags) && item.tags.length > 0 ? `标签: ${item.tags.join(", ")}` : "",
      publishedAt: item.created_at ? Date.parse(item.created_at) : nowMs,
    }));
}

async function collectAllCandidates(seenMap) {
  const nowMs = Date.now();
  const tasks = [
    ...RSS_SOURCES.map(async (src) => ({ name: src.name, items: await fetchRssSource(src, nowMs) })),
    fetchGitHubReleases(nowMs).then((items) => ({ name: "GitHub Release", items })),
    fetchHackerNewsCandidates(nowMs).then((items) => ({ name: "Hacker News", items })),
    fetchLobstersCandidates(nowMs).then((items) => ({ name: "Lobste.rs", items })),
  ];

  const settled = await Promise.allSettled(tasks);
  const rawList = [];
  const sourceStats = [];

  for (const res of settled) {
    if (res.status === "fulfilled") {
      const { name, items } = res.value;
      sourceStats.push(`${name}:${items.length}`);
      rawList.push(...items);
    } else {
      sourceStats.push(`失败(${res.reason?.message || "err"})`);
    }
  }
  log("INFO", `各来源采集统计: ${sourceStats.join(" | ")}`);

  // 按标准化 URL 合并共振条目，并过滤跨日去重
  const byKey = new Map();
  let skippedSeen = 0;
  for (const item of rawList) {
    if (!FLAGS.ignoreSeen && seenMap[item.dedupKey]) {
      skippedSeen += 1;
      continue;
    }
    const existing = byKey.get(item.dedupKey);
    if (!existing) {
      byKey.set(item.dedupKey, item);
    } else {
      for (const s of item.sources) {
        if (!existing.sources.includes(s)) existing.sources.push(s);
      }
      Object.assign(existing.sourceUrls, item.sourceUrls);
      if (item.hnId && !existing.hnId) {
        existing.hnId = item.hnId;
        existing.hnUrl = item.hnUrl;
        existing.kids = item.kids;
        existing.score = item.score;
        existing.comments = item.comments;
      } else {
        existing.score = Math.max(existing.score, item.score);
        existing.comments = Math.max(existing.comments, item.comments);
      }
      if ((item.feedSummary || "").length > (existing.feedSummary || "").length) {
        existing.feedSummary = item.feedSummary;
      }
    }
  }

  const merged = Array.from(byKey.values());
  log("SUCCESS", `Stage 1 完成: 原始 ${rawList.length} 条，去重过滤历史 ${skippedSeen} 条，进入初筛 ${merged.length} 条`);
  return { candidates: merged, sourceStats };
}

// ========== Stage 3 辅助: 富化正文 + HN 评论 + GitHub README ==========
function fetchTwitterContent(url) {
  return new Promise((resolve) => {
    try {
      const match = url.match(/\/status\/(\d+)/);
      if (!match) return resolve(null);
      const apiUrl = `https://api.fxtwitter.com/status/${match[1]}`;
      const req = https.get(apiUrl, { headers: { "User-Agent": USER_AGENT }, timeout: 10000 }, (res) => {
        res.setEncoding("utf8");
        let data = "";
        res.on("data", (c) => { data += c; });
        res.on("end", () => {
          try {
            const tweet = JSON.parse(data).tweet;
            if (tweet && tweet.text) {
              return resolve(`@${tweet.author?.screen_name || "unknown"}: ${tweet.text}`);
            }
          } catch (_) {}
          resolve(null);
        });
      });
      req.on("error", () => resolve(null));
      req.on("timeout", () => { req.destroy(); resolve(null); });
    } catch (_) {
      resolve(null);
    }
  });
}

async function fetchGitHubRepoContext(url) {
  const m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, "");
  if (["topics", "explore", "trending", "orgs", "users", "settings"].includes(owner.toLowerCase())) return null;
  const headers = GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {};
  try {
    const [info, readmeText] = await Promise.all([
      fetchJsonSafe(`https://api.github.com/repos/${owner}/${repo}`, { timeoutMs: 8000, headers }).catch(() => null),
      fetchTextSafe(`https://api.github.com/repos/${owner}/${repo}/readme`, {
        timeoutMs: 8000,
        headers: { ...headers, Accept: "application/vnd.github.raw+json" },
        checkSsrf: false,
      }).catch(() => null),
    ]);
    const parts = [];
    if (info) {
      parts.push(`GitHub 仓库: ${info.full_name} (⭐ ${info.stargazers_count || 0}, 语言: ${info.language || "未知"})`);
      if (info.description) parts.push(`简介: ${info.description}`);
    }
    if (readmeText) {
      parts.push(`README 节选:\n${readmeText.replace(/\r/g, "").slice(0, 3800)}`);
    }
    return parts.length > 0 ? parts.join("\n") : null;
  } catch (_) {
    return null;
  }
}

async function fetchArticleContent(url) {
  if (!url) return null;
  if (/https?:\/\/(www\.)?(twitter\.com|x\.com)\/[^/]+\/status\/\d+/i.test(url)) {
    const tw = await fetchTwitterContent(url);
    if (tw) return tw;
  }
  if (/^https?:\/\/github\.com\/[^/]+\/[^/#?]+\/?$/i.test(url)) {
    const gh = await fetchGitHubRepoContext(url);
    if (gh) return gh;
  }
  if (/\.(pdf|png|jpe?g|gif|webp|mp4|zip)$/i.test(url) || /youtube\.com|youtu\.be/i.test(url)) {
    return null;
  }
  const html = await fetchTextSafe(url, { timeoutMs: 9000, checkSsrf: true });
  if (!html) return null;

  // 优先提取 <article> 或 <main> 主体区域
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const primaryText = articleMatch ? stripHtmlToText(articleMatch[1]) : "";
  const mainText = mainMatch ? stripHtmlToText(mainMatch[1]) : "";
  let bodyText = primaryText.length > 400 ? primaryText : mainText.length > 400 ? mainText : stripHtmlToText(html);

  if (bodyText.length < 150) {
    const metaMatch =
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
    if (metaMatch && metaMatch[1]) {
      bodyText = decodeHtmlEntities(metaMatch[1]).trim();
    }
  }
  return bodyText.length > 80 ? bodyText.slice(0, 4500) : null;
}

async function fetchHNTopComments(kids = [], limit = 6) {
  if (!Array.isArray(kids) || kids.length === 0) return [];
  const res = await Promise.allSettled(
    kids.slice(0, 10).map((id) =>
      fetchJsonSafe(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { timeoutMs: 6000 })
    )
  );
  const out = [];
  for (const r of res) {
    if (r.status !== "fulfilled" || !r.value) continue;
    const c = r.value;
    if (c.deleted || c.dead || !c.text) continue;
    const clean = stripHtmlToText(c.text).replace(/\n+/g, " ").slice(0, 320);
    if (clean.length >= 25) {
      out.push(`${c.by || "user"}: ${clean}`);
    }
    if (out.length >= limit) break;
  }
  return out;
}

// ========== AI 调用与成本统计 ==========
const geminiUsage = {};

function recordGeminiUsage(modelName, usage) {
  if (!usage) return;
  if (!geminiUsage[modelName]) {
    geminiUsage[modelName] = { calls: 0, promptTokens: 0, outputTokens: 0, thoughtsTokens: 0 };
  }
  const u = geminiUsage[modelName];
  u.calls += 1;
  u.promptTokens += Number(usage.promptTokenCount ?? 0);
  u.outputTokens += Number(usage.candidatesTokenCount ?? 0);
  u.thoughtsTokens += Number(usage.thoughtsTokenCount ?? 0);
}

function estimateGeminiCostUsd(tracker = geminiUsage) {
  let totalPrompt = 0;
  let totalOutput = 0;
  let totalThoughts = 0;
  let totalUsd = 0;
  const details = [];

  for (const [modelName, u] of Object.entries(tracker)) {
    const isLite = /flash-lite/i.test(modelName);
    const inRate = isLite ? 0.3 : 0.75; // $/1M tokens (2026-12 标准/优惠价)
    const outRate = isLite ? 2.5 : 3.75; // $/1M tokens (含 thoughts)
    const billableOut = u.outputTokens + u.thoughtsTokens;
    const cost = (u.promptTokens / 1e6) * inRate + (billableOut / 1e6) * outRate;
    totalPrompt += u.promptTokens;
    totalOutput += u.outputTokens;
    totalThoughts += u.thoughtsTokens;
    totalUsd += cost;
    details.push(
      `${modelName}: ${u.calls}次, 输入 ${u.promptTokens}, 输出 ${u.outputTokens}${u.thoughtsTokens ? `+思考 ${u.thoughtsTokens}` : ""} ($${cost.toFixed(4)})`
    );
  }

  const totalTokens = totalPrompt + totalOutput + totalThoughts;
  const summaryText =
    totalTokens > 0
      ? `总计 ${totalTokens.toLocaleString("en-US")} tokens (输入 ${totalPrompt} / 输出 ${totalOutput} / 思考 ${totalThoughts}) · 预估 $${totalUsd.toFixed(4)}`
      : "暂无统计";
  return { totalPrompt, totalOutput, totalThoughts, totalTokens, totalUsd, details, summaryText };
}

const SYSTEM_PROMPT = `你是资深中文科技与 AI 应用情报编辑。输出规范：
1) 只用简体中文，直接输出正文，不要寒暄、元解释或“摘要：”前缀；
2) 严禁输出任何 Markdown 标题（# ## ### 等）或原始 HTML 标签；
3) 严格依据提供的原文、官方公告与社区评论归纳，绝不编造数字、版本号、日期或公司动作；
4) 聚焦产品能力、应用场景、工程价值与国内生态影响，避免空话套话。`;

async function callGeminiAPI(prompt, model, useThinking, { jsonMode = false, maxOutputTokens = 4096, systemPrompt = SYSTEM_PROMPT } = {}) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const shouldThink =
    !jsonMode &&
    useThinking &&
    !/flash-lite/i.test(model) &&
    GEMINI_THINKING_LEVEL &&
    GEMINI_THINKING_LEVEL !== "OFF";

  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: jsonMode ? 0.1 : 0.3,
      maxOutputTokens,
      ...(jsonMode ? { responseMimeType: "application/json" } : {}),
      ...(shouldThink ? { thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL } } : {}),
    },
  };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });

  const resText = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(resText);
  } catch (e) {
    throw { code: res.status || 500, message: `Gemini 响应解析失败: ${e.message}` };
  }

  if (!res.ok || parsed.error) {
    const errorMsg = parsed.error?.message || `HTTP ${res.status}`;
    if (res.status !== 429) {
      log("ERROR", `Gemini API 错误: ${res.status}: ${errorMsg}`);
    }
    throw { code: res.status, message: errorMsg };
  }

  if (parsed.usageMetadata) {
    recordGeminiUsage(model, parsed.usageMetadata);
  }

  return parsed.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
}

function callDeepSeekOnce(prompt, systemPrompt = SYSTEM_PROMPT) {
  return new Promise((innerResolve, innerReject) => {
    const data = JSON.stringify({
      model: "deepseek-v4-flash",
      max_tokens: 4000,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ],
    });
    const req = https.request(
      {
        hostname: "api.deepseek.com",
        port: 443,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${DEEPSEEK_API_KEY}`,
          "Content-Length": Buffer.byteLength(data),
        },
        timeout: 30000,
      },
      (res) => {
        res.setEncoding("utf8");
        let responseData = "";
        res.on("data", (chunk) => { responseData += chunk; });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(responseData);
            if (parsed.error) {
              innerReject({ code: res.statusCode, message: parsed.error.message || "Unknown error" });
            } else {
              innerResolve(parsed.choices?.[0]?.message?.content || "");
            }
          } catch (e) {
            innerReject({ code: 500, message: e.message });
          }
        });
      }
    );
    req.on("error", (err) => innerReject({ code: 0, message: err.message }));
    req.on("timeout", () => { req.destroy(); innerReject({ code: 0, message: "请求超时" }); });
    req.write(data);
    req.end();
  });
}

async function callAI(prompt, { model = GEMINI_MODEL, retries = 2, useThinking = true, jsonMode = false, maxOutputTokens = 4096, systemPrompt = SYSTEM_PROMPT } = {}) {
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const raw = USE_GEMINI
        ? await callGeminiAPI(prompt, model, useThinking, { jsonMode, maxOutputTokens, systemPrompt })
        : await callDeepSeekOnce(prompt, systemPrompt);
      return jsonMode ? raw.trim() : sanitizeMarkdown(raw);
    } catch (error) {
      if (error.code === 429 && attempt <= retries) {
        const waitTime = attempt * 10000 + 5000;
        log("WARN", `API 限流 (429)，等待 ${waitTime / 1000}s 重试 (${attempt}/${retries})`);
        await new Promise((r) => setTimeout(r, waitTime));
      } else if (attempt <= retries) {
        log("WARN", `API 错误，等待 2s 重试 (${attempt}/${retries}): ${error.message}`);
        await new Promise((r) => setTimeout(r, 2000));
      } else {
        log("ERROR", `API 调用最终失败: ${error.message}`);
        return "";
      }
    }
  }
  return "";
}

// ========== Stage 2: 双维筛选（全球前瞻 + 国内实用）与一手源优先 ==========
function fallbackSelectSections(candidates) {
  const cn = candidates.map((c, idx) => ({ c, idx })).filter((x) => x.c.region === "cn");
  const global = candidates.map((c, idx) => ({ c, idx })).filter((x) => x.c.region !== "cn");
  const used = new Set();
  const pick = (pool, count) => {
    const out = [];
    for (const item of pool) {
      if (used.has(item.idx)) continue;
      used.add(item.idx);
      out.push({ idx: item.idx, merged_indices: [], foresight: 4, practicality: 4 });
      if (out.length >= count) break;
    }
    return out;
  };
  const global_frontier = pick(global, 4);
  const cn_ecosystem = pick(cn, 3);
  const practical_tools = pick(
    [...candidates.map((c, idx) => ({ c, idx }))].filter(
      (x) => x.c.sources.includes("GitHub Release") || /release|v\d+\.|sdk|agent|tool|workflow|工作流/i.test(x.c.title)
    ),
    3
  );
  const quick_bites = pick([...global, ...cn], 8);
  return {
    global_frontier,
    cn_ecosystem,
    practical_tools,
    quick_bites,
    daily_tags: ["AI前沿", "Agent", "国内大厂", "工程实践"],
  };
}

async function screenAndAllocateSections(candidates) {
  const compactList = candidates.map((c, idx) => ({
    idx,
    sources: c.sources,
    region: c.region,
    title: c.title,
    score: c.score || undefined,
    comments: c.comments || undefined,
    snippet: (c.feedSummary || "").replace(/\s+/g, " ").slice(0, 140),
  }));

  const screenSystem = "你是兼具全球前沿视野与国内工程实用主义的科技日报主编，只输出合法 JSON，不输出任何额外说明或 Markdown 代码块。";
  const screenPrompt = `请从以下多源候选列表中筛选、去重并分配版块，用于今日《HuaQloud AI 与科技日报》。

核心选编原则（务必严格遵守）：
1. **前瞻性看海外一手（global_frontier）**：优先从 OpenAI、DeepMind、Google AI、Hugging Face、Vercel、GitHub Blog、Cloudflare、Simon Willison、Latent Space、Interconnects、Hacker News、Lobste.rs 挑选代表新模型能力、Agent 范式演进、开发平台升级、安全与协议拐点的**一手信息**。
2. **实用性看国内原生（cn_ecosystem）**：只收录**真正发生在中国大厂或国内团队的原生动态**（如 DeepSeek、通义千问/阿里云、字节豆包/扣子/火山、腾讯混元、华为昇腾、智谱、Kimi、无问芯穹等原生模型/算力/工具进展）。
3. **严禁二手转述霸占头条（Primary-Source-First）**：如果国内媒体（如 IT之家/量子位）仅仅是在转述或编译海外事件（例如 Google LiteRT、OpenAI 模型、Replit 收购、Anthropic、Mistral 等），**绝对不要**将其放进 cn_ecosystem，也不要让二手中文报道替代海外一手原文；请以海外一手来源/HN 为主条目 idx，把二手中文报道放入 merged_indices（或直接忽略）。
4. **实用工具与版本（practical_tools）**：挑选今天直接可上手的开源 Release（Claude Code、OpenAI Codex、Cline、OpenCode、Superpowers、Promptfoo、Browser Use、Dify、n8n、MCP、Ollama 等）、实战工作流或深度工程复盘（中外均可）。
5. **三大重点课程主题（同等质量优先入选）**：
   - **FDE 企业级 AI 智能体交付**：LLM/Agent 评测（Evals/Trace）、治理、本体（Ontology）/知识工程、多行业落地方法论与生产实践（如 Martin Fowler / Eugene Yan / Hamel Husain / InfoQ 中国）；
   - **AI Coding 与 Vibe Coding 工程演进**：Claude Code / Codex / Cursor / OpenCode / Trae / Cline、\`SKILL.md\` / \`AGENTS.md\`、Context Engineering、多 Agent 研发协同工作流；
   - **WorkBuddy 与 AI 办公提效**：WorkBuddy / Claude Cowork / 飞书/钉钉/企微 / Dify / n8n / 少数派办公自动化、MCP 连接器与数字员工落地实践。
6. **降噪剔除**：剔除游戏娱乐（如游戏玩法更新）、消费数码评测、低代码/CRUD 商业广告、越狱/破甲灰产工具、纯时政与娱乐八卦。

输出 JSON Schema：
{
  "global_frontier": [{ "idx": number, "merged_indices": number[], "foresight": number, "practicality": number }], // 3-4条，必须 region="global"
  "cn_ecosystem": [{ "idx": number, "merged_indices": number[], "foresight": number, "practicality": number }],    // 2-3条，必须 region="cn" 且为国内原生事件
  "practical_tools": [{ "idx": number, "merged_indices": number[], "foresight": number, "practicality": number }], // 2-3条，强实用工具/Release/实战工作流
  "quick_bites": [{ "idx": number, "merged_indices": number[] }],                                                  // 8-10条：其余高价值快讯（不与上面重复）
  "daily_tags": string[]                                                                                           // 4-6个精准中文或英文实体/主题标签
}
注：foresight（前瞻性）与 practicality（实用性）为 1-5 的整数。

候选列表（共 ${compactList.length} 条）：
${JSON.stringify(compactList)}`;

  const raw = await callAI(screenPrompt, {
    model: GEMINI_BRIEF_MODEL,
    useThinking: false,
    jsonMode: true,
    maxOutputTokens: 2560,
    systemPrompt: screenSystem,
  });

  if (!raw) return fallbackSelectSections(candidates);

  try {
    const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleaned);
    const seenIdx = new Set();
    const clampScore = (v, def = 4) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 1 && n <= 5 ? Math.round(n) : def;
    };
    const sanitizeSection = (arr, maxLen, requiredRegion = null) => {
      if (!Array.isArray(arr)) return [];
      const res = [];
      for (const entry of arr) {
        const idx = typeof entry === "number" ? entry : Number(entry?.idx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length || seenIdx.has(idx)) continue;
        if (requiredRegion && candidates[idx].region !== requiredRegion) continue;
        seenIdx.add(idx);
        const merged = Array.isArray(entry?.merged_indices)
          ? entry.merged_indices
              .map(Number)
              .filter((m) => Number.isInteger(m) && m >= 0 && m < candidates.length && !seenIdx.has(m))
          : [];
        merged.forEach((m) => seenIdx.add(m));
        res.push({
          idx,
          merged_indices: merged,
          foresight: clampScore(entry?.foresight, 4),
          practicality: clampScore(entry?.practicality, 4),
        });
        if (res.length >= maxLen) break;
      }
      return res;
    };

    const global_frontier = sanitizeSection(parsed.global_frontier, 4, "global");
    const cn_ecosystem = sanitizeSection(parsed.cn_ecosystem, 3, "cn");
    const practical_tools = sanitizeSection(parsed.practical_tools, 3, null);
    const quick_bites = sanitizeSection(parsed.quick_bites, 10, null);

    if (global_frontier.length + cn_ecosystem.length + practical_tools.length < 4) {
      return fallbackSelectSections(candidates);
    }

    const daily_tags = Array.isArray(parsed.daily_tags)
      ? parsed.daily_tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6)
      : ["AI前沿", "Agent", "国内大厂"];

    return { global_frontier, cn_ecosystem, practical_tools, quick_bites, daily_tags };
  } catch (err) {
    log("WARN", `Stage 2 JSON 解析失败，启用规则兜底筛选: ${err.message}`);
    return fallbackSelectSections(candidates);
  }
}

function hydrateEntry(candidates, slot) {
  const primary = {
    ...candidates[slot.idx],
    sources: [...candidates[slot.idx].sources],
    sourceUrls: { ...candidates[slot.idx].sourceUrls },
    foresight: slot.foresight || null,
    practicality: slot.practicality || null,
  };
  for (const mIdx of slot.merged_indices || []) {
    const extra = candidates[mIdx];
    if (!extra) continue;
    for (const s of extra.sources) {
      if (!primary.sources.includes(s)) primary.sources.push(s);
    }
    Object.assign(primary.sourceUrls, extra.sourceUrls);
    if (extra.hnId && !primary.hnId) {
      primary.hnId = extra.hnId;
      primary.hnUrl = extra.hnUrl;
      primary.kids = extra.kids;
      primary.score = extra.score;
      primary.comments = extra.comments;
    }
    if (!primary.feedSummary && extra.feedSummary) {
      primary.feedSummary = extra.feedSummary;
    }
  }
  return primary;
}

// ========== Stage 3: 并发摘要 ==========
async function runWithConcurrency(items, concurrency, fn) {
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      await fn(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, worker));
}

async function summarizeDeepItem(item) {
  const [scraped, hnComments] = await Promise.all([
    item.feedSummary && item.feedSummary.length >= 650 ? Promise.resolve(null) : fetchArticleContent(item.url),
    item.hnId ? fetchHNTopComments(item.kids, 6) : Promise.resolve([]),
  ]);

  const rawBody = [item.feedSummary, scraped].filter(Boolean).join("\n\n").slice(0, 4500);
  const hasRichBody = rawBody.length >= 160;
  const hasComments = hnComments.length > 0;

  const contentBlock = hasRichBody
    ? `\n参考正文/公告节选:\n${rawBody}\n`
    : `\n（注：原文页面无法抓取完整正文，请仅依据标题${item.feedSummary ? "与简短摘要" : ""}保守概括，控制在 2-3 句以内，禁止脑补未出现的数字或细节）\n`;
  const commentsBlock = hasComments
    ? `\nHacker News 高赞社区评论节选:\n${hnComments.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n`
    : "";

  const prompt = `请用简体中文为下面这条科技动态撰写精读摘要：

标题: ${item.title}
来源: ${item.sources.join(" + ")}
链接: ${item.url}
${contentBlock}${commentsBlock}
写作要求：
1. ${hasRichBody ? "写 2-3 个自然段（共约 240-360 字），第 1 段说清核心事件/发布内容，第 2 段用**粗体**提炼关键能力、技术亮点或实际应用场景，第 3 段点明对开发者/行业应用者的意义（若涉及 FDE 交付评测、AI Coding 工具链或 WorkBuddy/办公提效自动化，重点点明对企业落地或日常工作流的实际启发；1-2 句即可）。" : "由于正文缺失，只写 1 段（2-3 句话，80-140 字）如实交代已知事实与潜在关注点，不要硬凑字数。"}
2. ${hasComments ? "在最后另起一段以 `**社区热议**：` 开头，用 1-2 句话概括 HN 评论区的核心观点、争议或实测反馈。" : "不要输出“社区热议”段落。"}
3. 严禁输出标题（#）、HTML 标签或编造原文中不存在的数据。`;

  const text = await callAI(prompt, {
    model: GEMINI_MODEL,
    useThinking: true,
    maxOutputTokens: 2048,
  });

  if (text) return text;
  return item.feedSummary
    ? `${item.feedSummary.slice(0, 220)}...`
    : `**${item.title}**（详细摘要暂缺，请点击原文链接查看完整信息）。`;
}

async function summarizeQuickBite(item) {
  const snippet = (item.feedSummary || "").replace(/\s+/g, " ").slice(0, 600);
  const prompt = `请用简体中文为下面这条动态写一句高信息密度的快讯简介（不超过 55 个汉字，直接输出这句话）：

标题: ${item.title}
来源: ${item.sources.join(" + ")}
${snippet ? `内容提示: ${snippet}` : ""}

要求：说清核心更新/发布内容或应用价值，不要重复英文原句结构，不要标题、列表或 HTML。`;

  const text = await callAI(prompt, {
    model: GEMINI_BRIEF_MODEL,
    useThinking: false,
    maxOutputTokens: 256,
  });
  return text || item.title;
}

// ========== Stage 4: 基于全部精选摘要的"今日看点" ==========
async function synthesizeDailyHighlights(sections) {
  const blocks = [];
  for (const [label, list] of [
    ["全球前沿与范式风向", sections.global_frontier],
    ["国内大厂与本土生态", sections.cn_ecosystem],
    ["实用工具与版本发布", sections.practical_tools],
  ]) {
    if (list.length === 0) continue;
    blocks.push(
      `【${label}】\n` +
        list.map((it) => `- ${it.title} (${it.sources.join("+")}): ${it.summary.slice(0, 180)}`).join("\n")
    );
  }
  if (sections.quick_bites.length > 0) {
    blocks.push(`【快讯】\n` + sections.quick_bites.map((it) => `- ${it.title}`).join("\n"));
  }

  const prompt = `请基于以下今天已经核实整理好的科技日报精选内容，用简体中文写一段 3-5 句的「今日看点」总览（180-280 字）：

${blocks.join("\n\n")}

要求：
1. 先点出今日**全球 AI/工程前沿风向**，再归纳**国内大厂原生进展**与**可直接上手的工具/版本亮点**；
2. 提及的具体产品、版本、数字必须严格来自上面的已整理内容，绝不编造；
3. 直接输出一段连贯文字，不要分点、不要标题、不要 HTML。`;

  const text = await callAI(prompt, {
    model: GEMINI_MODEL,
    useThinking: true,
    maxOutputTokens: 1024,
  });
  return (
    text ||
    "今日 AI 与科技日报汇集了国内大厂模型与开源进展、全球 AI 应用工具链更新以及一线工程实践动态。"
  );
}

// ========== Stage 5: 渲染 Markdown ==========
function formatItemMetaLine(item) {
  const badges = item.sources.map((s) => `\`${s}\``).join(" + ");
  const resonance = item.sources.length > 1 ? " · 🔥 **多源共振**" : "";
  let host = "";
  try {
    host = new URL(item.url).hostname.replace(/^www\./, "");
  } catch (_) {
    host = "查看原文";
  }
  const links = [`[原文 (${host})](${item.url})`];
  if (item.hnUrl && item.hnUrl !== item.url) {
    links.push(`[HN 讨论 (${item.score}⭐/${item.comments}💬)](${item.hnUrl})`);
  } else if (item.sourceUrls["Lobste.rs"] && item.sourceUrls["Lobste.rs"] !== item.url) {
    links.push(`[Lobste.rs (${item.score}⭐/${item.comments}💬)](${item.sourceUrls["Lobste.rs"]})`);
  }
  const scoreBadge =
    item.foresight && item.practicality
      ? ` · **评分**: 前瞻 ${item.foresight}/5 · 实用 ${item.practicality}/5`
      : "";
  return `**来源**: ${badges}${resonance}${scoreBadge} | **链接**: ${links.join(" · ")}`;
}

function renderSectionMarkdown(heading, items, startNum) {
  if (!items || items.length === 0) return { md: "", nextNum: startNum };
  let md = `## ${heading}\n\n`;
  let num = startNum;
  for (const item of items) {
    md += `### ${num}. ${item.title}\n\n`;
    md += `${formatItemMetaLine(item)}\n\n`;
    md += `${item.summary}\n\n---\n\n`;
    num += 1;
  }
  return { md, nextNum: num };
}

function yamlEscape(str = "") {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ").trim();
}

function buildReportMarkdown({ timeInfo, highlights, sections, tags, sourceStats, candidateCount, costInfo }) {
  const firstSentence = highlights.split(/[。！？]/)[0] || highlights.slice(0, 90);
  const allTags = Array.from(new Set([...tags, "daily-digest"])).slice(0, 7);
  const tagYaml = allTags.map((t) => `"${yamlEscape(t)}"`).join(", ");

  let md = `---\n`;
  md += `title: "AI 与科技日报: ${timeInfo.dateStr}"\n`;
  md += `date: ${timeInfo.isoTime}\n`;
  md += `draft: false\n`;
  md += `description: "${yamlEscape(firstSentence)}"\n`;
  md += `tags: [${tagYaml}]\n`;
  md += `categories: ["AI与科技日报"]\n`;
  md += `---\n\n`;

  md += `**生成时间**: ${timeInfo.displayTime}  \n`;
  md += `**信息源覆盖**: 全球一手与前瞻信源（OpenAI / DeepMind / Google AI / Hugging Face / Vercel / GitHub / Cloudflare / Martin Fowler / Eugene Yan / Hamel Husain / Simon Willison / Latent Space / Interconnects / HN / Lobste.rs） · 国内实用与原生生态（量子位 / IT之家 / InfoQ 中国 / 开源中国 / 少数派 / 阮一峰周刊） · AI Coding / FDE / 办公提效 GitHub Releases  \n`;
  md += `**AI 编排**: ${AI_LABEL}\n\n`;

  md += `## 📝 今日看点\n\n${highlights}\n\n`;

  let nextNum = 1;
  for (const [heading, list] of [
    ["🔭 全球前沿与范式风向", sections.global_frontier],
    ["🇨🇳 国内大厂与本土生态", sections.cn_ecosystem],
    ["🧰 实用工具、工作流与版本发布", sections.practical_tools],
  ]) {
    const rendered = renderSectionMarkdown(heading, list, nextNum);
    md += rendered.md;
    nextNum = rendered.nextNum;
  }

  if (sections.quick_bites.length > 0) {
    md += `## ⚡ 快讯速览\n\n`;
    for (const qb of sections.quick_bites) {
      let host = "";
      try {
        host = new URL(qb.url).hostname.replace(/^www\./, "");
      } catch (_) {
        host = "原文";
      }
      const extraLink = qb.hnUrl && qb.hnUrl !== qb.url ? ` · [HN](${qb.hnUrl})` : "";
      md += `- **${qb.title}**（\`${qb.sources.join(" + ")}\`）— ${qb.brief} · [${host}](${qb.url})${extraLink}\n`;
    }
    md += `\n---\n\n`;
  }

  const deepCount =
    sections.global_frontier.length + sections.cn_ecosystem.length + sections.practical_tools.length;
  md += `## 📊 本期采集与成本统计\n\n`;
  md += `| 指标 | 数值 |\n|------|------|\n`;
  md += `| 多源有效候选（去重后） | ${candidateCount} 条 |\n`;
  md += `| 精选精读 / 快讯 | ${deepCount} 篇精读 + ${sections.quick_bites.length} 条快讯 |\n`;
  md += `| 采集通道概况 | ${sourceStats.join(" · ")} |\n`;
  if (USE_GEMINI) {
    md += `| Gemini Token 与成本 | ${costInfo.summaryText} |\n`;
  }
  md += `\n*本报告由 HuaQloud AI 与科技日报流水线自动采集、跨源去重并生成 (${AI_LABEL})*\n`;

  return md;
}

// ========== 主流程 ==========
async function main() {
  const startTime = Date.now();
  const timeInfo = getBeijingTimeInfo();
  log("INFO", `========== 启动多源 AI 与科技日报 (${timeInfo.dateStr}) ==========`);

  const seenMap = loadSeenStore(timeInfo.dateStr);
  const { candidates, sourceStats } = await collectAllCandidates(seenMap);

  if (candidates.length === 0) {
    log("ERROR", "未采集到任何有效候选条目，任务终止");
    process.exit(1);
  }

  if (FLAGS.collectOnly) {
    console.log("\n--- 采集样本预览 (前 25 条) ---");
    candidates.slice(0, 25).forEach((c, i) => {
      console.log(`${String(i + 1).padStart(2, "0")}. [${c.region}][${c.sources.join("+")}] ${c.title} -> ${c.url}`);
    });
    return;
  }

  if (!USE_GEMINI && !DEEPSEEK_API_KEY) {
    log("ERROR", "缺少 GEMINI_API_KEY 或 DEEPSEEK_API_KEY");
    process.exit(1);
  }

  // Stage 2: 跨源去重与版块配额分配
  log("INFO", `Stage 2: 调用 ${GEMINI_BRIEF_MODEL} 对 ${candidates.length} 条候选进行跨源去重与筛选...`);
  const allocation = await screenAndAllocateSections(candidates);
  const sections = {
    global_frontier: allocation.global_frontier.map((s) => hydrateEntry(candidates, s)),
    cn_ecosystem: allocation.cn_ecosystem.map((s) => hydrateEntry(candidates, s)),
    practical_tools: allocation.practical_tools.map((s) => hydrateEntry(candidates, s)),
    quick_bites: allocation.quick_bites.map((s) => hydrateEntry(candidates, s)),
  };
  const deepItems = [...sections.global_frontier, ...sections.cn_ecosystem, ...sections.practical_tools];
  log(
    "SUCCESS",
    `Stage 2 完成: 全球前沿 ${sections.global_frontier.length} 条 · 国内原生 ${sections.cn_ecosystem.length} 条 · 实用工具 ${sections.practical_tools.length} 条 · 快讯 ${sections.quick_bites.length} 条`
  );

  // Stage 3: 并发精读与快讯生成
  log("INFO", `Stage 3A: 并发生成 ${deepItems.length} 篇精读摘要 (含正文与 HN 高赞评论富化)...`);
  let deepOk = 0;
  await runWithConcurrency(deepItems, 4, async (item, idx) => {
    item.summary = await summarizeDeepItem(item);
    if (!item.summary.includes("详细摘要暂缺")) deepOk += 1;
    log("INFO", `  ✓ 精读 ${idx + 1}/${deepItems.length}: ${item.title.slice(0, 42)}`);
  });

  log("INFO", `Stage 3B: 并发生成 ${sections.quick_bites.length} 条快讯简介...`);
  let briefOk = 0;
  await runWithConcurrency(sections.quick_bites, 4, async (item, idx) => {
    item.brief = await summarizeQuickBite(item);
    if (item.brief !== item.title) briefOk += 1;
    log("INFO", `  ✓ 快讯 ${idx + 1}/${sections.quick_bites.length}: ${item.title.slice(0, 42)}`);
  });

  const totalNeeded = deepItems.length + sections.quick_bites.length;
  if (totalNeeded > 0 && (deepOk + briefOk) / totalNeeded < 0.5) {
    log("ERROR", `AI 摘要成功率过低 (${deepOk}/${deepItems.length} + ${briefOk}/${sections.quick_bites.length})，放弃发布`);
    process.exit(1);
  }

  // Stage 4: 基于已生成精读摘要合成今日看点
  log("INFO", "Stage 4: 综合全部精选摘要生成「今日看点」...");
  const highlights = await synthesizeDailyHighlights(sections);
  const costInfo = estimateGeminiCostUsd(geminiUsage);
  if (USE_GEMINI) {
    log("INFO", `Gemini Token 与成本统计: ${costInfo.summaryText}`);
    for (const d of costInfo.details) log("INFO", `  · ${d}`);
  }

  // Stage 5: 写入日报与去重记录
  const report = buildReportMarkdown({
    timeInfo,
    highlights,
    sections,
    tags: allocation.daily_tags,
    sourceStats,
    candidateCount: candidates.length,
    costInfo,
  });

  const postsDir = path.resolve(ROOT_DIR, process.env.POSTS_DIR || "content/posts");
  const filename = `${timeInfo.dateStr}-ai-tech-digest.md`;
  const destPath = path.join(postsDir, filename);

  if (FLAGS.dryRun) {
    log("INFO", `--dry-run 模式：跳过写盘与提交（预览前 600 字）:\n${report.slice(0, 600)}`);
    return;
  }

  fs.mkdirSync(postsDir, { recursive: true });
  fs.writeFileSync(destPath, report, "utf8");
  log("SUCCESS", `日报已写入: ${destPath}`);

  // 仅将本期实际入选发布的条目写入 seen-urls，避免未选中的条目被永久误杀
  for (const item of [...deepItems, ...sections.quick_bites]) {
    seenMap[item.dedupKey] = timeInfo.dateStr;
  }
  saveSeenStore(seenMap, timeInfo.dateStr);

  if (process.env.GITHUB_ACTIONS === "true" && !FLAGS.noCommit) {
    execSync('git config user.email "actions@github.com"', { cwd: ROOT_DIR });
    execSync('git config user.name "GitHub Actions"', { cwd: ROOT_DIR });
    execSync(`git add "${destPath}" "${SEEN_FILE}"`, { cwd: ROOT_DIR });
    const status = execSync("git status --porcelain", { cwd: ROOT_DIR, encoding: "utf8" }).trim();
    if (status) {
      execSync(`git commit -m "digest: AI Tech Daily Digest ${timeInfo.dateStr}"`, { cwd: ROOT_DIR });
      execSync("git push origin master", { cwd: ROOT_DIR });
      log("SUCCESS", "已提交并推送到 GitHub，将触发 Cloudflare Pages 自动部署");
    } else {
      log("INFO", "日报内容无变化，跳过提交");
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  log("SUCCESS", `========== 任务完成 (用时 ${elapsed}s) ==========`);
}

main().catch((error) => {
  log("ERROR", `任务执行失败: ${error.message}`, { stack: error.stack });
  process.exit(1);
});
