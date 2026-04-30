// Misskey-DL: content script
// 右クリックされた画像の所属する Note (投稿) から
// ユーザー名 / @アカウント名 / 本文 / 日付 を取得する。

(function () {
  "use strict";

  // 直近に右クリックされた要素を保持
  let lastContextTarget = null;

  document.addEventListener(
    "contextmenu",
    (ev) => {
      lastContextTarget = ev.target;
    },
    true
  );

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "MISSKEY_DL_GET_NOTE_META") return;
    try {
      const meta = collectMeta(msg.srcUrl);
      sendResponse(meta);
    } catch (e) {
      console.warn("[Misskey-DL] メタ取得失敗:", e);
      sendResponse(null);
    }
    return true;
  });

  // ----------------- メタ情報収集 -----------------

  function collectMeta(srcUrl) {
    const imgEl = findImageElement(srcUrl);
    const noteEl = findNoteRoot(imgEl);

    const acct = extractAcct(noteEl);
    const displayName = extractDisplayName(noteEl, acct);
    const date = extractDate(noteEl);
    const title = extractTitle(noteEl);

    return { displayName, acct, title, date };
  }

  function findImageElement(srcUrl) {
    // 1) 直近の右クリック対象が IMG ならそれ
    if (lastContextTarget) {
      if (lastContextTarget.tagName === "IMG") return lastContextTarget;
      const inner = lastContextTarget.querySelector && lastContextTarget.querySelector("img");
      if (inner) return inner;
      const parentImg = lastContextTarget.closest && lastContextTarget.closest("img");
      if (parentImg) return parentImg;
    }
    // 2) src で検索
    if (srcUrl) {
      const all = document.querySelectorAll("img");
      for (const img of all) {
        if (img.src === srcUrl || img.currentSrc === srcUrl) return img;
      }
    }
    return null;
  }

  // 投稿(Note)のルート要素を推定する。
  // Misskey の DOM は動的だが、概ね article 要素 or
  // 内部に <time> と /@user リンクを持つ祖先がノートの単位。
  function findNoteRoot(startEl) {
    let el = startEl;
    while (el && el !== document.body) {
      if (el.tagName === "ARTICLE") return el;
      el = el.parentElement;
    }
    // article が無ければ、time と /@ リンクを両方含む最も近い祖先を探す
    el = startEl;
    while (el && el !== document.body) {
      if (
        el.querySelector &&
        el.querySelector("time") &&
        el.querySelector('a[href^="/@"]')
      ) {
        return el;
      }
      el = el.parentElement;
    }
    return document.body;
  }

  // @アカウント名 (ローカルなら @name、リモートなら @name@host)
  function extractAcct(root) {
    if (!root) return "";
    const links = root.querySelectorAll('a[href^="/@"]');
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      // /@name または /@name@host
      const m = href.match(/^\/@([^/?#]+)/);
      if (m && m[1]) {
        // 表示テキストやhrefから @host が付くケース
        return m[1];
      }
    }
    return "";
  }

  function extractDisplayName(root, acct) {
    if (!root) return "";
    // 投稿者リンク (/@acct) の周辺にある名前を探す
    const userLink =
      root.querySelector(`a[href^="/@${cssEscape(acct)}"]`) ||
      root.querySelector('a[href^="/@"]');
    if (userLink) {
      // リンク内のテキスト、または隣接要素から取得
      const txt = (userLink.textContent || "").trim();
      if (txt) {
        // "@acct" だけの場合は除外
        if (txt.replace(/^@/, "") !== acct) {
          // 余計な@xxx部分を取り除く
          return cleanName(txt, acct);
        }
      }
      // 親要素の中で @ から始まらない最初のテキストノードを探す
      const parent = userLink.parentElement;
      if (parent) {
        const candidates = parent.querySelectorAll("*");
        for (const c of candidates) {
          const t = (c.textContent || "").trim();
          if (t && !t.startsWith("@") && t !== acct) {
            return cleanName(t, acct);
          }
        }
      }
    }
    return "";
  }

  function cleanName(text, acct) {
    if (!text) return "";
    let t = text;
    // 同じ要素内に "表示名@acct" のように連結している場合に分離
    if (acct) {
      const idx = t.indexOf("@" + acct);
      if (idx > 0) t = t.slice(0, idx);
    }
    return t.trim();
  }

  function extractDate(root) {
    if (!root) return "";
    const time = root.querySelector("time");
    if (time) {
      const dt = time.getAttribute("datetime") || time.getAttribute("title");
      if (dt) {
        const d = new Date(dt);
        if (!isNaN(d.getTime())) {
          return formatDate(d);
        }
      }
      const txt = (time.textContent || "").trim();
      if (txt) return txt;
    }
    return "";
  }

  function formatDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}${m}${day}`;
  }

  // 投稿本文 (タイトルとして使用)
  function extractTitle(root) {
    if (!root) return "";
    // Misskey の本文は mfm-* / _note* / data-* 様々。
    // ヒューリスティック: time / ユーザーリンク / ボタンを除外し、
    // root 直下で最も大きなテキストブロックを取得。
    const candidates = [];
    const all = root.querySelectorAll("div, p, span, article");
    for (const el of all) {
      // 非表示や button, a[href^="/@"] 配下はスキップ
      if (el.closest("button")) continue;
      const txt = (el.innerText || "").trim();
      if (!txt) continue;
      if (txt.length < 2) continue;
      candidates.push({ el, txt, len: txt.length });
    }
    if (candidates.length === 0) {
      const t = (root.innerText || "").trim();
      return firstLine(t);
    }
    // ユーザー名/日付/メニュー等の短いものを除外し、長すぎず最も内容らしいものを選ぶ
    candidates.sort((a, b) => b.len - a.len);

    // 全文 (ノート全体) を含むトップ候補は除外したいので、
    // root.innerText とほぼ等しいものはスキップ
    const rootText = (root.innerText || "").trim();
    let chosen = "";
    for (const c of candidates) {
      if (c.txt === rootText) continue;
      // ボタン文言 / "返信", "リノート" などが大半を占めるケースを避けるため
      // 改行を含む長文を優先
      chosen = c.txt;
      break;
    }
    if (!chosen) chosen = candidates[0].txt;

    return firstLine(chosen);
  }

  function firstLine(text) {
    if (!text) return "";
    const line = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || "";
    return line.slice(0, 80);
  }

  function cssEscape(s) {
    if (!s) return "";
    if (window.CSS && CSS.escape) return CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }
})();
