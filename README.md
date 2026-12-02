# G Bar

A zero-backend Chrome / Chromium MV3 sidebar extension powered directly by your existing Gemini Web session (`gemini.google.com`).

## Features

- **Zero backend, zero API key**: Reuses your logged-in `gemini.google.com` browser session directly—no local server, daemon, or proxy required.
- **Webpage, PDF, image & YouTube Q&A**:
  - Reads live DOM content (including Shadow DOM and iframes) on regular webpages.
  - Detects PDF and direct image tabs and uploads them natively to Gemini (supports text, formulas, charts, and tables).
  - Links YouTube video URLs directly so Gemini Auto's native YouTube Connector analyzes the video.
- **Right-click quick summary**: Right-click any page (or the toolbar icon) and choose **Summarize current page** / **总结当前页**.
- **Privacy-first chat lifecycle**:
  - Keeps per-tab chat history locally while the tab stays open (closing/reopening the side panel preserves your conversation).
  - Automatically deletes the remote Gemini conversation when the tab closes or after 10 minutes of inactivity.
- **Minimal native UI & i18n**: Light/dark mode following system theme, English & Simplified Chinese via `chrome.i18n`, and `Alt+G` (`Option+G` on macOS) toggle shortcut.

## Installation

1. Download the latest `g-bar-v0.1.0.zip` from **Releases** and unzip it (or clone this repo and use the `sidebar/` folder).
2. Open `chrome://extensions` in Chrome or any Chromium-based browser and enable **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder (or `sidebar/`).
4. Make sure you are signed in at `https://gemini.google.com`, then press `Alt+G` (`Option+G` on macOS) or click the **G Bar** toolbar icon.

> For local `file://` webpages or PDFs, enable **Allow access to file URLs** on the extension's details page in `chrome://extensions`.

## Self-Check

```bash
node test.mjs
```

## Privacy & Disclaimer

- **No telemetry, no third-party servers**: Page content and PDFs are sent only from your browser directly to your own Google Gemini account.
- **Unofficial project**: G Bar is an independent open-source extension and is not affiliated with or endorsed by Google. It relies on Gemini Web endpoints that may change over time.

## License

MIT
