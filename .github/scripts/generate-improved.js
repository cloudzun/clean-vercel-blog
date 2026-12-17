#!/usr/bin/env node

const https = require("https");
const http = require("http");
const dns = require("dns");
const fs = require("fs");
const path = require("path");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const GEMINI_BRIEF_MODEL = process.env.GEMINI_BRIEF_MODEL || "gemini-3.5-flash-lite";
const GEMINI_THINKING_LEVEL = (process.env.GEMINI_THINKING_LEVEL || "LOW").toUpperCase();
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || "";
const USE_GEMINI = Boolean(GEMINI_API_KEY);
const AI_LABEL = USE_GEMINI
  ? `Gemini (${GEMINI_MODEL} / ${GEMINI_BRIEF_MODEL})`
  : "DeepSeek V4 Flash";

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

// ========== 系统提示（三个任务共用）==========
const SYSTEM_PROMPT = `你是严谨的中文技术新闻摘要助手。输出规则：
1) 只用简体中文，直接输出结果，不要开场白或解释；
2) 不要输出 Markdown 标题、HTML 标签或"摘要："之类的标签；
3) 只依据提供的原文或标题信息概括，原文缺失时仅按标题保守概括，绝不编造文章中没有的具体数字、日期、人名或细节；
4) 信息密度高，避免空话套话。`;

// ========== 日志系统 ==========
const LOG_FILE = path.join(__dirname, "..", "hn-digest.log");

function log(level, message, data = null) {
  const timestamp = new Date().toISOString();
  const logEntry = {
    timestamp,
    level,
    message,
    ...(data && { data })
  };
  
  // 控制台输出
  const prefix = {
    INFO: "ℹ️ ",
    WARN: "⚠️ ",
    ERROR: "❌",
    SUCCESS: "✅"
  }[level] || "";
  
  console.log(`${prefix} ${message}`);
  
  // 写入日志文件
  fs.appendFileSync(LOG_FILE, JSON.stringify(logEntry) + "\n");
}

// ========== 带重试的 HN API 调用 ==========
function fetchHNStories(retries = 3) {
  return new Promise(async (resolve) => {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        log("INFO", `获取 HN 热门故事 (尝试 ${attempt}/${retries})`);
        
        const result = await new Promise((innerResolve, innerReject) => {
          const req = https.get(
            "https://hacker-news.firebaseio.com/v0/topstories.json",
            { timeout: 10000 },
            (res) => {
              let data = "";
              res.on("data", (chunk) => { data += chunk; });
              res.on("end", () => {
                try {
                  const ids = JSON.parse(data).slice(0, 30);
                  innerResolve(ids);
                } catch (e) {
                  innerReject(new Error(`JSON 解析失败: ${e.message}`));
                }
              });
            }
          );
          
          req.on("error", (err) => innerReject(err));
          req.on("timeout", () => {
            req.destroy();
            innerReject(new Error("请求超时"));
          });
        });
        
        if (result && result.length > 0) {
          log("SUCCESS", `成功获取 ${result.length} 个故事 ID`);
          return resolve(result);
        }
        
        throw new Error("返回空数组");
        
      } catch (error) {
        log("ERROR", `第 ${attempt} 次尝试失败: ${error.message}`);
        
        if (attempt < retries) {
          const waitTime = attempt * 5000; // 5秒, 10秒, 15秒
          log("WARN", `等待 ${waitTime/1000} 秒后重试...`);
          await new Promise(r => setTimeout(r, waitTime));
        } else {
          log("ERROR", "所有重试均失败,无法连接到 Hacker News", { error: error.message });
          return resolve([]);
        }
      }
    }
  });
}

