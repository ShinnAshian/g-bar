// Direct Gemini Web client (zero backend, Auto + normal chat with auto-delete lifecycle).
// Uses the browser's existing gemini.google.com login cookies via fetch(..., { credentials: "include" }).

const GEMINI_ORIGIN = "https://gemini.google.com";
const GEMINI_UPLOAD_URL = "https://content-push.googleapis.com/upload";
// ponytail: Google's public Gemini Web upload Push-ID; update if content-push rejects uploads.
const GEMINI_UPLOAD_PUSH_ID = "feeds/mcudyrk2a4khkz";
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function t(key, subs, fallback) {
  const arr = subs == null ? undefined : (Array.isArray(subs) ? subs.map(String) : [String(subs)]);
  const msg = globalThis.chrome?.i18n?.getMessage?.(key, arr);
  if (msg) return msg;
  const base = fallback ?? key;
  return arr ? base.replace(/\$(\d+)/g, (_, i) => arr[Number(i) - 1] ?? "") : base;
}
const SESSION_TTL_MS = 10 * 60 * 1000;

// Backend deletion TTL: remote Gemini chat is deleted after this idle period even if the tab stays open.
// Local tab history remains visible until the tab closes; subsequent prompts start a fresh remote chat.
export const REMOTE_CHAT_TTL_MS = 10 * 60 * 1000;

// Verified StreamGenerate header routing for Gemini Auto (normal chat so YouTube/Search Connectors work).
// ponytail: Google may rotate internal Auto model hash; update AUTO_MODEL_HASH if StreamGenerate rejects it.
const AUTO_MODEL_HASH = "8c46e95b1a07cecc";

let cachedSession = null;

export function extractToken(key, html) {
  const re = new RegExp(`"${key}":"([^"]+)"`);
  const m = String(html || "").match(re);
  return m ? m[1] : "";
}

export function isYouTubeVideoUrl(url) {
  return /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?.*v=|shorts\/|live\/)|youtu\.be\/)/i.test(String(url || ""));
}

export function parseYouTubeTime(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?s?$/.test(s)) return Math.floor(Number.parseFloat(s));
  const hms = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (hms && (hms[1] || hms[2] || hms[3])) {
    return (Number(hms[1] || 0) * 3600) + (Number(hms[2] || 0) * 60) + Number(hms[3] || 0);
  }
  const colon = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (colon) {
    return (Number(colon[1] || 0) * 3600) + (Number(colon[2]) * 60) + Number(colon[3]);
  }
  return null;
}

