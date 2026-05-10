// Misskey-DL: background service worker
// 画像上に右クリックメニュー「ダウンロードする」を表示する。

const MENU_ID = "misskey-dl-download-image";

// 拡張機能のインストール / 起動時にコンテキストメニューを作成
function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "ダウンロードする",
      contexts: ["image"],
      documentUrlPatterns: ["https://misskey.io/*"],
      targetUrlPatterns: ["https://*/*"]
    });
  });
}

chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

// メニュークリック時にコンテンツスクリプトへ問い合わせ、ファイル名を組み立ててダウンロード
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  if (!tab || !tab.id) return;
  if (!info.srcUrl) return;

  // misskey.io 以外は無視
  try {
    const tabUrl = new URL(tab.url || "");
    if (tabUrl.hostname !== "misskey.io") return;
  } catch {
    return;
  }

  let meta = null;
  try {
    meta = await chrome.tabs.sendMessage(tab.id, {
      type: "MISSKEY_DL_GET_NOTE_META",
      srcUrl: info.srcUrl,
      frameId: info.frameId
    });
  } catch (e) {
    console.warn("[Misskey-DL] content script 通信失敗:", e);
  }

  const downloadUrl = (meta && meta.downloadUrl) || info.srcUrl;
  const filename = buildFilename(meta, downloadUrl);

  try {
    console.log("[Misskey-DL] ダウンロードURL:", downloadUrl);
    await chrome.downloads.download({
      url: downloadUrl,
      filename,
      saveAs: false
    });
  } catch (e) {
    console.error("[Misskey-DL] ダウンロード失敗:", e);
  }
});

// Windows でファイル名に使えない文字を除去/置換
function sanitize(name) {
  if (!name) return "";
  return String(name)
    .replace(/[\\/:*?"<>|\r\n\t]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function getExtFromUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname;
    const m = path.match(/\.([A-Za-z0-9]{1,5})$/);
    if (m) return m[1].toLowerCase();
  } catch {}
  return "jpg";
}

function buildFilename(meta, srcUrl) {
  const ext = getExtFromUrl(srcUrl);
  const displayName = sanitize(meta && meta.displayName) || "unknown";
  const acct = sanitize(meta && meta.acct) || "unknown";
  const title = sanitize(meta && meta.title) || "no_title";
  const date = sanitize(meta && meta.date) || "";
  const total = (meta && Number(meta.total)) || 0;
  const index = (meta && Number(meta.index)) || 0;

  // 複数画像のとき YYYYMMDD_INDEX 形式 (1始まり)
  let datePart = "";
  if (date) {
    const suffix = total > 1 && index > 0 ? `_${index}` : "";
    datePart = ` (${date}${suffix})`;
  }

  // [ユーザー名(@アカウント名)] タイトル (日付)
  const base = `[${displayName}(@${acct})] ${title}${datePart}`;

  // 念のためフルパス区切りを除去
  return `${base}.${ext}`.replace(/[\\/]/g, "_");
}
