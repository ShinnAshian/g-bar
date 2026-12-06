// Self-check for zero-backend G Bar (Auto + auto-delete lifecycle + chrome.i18n).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REMOTE_CHAT_TTL_MS,
  buildAutoModelHeader,
  buildDeleteBatchReq,
  buildPromptWithContext,
  buildStreamInner,
  extractToken,
  formatUrlLabel,
  inferFileName,
  isPdfUrl,
  isRemoteExpired,
  isYouTubeVideoUrl,
  parseGeminiLine,
  parseYouTubeTime,
  parseYouTubeTimestampLink,
  resolveGeminiText,
  t,
} from "./sidebar/gemini-web.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIDEBAR = path.join(__dirname, "sidebar");

// 1. HTML token extraction
const sampleHtml = 'window.WIZ_global_data={"SNlM0e":"tok123","cfb2h":"boq_test","FdrFJe":"-999"};';
assert.equal(extractToken("SNlM0e", sampleHtml), "tok123");
assert.equal(extractToken("cfb2h", sampleHtml), "boq_test");
assert.equal(extractToken("FdrFJe", sampleHtml), "-999");
assert.equal(extractToken("missing", sampleHtml), "");

// 2. Auto normal-chat header (enables YouTube/Search Connectors)
const h = JSON.parse(buildAutoModelHeader("req-1"));
assert.equal(h[4], "8c46e95b1a07cecc");
assert.equal(h[7], 0);
assert.equal(h[14], 6);

// 3. StreamGenerate line parsing (text + thoughts + cid/rid/rcid)
const sgPayload = JSON.stringify([
  null, ["c_abc123", "r_def456"], null, null,
  [[
    "rc_ghi789", ["Hello world"],
    ...Array(35).fill(null),
    [["Thinking step"]],
  ]],
]);
const parsedLine = parseGeminiLine(JSON.stringify([["wrb.fr", null, sgPayload]]));
assert.deepEqual(parsedLine, {
  text: "Hello world",
  thoughts: "Thinking step",
  cid: "c_abc123",
  rid: "r_def456",
  rcid: "rc_ghi789",
});

// 4. Delete RPC payload (GzXR5e)
const delReq = JSON.parse(buildDeleteBatchReq("c_abc123"));
assert.deepEqual(delReq, [[["GzXR5e", '["c_abc123"]', null, "generic"]]]);

// 5. Backend TTL expiration check
const now = 1_000_000;
assert.equal(isRemoteExpired(null, now), false);
assert.equal(isRemoteExpired({ cid: "c_1", lastActiveAt: now - REMOTE_CHAT_TTL_MS + 1 }, now), false);
assert.equal(isRemoteExpired({ cid: "c_1", lastActiveAt: now - REMOTE_CHAT_TTL_MS }, now), true);

// 6. YouTube video URL detection & clean prompt formatting (default English fallback)
assert.equal(isYouTubeVideoUrl("https://www.youtube.com/watch?v=b_eGYBSYBxw"), true);
assert.equal(isYouTubeVideoUrl("https://youtu.be/b_eGYBSYBxw"), true);
assert.equal(isYouTubeVideoUrl("https://www.youtube.com/shorts/abc123"), true);
assert.equal(isYouTubeVideoUrl("https://www.youtube.com/"), false);
assert.equal(isYouTubeVideoUrl("https://example.com"), false);

const ytPrompt = buildPromptWithContext({
  prompt: "Summarize this video",
  page: { url: "https://www.youtube.com/watch?v=b_eGYBSYBxw", title: "Demo Video", content: "" },
  history: [],
});
assert.ok(ytPrompt.includes("https://www.youtube.com/watch?v=b_eGYBSYBxw"));
assert.ok(!ytPrompt.includes("[Current Webpage Content]"));

const webPromptEn = buildPromptWithContext({
  prompt: "Summarize",
  page: { title: "Demo", url: "https://example.com", content: "Body text" },
  history: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hello" }],
});
assert.ok(webPromptEn.includes("Page title: Demo"));
assert.ok(webPromptEn.includes("Assistant: Hello"));
assert.ok(webPromptEn.endsWith("Current question: Summarize"));

// 7. chrome.i18n locale parity, placeholder parity & key coverage
const en = JSON.parse(fs.readFileSync(path.join(SIDEBAR, "_locales/en/messages.json"), "utf8"));
const zh = JSON.parse(fs.readFileSync(path.join(SIDEBAR, "_locales/zh_CN/messages.json"), "utf8"));
const enKeys = Object.keys(en).sort();
const zhKeys = Object.keys(zh).sort();
assert.deepEqual(zhKeys, enKeys, "en and zh_CN locale keys must match");