// ========== 带重试的单个故事获取 ==========
function fetchStory(id, retries = 2) {
  return new Promise(async (resolve) => {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const result = await new Promise((innerResolve, innerReject) => {
          const req = https.get(
            `https://hacker-news.firebaseio.com/v0/item/${id}.json`,
            { timeout: 8000 },
            (res) => {
              let data = "";
              res.on("data", (chunk) => { data += chunk; });
              res.on("end", () => {
                try {
                  const story = JSON.parse(data);
                  innerResolve(story);
                } catch (e) {
                  innerReject(new Error(`JSON 解析失败: ${e.message}`));
                }
              });
            }
          );
          
          req.on("error", (err) => innerReject(err));
          req.on("timeout", () => {
            req.destroy();
            innerReject(new Error("请求超时"));
          });
        });
        
        return resolve(result);
        
      } catch (error) {
        if (attempt < retries) {
          await new Promise(r => setTimeout(r, 1000));
        } else {
          return resolve(null);
        }
      }
    }
  });
}

// ========== 抓取文章内容 ==========
// ========== Twitter 内容获取 ==========
function fetchTwitterContent(url) {
  return new Promise((resolve) => {
    try {
      // 从 URL 提取 tweet ID
      const match = url.match(/\/status\/(\d+)/);
      if (!match) return resolve(null);
      const tweetId = match[1];
      
      // 使用 FxTwitter 公开 API（无需登录/API key）
      const apiUrl = `https://api.fxtwitter.com/status/${tweetId}`;
      const req = https.get(apiUrl, {
        headers: { "User-Agent": "HNDigest/1.0" },
        timeout: 15000
      }, (res) => {
        res.setEncoding("utf8");
        let data = "";
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            const tweet = json.tweet;
            if (tweet && tweet.text) {
              const text = `@${tweet.author?.screen_name || "unknown"}: ${tweet.text}\n点赞: ${tweet.likes || 0} | 转推: ${tweet.retweets || 0} | 浏览: ${tweet.views || 0}`;
              log("SUCCESS", `Twitter 内容获取成功 (${tweet.text.length} 字符)`);
              return resolve(text);
            }
          } catch (e) {
            log("WARN", `Twitter 响应解析失败: ${e.message}`);
          }
          resolve(null);
        });
      });
      req.on("error", (e) => { log("WARN", `Twitter 请求失败: ${e.message}`); resolve(null); });
      req.on("timeout", () => { req.destroy(); resolve(null); });
    } catch (e) {
      resolve(null);
    }
  });
}

// ========== 检测是否为 Twitter URL ==========
function isTwitterUrl(url) {
  return /https?:\/\/(www\.)?(twitter\.com|x\.com)\/[^\/]+\/status\/\d+/.test(url);
}

// ========== URL 安全校验（防 SSRF / 内网探测）==========
const MAX_BODY_SIZE = 1024 * 1024; // 响应体上限 1MB
const MAX_REDIRECTS = 3;           // 重定向深度上限

function isPrivateIP(ip) {
  if (!ip) return true;
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    return v === "::1" || v.startsWith("fc") || v.startsWith("fd") || /^fe[89ab]/.test(v) || v.startsWith("::ffff:");
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4) return true;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;          // link-local（含云元数据 169.254.169.254）
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
  return false;
}

function isSafeUrl(url) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return resolve(false);
      const h = u.hostname.toLowerCase();
      if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localdomain")) {
        return resolve(false);
      }
      dns.lookup(u.hostname, { family: 4 }, (err, addr) => {
        if (err) return resolve(false);
        resolve(!isPrivateIP(addr));
      });
    } catch (e) {
      resolve(false);
    }
  });
}

// ========== 获取文章内容（支持 Twitter）==========
function fetchArticleContent(url, depth = 0) {
  return new Promise(async (resolve) => {
    try {
      if (depth > MAX_REDIRECTS) return resolve(null);

      // 优先检测 Twitter
      if (isTwitterUrl(url)) {
        const twitterContent = await fetchTwitterContent(url);
        if (twitterContent) {
          return resolve(twitterContent);
        }
      }

      // SSRF 防护
      if (!(await isSafeUrl(url))) return resolve(null);
      
      // 原有逻辑
      const urlObj = new URL(url);
      if (url.endsWith(".pdf") || url.includes("youtube.com") || url.includes("youtu.be")) {
        return resolve(null);
      }
      const lib = urlObj.protocol === "https:" ? https : http;
      const req = lib.get(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; HNDigest/1.0)" }, timeout: 8000 }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          let next;
          try { next = new URL(res.headers.location, url).toString(); } catch (e) { return resolve(null); }
          return fetchArticleContent(next, depth + 1).then(resolve).catch(() => resolve(null));
        }
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        res.setEncoding("utf8");
        let data = "";
        res.on("data", (chunk) => { if (data.length < MAX_BODY_SIZE) data += chunk; });
        res.on("end", () => {
          const text = data
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .replace(/\uFFFD/g, "")
            .substring(0, 3000);
          resolve(text.length > 100 ? text : null);
        });
        res.on("error", () => resolve(null));
      });
      req.on("error", () => resolve(null));
      req.on("timeout", () => { req.destroy(); resolve(null); });
    } catch (e) {
      resolve(null);
    }
  });
}

