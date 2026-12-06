import {
  MAX_UPLOAD_BYTES,
  deleteGeminiChat,
  fetchSession,
  formatUrlLabel,
  inferFileName,
  isPdfUrl,
  isRemoteExpired,
  isYouTubeVideoUrl,
  parseYouTubeTimestampLink,
  streamGemini,
  t,
  uploadGeminiFile,
} from "./gemini-web.js";

const $ = (id) => document.getElementById(id);

function applyI18n() {
  const uiLang = chrome.i18n?.getUILanguage?.();
  if (uiLang) document.documentElement.lang = uiLang;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n, undefined, el.textContent);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder, undefined, el.placeholder);
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.title = t(el.dataset.i18nTitle, undefined, el.title);
  });
}
applyI18n();

let currentTabId = null;
let controller = null;
let streamingTabId = null;
let sessionReady = null;
let lastHandledSummarizeId = "";

/* ---------------- Safe DOM-only Markdown renderer (zero innerHTML) ---------------- */

function splitTrailingUrlPunct(raw) {
  let url = raw;
  let trail = "";
  while (url.length > 0) {
    const ch = url[url.length - 1];
    if (/[.,;:!?。，；：！？、】【「」『』"'\]>]/.test(ch)) {
      trail = ch + trail;
      url = url.slice(0, -1);
    } else if (ch === ")") {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        trail = ch + trail;
        url = url.slice(0, -1);
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return [url, trail];
}

function makeLink(href, label) {
  const a = document.createElement("a");
  const cleanLabel = String(label || "").trim();
  a.textContent = !cleanLabel || /^https?:\/\//i.test(cleanLabel) ? formatUrlLabel(cleanLabel || href) : label;
  a.href = href;
  a.title = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function appendInline(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^\s*](?:[^*\n]*[^\s*])?\*|\[[^\]]+\]\(https?:\/\/(?:\([^)\s]*\)|[^)\s])+\)|https?:\/\/[^\s<>]+)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith("**")) {
      const strong = document.createElement("strong");
      appendInline(strong, tok.slice(2, -2));
      parent.appendChild(strong);
    } else if (tok.startsWith("*")) {
      const em = document.createElement("em");
      appendInline(em, tok.slice(1, -1));
      parent.appendChild(em);
    } else if (tok.startsWith("[")) {
      const sep = tok.indexOf("](");
      const label = tok.slice(1, sep);
      const href = tok.slice(sep + 2, -1);
      parent.appendChild(makeLink(href, label));
    } else {
      const [url, trail] = splitTrailingUrlPunct(tok);
      if (url) parent.appendChild(makeLink(url, ""));
      if (trail) parent.appendChild(document.createTextNode(trail));
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function renderMarkdown(container, src) {
  const frag = document.createDocumentFragment();
  const parts = String(src || "").split(/(```[\w#+.-]*\n[\s\S]*?```)/g);

  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("```") && part.endsWith("```")) {
      const nl = part.indexOf("\n");
      const codeText = nl === -1 ? part.slice(3, -3) : part.slice(nl + 1, -3).replace(/\n$/, "");
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeText;
      const btn = document.createElement("button");
      btn.className = "copy-btn";
      btn.textContent = t("btnCopy", undefined, "Copy");
      btn.addEventListener("click", () => {
        navigator.clipboard?.writeText(codeText).then(() => {
          btn.textContent = t("btnCopied", undefined, "Copied");
          setTimeout(() => { btn.textContent = t("btnCopy", undefined, "Copy"); }, 1200);
        }).catch(() => {});
      });
      pre.append(btn, code);
      frag.appendChild(pre);
      continue;
    }

    const lines = part.split("\n");
    let listEl = null;
    let listTag = "";
    const flushList = () => {
      if (listEl) {
        frag.appendChild(listEl);
        listEl = null;
        listTag = "";
      }
    };

    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line.trim()) { flushList(); continue; }
      if (/^---+$/.test(line.trim())) {
        flushList();
        frag.appendChild(document.createElement("hr"));
        continue;
      }
      const h = line.match(/^(#{1,3})\s+(.+)$/);
      if (h) {
        flushList();
        const el = document.createElement("h" + h[1].length);
        appendInline(el, h[2]);
        frag.appendChild(el);
        continue;
      }
      const ul = line.match(/^\s*[-*•]\s+(.+)$/);
      const ol = line.match(/^\s*(\d+)\.\s+(.+)$/);
      if (ul || ol) {
        const tag = ul ? "ul" : "ol";
        if (listTag !== tag) {
          flushList();
          listEl = document.createElement(tag);
          if (ol && Number(ol[1]) > 1) listEl.start = Number(ol[1]);
          listTag = tag;
        }
        const li = document.createElement("li");
        appendInline(li, ul ? ul[1] : ol[2]);
        listEl.appendChild(li);
        continue;
      }
      flushList();
      const p = document.createElement("p");
      appendInline(p, line);
      frag.appendChild(p);
    }
    flushList();
  }

  container.replaceChildren(frag);
}

