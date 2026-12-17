// Keep the privileged checks here even when content.js preflights a batch.
"use strict";

const SITES = new Map([
  ["https://www.instagram.com", "ig"],
  ["https://www.facebook.com", "fb"],
  ["https://www.youtube.com", "yt"],
  ["https://m.youtube.com", "yt"],
  ["https://vk.com", "vk"],
  ["https://vk.ru", "vk"],
  ["https://vkvideo.ru", "vk"],
]);

function senderSite(sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
      !Number.isInteger(sender.tab?.id) || sender.tab.id < 0) return null;
  try {
    const page = new URL(sender.url);
    if (page.protocol !== "https:" || page.origin !== sender.origin) return null;
    return SITES.get(page.origin);
  } catch {
    return null;
  }
}

function mediaUrl(value, site) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    const host = url.hostname;
    const allowed = site === "yt"
      ? host.endsWith(".googlevideo.com")
      : site === "ig" || site === "fb"
      ? host.endsWith(".cdninstagram.com") || host.endsWith(".fbcdn.net")
      : host.endsWith(".vkuservideo.net") || host.endsWith(".vkuser.net") ||
        /^vkvd\d+(?:-\d+)?\.(?:okcdn\.ru|mycdn\.me)$/.test(host);
    return allowed ? url.href : null;
  } catch {
    return null;
  }
}

function validFilename(name, site) {
  if (typeof name !== "string" || name.length > 180 || name.includes("..")) return false;
  if (site === "ig") return /^ig_[A-Za-z0-9_.-]+_\d+\.(?:jpg|jpeg|png|webp|mp4)$/.test(name);
  if (site === "fb") return /^fb_(?:\d{4}(?:-\d{2}){5}|reel_\d+)\.(?:mp4|jpg)$/.test(name);
  if (site === "yt") return /^yt_[A-Za-z0-9_-]{6,20}(?:_\d{3,4}p)?\.mp4$/.test(name);
  return /^vk_(?:\d{4}(?:-\d{2}){5}|(?:clip|video)-?\d+_\d+)\.mp4$/.test(name);
}

// Best-effort fallback: if a started download is interrupted (expired
// signed URL, network error), try the next validated quality for the
// same file. Held in memory only; a service-worker restart drops it,
// which is no worse than having no fallback. Persisting it would need
// the storage permission, which this extension deliberately avoids.
const pendingAlternatives = new Map();
chrome.downloads.onChanged.addListener((delta) => {
  const pending = pendingAlternatives.get(delta.id);
  if (!pending) return;
  if (delta.state?.current === "complete") {
    pendingAlternatives.delete(delta.id);
    return;
  }
  if (delta.state?.current !== "interrupted") return;
  pendingAlternatives.delete(delta.id);
  if (delta.error?.current === "USER_CANCELED" || !pending.urls.length) return;
  const [url, ...rest] = pending.urls;
  chrome.downloads.download({ url, filename: pending.filename, saveAs: false })
    .then(id => {
      if (rest.length && Number.isInteger(id)) {
        pendingAlternatives.set(id, { filename: pending.filename, urls: rest });
      }
    })
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type !== "igms-download") return;
  const site = senderSite(sender);
  if (!site || !Array.isArray(msg.items) || !msg.items.length) {
    respond({ error: "invalid" });
    return;
  }
  if (msg.items.length > 20) {
    respond({ error: "limit" });
    return;
  }
  const downloads = [];
  for (const item of msg.items) {
    // Alternate qualities are for one video, not additional downloads.
    // Apply the same policy to every candidate; keep the valid ones in
    // order so an interrupted download can fall back to the next quality.
    const candidates = [];
    const raw = [item?.url,
      ...((site === "vk" || site === "fb" || site === "yt") &&
        Array.isArray(item?.alternatives) ? item.alternatives.slice(0, 31) : [])];
    for (const candidate of raw) {
      const url = mediaUrl(candidate, site);
      if (url && !candidates.includes(url)) candidates.push(url);
    }
    if (!candidates.length || !validFilename(item.filename, site)) {
      respond({ error: candidates.length ? "filename" : "source" });
      return;
    }
    downloads.push({
      url: candidates[0], filename: item.filename, saveAs: false,
      alternatives: candidates.slice(1),
    });
  }
  // Validate the entire batch before starting any I/O. Report starts, not completion.
  Promise.allSettled(downloads.map(async ({ alternatives, ...options }) => {
    const id = await chrome.downloads.download(options);
    if (alternatives.length && Number.isInteger(id)) {
      if (pendingAlternatives.size >= 500) pendingAlternatives.clear();
      pendingAlternatives.set(id, { filename: options.filename, urls: alternatives });
    }
    return id;
  })).then(results =>
    respond({ started: results.filter(r => r.status === "fulfilled").length }));
  return true;
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== "download-current") return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (Number.isInteger(tab?.id) && tab.id >= 0) {
      // Only our content-script receiver acts on this command. No tab URL access needed.
      chrome.tabs.sendMessage(tab.id, { type: "igms-download-current" }, { frameId: 0 },
        () => { void chrome.runtime.lastError; }); // Other sites have no receiver.
    }
  });
});