export function parseYouTubeTimestampLink(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || "")); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/^(?:www|m|music)\./, "");
  let videoId = "";
  if (host === "youtu.be") {
    videoId = u.pathname.split("/").filter(Boolean)[0] || "";
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] === "watch") videoId = u.searchParams.get("v") || "";
    else if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") videoId = parts[1] || "";
  }
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return null;
  let timeRaw = u.searchParams.get("t") ?? u.searchParams.get("start") ?? u.searchParams.get("time_continue");
  if (timeRaw == null && u.hash) {
    const hm = u.hash.match(/(?:^|[#&])(?:t|start)=([^&]+)/i);
    if (hm) timeRaw = hm[1];
  }
  return { videoId, seconds: parseYouTubeTime(timeRaw) };
}

export function isPdfUrl(url) {
  return /\.pdf(?:$|[?#])/i.test(String(url || ""));
}

export function inferFileName(url, mimeType = "application/pdf", contentDisposition = "") {
  const ext = mimeType === "application/pdf"
    ? ".pdf"
    : mimeType === "image/jpeg" ? ".jpg"
    : mimeType === "image/webp" ? ".webp"
    : mimeType === "image/gif" ? ".gif"
    : mimeType.startsWith("image/") ? ".png" : ".bin";
  const cd = String(contentDisposition || "");
  const mStar = cd.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  const mPlain = cd.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
  let raw = "";
  if (mStar) {
    try { raw = decodeURIComponent(mStar[1].trim()); } catch { raw = mStar[1].trim(); }
  } else if (mPlain) {
    raw = mPlain[1].trim();
  } else {
    try {
      const seg = new URL(String(url || "")).pathname.split("/").filter(Boolean).pop() || "";
      raw = decodeURIComponent(seg);
    } catch {}
  }
  const clean = raw.replace(/[\\/:*?"<>|\r\n]+/g, "_").trim();
  if (!clean) return mimeType === "application/pdf" ? "document.pdf" : `image${ext}`;
  return /\.(?:pdf|png|jpe?g|webp|gif)$/i.test(clean) ? clean : `${clean}${ext}`;
}

export function buildStreamInner(fullPrompt, files, convTuple) {
  const promptPayload = Array.isArray(files) && files.length > 0
    ? [fullPrompt, 0, null, files.map((f) => [[f.id, 1], f.name])]
    : [fullPrompt];
  return [promptPayload, null, convTuple];
}

export function buildAutoModelHeader(requestId) {
  const h = [];
  h[0] = 1;
  h[4] = AUTO_MODEL_HASH;
  h[7] = 0; // normal chat (enables YouTube/Search Connectors)
  h[8] = [4, 5, 6, 8];
  h[11] = 6;
  h[14] = 6;
  h[15] = 1;
  h[16] = requestId;
  return JSON.stringify(h);
}

export function buildDeleteBatchReq(cid) {
  return JSON.stringify([[["GzXR5e", JSON.stringify([String(cid)]), null, "generic"]]]);
}

export function isRemoteExpired(remote, now = Date.now(), ttlMs = REMOTE_CHAT_TTL_MS) {
  if (!remote?.cid) return false;
  return now - Number(remote.lastActiveAt || 0) >= ttlMs;
}

const INTERNAL_PLACEHOLDER_RE =
  /https?:\/\/googleusercontent\.com\/(?:lmdx|image_generation|image_retrieval|image_collection|youtube|map|shopping|immersive_entry_chip)[_a-z]*\/[^\s)]+/gi;

export function formatUrlLabel(rawUrl, maxLen = 40) {
  const s = String(rawUrl || "").trim();
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./i, "");
    const rest = (u.pathname === "/" ? "" : u.pathname) + u.search + u.hash;
    const full = host + rest;
    if (full.length <= maxLen) return full;
    if (!rest) return `${host.slice(0, maxLen - 1)}…`;
    const keep = Math.max(8, maxLen - host.length - 1);
    return `${host}${rest.slice(0, keep)}…`;
  } catch {
    return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  }
}

function isLmdxRichText(node) {
  return Array.isArray(node) && node.length >= 3 && node[0] === null && typeof node[1] === "number" && typeof node[2] === "string";
}

function formatLmdxRichText(node) {
  if (!isLmdxRichText(node)) return "";
  const text = node[2];
  const spans = Array.isArray(node[3]) ? node[3] : [];
  if (spans.length === 0) return text;
  const valid = spans
    .filter((sp) => Array.isArray(sp) && typeof sp[0] === "number" && typeof sp[1] === "number" && sp[0] >= 0 && sp[1] > sp[0] && sp[1] <= text.length)
    .sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [s, e, meta] of valid) {
    if (s < pos) continue;
    out += text.slice(pos, s);
    const chunk = text.slice(s, e);
    const url = typeof meta?.[1]?.[0] === "string" && /^https?:\/\//i.test(meta[1][0]) ? meta[1][0] : "";
    const style = meta?.[0]?.[4];
    if (url) out += `[${chunk}](${url})`;
    else if (style === 3) out += `\`${chunk}\``;
    else if (style === 2) out += `**${chunk}**`;
    else if (style === 1) out += `*${chunk}*`;
    else out += chunk;
    pos = e;
  }
  out += text.slice(pos);
  return out;
}

function collectLmdxRichText(node, out) {
  if (!node) return;
  if (isLmdxRichText(node)) {
    const s = formatLmdxRichText(node).trim();
    if (s && out[out.length - 1] !== s) out.push(s);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectLmdxRichText(item, out);
  } else if (typeof node === "object") {
    for (const v of Object.values(node)) collectLmdxRichText(v, out);
  }
}

function renderLmdxTree(tree) {
  const blocks = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== "object") return;
    if (Array.isArray(node["67"]?.[0])) {
      // LMDX Sequence / Steps
      const steps = node["67"][0].map((step, i) => {
        const title = formatLmdxRichText(step?.[0]).trim();
        const sub = formatLmdxRichText(step?.[1]).trim();
        const bodies = [];
        collectLmdxRichText(step?.[2], bodies);
        const head = title ? `${i + 1}. **${title}**${sub ? ` (${sub})` : ""}` : `${i + 1}.`;
        return bodies.length ? `${head}\n${bodies.join("\n")}` : head;
      }).filter(Boolean);
      if (steps.length) { blocks.push(steps.join("\n\n")); return; }
    }
    if (Array.isArray(node["69"])) {
      // LMDX Elicitations / Follow-up suggestions
      const [items, , msgNode] = node["69"];
      const lines = [];
      const msg = formatLmdxRichText(msgNode).trim();
      if (msg) lines.push(msg);
      if (Array.isArray(items)) {
        for (const it of items) {
          const label = formatLmdxRichText(it?.[0]).trim();
          if (label) lines.push(`- ${label}`);
        }
      }
      if (lines.length) { blocks.push(lines.join("\n")); return; }
    }
    const fallback = [];
    collectLmdxRichText(node, fallback);
    if (fallback.length) blocks.push(fallback.join("\n\n"));
  };
  visit(tree);
  return blocks.join("\n\n").trim();
}