// ========== AI API 调用（优先 Gemini，保留 DeepSeek 兼容回退）==========
const geminiUsage = {};

function recordGeminiUsage(modelName, usage) {
  if (!usage) return;
  if (!geminiUsage[modelName]) {
    geminiUsage[modelName] = {
      calls: 0,
      promptTokens: 0,
      outputTokens: 0,
      thoughtsTokens: 0,
    };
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

async function callGeminiAPI(prompt, model, useThinking) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const shouldThink =
    useThinking &&
    !/flash-lite/i.test(model) &&
    GEMINI_THINKING_LEVEL &&
    GEMINI_THINKING_LEVEL !== "OFF";

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 4096,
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

  return (
    parsed.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("") || ""
  );
}

function callDeepSeekOnce(prompt) {
  return new Promise((innerResolve, innerReject) => {
    const data = JSON.stringify({
      model: "deepseek-v4-flash",
      max_tokens: 4000,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
    });

    const options = {
      hostname: "api.deepseek.com",
      port: 443,
      path: "/v1/chat/completions",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${DEEPSEEK_API_KEY}`,
        "Content-Length": Buffer.byteLength(data),
      },
      timeout: 30000,
    };

    const req = https.request(options, (res) => {
      res.setEncoding("utf8");
      let responseData = "";
      res.on("data", (chunk) => { responseData += chunk; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(responseData);
          if (parsed.error) {
            const errorType = parsed.error.type || "unknown";
            const errorMsg = parsed.error.message || "Unknown error";
            if (res.statusCode === 429) {
              innerReject({ code: 429, message: errorMsg });
            } else {
              log("ERROR", `API 错误: ${res.statusCode} ${errorType}: ${errorMsg}`);
              innerReject({ code: res.statusCode, message: errorMsg });
            }
          } else {
            const text = parsed.choices?.[0]?.message?.content || "";
            innerResolve(text);
          }
        } catch (e) {
          log("ERROR", `解析响应失败: ${e.message}`);
          innerReject({ code: 500, message: e.message });
        }
      });
    });

    req.on("error", (err) => innerReject({ code: 0, message: err.message }));
    req.on("timeout", () => {
      req.destroy();
      innerReject({ code: 0, message: "请求超时" });
    });

    req.write(data);
    req.end();
  });
}

async function callAI(prompt, { model = GEMINI_MODEL, retries = 2, useThinking = true } = {}) {
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const result = USE_GEMINI
        ? await callGeminiAPI(prompt, model, useThinking)
        : await callDeepSeekOnce(prompt);

      // 后处理：强制清除 AI 输出中的所有 Markdown 标题行（# ## ### 等）
      return result
        .replace(/\uFFFD/g, "")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    } catch (error) {
      if (error.code === 429 && attempt <= retries) {
        const waitTime = attempt * 10000 + 5000;
        log("WARN", `API 限流 (429)，等待 ${waitTime / 1000} 秒后重试 (${attempt}/${retries})`);
        await new Promise((r) => setTimeout(r, waitTime));
      } else if (attempt <= retries) {
        log("WARN", `API 错误，等待 2 秒后重试 (${attempt}/${retries})`, { error: error.message });
        await new Promise((r) => setTimeout(r, 2000));
      } else {
        log("ERROR", "API 调用最终失败", { error: error.message });
        return "";
      }
    }
  }
  return "";
}


async function main() {
  const startTime = Date.now();
  log("INFO", "========== 启动 HN Daily Digest (改进版) ==========");
  
  try {
    // 第一步：获取 HN 热门故事（带重试）
    log("INFO", "第一步: 从 Hacker News 获取热门故事...");
    const storyIds = await fetchHNStories(3); // 3次重试
    
    if (storyIds.length === 0) {
      log("ERROR", "无法连接到 Hacker News，任务终止");
      process.exit(1);
    }

    // 第二步：获取故事详情
    log("INFO", `第二步: 获取故事详情 (${Math.min(storyIds.length, 20)} 篇)...`);
    const stories = [];
    for (let i = 0; i < Math.min(storyIds.length, 20); i++) {
      const story = await fetchStory(storyIds[i]);
      if (story && story.title && story.url) {
        stories.push({
          id: story.id,
          title: story.title,
          url: story.url,
          score: story.score || 0,
          time: story.time,
          comments: story.descendants || 0,
        });
      }
      process.stdout.write(`\r  进度: ${i + 1}/20`);
    }
    console.log("");
    log("SUCCESS", `获取到 ${stories.length} 篇有效文章`);

    if (stories.length === 0) {
      log("ERROR", "没有获取到有效文章，任务终止");
      process.exit(1);
    }

    // 第三步：按热度排序并生成宏观趋势摘要
    stories.sort((a, b) => b.score - a.score);
    log("INFO", `第三步: 生成宏观趋势摘要 (${AI_LABEL})...`);
    const topStoriesText = stories
      .slice(0, 10)
      .map((s, i) => `${i + 1}. 《${s.title}》 (${s.score}⭐ · ${s.comments}💬)`)
      .join("\n");

    const trendPrompt = `请基于以下 Hacker News 今日热门文章，用简体中文写一段 3-5 句的"今日看点"，概括当天技术圈的主要趋势与热点。

【今日热门文章（Top 10，按热度排序）】
${topStoriesText}

要求：
- 从标题和热度中归纳共同主题与对比，不要臆造标题之外的具体事实。
- 若文章之间没有明显共性，就如实介绍几类热点，不要强行总结。
- 直接输出段落，不要列表、标题或 HTML。`;

    const summary = await callAI(trendPrompt, { model: GEMINI_MODEL, useThinking: true });
    if (summary) {
      log("SUCCESS", "宏观趋势摘要生成完成");
    } else {
      log("WARN", "宏观趋势摘要生成失败，将使用默认文本");
    }

    // 第四步：为 Top 10 文章生成详细摘要（4 并发）
    log("INFO", "第四步: 为 Top 10 文章生成详细摘要 (4 并发)...");
    const topStories = stories.slice(0, 10);
    const summaries = {};
    let successCount = 0;

    const CONCURRENCY = 4;
    async function processWithConcurrency(items, fn) {
      let idx = 0;
      async function worker() {
        while (idx < items.length) {
          const i = idx++;
          await fn(items[i], i);
        }
      }
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    }

    await processWithConcurrency(topStories, async (story, i) => {
      const articleContent = await fetchArticleContent(story.url);
      const contentSection = articleContent
        ? `\n原文内容（节选）:\n${articleContent}\n`
        : `\n（原文无法抓取，请根据标题和你的知识进行分析）\n`;

    const summaryPrompt = `请用简体中文为下面这篇文章写一篇内容摘要（300-500字，自然段落），把文章的核心内容交代清楚。

文章标题: ${story.title}
文章链接: ${story.url}
${contentSection}
要求：
- 重点是让没读过原文的人也能明白：这篇文章到底讲了什么、核心观点是什么、有哪些关键信息。
- 建议按 3 段组织：第1段概述文章主题与核心内容；第2段展开 2-3 个关键要点，用**粗体**标出重点词；第3段简短说明值得关注的原因（不超过2句，没有独特价值可略去）。
- 只依据原文信息，不要编造具体数字、日期、人名或细节。
- 不要输出标题、HTML 或"摘要："标签。`;

      const summaryText = await callAI(summaryPrompt, { model: GEMINI_MODEL, useThinking: true });
      if (summaryText) {
        summaries[story.id] = summaryText;
        successCount++;
        log("INFO", `  ✓ Top ${i + 1}: ${story.title.substring(0, 40)}`);
      } else {
        summaries[story.id] = `**${story.title}** 的详细分析正在生成中，请稍后查看更新版本。`;
        log("WARN", `  ✗ Top ${i + 1}: ${story.title.substring(0, 40)} 摘要失败`);
      }
    });
    log("SUCCESS", `详细摘要生成完成 (成功: ${successCount}/${topStories.length})`);

    // 第五步：为 11-20 文章生成简短介绍（4 并发）
    log("INFO", "第五步: 为 11-20 文章生成简短介绍 (4 并发)...");
    const moreStories = stories.slice(10, 20);
    const briefSummaries = {};
    let briefSuccessCount = 0;

    await processWithConcurrency(moreStories, async (story, i) => {
      const briefContent = await fetchArticleContent(story.url);
      const briefSection = briefContent ? `\n原文内容（节选）:\n${briefContent.substring(0, 1000)}\n` : "";

    const briefPrompt = `请为下面这篇文章写一句中文简介。

文章标题: ${story.title}
文章链接: ${story.url}
${briefSection}
要求：
- 一句话，不超过 50 个汉字，直接输出这句话本身。
- 概括这篇文章的核心内容或价值，不要重复标题，不要输出任何解释、分析、列表或 HTML。
- 只依据标题/原文信息，不要编造细节。`;

      const brief = await callAI(briefPrompt, { model: GEMINI_BRIEF_MODEL, useThinking: false });
      if (brief) {
        briefSummaries[story.id] = brief;
        briefSuccessCount++;
        log("INFO", `  ✓ #${i + 11}: ${story.title.substring(0, 40)}`);
      } else {
        briefSummaries[story.id] = "内容简介生成中...";
        log("WARN", `  ✗ #${i + 11}: ${story.title.substring(0, 40)} 简介失败`);
      }
    });
    log("SUCCESS", `简短介绍生成完成 (成功: ${briefSuccessCount}/${moreStories.length})`);

    // 第六步：生成 Markdown 报告
    log("INFO", "第六步: 生成 Markdown 报告...");

    const timeInfo = getBeijingTimeInfo();
    const dateStr = timeInfo.dateStr;
    const filename = `${dateStr}-hn-daily-digest.md`;

    let report = `---\ntitle: "HN Daily Digest: ${dateStr}"\ndate: ${timeInfo.isoTime}\ndraft: false\ntags: ["hacker-news", "AI", "tech-news", "daily-digest"]\ncategories: ["Technology", "News Analysis"]\n---\n\n`;
    report += `# 📰 HN 每日精选日报\n\n`;
    report += `**生成时间**: ${timeInfo.displayTime}\n`;
    report += `**数据来源**: Hacker News (https://news.ycombinator.com)\n`;
    report += `**AI 分析**: ${AI_LABEL}\n\n`;

    report += `## 📝 今日看点\n\n`;
    report += summary ? `${summary}\n\n` : `*分析中...*\n\n`;

    report += `## 🏆 今日必读 (Top 10)\n\n`;
    topStories.forEach((story, idx) => {
      const stars = "⭐".repeat(Math.min(5, Math.ceil(story.score / 100)));
      const hnUrl = `https://news.ycombinator.com/item?id=${story.id}`;

      report += `### ${idx + 1}. ${story.title}\n\n`;
      report += `**原帖链接**: [HN 讨论](${hnUrl})\n`;
      report += `**原文链接**: [${new URL(story.url).hostname}](${story.url})\n`;
      report += `**热度**: ${stars} ${story.score} 分 | **讨论**: 💬 ${story.comments} 条\n\n`;
      report += summaries[story.id] ? `${summaries[story.id]}\n\n` : `*摘要生成中...*\n\n`;
      report += `---\n\n`;
    });

    report += `## 📑 更多热门文章 (11-20)\n\n`;
    stories.slice(10, 20).forEach((story, idx) => {
      const stars = "⭐".repeat(Math.min(3, Math.ceil(story.score / 150)));
      const hnUrl = `https://news.ycombinator.com/item?id=${story.id}`;
      report += `#### ${idx + 11}. ${story.title}\n`;
      report += `   ${stars} ${story.score} 分 · 💬 ${story.comments} 条\n`;
      report += `   [HN 讨论](${hnUrl}) · [原文](${story.url})\n`;
      if (briefSummaries[story.id]) {
        report += `   > ${briefSummaries[story.id]}\n`;
      }
      report += `\n`;
    });

    report += `---\n\n`;
    report += `## 📊 统计信息\n\n`;
    const avgScore = Math.round(stories.reduce((a, b) => a + b.score, 0) / stories.length);
    const totalComments = stories.reduce((a, b) => a + b.comments, 0);
    const topStory = stories[0];
    const mostCommented = stories.sort((a, b) => b.comments - a.comments)[0];

    report += `| 指标 | 数值 |\n`;
    report += `|------|------|\n`;
    report += `| 平均热度 | ${avgScore} 分 |\n`;
    report += `| 总讨论数 | ${totalComments} 条 |\n`;
    report += `| 最热文章 | "${topStory.title}" (${topStory.score}⭐) |\n`;
    report += `| 讨论最多 | "${mostCommented.title}" (${mostCommented.comments}💬) |\n\n`;

    report += `*本报告由 HN Daily Digest 自动生成 (${AI_LABEL})*\n`;

    const outputFile = path.join(process.cwd(), filename);
    fs.writeFileSync(outputFile, report);
    log("SUCCESS", `报告已保存: ${outputFile}`);

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    log("SUCCESS", `========== 任务完成! (用时: ${duration}秒) ==========`);
    log("INFO", `文件名: ${filename}`);
    log("INFO", `文章数: ${stories.length} 篇`);
    log("INFO", `平均热度: ${avgScore} 分`);
    log("INFO", `总讨论数: ${totalComments} 条`);
    log("INFO", `详细摘要成功率: ${successCount}/${topStories.length}`);
    log("INFO", `简短介绍成功率: ${briefSuccessCount}/${moreStories.length}`);
    if (USE_GEMINI) {
      const costInfo = estimateGeminiCostUsd(geminiUsage);
      log("INFO", `Gemini Token 与成本统计: ${costInfo.summaryText}`);
      for (const d of costInfo.details) {
        log("INFO", `  · ${d}`);
      }
    }

    // 发布前检查：AI 摘要成功率过低时放弃发布，让 CI 显示失败，避免发布大量兜底文本
    const totalNeeded = topStories.length + moreStories.length;
    const totalOk = successCount + briefSuccessCount;
    const successRate = totalNeeded ? totalOk / totalNeeded : 0;
    if (successRate < 0.5) {
      log("ERROR", `AI 摘要成功率过低 (${successCount}/${topStories.length} + ${briefSuccessCount}/${moreStories.length})，放弃发布，请检查 API`);
      process.exit(1);
    }

    // GitHub Actions 自动发布
    if (process.env.GITHUB_ACTIONS) {
      const { execSync } = require("child_process");
      const postsDir = process.env.POSTS_DIR || "content/posts";
      const dest = path.join(postsDir, filename);
      fs.copyFileSync(outputFile, dest);
      log("SUCCESS", `报告已复制到: ${dest}`);
      execSync(`git config user.email "actions@github.com"`);
      execSync(`git config user.name "GitHub Actions"`);
      execSync(`git add ${dest}`);
      const status = execSync("git status --porcelain", { encoding: "utf8" }).trim();
      if (status) {
        execSync(`git commit -m "digest: HN Daily Digest ${dateStr}"`);
        execSync(`git push origin master`);
        log("SUCCESS", "已推送到 GitHub，将触发 Cloudflare Pages 自动部署");
      } else {
        log("INFO", "日报内容无变化，跳过提交");
      }
    }

  } catch (error) {
    log("ERROR", "任务执行失败", { error: error.message, stack: error.stack });
    process.exit(1);
  }
}

main().catch((error) => {
  log("ERROR", "未捕获的异常", { error: error.message, stack: error.stack });
  process.exit(1);
});