/* ---------------- Per-tab persistent chat store ---------------- */

function emptyTabEntry() {
  return { url: "", messages: [], remote: null, pageContextSentForUrl: "" };
}

async function getTabEntry(tabId) {
  if (tabId == null) return emptyTabEntry();
  const { tabChats } = await chrome.storage.local.get({ tabChats: {} });
  const raw = tabChats?.[String(tabId)];
  return raw ? { ...emptyTabEntry(), ...raw, messages: Array.isArray(raw.messages) ? raw.messages : [] } : emptyTabEntry();
}

async function updateTabEntry(tabId, mutator) {
  if (tabId == null) return null;
  const key = String(tabId);
  const { tabChats } = await chrome.storage.local.get({ tabChats: {} });
  const map = tabChats && typeof tabChats === "object" ? tabChats : {};
  const cur = map[key] ? { ...emptyTabEntry(), ...map[key], messages: Array.isArray(map[key].messages) ? map[key].messages : [] } : emptyTabEntry();
  const next = mutator(cur) || cur;
  map[key] = next;
  await chrome.storage.local.set({ tabChats: map });
  return next;
}

/* ---------------- Auth status ---------------- */

function updateAuthStatus(ready, errMsg = "") {
  $("loginBanner").hidden = ready;
  if (!ready) $("bannerText").textContent = errMsg || t("loginPrompt");
}

async function initSession({ force = false } = {}) {
  const run = (async () => {
    try {
      await fetchSession({ force });
      updateAuthStatus(true);
      return true;
    } catch (err) {
      updateAuthStatus(false, err?.code === "NOT_LOGGED_IN" ? t("loginPrompt") : t("connectFailed"));
      return false;
    }
  })();
  sessionReady = run;
  return run;
}

/* ---------------- Live webpage reader (DOM + Shadow DOM + iframes) ---------------- */