export function extractLmdxMap(cand) {
  const map = new Map();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      if (
        node.length >= 2 &&
        Array.isArray(node[1]) &&
        typeof node[1][0] === "string" &&
        /^https?:\/\/googleusercontent\.com\//i.test(node[1][0])
      ) {
        const url = node[1][0];
        const rendered = renderLmdxTree(node[0]);
        map.set(url, rendered);
        return;
      }
      for (const item of node) walk(item);
      return;
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(cand?.[12]);
  return map;
}

export function resolveGeminiText(rawText, lmdxMap) {
  let out = String(rawText || "");
  if (!out) return "";
  if (lmdxMap && lmdxMap.size > 0) {
    for (const [url, md] of lmdxMap.entries()) {
      if (out.includes(url)) out = out.split(url).join(md);
    }
  }
  out = out.replace(INTERNAL_PLACEHOLDER_RE, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

export function parseGeminiLine(line, lmdxMap = null) {
  const clean = String(line || "").replace(/^\)\]\}'/, "").trim();
  if (!clean.startsWith("[")) return null;
  let env;
  try { env = JSON.parse(clean); } catch { return null; }
  if (!Array.isArray(env)) return null;

  let best = null;
  for (const item of env) {
    if (!Array.isArray(item) || item[0] !== "wrb.fr" || typeof item[2] !== "string") continue;
    let payload;
    try { payload = JSON.parse(item[2]); } catch { continue; }
    const cid = typeof payload?.[1]?.[0] === "string" ? payload[1][0] : "";
    const rid = typeof payload?.[1]?.[1] === "string" ? payload[1][1] : "";
    const cand = payload?.[4]?.[0];
    const rcid = typeof cand?.[0] === "string" ? cand[0] : "";
    const rawText = typeof cand?.[1]?.[0] === "string" ? cand[1][0] : "";
    const lineLmdx = extractLmdxMap(cand);
    const activeMap = lmdxMap || lineLmdx;
    if (lmdxMap && lineLmdx.size > 0) {
      for (const [k, v] of lineLmdx.entries()) lmdxMap.set(k, v);
    }
    const text = rawText ? resolveGeminiText(rawText, activeMap) : "";
    const thoughts = typeof cand?.[37]?.[0]?.[0] === "string" ? cand[37][0][0] : "";
    if (text || thoughts || cid) {
      best = { text, thoughts, cid, rid, rcid };
    }
  }
  return best;
}

export function buildPromptWithContext({ prompt, page = null, history = [] }) {
  const cleanPrompt = String(prompt || "").trim();
  const blocks = [];

  if (page?.isFile) {
    // Native PDF/image attachment is sent directly in StreamGenerate's file slot.
  } else if (page && isYouTubeVideoUrl(page.url)) {
    const ytLines = [
      t("ctxVideoUrl", page.url, "Video URL: $1"),
      page.title ? t("ctxVideoTitle", page.title, "Video title: $1") : "",
    ].filter(Boolean).join("\n");
    blocks.push(ytLines);
  } else if (page && (page.title || page.url || page.content)) {
    const header = [
      page.title ? t("ctxWebTitle", page.title, "Page title: $1") : "",
      page.url ? t("ctxWebUrl", page.url, "Page URL: $1") : "",
    ].filter(Boolean).join("\n");
    blocks.push(`${t("ctxWebHeader", undefined, "[Current Webpage Content]")}\n${header}\n\n${page.content || ""}`.trim());
  }

  if (history.length > 0) {
    const recent = history.slice(-6).map((item) => {
      const role = item.role === "user"
        ? t("ctxRoleUser", undefined, "User")
        : t("ctxRoleAssistant", undefined, "Assistant");
      const body = String(item.text || "").slice(0, 2000);
      return `${role}: ${body}`;
    }).join("\n\n");
    blocks.push(`${t("ctxPrevChatHeader", undefined, "[Previous Conversation]")}\n${recent}`);
  }

  if (blocks.length === 0) return cleanPrompt;
  if (page && isYouTubeVideoUrl(page.url) && history.length === 0) {
    return `${cleanPrompt}\n${blocks[0]}`;
  }
  return `${blocks.join("\n\n---\n\n")}\n\n---\n\n${t("ctxCurrentQuestion", cleanPrompt, "Current question: $1")}`;
}