const placeholdersOf = (s) => [...s.matchAll(/\$(\d+)/g)].map((m) => m[1]).sort();
for (const k of enKeys) {
  assert.ok(en[k]?.message?.trim(), `en.${k} must be non-empty`);
  assert.ok(zh[k]?.message?.trim(), `zh_CN.${k} must be non-empty`);
  assert.deepEqual(placeholdersOf(zh[k].message), placeholdersOf(en[k].message), `placeholders mismatch for ${k}`);
}

const manifestSrc = fs.readFileSync(path.join(SIDEBAR, "manifest.json"), "utf8");
const htmlSrc = fs.readFileSync(path.join(SIDEBAR, "sidepanel.html"), "utf8");
const jsFiles = ["background.js", "sidepanel.js", "gemini-web.js"].map((f) =>
  fs.readFileSync(path.join(SIDEBAR, f), "utf8")
);

const referenced = new Set();
for (const m of manifestSrc.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) referenced.add(m[1]);
for (const m of htmlSrc.matchAll(/data-i18n(?:-[a-z]+)?="([A-Za-z0-9_]+)"/g)) referenced.add(m[1]);
for (const src of jsFiles) {
  for (const m of src.matchAll(/\bt\("([A-Za-z0-9_]+)"/g)) referenced.add(m[1]);
}
for (const k of referenced) {
  assert.ok(en[k], `Missing locale key: ${k}`);
}
for (const k of enKeys) {
  assert.ok(referenced.has(k), `Unused locale key: ${k}`);
}

// 8. Verify chrome.i18n mock resolves zh_CN prompts & placeholders
globalThis.chrome = {
  i18n: {
    getMessage(key, subs) {
      const msg = zh[key]?.message || "";
      if (!msg || subs == null) return msg;
      const arr = Array.isArray(subs) ? subs : [subs];
      return msg.replace(/\$(\d+)/g, (_, i) => String(arr[Number(i) - 1] ?? ""));
    },
  },
};
assert.equal(t("errGeminiRequest", 500), "Gemini 请求失败（HTTP 500）");
const webPromptZh = buildPromptWithContext({
  prompt: "总结一下",
  page: { title: "Demo", url: "https://example.com", content: "Body text" },
  history: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hello" }],
});
assert.ok(webPromptZh.includes("网页标题：Demo"));
assert.ok(webPromptZh.includes("助手: Hello"));
assert.ok(webPromptZh.endsWith("当前问题：总结一下"));
delete globalThis.chrome;

// 8b. PDF URL detection, filename inference, and StreamGenerate file attachment payload
assert.equal(isPdfUrl("https://cdn.example.com/papers/main.pdf?token=abc"), true);
assert.equal(isPdfUrl("https://example.com/paper.PDF#page=2"), true);
assert.equal(isPdfUrl("https://example.com/article"), false);
assert.equal(inferFileName("https://cdn.example.com/papers/main.pdf?token=1", "application/pdf"), "main.pdf");
assert.equal(inferFileName("https://arxiv.org/pdf/2401.12345", "application/pdf"), "2401.12345.pdf");
assert.equal(inferFileName("https://example.com/dl", "application/pdf", 'inline; filename="paper.pdf"'), "paper.pdf");
assert.deepEqual(
  buildStreamInner("Summarize", [{ id: "/contrib_service/ttl_1d/abc", name: "main.pdf" }], ["", "", ""]),
  [["Summarize", 0, null, [[["/contrib_service/ttl_1d/abc", 1], "main.pdf"]]], null, ["", "", ""]]
);
assert.equal(
  buildPromptWithContext({ prompt: "Summarize", page: { isFile: true, url: "https://x/main.pdf" } }),
  "Summarize"
);

// 8c. LMDX placeholder resolution, internal placeholder stripping & compact URL labels
assert.equal(formatUrlLabel("https://www.github.com/login/device"), "github.com/login/device");
assert.equal(formatUrlLabel("https://www.example.com/"), "example.com");
const shortDocUrl = formatUrlLabel(
  "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens"
);
assert.ok(shortDocUrl.startsWith("docs.github.com/en/"));
assert.ok(shortDocUrl.endsWith("…"));
assert.ok(shortDocUrl.length <= 40);

const lmdxUrl1 = "http://googleusercontent.com/lmdx_content/abcXYZ123";
const lmdxUrl2 = "http://googleusercontent.com/lmdx_content/defUVW456";
const lmdxCand = [
  "rc_lmdx1",
  [`Intro\n\n${lmdxUrl1}\n\n${lmdxUrl2}`],
  ...Array(10).fill(null),
  [{
    "89": [
      [
        [[{
          "67": [[
            [
              [null, 0, "Open token page"],
              [null, 0, "Sign in first"],
              [[null, [null, 0, "Visit GitHub Tokens and copy demo_token_ value.", [
                [6, 19, [null, ["https://github.com/settings/personal-access-tokens/new"]]],
                [29, 40, [[null, null, null, null, 3]]],
              ]]]],
            ],
          ]],
        }]],
        [lmdxUrl1],
      ],
      [
        [[{
          "69": [
            [[[null, 0, "Missing permission"], "Help me debug"]],
            null,
            [null, 0, "Next steps:"],
            1,
          ],
        }]],
        [lmdxUrl2],
      ],
    ],
  }],
];
const lmdxPayload = JSON.stringify([null, ["c_lmdx", "r_lmdx"], null, null, [lmdxCand]]);
const lmdxParsed = parseGeminiLine(JSON.stringify([["wrb.fr", null, lmdxPayload]]));
assert.ok(!lmdxParsed.text.includes("googleusercontent.com"));
assert.ok(lmdxParsed.text.includes("1. **Open token page** (Sign in first)"));
assert.ok(lmdxParsed.text.includes("Visit [GitHub Tokens](https://github.com/settings/personal-access-tokens/new) and copy `demo_token_` value."));
assert.ok(lmdxParsed.text.includes("Next steps:\n- Missing permission"));
assert.equal(
  resolveGeminiText("Hello http://googleusercontent.com/lmdx_content/orphanToken999 world", null),
  "Hello  world"
);

// 8b. YouTube timestamp parsing for in-place seek
assert.equal(parseYouTubeTime("0"), 0);
assert.equal(parseYouTubeTime("135"), 135);
assert.equal(parseYouTubeTime("135s"), 135);
assert.equal(parseYouTubeTime("135.8s"), 135);
assert.equal(parseYouTubeTime("2m15s"), 135);
assert.equal(parseYouTubeTime("1h2m15s"), 3735);
assert.equal(parseYouTubeTime("1h5s"), 3605);
assert.equal(parseYouTubeTime("02:15"), 135);
assert.equal(parseYouTubeTime("1:02:15"), 3735);
assert.equal(parseYouTubeTime("bad"), null);
assert.deepEqual(
  parseYouTubeTimestampLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=135s"),
  { videoId: "dQw4w9WgXcQ", seconds: 135 }
);
assert.deepEqual(
  parseYouTubeTimestampLink("https://youtu.be/dQw4w9WgXcQ?t=2m15s"),
  { videoId: "dQw4w9WgXcQ", seconds: 135 }
);
assert.deepEqual(
  parseYouTubeTimestampLink("https://m.youtube.com/watch?v=dQw4w9WgXcQ#t=0s"),
  { videoId: "dQw4w9WgXcQ", seconds: 0 }
);
assert.deepEqual(
  parseYouTubeTimestampLink("https://www.youtube.com/live/dQw4w9WgXcQ?start=90"),
  { videoId: "dQw4w9WgXcQ", seconds: 90 }
);
assert.deepEqual(
  parseYouTubeTimestampLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
  { videoId: "dQw4w9WgXcQ", seconds: null }
);
assert.equal(parseYouTubeTimestampLink("https://example.com/watch?v=dQw4w9WgXcQ&t=10"), null);

// 9. Verify manifest icon files exist and match declared PNG dimensions
const manifestObj = JSON.parse(manifestSrc);
for (const iconMap of [manifestObj.icons, manifestObj.action?.default_icon]) {
  assert.ok(iconMap && Object.keys(iconMap).length > 0, "Missing manifest icons");
  for (const [sizeStr, relPath] of Object.entries(iconMap)) {
    const size = Number(sizeStr);
    const buf = fs.readFileSync(path.join(SIDEBAR, relPath));
    assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `Invalid PNG: ${relPath}`);
    assert.equal(buf.readUInt32BE(16), size, `Width mismatch for ${relPath}`);
    assert.equal(buf.readUInt32BE(20), size, `Height mismatch for ${relPath}`);
  }
}

console.log(`[PASS] G Bar unit, i18n & icon checks (${enKeys.length} keys, 4 icons verified)`);