function extractFrameText() {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "TEMPLATE", "CANVAS", "IFRAME"]);
  const chunks = [];
  let chars = 0;
  const MAX = 24000;

  function walk(root) {
    if (!root || chars >= MAX) return;
    if (root.nodeType === 3) {
      const t = (root.nodeValue || "").replace(/\s+/g, " ").trim();
      if (t) { chunks.push(t); chars += t.length + 1; }
      return;
    }
    if (root.nodeType === 1) {
      if (SKIP.has(root.tagName)) return;
      if (root.hidden || root.getAttribute?.("aria-hidden") === "true") return;
      const st = getComputedStyle(root);
      if (st.display === "none" || st.visibility === "hidden") return;
      if (root.shadowRoot) walk(root.shadowRoot);
    }
    for (let c = root.firstChild; c && chars < MAX; c = c.nextSibling) {
      walk(c);
    }
  }

  const contentType = (document.contentType || "").toLowerCase();
  if (contentType === "application/pdf" || contentType.startsWith("image/")) {
    return { text: "", contentType, embedUrl: location.href };
  }
  const primary = document.querySelector("article, main, [role='main']");
  const root = primary && (primary.innerText || "").trim().length > 400 ? primary : document.body;
  if (root) walk(root);
  const text = chunks.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX);
  let embedUrl = "";
  if (!text) {
    const emb = document.querySelector('embed[type="application/pdf"], object[type="application/pdf"]');
    const rawSrc = emb?.getAttribute("src") || emb?.getAttribute("data") || "";
    if (rawSrc && rawSrc !== "about:blank") {
      try { embedUrl = new URL(rawSrc, location.href).href; } catch {}
    }
  }
  return { text, contentType, embedUrl };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function readTabContent(tab) {
  if (!tab?.id) throw new Error(t("errNoActiveTab"));
  const url = tab.url || tab.pendingUrl || "";
  const title = tab.title || "";
  if (!url || /^(chrome|edge|about|devtools|chrome-extension|view-source):/i.test(url)) {
    throw new Error(t("errBuiltinPage", url || t("noUrl")));
  }

  // On YouTube videos, pass clean URL + title directly so Gemini Auto's native YouTube Connector triggers cleanly.
  if (isYouTubeVideoUrl(url)) {
    return { url, title, content: "", isYouTubeVideo: true, readMs: 0 };
  }

  const t0 = performance.now();
  let results = null;
  let scriptErr = null;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: extractFrameText,
    });
  } catch (err) {
    scriptErr = err;
  }

  const readMs = Math.round(performance.now() - t0);
  const frames = (results || []).map((r) => r?.result).filter(Boolean);
  const mainFrame = frames[0] || null;

  if (mainFrame?.contentType === "application/pdf" || mainFrame?.contentType?.startsWith("image/")) {
    return { url, title, content: "", isFile: true, fileUrl: url, mimeType: mainFrame.contentType, readMs };
  }

  const content = frames
    .map((f) => (typeof f?.text === "string" ? f.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n---\n\n")
    .slice(0, 24000);

  if (content) {
    return { url, title, content, isYouTubeVideo: false, readMs };
  }

  const embedPdfUrl = frames.map((f) => f?.embedUrl).find(Boolean) || "";
  if (embedPdfUrl || isPdfUrl(url)) {
    return { url, title, content: "", isFile: true, fileUrl: embedPdfUrl || url, mimeType: "application/pdf", readMs };
  }
  if (scriptErr) {
    throw new Error(t("errReadPage", scriptErr.message));
  }
  throw new Error(t("errEmptyPage"));
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function fetchTabFile(fileUrl, fallbackMime, { signal } = {}) {
  const res = await fetch(fileUrl, { credentials: "include", signal });
  if (!res.ok) throw new Error(t("errFetchFile", res.status));
  const buf = await res.arrayBuffer();
  if (!buf.byteLength) throw new Error(t("errEmptyPage"));
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(t("errFileTooLarge", (buf.byteLength / (1024 * 1024)).toFixed(1)));
  }
  const headerMime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const sig = new Uint8Array(buf.slice(0, 5));
  const hasPdfMagic = sig.length === 5 && sig[0] === 0x25 && sig[1] === 0x50 && sig[2] === 0x44 && sig[3] === 0x46 && sig[4] === 0x2d;
  const mimeType = hasPdfMagic ? "application/pdf" : (headerMime || fallbackMime || "");
  if (mimeType !== "application/pdf" && !mimeType.startsWith("image/")) {
    throw new Error(t("errEmptyPage"));
  }
  const fileName = inferFileName(fileUrl, mimeType, res.headers.get("content-disposition") || "");
  return { blob: new Blob([buf], { type: mimeType }), fileName, mimeType, sizeBytes: buf.byteLength };
}

/* ---------------- Chat UI & tab history rendering ---------------- */

function appendMessage(role, initialText = "") {
  const div = document.createElement("div");
  div.className = "msg " + role;
  if (role === "assistant") {
    const details = document.createElement("details");
    details.className = "think";
    details.hidden = true;
    const summary = document.createElement("summary");
    summary.textContent = t("thinkingTitle");
    const thinkPre = document.createElement("pre");
    details.append(summary, thinkPre);

    const body = document.createElement("div");
    body.className = "md";
    if (initialText) renderMarkdown(body, initialText);

    const meta = document.createElement("div");
    meta.className = "meta";
    meta.hidden = true;

    div.append(details, body, meta);
    $("chat").appendChild(div);
    $("chat").scrollTop = $("chat").scrollHeight;

    let rawMd = initialText;
    let rafId = 0;
    const scheduleRender = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        renderMarkdown(body, rawMd);
        $("chat").scrollTop = $("chat").scrollHeight;
      });
    };

    return {
      setThink(t) {
        if (!t) return;
        details.hidden = false;
        thinkPre.textContent = t;
        $("chat").scrollTop = $("chat").scrollHeight;
      },
      setText(txt) {
        rawMd = txt;
        scheduleRender();
      },
      appendError(msg) {
        rawMd += (rawMd ? "\n\n" : "") + t("errorPrefix") + msg;
        this.flush();
      },
      flush() {
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        renderMarkdown(body, rawMd);
        $("chat").scrollTop = $("chat").scrollHeight;
      },
      setMeta(text) {
        meta.hidden = !text;
        meta.textContent = text;
      },
    };
  }
  div.textContent = initialText;
  $("chat").appendChild(div);
  $("chat").scrollTop = $("chat").scrollHeight;
  return div;
}