export async function fetchSession({ force = false, signal } = {}) {
  if (!force && cachedSession && Date.now() - cachedSession.fetchedAt < SESSION_TTL_MS) {
    return cachedSession;
  }
  const res = await fetch(`${GEMINI_ORIGIN}/app`, {
    method: "GET",
    credentials: "include",
    signal,
  });
  if (!res.ok) throw new Error(t("errGeminiAccess", res.status, "Unable to access Gemini (HTTP $1)"));
  const html = await res.text();
  const at = extractToken("SNlM0e", html);
  const bl = extractToken("cfb2h", html);
  const fsid = extractToken("FdrFJe", html);
  const locale = html.match(/<html[^>]*\slang="([^"]+)"/)?.[1] || globalThis.chrome?.i18n?.getUILanguage?.() || "en";

  if (!at || !bl || !fsid) {
    cachedSession = null;
    const err = new Error(t("errNotLoggedIn", undefined, "Gemini sign-in not detected. Please sign in at gemini.google.com"));
    err.code = "NOT_LOGGED_IN";
    throw err;
  }

  cachedSession = { at, bl, fsid, locale, fetchedAt: Date.now() };
  return cachedSession;
}

export async function deleteGeminiChat(cid, { signal } = {}) {
  if (!cid) return false;
  const runOnce = async (forceSession) => {
    const session = await fetchSession({ force: forceSession, signal });
    const qs = new URLSearchParams({
      rpcids: "GzXR5e",
      bl: session.bl,
      "f.sid": session.fsid,
      hl: session.locale,
      _reqid: String(Math.floor(Math.random() * 900000) + 100000),
      rt: "c",
    });
    const res = await fetch(`${GEMINI_ORIGIN}/_/BardChatUi/data/batchexecute?${qs}`, {
      method: "POST",
      credentials: "include",
      signal,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "X-Same-Domain": "1",
      },
      body: new URLSearchParams({
        at: session.at,
        "f.req": buildDeleteBatchReq(cid),
      }),
    });
    if (!res.ok) {
      const err = new Error(t("errDeleteRemote", res.status, "Failed to delete remote chat (HTTP $1)"));
      err.status = res.status;
      throw err;
    }
    const body = await res.text();
    return body.includes('"wrb.fr","GzXR5e"');
  };

  try {
    return await runOnce(false);
  } catch (err) {
    if (err?.status === 400 || err?.status === 401 || err?.status === 403) {
      cachedSession = null;
      return await runOnce(true);
    }
    return false;
  }
}

export async function uploadGeminiFile(blob, fileName, { signal } = {}) {
  if (!blob || !blob.size) {
    throw new Error(t("errEmptyPage", undefined, "No readable content found"));
  }
  if (blob.size > MAX_UPLOAD_BYTES) {
    const mb = (blob.size / (1024 * 1024)).toFixed(1);
    throw new Error(t("errFileTooLarge", mb, "File is too large ($1 MB; max 50 MB)"));
  }
  const form = new FormData();
  form.append("file", blob, fileName || "document.pdf");
  const res = await fetch(GEMINI_UPLOAD_URL, {
    method: "POST",
    credentials: "include",
    signal,
    headers: { "Push-ID": GEMINI_UPLOAD_PUSH_ID },
    body: form,
  });
  if (!res.ok) {
    throw new Error(t("errUploadFile", res.status, "Failed to upload file to Gemini (HTTP $1)"));
  }
  const id = (await res.text()).trim();
  if (!id) {
    throw new Error(t("errUploadFile", res.status, "Failed to upload file to Gemini (HTTP $1)"));
  }
  return { id, name: fileName || "document.pdf" };
}

