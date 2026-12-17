// Media Grab下载 - content script
// Adds a one-click download button to Instagram posts, Reels, carousels,
// profile grids and Stories. Media URLs are resolved through Instagram's
// own web API (same requests the page itself makes), with a DOM fallback.

(() => {
  "use strict";

  // Public client identifier, not a session credential.
  const IG_APP_ID = "936619743392459";
  const IS_IG = location.origin === "https://www.instagram.com";
  const IS_FB = location.origin === "https://www.facebook.com";
  const IS_YT = location.origin === "https://www.youtube.com" ||
    location.origin === "https://m.youtube.com";
  const VK_ORIGINS = new Set(["https://vk.com", "https://vk.ru", "https://vkvideo.ru"]);
  const IS_VK = VK_ORIGINS.has(location.origin);
  if (!IS_IG && !IS_FB && !IS_YT && !IS_VK) return;

  // ---------- helpers ----------

  function shortcodeToMediaId(shortcode) {
    // Avoid unbounded BigInt work on a page-supplied link.
    if (shortcode.length > 32) return null;
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let id = 0n;
    for (const ch of shortcode) {
      const idx = alphabet.indexOf(ch);
      if (idx < 0) return null;
      id = id * 64n + BigInt(idx);
    }
    return id.toString();
  }

  const IG_LINKS = 'a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]';
  const IG_NAV = 'nav, header, [role="navigation"], [role="tablist"], [role="tab"]';

  function igPost(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.href);
      if (url.origin !== "https://www.instagram.com" || url.protocol !== "https:") return null;
      const match = url.pathname.match(/^\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]{1,32})\/?$/);
      return match && { code: match[2], reel: match[1] !== "p" };
    } catch {
      return null;
    }
  }

  function shortcodeFromUrl(url) {
    return igPost(url)?.code || null;
  }

  function storyIdFromUrl(url) {
    const m = (url || "").match(/\/stories\/[^/]+\/(\d{1,32})(?:[/?#]|$)/);
    return m ? m[1] : null;
  }

  function extFromUrl(url, fallback) {
    const m = (url || "").match(/\.(mp4|jpg|jpeg|png|webp)(?:\?|$)/i);
    return m ? m[1].toLowerCase().replace("jpeg", "jpg") : fallback;
  }

  function bestCandidate(candidates) {
    if (!candidates || !candidates.length) return null;
    return candidates.slice().sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  }

  // Bound network work: a hung or oversized same-origin page must not
  // wedge the tab. Real player pages are a few MB; 16 MiB is generous.
  const MAX_PAGE_BYTES = 16 * 1024 * 1024;
  function fetchSignal() {
    return typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(30000) : undefined;
  }
  async function readTextLimited(res, limit = MAX_PAGE_BYTES) {
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) {
      const text = await res.text();
      if (text.length > limit) throw new Error("page too large");
      return text;
    }
    const decoder = new TextDecoder();
    let text = "", bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        throw new Error("page too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }

  async function fetchMediaItems(mediaId, { videoOnly = false, expectedCode } = {}) {
    const res = await fetch(
      `https://www.instagram.com/api/v1/media/${mediaId}/info/`,
      { mode: "same-origin", credentials: "same-origin", redirect: "error",
        signal: fetchSignal(), headers: { "X-IG-App-ID": IG_APP_ID } }
    );
    if (!res.ok) throw new Error("media info " + res.status);
    if (Number(res.headers?.get?.("content-length")) > 4 * 1024 * 1024) {
      throw new Error("media info too large");
    }
    const data = await res.json();
    const item = data && data.items && data.items[0];
    if (!item) throw new Error("no media item");
    if (expectedCode && item.code && item.code !== expectedCode) throw new Error("different reel");
    if (videoOnly && typeof item.pk === "string" && item.pk !== mediaId) throw new Error("different reel");

    // API-supplied name parts never reach the filename unsanitized;
    // the background worker re-validates the final name regardless.
    const clean = (value, fallback) =>
      String(value || "").replace(/[^A-Za-z0-9_.-]/g, "_")
        .replace(/\.{2,}/g, "_").slice(0, 64) || fallback;
    const username = clean(item.user && item.user.username, "instagram");
    const code = clean(item.code || mediaId, String(mediaId));
    const mediaList = item.carousel_media || [item];

    const out = [];
    // 21 items already trigger the batch limit; stop collecting there.
    for (let i = 0; i < mediaList.length && out.length <= 20; i++) {
      const media = mediaList[i];
      const video = bestCandidate(media.video_versions);
      const image = bestCandidate(
        media.image_versions2 && media.image_versions2.candidates
      );
      const picked = video || (!videoOnly && image);
      if (!picked || !picked.url) continue;
      const ext = extFromUrl(picked.url, video ? "mp4" : "jpg");
      if (videoOnly && ext !== "mp4") continue;
      out.push({
        url: picked.url,
        filename: `ig_${username}_${code}_${i + 1}.${ext}`,
      });
    }
    return out;
  }


  function absolutize(u) {
    try {
      return new URL(u, location.href).href;
    } catch (e) {
      return u;
    }
  }

  function bestSrcsetUrl(img) {
    if (!img.srcset) return null;
    let best = null;
    let bestW = 0;
    img.srcset.split(",").forEach((part) => {
      const [u, w] = part.trim().split(/\s+/);
      const width = parseInt(w) || 0;
      if (u && width > bestW) {
        bestW = width;
        best = u;
      }
    });
    return best;
  }

  function domMediaItems(container, baseName) {
    const items = [];
    const seen = new Set();
    container.querySelectorAll("video").forEach((v) => {
      const src = v.currentSrc || v.src;
      const url = src && absolutize(src);
      if (url && url.startsWith("https://") && !seen.has(url)) {
        seen.add(url);
        items.push({ url, filename: `${baseName}_${items.length + 1}.mp4` });
      }
    });
    container.querySelectorAll("img").forEach((img) => {
      let url = img.currentSrc || img.src;
      if (img.srcset) {
        let bestW = 0;
        img.srcset.split(",").forEach((part) => {
          const [u, w] = part.trim().split(/\s+/);
          const width = parseInt(w) || 0;
          if (u && width > bestW) {
            bestW = width;
            url = u;
          }
        });
        if (bestW && bestW < 320) return;
      }
      const absolute = url && absolutize(url);
      if (absolute && absolute.startsWith("https://") && !seen.has(absolute)) {
        seen.add(absolute);
        items.push({
          url: absolute,
          filename: `${baseName}_${items.length + 1}.${extFromUrl(absolute, "jpg")}`,
        });
      }
    });
    return items;
  }

  function requestDownload(items) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ type: "igms-download", items }, reply => {
          resolve(chrome.runtime.lastError ? null : reply);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function showDownloadResult(reply, count) {
    if (!reply) {
      toast("Download unavailable. Refresh the page and retry.");
    } else if (reply.error === "limit") {
      toast("Maximum 20 files. Open a single post and try again.");
    } else if (reply.error === "source") {
      toast("Download blocked. Unsupported media source.");
    } else if (reply.error === "filename") {
      toast("Download blocked. Invalid media filename.");
    } else if (reply.error || !reply.started) {
      toast("Could not start download.");
    } else if (reply.started !== count) {
      toast(`Started ${reply.started} of ${count} downloads.`);
    } else {
      toast(`Downloading ${reply.started} file(s)…`);
    }
  }

  function sendDownload(items) {
    if (!items.length) return false;
    if (items.length > 20) {
      showDownloadResult({ error: "limit" }, items.length);
      return true;
    }
    // A rejection is final. Do not retry with a broader DOM selection.
    requestDownload(items).then(reply => showDownloadResult(reply, items.length));
    return true;
  }

  function toast(text, duration = 2500) {
    const el = document.createElement("div");
    el.textContent = text;
    el.style.cssText =
      "position:fixed;left:50%;bottom:32px;transform:translateX(-50%);" +
      "background:rgba(0,0,0,.85);color:#fff;padding:10px 18px;" +
      "border-radius:10px;font:14px sans-serif;z-index:2147483647";
    document.body.appendChild(el);
    setTimeout(() => el.remove(), duration);
    return el;
  }

  // codeHint: shortcode known from the clicked element (grid links etc.)
  async function downloadPost(container, codeHint) {
    let code = codeHint || shortcodeFromUrl(location.href);
    if (!code && container) {
      const link = container.querySelector(IG_LINKS);
      if (link) code = shortcodeFromUrl(link.getAttribute("href"));
    }
    const storyId = codeHint ? null : storyIdFromUrl(location.href);
    const mediaId = storyId || (code && shortcodeToMediaId(code));

    if (mediaId) {
      try {
        const items = await fetchMediaItems(mediaId);
        if (sendDownload(items)) return;
      } catch (e) {
        console.warn("[Media Grab下载] API failed, DOM fallback");
      }
    }
    const items = domMediaItems(container || document.body, "ig_media");
    if (!sendDownload(items)) toast("No downloadable media found here.");
  }


  // ---------- Facebook / VK ----------

  function unescapeUrl(u) {
    return u.replace(/\\\//g, "/")
      .replace(/\\u(0026|003d|003f|002f|0025)/gi,
        (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/&amp;/g, "&");
  }

  // Facebook's Comet payloads nest the player JSON inside another JSON
  // string, so the fields arrive quote-escaped (\"playable_url\":\"...\")
  // and a plain "key":"url" pattern never matches. Undo up to two levels
  // of quote escaping before searching; media URLs contain no quotes.
  function unescapeJsonQuotes(html) {
    return html.replace(/\\"/g, '"').replace(/\\"/g, '"');
  }

  // Search page HTML for direct media URLs embedded by FB/VK players.
  function embeddedMediaUrls(htmlArg) {
    const html = htmlArg || document.documentElement.innerHTML;
    const found = [];
    const patterns = [
      // Facebook
      /"browser_native_hd_url":"([^"]+)"/g,
      /"browser_native_sd_url":"([^"]+)"/g,
      /"playable_url_quality_hd":"([^"]+)"/g,
      /"playable_url":"([^"]+)"/g,
      // VK
      /"mp4_1080":"([^"]+)"/g,
      /"mp4_720":"([^"]+)"/g,
      /"mp4_480":"([^"]+)"/g,
      /"mp4_360":"([^"]+)"/g,
      /"mp4_240":"([^"]+)"/g,
      /"url1080":"([^"]+)"/g,
      /"url720":"([^"]+)"/g,
      /"url480":"([^"]+)"/g,
      /"url360":"([^"]+)"/g,
      /"url240":"([^"]+)"/g,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(html)) !== null) {
        const url = unescapeUrl(m[1]);
        if (url.startsWith("https://")) found.push(url);
      }
      if (found.length) break; // best quality tier present wins
    }
    return [...new Set(found)];
  }


  function resourceMp4Urls() {
    try {
      return performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .filter((u) => u.includes(".mp4"))
        .reverse();
    } catch (e) {
      return [];
    }
  }

  function htmlMp4Urls() {
    const html = document.documentElement.innerHTML;
    const urls = [];
    const re = /https:\\?\/\\?\/[^"'\\\s]+\.mp4[^"'\\\s]*/g;
    let m;
    while ((m = re.exec(html)) !== null) urls.push(unescapeUrl(m[0]));
    return [...new Set(urls)];
  }

  function largestVisibleMedia() {
    let best = null;
    let bestArea = 0;
    document.querySelectorAll("img, video").forEach((m) => {
      const r = m.getBoundingClientRect();
      if (r.width < 200 || r.height < 200) return;
      const visW = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const visH = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      const area = Math.max(0, visW) * Math.max(0, visH);
      if (area > bestArea) {
        bestArea = area;
        best = m;
      }
    });
    return best;
  }


  // Resolve the card, including a modal link. A modal overrides the page behind it.
  function vkTarget(href) {
    try {
      const page = new URL(href, location.href);
      if (!VK_ORIGINS.has(page.origin) || page.protocol !== "https:" ||
          page.username || page.password) return null;
      let modal = page.searchParams.get("z") || "";
      if (modal.includes("%")) modal = decodeURIComponent(modal);
      const path = modal ? modal.split(/[?#]/)[0].replace(/^\/?/, "/") : page.pathname;
      const direct = path.match(/^\/(clip|video)(-?\d+_\d+)(?:\/|$)/);
      const nested = path.match(/^\/(clip|video)s?\/(?:[^/]+\/)*?(-?\d+_\d+)\/?$/);
      const match = direct || nested;
      if (!match) return null;
      const [, kind, id] = match;
      return { id, kind, href: location.origin + "/" + kind + id };
    } catch {
      return null;
    }
  }

  function currentVkVideoPageUrl() {
    return vkTarget(location.href)?.href;
  }

  // Check both parts: different owners may publish different videos with the same id.
  function vkIdentity(record, id) {
    if (!record) return null;
    const [owner, video] = id.split("_");
    const oid = record.owner_id ?? record.ownerId ?? record.oid;
    const vid = record.video_id ?? record.videoId ?? record.vid ?? record.id ?? record.vkid;
    if (oid != null && String(oid) !== owner) return false;
    if (vid != null && String(vid) !== video && String(vid) !== id) return false;
    const full = [record.video, record.full_id, record.vkid, vid]
      .filter(value => /^-?\d+_\d+$/.test(value));
    if (full.length) return full.every(value => String(value) === id);
    return oid != null && vid != null ? true : null;
  }

  // Follow only known media fields. Never inherit an ID into a recommendations list.
  function vkMedia(record, id) {
    const candidates = [];
    function inspect(item, matched, depth) {
      if (!item || typeof item !== "object" || depth > 4) return;
      const own = vkIdentity(item, id);
      if (own === false) return;
      const verified = own === true || matched;
      if (verified) {
        for (const [key, url] of Object.entries(item)) {
          const quality = /^(?:mp4_|url|cache)(\d{3,4})$/.exec(key);
          if (!quality || typeof url !== "string") continue;
          const src = unescapeUrl(url).replace(/^\/\//, "https://");
          if (src.startsWith("https://")) candidates.push({ src, height: Number(quality[1]) });
        }
      }
      inspect(item.files, verified, depth + 1);
      inspect(item.player, verified, depth + 1);
      if (Array.isArray(item.params)) {
        for (const param of item.params) inspect(param, verified && item.params.length === 1, depth + 1);
      }
    }
    const meta = vkIdentity(record.mvData, id);
    if (meta === false) return [];
    inspect(record, false, 0);
    if (meta === true) inspect(record.player, true, 0);
    return candidates;
  }

  // Parse individual JSON records, not the first URL in a page of unrelated clips.
  // Track braces outside JSON strings, including nested files and player.params.
  function vkHtmlMedia(html, id) {
    const [owner, video] = id.split("_");
    if (!html.includes(owner) || !html.includes(video) || !/(?:mp4_|url|cache)\d{3,4}/.test(html)) {
      return [];
    }
    const stack = [];
    const candidates = [];
    const source = html.replace(/&quot;/g, '"');
    for (const token of source.matchAll(/"(?:\\.|[^"\\])*"|[{}]/g)) {
      const value = token[0];
      if (value === "{") {
        stack.push({ start: token.index, media: false });
      } else if (value === "}") {
        const obj = stack.pop();
        if (!obj?.media) continue;
        const json = source.slice(obj.start, token.index + 1);
        if (!json.includes(video) || !json.includes(owner)) continue;
        try {
          for (const found of vkMedia(JSON.parse(json), id)) candidates.push(found);
        } catch { /* JavaScript wrappers are not JSON. */ }
      } else if (/^"(?:mp4_|url|cache)\d{3,4}"$/.test(value)) {
        for (const obj of stack.slice(-4)) obj.media = true;
      }
    }
    return candidates;
  }

  // The list sometimes already has the full record while the detail page
  // contains only a JS shell. Never use a nearby card's video or network URL.
  function vkLoadedMedia(id) {
    const candidates = [];
    for (const script of document.querySelectorAll("script:not([src])")) {
      for (const found of vkHtmlMedia(script.textContent || "", id)) candidates.push(found);
    }
    return candidates;
  }

  // A Facebook Reel/video page: /reel/<id>, /watch?v=<id> or
  // /<page>/videos/<id>. Anything else is not a downloadable target.
  function fbTarget(href) {
    try {
      const page = new URL(href, location.href);
      if (page.origin !== "https://www.facebook.com" || page.protocol !== "https:" ||
          page.username || page.password) return null;
      const reel = page.pathname.match(/^\/reel\/(\d+)\/?$/);
      if (reel) return { id: reel[1], href: page.origin + "/reel/" + reel[1] };
      const videos = page.pathname.match(/^\/(?:[^/]+\/)?videos\/(\d+)\/?$/);
      if (videos) return { id: videos[1], href: page.origin + "/watch/?v=" + videos[1] };
      if (page.pathname.replace(/\/$/, "") === "/watch") {
        const v = page.searchParams.get("v");
        if (v && /^\d+$/.test(v)) return { id: v, href: page.origin + "/watch/?v=" + v };
      }
      return null;
    } catch {
      return null;
    }
  }

  // HD first, then SD, from the player data embedded in the video's own
  // page. The background worker re-checks every host before downloading.
  // allowGeneric is only for the single-video embed page: there, a bare
  // fbcdn .mp4 (not a DASH byte-range segment) can only be this video.
  function fbHtmlMedia(html, allowGeneric = false) {
    const text = unescapeJsonQuotes(html);
    const keys = [
      "browser_native_hd_url", "playable_url_quality_hd",
      "hd_src_no_ratelimit", "hd_src",
      "browser_native_sd_url", "playable_url_quality_sd", "playable_url",
      "sd_src_no_ratelimit", "sd_src",
      "progressive_url", "browser_native_url", "hd_url", "sd_url",
    ];
    const found = [];
    for (const key of keys) {
      const re = new RegExp('"' + key + '"\\s*:\\s*"([^"]+)"', "g");
      let m;
      while ((m = re.exec(text)) !== null) {
        const url = unescapeUrl(m[1]);
        if (url.startsWith("https://")) found.push(url);
      }
    }
    if (!found.length && allowGeneric) {
      for (const m of text.matchAll(/https:\\?\/\\?\/[^\s"'<>]+\.mp4[^\s"'<>]*/g)) {
        const url = unescapeUrl(m[0]);
        let host = "";
        try { host = new URL(url).hostname; } catch { continue; }
        if (host.endsWith(".fbcdn.net") &&
            !url.includes("bytestart") && !url.includes("byteend")) {
          found.push(url);
        }
      }
    }
    return [...new Set(found)];
  }

  async function downloadFbFromLink(href) {
    const target = fbTarget(href);
    if (!target) {
      toast("无法识别这条 Reel，请打开它后再下载。");
      return;
    }
    const progress = toast("正在查找 Reel " + target.id + " …");
    const diag = ["reel=" + target.id];
    let urls = [];
    // 1) The open page already carries the player data in its scripts.
    if (fbTarget(location.href)?.id === target.id) {
      for (const script of document.querySelectorAll("script:not([src])")) {
        urls = fbHtmlMedia(script.textContent || "");
        if (urls.length) break;
      }
      if (!urls.length) urls = fbHtmlMedia(document.documentElement.innerHTML);
      diag.push("dom=" + urls.length);
    }
    // 2) Fetch the Reel page, then its watch page. Facebook redirects
    // /reel/<id> to /<page>/videos/<id>/, so redirects must be followed;
    // the final URL still has to name this exact video ID.
    const pages = [
      target.href,
      location.origin + "/watch/?v=" + target.id,
      // The embed player page still carries hd_src/sd_src in many cases.
      location.origin + "/plugins/video.php?href=" +
        encodeURIComponent("https://www.facebook.com/reel/" + target.id),
    ];
    for (const href of pages) {
      if (urls.length) break;
      const label = href.includes("/plugins/") ? "embed"
        : href.includes("/watch") ? "watch" : "reel";
      try {
        const res = await fetch(href, {
          mode: "same-origin", credentials: "same-origin", redirect: "follow",
          signal: fetchSignal(),
        });
        const final = new URL(res.url || href);
        const embedHref = final.pathname.startsWith("/plugins/video.php")
          ? final.searchParams.get("href") : null;
        const sameVideo = fbTarget(final.href)?.id === target.id ||
          final.pathname.split("/").includes(target.id) ||
          (final.pathname.startsWith("/plugins/video.php") &&
            (!embedHref || fbTarget(embedHref)?.id === target.id));
        diag.push(label + "=" + res.status);
        if (!res.ok || final.origin !== location.origin || !sameVideo) continue;
        const html = await readTextLimited(res);
        urls = fbHtmlMedia(html, label === "embed");
        // Field names only, never URLs or tokens: tells us which player
        // data shape this account/page actually received. Search the
        // unescaped text too, or escaped payloads report no fields.
        const fields = [...new Set(
          [...unescapeJsonQuotes(html).matchAll(
            /"([a-z_]*(?:playable|hd_|sd_|dash|progressive)[a-z_]*)"\s*:/g)]
            .map(m => m[1]))].slice(0, 12);
        const mp4s = (html.match(/\.mp4/g) || []).length;
        diag.push(label + "Urls=" + urls.length,
          label + "Fields=" + fields.join(","), label + "Mp4=" + mp4s);
      } catch (e) {
        diag.push(label + "=error");
      }
    }
    progress.remove?.();
    if (!urls.length) {
      const text = "[Media Grab FB diag] " + diag.join(" | ");
      console.warn(text);
      let copied = false;
      try { await navigator.clipboard.writeText(text); copied = true; } catch { /* no clipboard */ }
      toast("未找到这条 Reel 的 MP4 地址。" +
        (copied ? "诊断信息已复制到剪贴板，粘贴发给我就能定位。" : text), 12000);
      return;
    }
    const [url, ...alternatives] = urls.slice(0, 32);
    const reply = await requestDownload([{
      url, alternatives, filename: "fb_reel_" + target.id + ".mp4",
    }]);
    showDownloadResult(reply, 1);
  }

  // The Reel link belonging to an on-screen video, only when the nearby
  // DOM names exactly one video; a feed container names many.
  function findFbVideoPageUrl(video) {
    let node = video;
    for (let depth = 0; depth < 6 && node; depth++) {
      const ids = new Map();
      const anchor = node.closest?.("a[href]");
      const card = anchor && fbTarget(anchor.href);
      if (card) ids.set(card.id, card.href);
      if (node.querySelectorAll?.("video").length > 1) return null;
      const links = node.querySelectorAll
        ? node.querySelectorAll('a[href*="/reel/"], a[href*="/videos/"], a[href*="/watch"]')
        : [];
      links.forEach((a) => {
        const target = fbTarget(a.href);
        if (target) ids.set(target.id, target.href);
      });
      if (ids.size === 1) return [...ids.values()][0];
      if (ids.size > 1) return null;
      node = node.parentElement;
    }
    return fbTarget(location.href)?.href || null;
  }

  // ---------- YouTube ----------
  // The player streams most videos as separate encrypted audio/video
  // segments (blob: in the page, signatureCipher in the player data).
  // What a plain extension can save directly is the progressive MP4
  // (audio+video in one file, usually 360p/720p) when the player data
  // carries a plain URL for it. Cipher-only videos are reported, not
  // silently saved as a silent video-only track.
  function ytTarget(href) {
    try {
      const page = new URL(href, location.href);
      const hosts = new Set(["www.youtube.com", "m.youtube.com", "youtu.be"]);
      if (!hosts.has(page.hostname) || page.protocol !== "https:" ||
          page.username || page.password) return null;
      let id = null;
      const path = page.pathname.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{6,20})\/?$/);
      if (path) id = path[1];
      else if (page.hostname === "youtu.be") {
        const short = page.pathname.match(/^\/([A-Za-z0-9_-]{6,20})\/?$/);
        if (short) id = short[1];
      } else if (page.pathname.replace(/\/$/, "") === "/watch") {
        const v = page.searchParams.get("v");
        if (v && /^[A-Za-z0-9_-]{6,20}$/.test(v)) id = v;
      }
      return id && { id, href: location.origin + "/watch?v=" + id };
    } catch {
      return null;
    }
  }

  // Pull ytInitialPlayerResponse out of page HTML by brace matching,
  // then take progressive formats (audio+video) with a plain URL,
  // highest first. Returns { urls, cipherOnly }.
  function ytHtmlMedia(html) {
    const marker = html.indexOf("ytInitialPlayerResponse");
    if (marker < 0) return { urls: [], cipherOnly: false };
    const start = html.indexOf("{", marker);
    if (start < 0) return { urls: [], cipherOnly: false };
    let depth = 0, inString = false, escaped = false, end = -1;
    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) return { urls: [], cipherOnly: false };
    let data;
    try { data = JSON.parse(html.slice(start, end + 1)); } catch {
      return { urls: [], cipherOnly: false };
    }
    const streaming = data && data.streamingData;
    if (!streaming) return { urls: [], cipherOnly: false };
    const progressive = [...(streaming.formats || []), ...(streaming.adaptiveFormats || [])]
      .filter(f => f && typeof f.url === "string" && f.audioQuality &&
        typeof f.mimeType === "string" && f.mimeType.startsWith("video/mp4"))
      .sort((a, b) => (b.height || 0) - (a.height || 0));
    const urls = progressive.map(f => ({ url: f.url, height: f.height || 0 }));
    const cipherOnly = !urls.length &&
      [...(streaming.formats || []), ...(streaming.adaptiveFormats || [])]
        .some(f => f && f.signatureCipher);
    return { urls, cipherOnly };
  }

  async function downloadYtFromLink(href) {
    const target = ytTarget(href);
    if (!target) {
      toast("无法识别这条视频，请打开它后再下载。");
      return;
    }
    const progress = toast("正在查找 YouTube 视频 " + target.id + " …");
    let found = { urls: [], cipherOnly: false };
    // Current page first when it is this video, else fetch its watch page.
    if (ytTarget(location.href)?.id === target.id) {
      for (const script of document.querySelectorAll("script:not([src])")) {
        found = ytHtmlMedia(script.textContent || "");
        if (found.urls.length || found.cipherOnly) break;
      }
    }
    if (!found.urls.length && !found.cipherOnly) {
      try {
        const res = await fetch(target.href, {
          mode: "same-origin", credentials: "same-origin", redirect: "error",
          signal: fetchSignal(),
        });
        if (res.ok) found = ytHtmlMedia(await readTextLimited(res));
      } catch { /* fall through to the message below */ }
    }
    progress.remove?.();
    if (!found.urls.length) {
      toast(found.cipherOnly
        ? "这条视频只有加密分段流，插件版下不了（没有带声音的完整 MP4）。"
        : "未找到这条视频可直接下载的 MP4，请打开它播放几秒后再试。", 6000);
      return;
    }
    const [best, ...rest] = found.urls.slice(0, 32);
    const reply = await requestDownload([{
      url: best.url,
      alternatives: rest.map(f => f.url),
      filename: "yt_" + target.id + (best.height ? "_" + best.height + "p" : "") + ".mp4",
    }]);
    showDownloadResult(reply, 1);
  }

  function findYtVideoPageUrl(video) {
    let node = video;
    for (let depth = 0; depth < 6 && node; depth++) {
      const ids = new Map();
      const anchor = node.closest?.("a[href]");
      const card = anchor && ytTarget(anchor.href);
      if (card) ids.set(card.id, card.href);
      if (node.querySelectorAll?.("video").length > 1) return null;
      const links = node.querySelectorAll
        ? node.querySelectorAll('a[href*="/shorts/"], a[href*="/watch"]')
        : [];
      links.forEach((a) => {
        const target = ytTarget(a.href);
        if (target) ids.set(target.id, target.href);
      });
      if (ids.size === 1) return [...ids.values()][0];
      if (ids.size > 1) return null;
      node = node.parentElement;
    }
    return ytTarget(location.href)?.href || null;
  }

  async function downloadGeneric() {
    const site = IS_FB ? "fb" : IS_VK ? "vk" : "media";
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    // VK modal/feed pages embed many videos; the first mp4 in the page
    // is usually a different video. Only download the exact clip whose
    // id is in the URL, fetched from its own page.
    if (IS_VK) {
      const own = currentVkVideoPageUrl();
      if (own) { downloadFromLink(own); return; }
      const v = largestVisibleMedia();
      const pageUrl = v && v.tagName === "VIDEO" ? findVideoPageUrl(v) : null;
      if (pageUrl) { downloadFromLink(pageUrl); return; }
      toast("Open this video first, then use the round button.");
      return;
    }
    if (IS_YT) {
      const own = ytTarget(location.href);
      if (own) { downloadYtFromLink(own.href); return; }
      const v = largestVisibleMedia();
      const pageUrl = v && v.tagName === "VIDEO" ? findYtVideoPageUrl(v) : null;
      if (pageUrl) { downloadYtFromLink(pageUrl); return; }
      toast("请先打开这条视频，再点右下角的圆钮下载。");
      return;
    }
    // Facebook feed pages embed many videos; only ever download the
    // Reel whose own page or card was clicked, never the first mp4 found.
    if (IS_FB) {
      const own = fbTarget(location.href);
      if (own) { downloadFbFromLink(own.href); return; }
      const v = largestVisibleMedia();
      const pageUrl = v && v.tagName === "VIDEO" ? findFbVideoPageUrl(v) : null;
      if (pageUrl) { downloadFbFromLink(pageUrl); return; }
      toast("请先打开这条 Reel，再点右下角的圆钮下载。");
      return;
    }
    // 1) Direct video URLs: player data, loaded resources, any mp4 in page.
    let urls = [
      ...embeddedMediaUrls(),
      ...resourceMp4Urls().filter((u) => !u.includes("bytestart")),
      ...htmlMp4Urls(),
    ];
    if (!urls.length) {
      // SPA pages may not embed the file URL; refetch the page HTML.
      try {
        const res = await fetch(location.href, {
          mode: "same-origin", credentials: "same-origin", redirect: "error",
          signal: fetchSignal(),
        });
        urls = embeddedMediaUrls(await readTextLimited(res));
      } catch (e) {
        console.warn("[Media Grab下载] page refetch failed");
      }
    }
    if (urls.length) {
      const items = urls.slice(0, 1).map((url) => ({
        url,
        filename: `${site}_${stamp}.mp4`,
      }));
      sendDownload(items);
      return;
    }
    // 2) A video is on screen but no direct file found: say so instead of
    //    silently downloading its poster image.
    if (document.querySelector("video")) {
      toast("Video file not found yet. Let it play a few seconds, then retry.");
      return;
    }
    // 3) Visible image with a real http source.
    const media = largestVisibleMedia();
    if (media) {
      const src =
        media.tagName === "VIDEO"
          ? media.currentSrc || media.src
          : bestSrcsetUrl(media) || media.src;
      if (src && src.startsWith("https://")) {
        const ext = media.tagName === "VIDEO" ? "mp4" : "jpg";
        if (sendDownload([{ url: absolutize(src), filename: `${site}_${stamp}.${ext}` }])) return;
      }
    }
    toast("No downloadable media found here. Open the video/photo first.");
  }


  // Some VK detail pages contain only the app shell. Request that exact
  // video's player metadata in the current site's session in that case.
  async function vkPlayerMedia(id) {
    const res = await fetch(location.origin + "/al_video.php", {
      method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error",
      signal: fetchSignal(),
      headers: { "X-Requested-With": "XMLHttpRequest" },
      body: new URLSearchParams({ act: "show", al: "1", video: id }),
    });
    if (!res.ok) return [];
    const data = JSON.parse(
      (await readTextLimited(res, 4 * 1024 * 1024)).replace(/^\s*<!--/, ""));
    const [code, parts] = data.payload || [];
    if (String(code) !== "0" || !Array.isArray(parts)) return [];
    const options = parts[parts.length - 1];
    return options?.player ? vkMedia(options, id) : [];
  }

  async function vkDetailMedia(target) {
    const res = await fetch(target.href, {
      mode: "same-origin", credentials: "same-origin", redirect: "error",
      signal: fetchSignal(),
    });
    return res.ok ? vkHtmlMedia(await readTextLimited(res), target.id) : [];
  }

  async function downloadFromLink(href) {
    if (IS_YT) { downloadYtFromLink(href); return; }
    if (IS_FB) { downloadFbFromLink(href); return; }
    const target = IS_VK && vkTarget(href);
    if (!target) {
      toast("无法识别这张卡片，请打开短视频后再下载。");
      return;
    }
    const progress = toast("正在查找 " + target.kind + target.id + " …");
    const filename = "vk_" + target.kind + target.id + ".mp4";
    const tried = new Set();
    const blocked = new Set();
    for (const lookup of [
      () => vkDetailMedia(target),
      () => vkLoadedMedia(target.id),
      () => vkPlayerMedia(target.id),
    ]) {
      let candidates;
      try { candidates = await lookup(); } catch { continue; }
      const urls = [];
      for (const { src } of candidates.sort((a, b) => b.height - a.height)) {
        if (tried.has(src)) continue;
        tried.add(src);
        urls.push(src);
        if (urls.length === 32) break;
      }
      if (!urls.length) continue;
      const [url, ...alternatives] = urls;
      const reply = await requestDownload([{ url, alternatives, filename }]);
      // Only a source rejection guarantees that no download has been started.
      if (reply?.error !== "source") {
        progress.remove?.();
        showDownloadResult(reply, 1);
        return;
      }
      for (const src of urls) {
        try { blocked.add(new URL(src).hostname); } catch { /* malformed URL */ }
      }
    }
    progress.remove?.();
    if (blocked.size) {
      // Never show signed query parameters, full media paths or credentials.
      toast("VK 下载被拦截，未通过校验的域名为 " + [...blocked].slice(0, 3).join("、"), 10000);
    } else {
      toast("无法确认 " + target.kind + target.id + " 的 MP4 地址，已停止下载。");
    }
  }

  function decorateGridGeneric() {
    const selector = IS_YT
      ? 'a[href*="/shorts/"]'
      : IS_FB
      ? 'a[href*="/reel/"], a[href*="/watch"], a[href*="/videos/"]'
      : 'a[href*="/clip"], a[href*="/video"], a[href*="z=clip"], a[href*="z=video"]';
    document.querySelectorAll(selector).forEach((link) => {
      if (link.dataset.igms) return;
      const img = link.querySelector("img");
      if (!img) return;
      const r = link.getBoundingClientRect();
      if (r.width < 100 || r.height < 100) return;
      link.dataset.igms = "1";
      if (getComputedStyle(link).position === "static") {
        link.style.position = "relative";
      }
      // VK recycles the same anchor for a different card when scrolling.
      const btn = makeOverlayButton(() => downloadFromLink(link.href));
      btn.style.width = "44px";
      btn.style.height = "44px";
      btn.style.top = "50%";
      btn.style.right = "auto";
      btn.style.left = "50%";
      btn.style.transform = "translate(-50%, -50%)";
      link.appendChild(btn);
    });
  }



  // Find the video's own page URL from nearby DOM. Only trust a level
  // that contains exactly one distinct video id; a feed-level container
  // holds many videos and picking the first would download the wrong one.
  function findVideoPageUrl(video) {
    // A card can belong to a different video than the open page.
    let node = video;
    for (let depth = 0; depth < 6 && node; depth++) {
      const ids = new Map();
      const anchor = node.closest?.("a[href]");
      const card = anchor && vkTarget(anchor.href);
      if (card) ids.set(card.id, card.kind);
      if (node.querySelectorAll?.("video").length > 1) return null;
      const links = node.querySelectorAll
        ? node.querySelectorAll('a[href*="video"], a[href*="clip"]')
        : [];
      links.forEach((a) => {
        const target = vkTarget(a.href);
        if (target) ids.set(target.id, target.kind);
      });
      const dataId =
        node.dataset &&
        (node.dataset.videoId || node.dataset.video || node.dataset.id);
      const data = dataId?.match(/^(clip|video)?(-?\d+_\d+)$/);
      if (data && !ids.has(data[2])) {
        ids.set(data[2], data[1] || "video");
      }
      if (ids.size === 1) {
        const [[id, kind]] = [...ids.entries()];
        return `${location.origin}/${kind}${id}`;
      }
      if (ids.size > 1) return null;
      node = node.parentElement;
    }
    return document.querySelectorAll("video").length === 1 ? currentVkVideoPageUrl() : null;
  }

  // Per-video button on FB/VK feeds: sits on the video itself, so it is
  // always clear which video will download.
  function decorateVideoOverlays() {
    document.querySelectorAll("video").forEach((video) => {
      if (video.dataset.igms) return;
      const r = video.getBoundingClientRect();
      if (r.width < 160 || r.height < 160) return;
      const parent = video.parentElement;
      if (!parent) return;
      video.dataset.igms = "1";
      if (getComputedStyle(parent).position === "static") {
        parent.style.position = "relative";
      }
      const btn = makeOverlayButton(() => {
        const pageUrl = IS_YT ? findYtVideoPageUrl(video)
          : IS_FB ? findFbVideoPageUrl(video) : findVideoPageUrl(video);
        if (pageUrl) {
          downloadFromLink(pageUrl);
        } else {
          toast("Open this video first, then use the round button.");
        }
      });
      // Sit on the video frame itself, top-right corner, colorful.
      btn.style.width = "48px";
      btn.style.height = "48px";
      btn.style.setProperty(
        "background",
        "linear-gradient(135deg,#833ab4,#fd1d1d,#fcb045)",
        "important"
      );
      btn.style.boxShadow = "0 3px 12px rgba(0,0,0,.55)";
      btn.style.right = "auto";
      btn.style.left =
        video.offsetLeft + video.offsetWidth - 58 + "px";
      btn.style.top = video.offsetTop + 10 + "px";
      parent.appendChild(btn);
    });
  }

  // ---------- button injection ----------

  const DOWNLOAD_SVG =
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round"><path d="M12 2v10"/><path d="M7 8l5 5 5-5"/>' +
    '<path d="M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4"/>' +
    '<path d="M3 19h18"/></svg>';

  // Button that sits in the post action bar, next to Like/Comment/Share/Save,
  // styled like Instagram's own icon buttons. One click downloads directly.
  function bindDownloadButton(btn, onClick) {
    btn.type = "button";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.isTrusted) onClick();
    });
  }

  function makeBarButton(onClick) {
    const btn = document.createElement("button");
    btn.className = "igms-download-btn igms-bar-btn";
    btn.title = "Download (Media Grab下载)";
    btn.setAttribute("aria-label", "Download");
    btn.innerHTML = DOWNLOAD_SVG;
    btn.style.cssText =
      "background:none;border:none;cursor:pointer;padding:8px;margin:0;" +
      "display:inline-flex;align-items:center;justify-content:center;" +
      "color:inherit;line-height:0";
    btn.addEventListener("mouseenter", () => (btn.style.opacity = "0.6"));
    btn.addEventListener("mouseleave", () => (btn.style.opacity = "1"));
    bindDownloadButton(btn, onClick);
    return btn;
  }

  // Round overlay button for grid thumbnails, Reels viewer and Stories.
  function makeOverlayButton(onClick) {
    const btn = document.createElement("button");
    btn.className = "igms-download-btn";
    btn.title = "Download (Media Grab下载)";
    btn.innerHTML = DOWNLOAD_SVG.replace('width="24" height="24"', 'width="20" height="20"')
      .replace('stroke="currentColor"', 'stroke="white"');
    btn.style.cssText =
      "position:absolute;top:10px;right:10px;z-index:2147483646;" +
      "width:40px;height:40px;border:none;border-radius:50%;cursor:pointer;" +
      "display:flex;align-items:center;justify-content:center;" +
      "background:rgba(0,0,0,.55);padding:0;margin:0";
    btn.addEventListener("mouseenter", () => (btn.style.background = "rgba(0,0,0,.85)"));
    btn.addEventListener("mouseleave", () => (btn.style.background = "rgba(0,0,0,.55)"));
    bindDownloadButton(btn, onClick);
    return btn;
  }

  const SAVE_LABELS = ["Save", "收藏", "保存", "Сохранить", "Remove"];
  const ACTION_LABELS = [
    "Like", "Comment", "Share", "Save",
    "赞", "点赞", "评论", "分享", "收藏", "保存", "转发", "Repost",
    "Нравится", "Комментировать", "Поделиться", "Сохранить",
  ];

  function svgLabel(el) {
    const svg = el.tagName === "svg" ? el : el.querySelector("svg");
    if (!svg) return "";
    const title = svg.querySelector("title");
    return (
      svg.getAttribute("aria-label") ||
      (title && title.textContent) ||
      el.getAttribute("aria-label") ||
      ""
    );
  }

  // The profile tab strip has a "Saved" icon too. It is not a post toolbar.
  function isProfileTabs(el) {
    return !!(el.closest(IG_NAV) || el.querySelector(
      '[role="tab"], a[href$="/saved/"], a[href$="/tagged/"], a[href$="/reels/"]'
    ));
  }

  // Locate the action bar (Like / Comment / Share ... Save) inside a post.
  function findActionBar(article) {
    const candidates = article.querySelectorAll("section, div");
    let best = null;
    let bestScore = 0;
    candidates.forEach((el) => {
      const buttons = [...el.querySelectorAll(":scope button")].filter(
        (b) => b.querySelector("svg")
      );
      if (buttons.length < 3 || buttons.length > 8) return;
      let score = 0;
      buttons.forEach((b) => {
        if (ACTION_LABELS.some((l) => svgLabel(b).includes(l))) score += 2;
      });
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.height < 90 && r.width > 200) score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = { bar: el, buttons };
      }
    });
    return bestScore >= 3 ? best : null;
  }

  function wrapperFor(mediaEl) {
    let el = mediaEl.parentElement;
    for (let depth = 0; el && depth < 6; depth++) {
      const r = el.getBoundingClientRect();
      if (r.width >= 150 && r.height >= 150) {
        if (getComputedStyle(el).position === "static") {
          el.style.position = "relative";
        }
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  // Find every action bar on the page (feed posts may not be <article>).
  function findActionBars() {
    const bars = [];
    document.querySelectorAll("section, div").forEach((el) => {
      if (el.dataset.igmsBar || el.querySelector(".igms-bar-btn")) return;
      const buttons = [...el.querySelectorAll(":scope button")].filter(
        (b) => b.querySelector("svg") && !b.classList.contains("igms-bar-btn")
      );
      if (buttons.length < 3 || buttons.length > 8) return;
      let score = 0;
      buttons.forEach((b) => {
        if (ACTION_LABELS.some((l) => svgLabel(b).includes(l))) score += 2;
      });
      const r = el.getBoundingClientRect();
      if (r.height < 24 || r.height > 90 || r.width < 200) return;
      score += 1;
      if (score >= 5 && !isProfileTabs(el)) bars.push({ bar: el, buttons, score, area: r.width * r.height });
    });
    // Keep only the smallest container per bar (drop ancestors of other bars).
    return bars.filter(
      (b) => !bars.some((o) => o !== b && b.bar.contains(o.bar))
    );
  }

  // The post container around an action bar: nearest ancestor holding media.
  function postContainerFor(bar) {
    let el = bar.parentElement;
    for (let depth = 0; el && depth < 8; depth++) {
      if (el.querySelector("img, video")) return el;
      el = el.parentElement;
    }
    return bar.parentElement || document.body;
  }


  // Primary route: anchor on the Save/收藏 icon itself, wherever it is.
  function decorateBySaveAnchor() {
    document.querySelectorAll("svg").forEach((svg) => {
      const label = svgLabel(svg);
      if (!SAVE_LABELS.some((l) => label.includes(l))) return;
      const control =
        svg.closest('button, [role="button"], a') || svg.parentElement;
      if (!control || control.dataset.igmsAnchor || control.closest(IG_NAV)) return;
      // The bar is the widest short ancestor of the Save control.
      let bar = control.parentElement;
      for (let depth = 0; bar && depth < 6; depth++) {
        const r = bar.getBoundingClientRect();
        if (r.width > 200 && r.height >= 24 && r.height <= 90) break;
        bar = bar.parentElement;
      }
      if (!bar || isProfileTabs(bar)) return;
      // Outside an article insist on an actual post action next to Save.
      if (!bar.closest("article") && ![...bar.querySelectorAll("svg")].some(icon =>
        /^(Like|Unlike|Comment|Share|Send|赞|点赞|取消赞|评论|分享|转发|Нравится|Комментировать|Поделиться)$/i.test(svgLabel(icon))
      )) return;
      if (bar.querySelector(".igms-bar-btn")) {
        control.dataset.igmsAnchor = "1";
        return;
      }
      control.dataset.igmsAnchor = "1";
      const container = postContainerFor(bar);
      const btn = makeBarButton(() => downloadPost(container, null));
      if (control.parentElement !== bar) {
        control.parentElement.parentElement.insertBefore(
          btn, control.parentElement
        );
      } else {
        bar.insertBefore(btn, control);
      }
    });
  }

  const gridButtons = new Map();
  const COVER = 'img, video, [style*="background-image"], [style*="background: url"]';

  function onReelsGrid() {
    return /^\/[\w.]+\/reels\/?$/.test(location.pathname);
  }

  // Some Reels covers are CSS backgrounds with no anchor. Only use identifiers
  // from that card. Never fall back to the first reel elsewhere on the page.
  function reelCoverId(card, cover) {
    for (const el of [card, cover]) {
      const id = el?.dataset.mediaId?.match(/^(\d{1,32})(?:_\d+)?$/);
      if (id) return id[1];
      const code = el?.dataset.shortcode;
      if (code && /^[\w-]{1,32}$/.test(code)) return shortcodeToMediaId(code);
    }
    if (!cover) return null;
    const src = cover.currentSrc || cover.src || cover.poster ||
      getComputedStyle(cover).backgroundImage.match(/url\(["']?([^"')]+)/)?.[1];
    if (!src) return null;
    try {
      const url = new URL(src, location.href);
      if (!url.hostname.endsWith(".cdninstagram.com") && !url.hostname.endsWith(".fbcdn.net")) return null;
      const key = url.searchParams.get("ig_cache_key")?.split(".")[0];
      if (!key || key.length > 64) return null;
      const id = atob(key.replace(/-/g, "+").replace(/_/g, "/"));
      return /^\d{1,32}$/.test(id) ? id : null;
    } catch { return null; }
  }

  async function downloadGridCard(card) {
    const post = igPost(card.getAttribute("href"));
    if (!onReelsGrid() && !post?.reel) {
      if (post) return downloadPost(card, post.code);
      toast("帖子已切换，请重新点击。");
      return;
    }
    const cover = card.matches(COVER) ? card : card.querySelector(COVER);
    const id = post ? shortcodeToMediaId(post.code) : reelCoverId(card, cover);
    const video = card.querySelector("video");
    const src = video?.currentSrc || video?.src;
    if (id) {
      try {
        const items = await fetchMediaItems(id, { videoOnly: true, expectedCode: post?.code });
        if (sendDownload(items)) return;
      } catch { /* The same card may have a playable MP4. */ }
    }
    if (src && /^https:\/\/[^?#]+\.mp4(?:[?#]|$)/i.test(src) && !/[?&]byte(?:start|end)=/i.test(src)) {
      sendDownload([{ url: src, filename: "ig_media_1.mp4" }]);
      return;
    }
    toast("未找到这条短视频的 MP4，请打开该视频后再试。");
  }

  function decorateInstagramGrid() {
    const reels = onReelsGrid();
    const cards = new Map();
    const centers = new Set();
    function largeEnough(el) {
      const r = el.getBoundingClientRect();
      return r.width >= 90 && r.height >= 90;
    }
    function addCard(card, cover) {
      if (card.closest(IG_NAV) || card.closest('[role="dialog"]')) return;
      // An anchor may use display:contents or simply overlay its sibling cover.
      let host = card;
      if (!largeEnough(host)) {
        host = cover?.parentElement;
        if (!host || !largeEnough(host)) host = card.parentElement;
        if (!host || !largeEnough(host) || host.querySelectorAll(IG_LINKS).length > 1) return;
      }
      // Transparent links sometimes overlay a separate thumbnail. The link
      // gets first choice, and a second cover at the same center adds nothing.
      const box = host.getBoundingClientRect();
      const center = Math.round(box.left + box.width / 2) + "," + Math.round(box.top + box.height / 2);
      if (centers.has(center)) return;
      centers.add(center);
      cards.set(host, card);
    }
    document.querySelectorAll(IG_LINKS).forEach(link => {
      const post = igPost(link.getAttribute("href"));
      if (!post) return;
      const cover = link.querySelector(COVER);
      if (cover || reels) addCard(link, cover);
    });
    if (reels) {
      document.querySelectorAll(':is(main, [role="main"]) :is(' + COVER + ', [data-media-id])').forEach(cover => {
        if (!largeEnough(cover) || cover.closest('a[href], header, nav, [role="dialog"]')) return;
        const card = cover.closest('[role="link"], [role="button"], [data-media-id], [data-shortcode]') ||
          (cover.matches("img, video") ? cover.parentElement : cover);
        if (!card || card.querySelector(IG_LINKS) || card.querySelectorAll("img").length > 1) return;
        const r = cover.getBoundingClientRect();
        if (r.height < r.width * 1.1) return;
        addCard(card, cover);
      });
    }
    // Reconcile on tab changes and virtualized grid updates. Keep the button
    // while the same node is reused, and read its current link at click time.
    for (const [host, entry] of gridButtons) {
      if (cards.get(host) !== entry.card || entry.btn.parentElement !== host) {
        entry.btn.remove();
        gridButtons.delete(host);
      }
    }
    for (const [host, card] of cards) {
      if (gridButtons.has(host)) continue;
      if (getComputedStyle(host).position === "static") host.style.position = "relative";
      const btn = makeOverlayButton(() => downloadGridCard(card));
      btn.classList.add("igms-grid-btn");
      btn.setAttribute("aria-label", "下载这条内容");
      Object.assign(btn.style, {
        width: "44px", height: "44px", top: "50%", right: "auto",
        left: "50%", transform: "translate(-50%, -50%)",
      });
      host.appendChild(btn);
      gridButtons.set(host, { btn, card });
    }
  }

  function decorateMedia() {
    decorateBySaveAnchor();
    // Action-bar download button next to Save, wherever the bar is.
    findActionBars().forEach(({ bar, buttons }) => {
      bar.dataset.igmsBar = "1";
      const container = postContainerFor(bar);
      const btn = makeBarButton(() => downloadPost(container, null));
      const saveBtn = buttons.find((b) =>
        SAVE_LABELS.some((l) => svgLabel(b).includes(l))
      );
      if (saveBtn && saveBtn.parentElement !== bar) {
        saveBtn.parentElement.parentElement.insertBefore(
          btn, saveBtn.parentElement
        );
      } else if (saveBtn) {
        bar.insertBefore(btn, saveBtn);
      } else {
        bar.appendChild(btn);
      }
    });

    decorateInstagramGrid();
    decorateFloating();
  }

  // Guaranteed fallback: a fixed download button at bottom-right that
  // downloads the post currently most visible on screen.
  function decorateFloating() {
    if (document.querySelector(".igms-floating-btn")) return;
    const btn = makeOverlayButton(() => {
      if (!IS_IG) {
        downloadGeneric();
        return;
      }
      let best = null;
      let bestArea = 0;
      document.querySelectorAll("img, video").forEach((m) => {
        const r = m.getBoundingClientRect();
        if (r.width < 250 || r.height < 250) return;
        const visW = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
        const visH = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
        const area = Math.max(0, visW) * Math.max(0, visH);
        if (area > bestArea) {
          bestArea = area;
          best = m;
        }
      });
      if (!best) {
        toast("No media on screen.");
        return;
      }
      let container = best;
      for (let depth = 0; container && depth < 8; depth++) {
        if (container.querySelector && container.querySelector('a[href*="/p/"], a[href*="/reel/"]')) break;
        container = container.parentElement;
      }
      downloadPost(container || best.parentElement || document.body, null);
    });
    btn.classList.add("igms-floating-btn");
    btn.title = "Download current post (Media Grab下载)";
    btn.style.cssText +=
      "position:fixed;top:auto;right:36px;bottom:120px;width:60px;height:60px;" +
      "background:linear-gradient(135deg,#833ab4,#fd1d1d,#fcb045);" +
      "box-shadow:0 3px 12px rgba(0,0,0,.55)";
    document.body.appendChild(btn);
  }

  function decorateStory() {
    const inStory = location.pathname.startsWith("/stories/");
    document.querySelectorAll(".igms-story-btn").forEach((b) => {
      if (!inStory) b.remove();
    });
    if (!inStory || document.querySelector(".igms-story-btn")) return;
    const btn = makeOverlayButton(() => downloadPost(document.body, null));
    btn.classList.add("igms-story-btn");
    btn.style.position = "fixed";
    btn.style.top = "70px";
    btn.style.right = "24px";
    document.body.appendChild(btn);
  }

  function scan() {
    try {
      if (IS_IG) {
        decorateMedia();
        decorateStory();
      } else {
        decorateFloating();
        decorateGridGeneric();
        decorateVideoOverlays();
      }
    } catch (e) {
      console.warn("[Media Grab下载] scan error");
    }
  }

  let scanTimer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 250);
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
  scan();
  setInterval(scan, 2000); // SPA navigation safety net

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender.id === chrome.runtime.id && !sender.tab &&
        msg?.type === "igms-download-current") {
      if (IS_IG) downloadPost(document.querySelector("article"), null);
      else downloadGeneric();
    }
  });

  console.log("[Media Grab下载] loaded");
})();