async function renderTabHistory(tabId) {
  currentTabId = tabId;
  const entry = await getTabEntry(tabId);
  if (currentTabId !== tabId) return;
  $("chat").replaceChildren();
  for (const m of entry.messages) {
    if (m.role === "user") {
      appendMessage("user", m.displayText || m.text);
    } else if (m.role === "assistant") {
      const out = appendMessage("assistant", m.text || "");
      if (m.thoughts) out.setThink(m.thoughts);
      if (m.meta) out.setMeta(m.meta);
    }
  }
  setBusy(!!controller && streamingTabId === tabId);
}

function setBusy(busy) {
  const btn = $("btnSend");
  btn.textContent = busy ? t("btnStop") : t("btnSend");
  btn.className = busy ? "danger" : "primary";
}

/* ---------------- Send prompt with remote TTL & local persistence ---------------- */

async function sendPrompt(userText, { includePage = false, freshPage = false, displayText = null } = {}) {
  if (!userText.trim()) return;
  if (controller) controller.abort();

  const tab = await getActiveTab();
  const tabId = tab?.id ?? null;
  if (tabId == null) return;
  if (currentTabId !== tabId) await renderTabHistory(tabId);

  controller = new AbortController();
  streamingTabId = tabId;
  setBusy(true);

  const curUrl = tab.url || tab.pendingUrl || "";
  let entry = await getTabEntry(tabId);

  // Enforce backend deletion TTL immediately if alarm hasn't fired yet; local messages stay intact.
  if (entry.remote?.cid && isRemoteExpired(entry.remote)) {
    const expiredCid = entry.remote.cid;
    deleteGeminiChat(expiredCid).catch(() => {});
    entry = await updateTabEntry(tabId, (e) => {
      if (e.remote?.cid === expiredCid) {
        e.remote = null;
        e.pageContextSentForUrl = "";
      }
      return e;
    });
  }

  const continuing = !!(entry.remote?.cid && entry.remote?.rid && entry.remote?.rcid);
  let pageInfo = null;
  let readMs = 0;

  try {
    if (includePage) {
      const alreadySentThisUrl = continuing && !freshPage && entry.pageContextSentForUrl === curUrl && curUrl;
      if (!alreadySentThisUrl) {
        pageInfo = await readTabContent(tab);
        readMs = pageInfo.readMs;
      }
    }
  } catch (err) {
    appendMessage("assistant", t("errReadTabPrefix", err.message));
    setBusy(false);
    controller = null;
    streamingTabId = null;
    return;
  }

  const shownUserText = displayText || userText;
  const priorHistory = entry.messages.map((m) => ({ role: m.role, text: m.text }));

  await updateTabEntry(tabId, (e) => {
    e.url = curUrl;
    e.messages.push({ role: "user", text: userText, displayText: shownUserText });
    return e;
  });

  appendMessage("user", shownUserText);
  const out = appendMessage("assistant", "");
  const fileLabel = pageInfo?.isFile
    ? (pageInfo.mimeType?.startsWith("image/") ? t("fileTypeImage") : "PDF")
    : "";
  if (pageInfo) {
    out.setMeta(
      pageInfo.isFile
        ? t("metaUploadingFile", fileLabel)
        : pageInfo.isYouTubeVideo
          ? t("metaYoutubeLinked")
          : (readMs ? t("metaPageReadMs", readMs) : t("metaPageAttached"))
    );
  }

  const t0 = performance.now();
  let firstTokenMs = null;
  let savedCid = entry.remote?.cid || "";
  const isCurrentView = () => currentTabId === tabId;

  try {
    let files = [];
    if (pageInfo?.isFile) {
      const fileData = await fetchTabFile(pageInfo.fileUrl, pageInfo.mimeType, { signal: controller.signal });
      const uploaded = await uploadGeminiFile(fileData.blob, fileData.fileName, { signal: controller.signal });
      files = [uploaded];
      if (isCurrentView()) {
        out.setMeta(t("metaFileAttached", [fileLabel, formatBytes(fileData.sizeBytes)]));
      }
    }

    const res = await streamGemini({
      prompt: userText,
      page: pageInfo,
      files,
      history: priorHistory,
      conversation: continuing ? entry.remote : null,
      signal: controller.signal,
      onUpdate({ text, thoughts, cid, rid, rcid }) {
        if (firstTokenMs === null && (text || thoughts)) {
          firstTokenMs = Math.round(performance.now() - t0);
        }
        // Persist newly created remote cid immediately so closing the tab mid-stream still deletes it.
        if (cid && cid !== savedCid) {
          savedCid = cid;
          updateTabEntry(tabId, (e) => {
            e.remote = { cid, rid, rcid, lastActiveAt: Date.now() };
            return e;
          }).catch(() => {});
        }
        if (isCurrentView()) {
          if (thoughts) out.setThink(thoughts);
          if (text) out.setText(text);
        }
      },
    });

    const totalMs = Math.round(performance.now() - t0);
    const parts = [];
    if (firstTokenMs != null) parts.push(t("metaFirstToken", (firstTokenMs / 1000).toFixed(1)));
    parts.push(t("metaTotalTime", (totalMs / 1000).toFixed(1)));
    const metaText = parts.join(" · ");

    if (isCurrentView()) {
      out.flush();
      out.setMeta(metaText);
    }

    await updateTabEntry(tabId, (e) => {
      e.url = curUrl;
      e.messages.push({ role: "assistant", text: res.text, thoughts: res.thoughts || "", meta: metaText });
      if (res.cid) {
        e.remote = { cid: res.cid, rid: res.rid, rcid: res.rcid, lastActiveAt: Date.now() };
        if (pageInfo && curUrl) e.pageContextSentForUrl = curUrl;
      }
      return e;
    });
    updateAuthStatus(true);
  } catch (err) {
    if (err?.name !== "AbortError") {
      const msg = err?.message || String(err);
      if (isCurrentView()) out.appendError(msg);
      if (err?.code === "NOT_LOGGED_IN") updateAuthStatus(false, t("loginPrompt"));
    } else if (isCurrentView()) {
      out.flush();
    }
  } finally {
    if (streamingTabId === tabId) {
      controller = null;
      streamingTabId = null;
      if (isCurrentView()) setBusy(false);
    }
  }
}