export async function streamGemini({
  prompt,
  page = null,
  files = [],
  history = [],
  conversation = null,
  signal,
  onUpdate,
}) {
  const continuing = !!(conversation?.cid && conversation?.rid && conversation?.rcid);
  const fullPrompt = buildPromptWithContext({
    prompt,
    page,
    history: continuing ? [] : history,
  });

  const runOnce = async (forceSession) => {
    const session = await fetchSession({ force: forceSession, signal });
    const requestId = crypto.randomUUID();
    const convTuple = continuing ? [conversation.cid, conversation.rid, conversation.rcid] : ["", "", ""];
    const inner = buildStreamInner(fullPrompt, files, convTuple);

    const qs = new URLSearchParams({
      bl: session.bl,
      "f.sid": session.fsid,
      hl: session.locale,
      _reqid: String(Math.floor(Math.random() * 900000) + 100000),
      rt: "c",
    });

    const res = await fetch(
      `${GEMINI_ORIGIN}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?${qs}`,
      {
        method: "POST",
        credentials: "include",
        signal,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Same-Domain": "1",
          "x-goog-ext-525001261-jspb": buildAutoModelHeader(requestId),
          "x-goog-ext-525005358-jspb": JSON.stringify([requestId, 1]),
          "x-goog-ext-73010989-jspb": "[0]",
          "x-goog-ext-73010990-jspb": "[0,0,0]",
        },
        body: new URLSearchParams({
          at: session.at,
          "f.req": JSON.stringify([null, JSON.stringify(inner)]),
        }),
      }
    );

    if (!res.ok) {
      const err = new Error(t("errGeminiRequest", res.status, "Gemini request failed (HTTP $1)"));
      err.status = res.status;
      throw err;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder("utf-8");
    let buf = "";
    let bestText = "";
    let bestThoughts = "";
    let cid = continuing ? conversation.cid : "";
    let rid = continuing ? conversation.rid : "";
    let rcid = continuing ? conversation.rcid : "";
    let checkedHtml = false;
    const lmdxMap = new Map();

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value, { stream: true });
        if (!checkedHtml) {
          checkedHtml = true;
          if (chunk.includes("<!DOCTYPE html>") || chunk.includes("<html")) {
            cachedSession = null;
            const err = new Error(t("errSessionExpired", undefined, "Gemini session expired. Please refresh or sign in again at gemini.google.com"));
            err.code = "NOT_LOGGED_IN";
            throw err;
          }
        }
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const parsed = parseGeminiLine(line, lmdxMap);
          if (!parsed) continue;
          let changed = false;
          if (parsed.cid && parsed.cid !== cid) { cid = parsed.cid; changed = true; }
          if (parsed.rid && parsed.rid !== rid) { rid = parsed.rid; changed = true; }
          if (parsed.rcid && parsed.rcid !== rcid) { rcid = parsed.rcid; changed = true; }
          if (parsed.text && parsed.text !== bestText) { bestText = parsed.text; changed = true; }
          if (parsed.thoughts && parsed.thoughts !== bestThoughts) { bestThoughts = parsed.thoughts; changed = true; }
          if (changed && onUpdate) onUpdate({ text: bestText, thoughts: bestThoughts, cid, rid, rcid });
        }
      }
      if (buf.trim()) {
        const parsed = parseGeminiLine(buf, lmdxMap);
        if (parsed) {
          if (parsed.cid) cid = parsed.cid;
          if (parsed.rid) rid = parsed.rid;
          if (parsed.rcid) rcid = parsed.rcid;
          if (parsed.text) bestText = parsed.text;
          if (parsed.thoughts) bestThoughts = parsed.thoughts;
          if (onUpdate) onUpdate({ text: bestText, thoughts: bestThoughts, cid, rid, rcid });
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!bestText) {
      const err = new Error(t("errEmptyResponse", undefined, "Gemini returned no content (session may have expired, please retry)"));
      err.code = "EMPTY_RESPONSE";
      throw err;
    }
    return { text: bestText, thoughts: bestThoughts, cid, rid, rcid };
  };

  try {
    return await runOnce(false);
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    if (err?.code === "NOT_LOGGED_IN" || err?.status === 400 || err?.status === 401 || err?.status === 403) {
      cachedSession = null;
      return await runOnce(true);
    }
    throw err;
  }
}
