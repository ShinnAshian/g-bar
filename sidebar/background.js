import { deleteGeminiChat, isRemoteExpired, t } from "./gemini-web.js";

const MENU_ID = "g-bar-summarize";
const CLEANUP_ALARM = "cleanup-remote-chats";

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

function ensureContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: t("menuSummarizePage", undefined, "Summarize current page"),
      contexts: ["action", "page"],
    });
  });
}

function ensureCleanupAlarm() {
  chrome.alarms.create(CLEANUP_ALARM, { periodInMinutes: 1 });
}

async function getTabChats() {
  const { tabChats } = await chrome.storage.local.get({ tabChats: {} });
  return tabChats && typeof tabChats === "object" ? tabChats : {};
}

async function cleanupTabOnClose(tabId) {
  const key = String(tabId);
  const tabChats = await getTabChats();
  const entry = tabChats[key];
  if (!entry) return;

  delete tabChats[key];
  await chrome.storage.local.set({ tabChats });

  if (entry.remote?.cid) {
    await deleteGeminiChat(entry.remote.cid).catch(() => {});
  }
}

async function cleanupExpiredAndOrphanedChats() {
  const [tabChats, openTabs] = await Promise.all([
    getTabChats(),
    chrome.tabs.query({}).catch(() => []),
  ]);
  const openIds = new Set(openTabs.map((t) => String(t.id)));
  const now = Date.now();

  const toDeleteOrphans = [];
  const toExpireRemotes = [];

  for (const [id, entry] of Object.entries(tabChats)) {
    if (!openIds.has(id)) {
      toDeleteOrphans.push({ id, cid: entry?.remote?.cid || "" });
    } else if (isRemoteExpired(entry?.remote, now)) {
      toExpireRemotes.push({ id, cid: entry.remote.cid });
    }
  }

  if (toDeleteOrphans.length === 0 && toExpireRemotes.length === 0) return;

  const cids = [...toDeleteOrphans, ...toExpireRemotes].map((x) => x.cid).filter(Boolean);
  await Promise.allSettled(cids.map((cid) => deleteGeminiChat(cid)));

  // Re-read before writing so concurrent sidepanel updates are never clobbered.
  const fresh = await getTabChats();
  for (const { id } of toDeleteOrphans) {
    delete fresh[id];
  }
  for (const { id, cid } of toExpireRemotes) {
    if (fresh[id]?.remote?.cid === cid) {
      fresh[id].remote = null;
      fresh[id].pageContextSentForUrl = "";
    }
  }
  await chrome.storage.local.set({ tabChats: fresh });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
  ensureCleanupAlarm();
  cleanupExpiredAndOrphanedChats().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureContextMenu();
  ensureCleanupAlarm();
  cleanupExpiredAndOrphanedChats().catch(() => {});
});

ensureCleanupAlarm();

chrome.tabs.onRemoved.addListener((tabId) => {
  cleanupTabOnClose(tabId).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CLEANUP_ALARM) {
    cleanupExpiredAndOrphanedChats().catch(() => {});
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  // sidePanel.open() must be invoked synchronously inside the user-gesture callback.
  if (tab?.windowId != null) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
  chrome.storage.local.set({
    pendingSummarize: {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
      tabId: tab?.id ?? null,
    },
  });
});