/* ---------------- Event wiring & persisted preferences ---------------- */

$("chkPage").addEventListener("change", () => {
  chrome.storage?.local?.set({ includePage: $("chkPage").checked });
});

$("btnSend").addEventListener("click", () => {
  if (controller) {
    controller.abort();
    return;
  }
  const q = $("input").value.trim();
  if (!q) return;
  $("input").value = "";
  sendPrompt(q, { includePage: $("chkPage").checked });
});

async function seekYouTubeTab(tabId, seconds, fallbackUrl) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [seconds],
      func: (sec) => {
        const player = document.getElementById("movie_player");
        if (player && typeof player.seekTo === "function") {
          player.seekTo(sec, true);
          if (typeof player.playVideo === "function") player.playVideo();
          return true;
        }
        const video = document.querySelector("video.html5-main-video") || document.querySelector("video");
        if (video) {
          video.currentTime = sec;
          video.play?.().catch(() => {});
          return true;
        }
        return false;
      },
    });
    if (results?.[0]?.result) return true;
  } catch {}
  if (chrome.tabs?.update) {
    await chrome.tabs.update(tabId, { url: fallbackUrl });
    return true;
  }
  return false;
}

$("chat").addEventListener("click", async (e) => {
  const a = e.target?.closest?.("a[href]");
  if (!a || !/^https?:\/\//i.test(a.href)) return;
  if (!chrome.tabs?.create) return;
  e.preventDefault();
  if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
    const target = parseYouTubeTimestampLink(a.href);
    if (target && target.seconds != null) {
      const tab = await getActiveTab().catch(() => null);
      const current = parseYouTubeTimestampLink(tab?.url || tab?.pendingUrl || "");
      if (tab?.id != null && current && current.videoId === target.videoId) {
        const ok = await seekYouTubeTab(tab.id, target.seconds, a.href);
        if (ok) return;
      }
    }
  }
  chrome.tabs.create({ url: a.href });
});

