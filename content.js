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
      if (!ev.shiftKey && ev.target.matches?.("img[data-marker]")) {
        ev.stopPropagation();
      }
    },
    true
  );

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "MISSKEY_DL_GET_NOTE_META") return;
    (async () => {
      try {
        const meta = await collectMeta(msg.srcUrl);
        sendResponse(meta);
      } catch (e) {
        console.warn("[Misskey-DL] メタ取得失敗:", e);
        sendResponse(null);
      }
    })();
    return true; // 非同期応答
  });

  // ----------------- メタ情報収集 -----------------

  async function collectMeta(srcUrl) {
    const imgEl = findImageElement(srcUrl);
    const noteEl = findNoteRoot(imgEl);

    // DOM からの取得 (フォールバック用)
    let acct = extractAcct(noteEl);
    let displayName = extractDisplayName(noteEl, acct);
    let date = extractDate(noteEl);
    let title = extractTitle(noteEl);
    let index = 0;
    let total = 0;
    let downloadUrl = srcUrl;

    // API で正確な情報を取得し、得られた項目で上書き
    try {
      const note = await fetchNoteFromApi(noteEl);
      if (note) {
        if (note.user) {
          if (note.user.name) displayName = stripCustomEmoji(note.user.name);
          if (note.user.username) {
            // リモートは @user@host 形式
            acct = note.user.host
              ? `${note.user.username}@${note.user.host}`
              : note.user.username;
          }
        }
        if (note.createdAt) {
          const d = new Date(note.createdAt);
          if (!isNaN(d.getTime())) date = formatDate(d);
        }
        if (typeof note.text === "string" && note.text.trim()) {
          title = noteTextToTitle(note.text);
        } else if (typeof note.cw === "string" && note.cw.trim()) {
          title = noteTextToTitle(note.cw);
        }
        const apiIdx = computeFileIndex(note.files, srcUrl);
        if (apiIdx) {
          index = apiIdx.index;
          total = apiIdx.total;
          if (apiIdx.file && apiIdx.file.url) {
            downloadUrl = apiIdx.file.url;
          }
        }
      }
    } catch (e) {
      console.warn("[Misskey-DL] API 取得失敗:", e);
    }

    if (total === 0) {
      const dom = extractImageIndex(noteEl, imgEl);
      index = dom.index;
      total = dom.total;
    }

    return { displayName, acct, title, date, index, total, downloadUrl };
  }

  // 本文をファイル名用タイトルに変換: ハッシュタグ/メンション/URL を除去し先頭行を抽出
  function noteTextToTitle(text) {
    if (!text) return "";
    let t = text;
    // URL 除去
    t = t.replace(/https?:\/\/\S+/g, " ");
    // ハッシュタグ除去 (#xxx / ＃xxx)
    t = t.replace(/[#＃][^\s#＃]+/g, " ");
    // メンション除去 (@user, @user@host)
    t = t.replace(/@[A-Za-z0-9_]+(?:@[A-Za-z0-9.\-]+)?/g, " ");
    // カスタム絵文字 :name: / :name@host: 除去
    t = stripCustomEmoji(t);
    // MFM 関数 $[...] の外殻記号を緩く除去
    t = t.replace(/\$\[[^\s\]]+\s/g, " ").replace(/\]/g, " ");
    // 連続空白の整理
    t = t.replace(/\s+/g, " ").trim();
    if (!t) return "";
    // 先頭行 (改行除去後の最初の意味あるテキスト)
    const line = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || t;
    return line.slice(0, 80);
  }

  // Misskey 独自カスタム絵文字 :name: / :name@host: を除去する
  function stripCustomEmoji(s) {
    if (!s) return "";
    return s
      .replace(/:[A-Za-z0-9_+\-]+(?:@[A-Za-z0-9.\-]+)?:/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Misskey API から files[] を含むノート全体を取得する
  async function fetchNoteFromApi(noteEl) {
    const noteId = findNoteId(noteEl);
    if (!noteId) return null;
    const res = await fetch("/api/notes/show", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ noteId })
    });
    if (!res.ok) return null;
    return await res.json();
  }

  // files[] から srcUrl に一致するメディアの index/total を返す
  function computeFileIndex(files, srcUrl) {
    if (!Array.isArray(files) || files.length === 0) return null;
    const media = files.filter((f) => {
      const t = (f && f.type) || "";
      return /^image\//.test(t) || /^video\//.test(t);
    });
    if (media.length === 0) return null;
    const idx = media.findIndex((f) => fileMatchesSrc(f, srcUrl));
    if (idx < 0) return { index: 0, total: media.length, file: null };
    return { index: idx + 1, total: media.length, file: media[idx] };
  }

  function fileMatchesSrc(file, srcUrl) {
    if (!file || !srcUrl) return false;
    const candidates = [file.url, file.thumbnailUrl, file.webpublicUrl].filter(Boolean);
    for (const c of candidates) {
      if (c === srcUrl) return true;
      // プロキシ越しにも対応: src に file.url がエンコードされて含まれるケース
      try {
        const enc = encodeURIComponent(c);
        if (srcUrl.includes(enc)) return true;
      } catch {}
    }
    // ファイル id マッチも試す
    if (file.id && srcUrl.includes(file.id)) return true;
    return false;
  }

  // クリックされたノートの ID を DOM から探す。
  // 1) 単独ページ: location.pathname が /notes/{id}
  // 2) タイムライン: noteEl 内の a[href*="/notes/"] から取得
  function findNoteId(noteEl) {
    const m1 = location.pathname.match(/^\/notes\/([A-Za-z0-9]+)/);
    if (noteEl && noteEl === document.body) {
      // body スコープは単独ページだけ id 使用
      if (m1) return m1[1];
    }
    if (noteEl) {
      const a = noteEl.querySelector('a[href*="/notes/"]');
      if (a) {
        const href = a.getAttribute("href") || "";
        const m2 = href.match(/\/notes\/([A-Za-z0-9]+)/);
        if (m2) return m2[1];
      }
    }
    if (m1) return m1[1];
    return null;
  }

  // ノート内の添付画像群における対象画像の位置 (1始まり) と総数を返す。
  // クリックされた画像の「タイル要素」を特定し、その兄弟タイル数で順番を決める。
  // Misskey のギャラリーは flex/grid コンテナ直下に各メディアタイルが並ぶ。
  function extractImageIndex(noteEl, imgEl) {
    if (!noteEl || !imgEl) return { index: 0, total: 0 };

    const tileInfo = findTileAndContainer(noteEl, imgEl);
    if (tileInfo) {
      const { container, tile } = tileInfo;
      const siblings = Array.from(container.children).filter((c) => {
        // 同じ階層で img を含むタイルだけを対象とする
        const inner = c.querySelector ? c.querySelector("img") : null;
        if (!inner) return false;
        if (!isMediaImage(inner, noteEl)) return false;
        return true;
      });
      const idx = siblings.indexOf(tile);
      if (idx >= 0) {
        return { index: idx + 1, total: siblings.length };
      }
    }

    // フォールバック: 旧来のスキャン方式
    const all = noteEl.querySelectorAll("img");
    const media = [];
    const seenSrc = new Set();
    for (const img of all) {
      if (!isMediaImage(img, noteEl)) continue;
      const key = img.currentSrc || img.src || "";
      if (key && seenSrc.has(key)) {
        if (img !== imgEl) continue;
      }
      if (key) seenSrc.add(key);
      media.push(img);
    }
    const idx = media.indexOf(imgEl);
    return { index: idx >= 0 ? idx + 1 : 0, total: media.length };
  }

  // クリックされた img を含む「タイル要素」と、それを直接の子として持つ「ギャラリーコンテナ」を返す。
  // ギャラリーコンテナとは、同じ親に img を含む兄弟が複数並んでいる、もしくは
  // クリックされた img を含む唯一のメディアタイルを持つ最も近い祖先。
  function findTileAndContainer(noteEl, imgEl) {
    let tile = imgEl;
    while (tile && tile.parentElement && tile.parentElement !== noteEl) {
      const parent = tile.parentElement;
      // 親がヘッダー / 別ノートを含む領域に入ったら打ち切り
      if (parent.tagName === "HEADER") break;

      // 親の子のうち img を含む兄弟が複数あるなら、ここがギャラリー
      const siblingsWithImg = Array.from(parent.children).filter((c) => {
        if (!c.querySelector) return false;
        const inner = c.querySelector("img");
        return inner && isMediaImage(inner, noteEl);
      });
      if (siblingsWithImg.length >= 2 && siblingsWithImg.includes(tile)) {
        return { container: parent, tile };
      }
      tile = parent;
    }
    // 兄弟が無い = 単独画像。img の最寄りの「メディアラッパー」を返す。
    let single = imgEl.parentElement;
    if (single) {
      return { container: single.parentElement || single, tile: single };
    }
    return null;
  }

  function isMediaImage(img, noteEl) {
    // ヘッダー / アバター
    if (img.closest("header")) return false;
    if (img.closest('a[href^="/@"]')) return false;
    // ボタン (リアクション等)
    if (img.closest("button")) return false;
    // 引用RNなど別ノート内
    const ownerArticle = img.closest("article");
    if (ownerArticle && noteEl && ownerArticle !== noteEl && noteEl.contains(ownerArticle)) {
      return false;
    }
    // 絵文字 (alt が :name: 形式)
    const alt = img.getAttribute("alt") || "";
    if (/^:[^:]+:$/.test(alt)) return false;
    // 極小装飾
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w > 0 && h > 0 && w < 24 && h < 24) return false;
    // 非表示要素 (センシティブカバー、ブラーハッシュ予備など)
    if (!isVisible(img)) return false;
    return true;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    // offsetParent が null ならツリーから display:none
    if (el.offsetParent === null) {
      // position:fixed の場合は offsetParent が null になり得るので確認
      const cs = window.getComputedStyle(el);
      if (cs.position !== "fixed") return false;
    }
    const cs = window.getComputedStyle(el);
    if (cs.display === "none") return false;
    if (cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (parseFloat(cs.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    return true;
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