let isImeComposing = false;
let lastCompositionEndAt = 0;
$("input").addEventListener("compositionstart", () => { isImeComposing = true; });
$("input").addEventListener("compositionend", () => {
  isImeComposing = false;
  lastCompositionEndAt = Date.now();
});
$("input").addEventListener("keydown", (e) => {
  if (
    e.key === "Enter" &&
    !e.shiftKey &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !isImeComposing &&
    Date.now() - lastCompositionEndAt > 30
  ) {
    e.preventDefault();
    if (!controller) $("btnSend").click();
  }
});

$("btnLogin").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://gemini.google.com/app" });
});

$("btnRetry").addEventListener("click", () => initSession({ force: true }));

chrome.tabs?.onActivated?.addListener(({ tabId }) => {
  renderTabHistory(tabId).catch(() => {});
});

async function handlePendingSummarize(req) {
  if (!req?.id || req.id === lastHandledSummarizeId) return;
  lastHandledSummarizeId = req.id;
  chrome.storage?.local?.remove("pendingSummarize");
  if (Date.now() - Number(req.ts || 0) > 15000) return;
  const ok = await (sessionReady || initSession());
  if (!ok) return;
  const tab = await getActiveTab();
  const isYt = isYouTubeVideoUrl(tab?.url || tab?.pendingUrl || "");
  sendPrompt(isYt ? t("youtubeSummarizePrompt") : t("summarizePrompt"), {
    includePage: true,
    freshPage: true,
    displayText: isYt ? t("displaySummarizeVideo") : t("displaySummarizePage"),
  });
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.pendingSummarize?.newValue) {
    handlePendingSummarize(changes.pendingSummarize.newValue);
  }
});

chrome.storage?.local?.get(
  { includePage: true, pendingSummarize: null },
  async (prefs) => {
    if (typeof prefs?.includePage === "boolean") $("chkPage").checked = prefs.includePage;
    const tab = await getActiveTab();
    if (tab?.id != null) await renderTabHistory(tab.id);
    initSession();
    if (prefs?.pendingSummarize) handlePendingSummarize(prefs.pendingSummarize);
  }
);
