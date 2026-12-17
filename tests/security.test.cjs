// Offline tests. No network, user account, installed extension or real downloads.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const read = file => fs.readFileSync(path.join(__dirname, "..", file));
const manifest = JSON.parse(read("manifest.json"));
const ig = "https://www.instagram.com";
const vk = "https://vkvideo.ru";
const sender = { id: "local", frameId: 0, tab: { id: 2 }, origin: ig, url: ig + "/p/AB/" };
const photo = { url: "https://scontent.cdninstagram.com/photo.jpg?size=1&x=2", filename: "ig_a.b_AB_1.jpg" };
const clip = { url: "https://vkvd123.okcdn.ru/?video=1", filename: "vk_2026-01-02-03-04-05.mp4" };
const from = origin => ({ ...sender, origin, url: origin + "/" });

function worker() {
  const saved = [], sent = [];
  let listen, command, changed;
  const chrome = {
    runtime: { id: sender.id, onMessage: { addListener: fn => { listen = fn; } } },
    downloads: {
      download: async options => saved.push(options),
      onChanged: { addListener: fn => { changed = fn; } },
    },
    tabs: {
      query: (_, callback) => callback([{ id: 2 }]),
      sendMessage: (id, msg, options, done) => { sent.push([id, msg.type, options.frameId]); done(); },
    },
    commands: { onCommand: { addListener: fn => { command = fn; } } },
  };
  vm.runInNewContext(read("background.js").toString(), { URL, chrome });
  const request = (items, source = sender) =>
    new Promise(resolve => listen({ type: "igms-download", items }, source, resolve));
  return { request, saved, sent, command, chrome, changed };
}

test("MV3 only injects packaged scripts into the seven expected sites", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ["downloads"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.content_scripts.length, 1);
  const [script] = manifest.content_scripts;
  assert.deepEqual(script.matches, [ig, "https://www.facebook.com", "https://www.youtube.com", "https://m.youtube.com", "https://vk.com", "https://vk.ru", vk].map(url => url + "/*"));
  assert.deepEqual(script.js, ["content.js"]);
  for (const [size, file] of Object.entries(manifest.icons)) {
    const png = read(file);
    assert.equal(png.readUInt32BE(16), Number(size));
    assert.equal(png.readUInt32BE(20), Number(size));
  }
});

test("messages require our top-level content script and a matching HTTPS origin", async () => {
  const { request, saved } = worker();
  for (const change of [{ id: "other" }, { tab: undefined }, { frameId: 1 },
    { origin: vk }, { url: undefined }, from("https://example.invalid"), from("http://www.instagram.com")]) {
    assert.equal((await request([photo], { ...sender, ...change })).error, "invalid");
  }
  assert.equal(saved.length, 0);
});

test("platform-specific HTTPS media sources preserve signed queries", async () => {
  const { request, saved } = worker();
  const video = { url: "https://video.xx.fbcdn.net/movie.mp4", filename: "ig_media_1.mp4" };
  assert.equal((await request([photo, video])).started, 2);
  assert.equal(saved[0].url, photo.url);
  for (const origin of [vk, "https://vk.ru", "https://vk.com"]) {
    assert.equal((await request([clip], from(origin))).started, 1);
    assert.equal((await request([{ ...clip, url: "https://cs1.vkuservideo.net/v.mp4" }], from(origin))).started, 1);
  }
  assert.equal(saved.length, 8);
});

test("invalid sources reject the entire batch before starting downloads", async () => {
  const { request, saved } = worker();
  for (const url of [null, 5, "invalid", "http://s.cdninstagram.com/v", "https://example.invalid",
    "https://s.fbcdn.net.invalid/", "https://otherfbcdn.net/", "https://s.fbcdn.net:8443/",
    "https://name@s.fbcdn.net/v", clip.url]) {
    assert.equal((await request([photo, { ...photo, url }])).error, "source");
  }
  assert.equal((await request([photo], from(vk))).error, "source");
  assert.equal((await request([{ ...clip, url: "https://other.okcdn.ru/" }], from(vk))).error, "source");
  assert.equal(saved.length, 0);
});

test("only flat platform media names are allowed", async () => {
  const { request, saved } = worker();
  for (const filename of [undefined, 1, "ig_sub/dir_1.jpg", "ig_sub\\dir_1.jpg", "ig_a..b_1.jpg",
    "ig_media_1.txt", "ig_media_1.mp4\n", "ig_" + "a".repeat(181) + "_1.jpg", clip.filename]) {
    assert.equal((await request([photo, { ...photo, filename }])).error, "filename");
  }
  assert.equal(saved.length, 0);
});

test("malformed and oversized batches fail closed, 20 files are accepted", async () => {
  const { request, saved } = worker();
  for (const items of [[], null, {}, [null], [photo, {}]]) assert.ok((await request(items)).error);
  const items = Array.from({ length: 20 }, (_, i) => ({ ...photo, filename: "ig_media_" + (i+1) + ".jpg" }));
  assert.equal((await request([...items, photo])).error, "limit");
  assert.equal(saved.length, 0);
  assert.equal((await request(items)).started, 20);
  assert.equal(saved.length, 20);
});

test("start errors are counted without returning raw errors", async () => {
  const { request, chrome } = worker();
  chrome.downloads.download = async item => {
    if (item.filename === photo.filename) throw new Error("private diagnostic");
    return 42;
  };
  const reply = await request([photo, { ...photo, filename: "ig_media_2.jpg" }]);
  assert.deepEqual({ ...reply }, { started: 1 });
});

test("shortcut needs only a tab ID and targets the top frame", () => {
  const { command, sent } = worker();
  command("other");
  command("download-current");
  assert.deepEqual(sent, [[2, "igms-download-current", 0]]);
});

function page(href, media = [photo], gridHref, fetchText, fetchUrl) {
  const location = new URL(href);
  const elements = [], requests = [], { request, saved } = worker();
  const element = () => ({
    style: {}, dataset: {}, classList: { add() {} },
    addEventListener(type, fn) { this[type] = fn; },
    appendChild(child) { elements.push(child); },
    querySelector: () => null, querySelectorAll: () => [],
  });
  const grid = { ...element(), href: gridHref, querySelector: () => ({}),
    getBoundingClientRect: () => ({ width: 200, height: 200 }) };
  const document = {
    createElement: element, body: element(), querySelector: () => null,
    documentElement: { innerHTML: "" },
    querySelectorAll: s => gridHref && (s.startsWith('a[href*="/clip"]') || s.startsWith('a[href*="/reel/"]') || s.startsWith('a[href*="/shorts/"]')) ? [grid] : [],
  };
  let listen;
  const runtime = {
    id: sender.id, onMessage: { addListener: fn => { listen = fn; } },
    sendMessage: (msg, reply) => request(msg.items, from(location.origin)).then(reply),
  };
  const fetch = async (url, options) => {
    requests.push({ url, options });
    const carousel_media = media.map(({ url }) => ({ image_versions2: { candidates: [{ url }] } }));
    return { ok: true, url: fetchUrl, json: async () => ({ items: [{ code: "AB", carousel_media }] }),
      text: async () => fetchText ?? JSON.stringify({ owner_id: -1, id: 2, files: { mp4_720: clip.url },
        browser_native_hd_url: "https://video.xx.fbcdn.net/reel.mp4?sig=1",
        browser_native_sd_url: "https://video.xx.fbcdn.net/reel-sd.mp4?sig=1" }) +
        ';var ytInitialPlayerResponse = {"streamingData":{"formats":[' +
        '{"itag":18,"height":360,"audioQuality":"AUDIO_QUALITY_LOW","mimeType":"video/mp4","url":"https://rr1---sn.googlevideo.com/videoplayback?itag=18"},' +
        '{"itag":22,"height":720,"audioQuality":"AUDIO_QUALITY_MEDIUM","mimeType":"video/mp4","url":"https://rr1---sn.googlevideo.com/videoplayback?itag=22"}]}};' };
  };
  vm.runInNewContext(read("content.js").toString(), {
    document, location, chrome: { runtime }, fetch, URL, URLSearchParams,
    MutationObserver: class { observe() {} }, setTimeout() {}, setInterval() {}, getComputedStyle: () => ({}),
  });
  const click = isTrusted => elements.findLast(el => el.click).click({ isTrusted, preventDefault() {}, stopPropagation() {} });
  const shortcut = source => listen({ type: "igms-download-current" }, source);
  return { click, shortcut, requests, saved, elements, document };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("Instagram Story button rejects simulated clicks and uses same-origin API", async () => {
  const p = page(ig + "/stories/sample/123/");
  p.click(false);
  assert.equal(p.requests.length, 0);
  p.click(true);
  await settle();
  assert.equal(p.requests[0].options.mode, "same-origin");
  assert.equal(p.requests[0].options.redirect, "error");
  assert.equal(p.saved.length, 1);
});

test("shortcut only acts on Instagram from the extension worker", async () => {
  const p = page(sender.url);
  p.shortcut(sender);
  p.shortcut({ id: "other" });
  assert.equal(p.requests.length, 0);
  p.shortcut({ id: sender.id });
  await settle();
  assert.equal(p.saved.length, 1);
  const v = page(vk);
  v.shortcut({ id: sender.id });
  assert.equal(v.requests.length, 0);
  const clipPage = page(vk + "/clip-1_2");
  clipPage.shortcut({ id: sender.id });
  await settle();
  assert.equal(clipPage.saved.length, 1);
  assert.equal(clipPage.saved[0].filename, "vk_clip-1_2.mp4");
});

test("blocked Instagram batches show a warning and never retry", async () => {
  for (const [media, expected] of [[Array(21).fill(photo), /Maximum 20/], [[photo, clip], /Unsupported/]]) {
    const p = page(sender.url, media);
    p.shortcut({ id: sender.id });
    await settle();
    assert.equal(p.saved.length, 0);
    assert.match(p.elements.at(-1).textContent, expected);
  }
});

test("Instagram DOM fallback accepts media and blocks more than 20 together", async () => {
  for (const count of [2, 21]) {
    const p = page(ig + "/");
    const images = Array.from({ length: count }, (_, n) => ({ src: photo.url + "&index=" + n }));
    p.document.body.querySelectorAll = tag => tag === "img" ? images : [];
    p.shortcut({ id: sender.id });
    await settle();
    assert.equal(p.requests.length, 0);
    assert.equal(p.saved.length, count > 20 ? 0 : count);
    if (count > 20) assert.match(p.elements.at(-1).textContent, /Maximum 20/);
    else assert.equal(p.saved[0].filename, "ig_media_1.jpg");
  }
});

test("VK grid only requests supported video pages without redirects", async () => {
  for (const href of ["https://example.invalid/video1_2", vk + "/other/video1_2", vk + "/clip-1_2"]) {
    const p = page(vk, [], href);
    p.click(true);
    await settle();
    const allowed = href === vk + "/clip-1_2";
    assert.equal(p.requests.length, Number(allowed));
    assert.equal(p.saved.length, Number(allowed));
    if (allowed) assert.equal(p.requests[0].options.redirect, "error");
  }
});

test("Facebook Reels download only from a Facebook sender to fbcdn hosts", async () => {
  const { request, saved } = worker();
  const fb = "https://www.facebook.com";
  const reel = { url: "https://video.xx.fbcdn.net/reel.mp4?sig=1", filename: "fb_reel_123456.mp4" };
  assert.equal((await request([reel], from(fb))).started, 1);
  assert.equal(saved[0].filename, "fb_reel_123456.mp4");
  // SD alternative is used only when the HD source fails host validation.
  assert.equal((await request([{ ...reel, url: "https://example.invalid/reel.mp4",
    alternatives: [reel.url] }], from(fb))).started, 1);
  for (const item of [{ ...reel, url: "https://example.invalid/reel.mp4" },
                      { ...reel, filename: "fb_reel_../123.mp4" },
                      { ...reel, filename: "ig_reel_123.mp4" }]) {
    assert.ok((await request([item], from(fb))).error);
  }
  assert.equal((await request([reel], sender)).error, "filename");
  assert.equal(saved.length, 2);
});

test("Facebook grid button fetches that Reel page and downloads its HD file", async () => {
  const fb = "https://www.facebook.com";
  const p = page(fb + "/", [], fb + "/reel/123456");
  p.click(true);
  await settle();
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].url, fb + "/reel/123456");
  assert.equal(p.requests[0].options.mode, "same-origin");
  assert.equal(p.requests[0].options.redirect, "follow");
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].filename, "fb_reel_123456.mp4");
  assert.equal(p.saved[0].url, "https://video.xx.fbcdn.net/reel.mp4?sig=1");
});

test("YouTube downloads only from a YouTube sender to googlevideo hosts", async () => {
  const { request, saved } = worker();
  const yt = "https://www.youtube.com";
  const video = { url: "https://rr1---sn.googlevideo.com/videoplayback?itag=22", filename: "yt_dQw4w9WgXcQ_720p.mp4" };
  assert.equal((await request([video], from(yt))).started, 1);
  assert.equal((await request([video], from("https://m.youtube.com"))).started, 1);
  for (const item of [{ ...video, url: "https://example.invalid/videoplayback" },
                      { ...video, filename: "yt_../x_720p.mp4" },
                      { ...video, filename: "fb_reel_123.mp4" }]) {
    assert.ok((await request([item], from(yt))).error);
  }
  assert.ok((await request([video], sender)).error);
  assert.equal(saved.length, 2);
});

test("YouTube Shorts grid button fetches the watch page and downloads 720p", async () => {
  const yt = "https://www.youtube.com";
  const p = page(yt + "/", [], yt + "/shorts/dQw4w9WgXcQ");
  p.click(true);
  await settle();
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].url, yt + "/watch?v=dQw4w9WgXcQ");
  assert.equal(p.requests[0].options.redirect, "error");
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].filename, "yt_dQw4w9WgXcQ_720p.mp4");
  assert.match(p.saved[0].url, /itag=22/);
});

test("Facebook Reel inside quote-escaped Comet JSON is still found", async () => {
  const fb = "https://www.facebook.com";
  // Comet nests player JSON in another JSON string: quotes arrive escaped
  // and slashes/ampersands unicode-escaped, which plain patterns miss.
  const inner = JSON.stringify({
    playable_url_quality_hd: "https://video.xx.fbcdn.net/reel-hd.mp4?sig=1&x=2",
    playable_url: "https://video.xx.fbcdn.net/reel-sd.mp4?sig=1",
  });
  const escaped = JSON.stringify({ payload: inner })
    .replaceAll("/", "\\/").replaceAll("&", "\\u0026");
  const p = page(fb + "/", [], fb + "/reel/123456", escaped);
  p.click(true);
  await settle(); await settle();
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].filename, "fb_reel_123456.mp4");
  assert.equal(p.saved[0].url, "https://video.xx.fbcdn.net/reel-hd.mp4?sig=1&x=2");
});

// ---- Regression tests for the 2.6.7 security/functional fixes ----

test("oversized story ID never reaches the Instagram API", async () => {
  const p = page(ig + "/stories/sample/" + "1".repeat(64) + "/");
  p.click(true);
  await settle();
  assert.equal(p.requests.length, 0);
  assert.equal(p.saved.length, 0);
});

test("DOM fallback skips data:/http: placeholders instead of failing the batch", async () => {
  const p = page(ig + "/");
  p.document.body.querySelectorAll = tag => tag === "img" ? [
    { src: "data:image/gif;base64,R0lGOD" },
    { src: "http://s.cdninstagram.com/insecure.jpg" },
    { src: photo.url },
  ] : [];
  p.shortcut({ id: sender.id });
  await settle();
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].filename, "ig_media_1.jpg");
});

test("Facebook redirect naming the ID only in a query parameter is rejected", async () => {
  const fb = "https://www.facebook.com";
  const p = page(fb + "/", [], fb + "/reel/123456", undefined,
    fb + "/watch/?v=999999&next=123456");
  p.click(true);
  await settle(); await settle(); await settle();
  assert.equal(p.requests.length, 3);
  assert.equal(p.saved.length, 0);
});

test("Facebook diagnostic never contains the page path", async () => {
  const fb = "https://www.facebook.com";
  const p = page(fb + "/private.user/", [], fb + "/reel/123456", "");
  p.click(true);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(p.saved.length, 0);
  assert.match(p.elements.at(-1).textContent, /reel=123456/);
  assert.doesNotMatch(p.elements.at(-1).textContent, /private\.user/);
});

test("oversized fetched page is rejected before parsing", async () => {
  const fb = "https://www.facebook.com";
  const p = page(fb + "/", [], fb + "/reel/123456", "x".repeat(17 * 1024 * 1024));
  p.click(true);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(p.requests.length, 3);
  assert.equal(p.saved.length, 0);
});

test("interrupted download falls back to the next validated quality", async () => {
  const { request, saved, changed } = worker();
  const fb = "https://www.facebook.com";
  const hd = "https://video.xx.fbcdn.net/reel-hd.mp4?sig=1";
  const sd = "https://video.xx.fbcdn.net/reel-sd.mp4?sig=1";
  const reply = await request(
    [{ url: hd, alternatives: [sd], filename: "fb_reel_123456.mp4" }], from(fb));
  assert.equal(reply.started, 1);
  assert.equal(saved[0].url, hd);
  changed({ id: 1, state: { current: "interrupted" },
    error: { current: "NETWORK_FAILED" } });
  await settle();
  assert.equal(saved.length, 2);
  assert.equal(saved[1].url, sd);
  assert.equal(saved[1].filename, "fb_reel_123456.mp4");
});

test("user-cancelled download does not fall back", async () => {
  const { request, saved, changed } = worker();
  const fb = "https://www.facebook.com";
  await request([{ url: "https://video.xx.fbcdn.net/a.mp4",
    alternatives: ["https://video.xx.fbcdn.net/b.mp4"],
    filename: "fb_reel_123456.mp4" }], from(fb));
  changed({ id: 1, state: { current: "interrupted" },
    error: { current: "USER_CANCELED" } });
  await settle();
  assert.equal(saved.length, 1);
});

// ---- Functional coverage: every user-facing feature, offline ----

test("Instagram carousel downloads every item with numbered names", async () => {
  const media = [1, 2, 3].map(n => ({
    url: "https://scontent.cdninstagram.com/p" + n + ".jpg",
    filename: "unused_" + n + ".jpg",
  }));
  const p = page(sender.url, media);
  p.shortcut({ id: sender.id });
  await settle();
  assert.equal(p.saved.length, 3);
  assert.deepEqual(p.saved.map(x => x.filename),
    ["ig_instagram_AB_1.jpg", "ig_instagram_AB_2.jpg", "ig_instagram_AB_3.jpg"]);
});

test("Facebook shortcut on an open Reel downloads it", async () => {
  const fb = "https://www.facebook.com";
  const p = page(fb + "/reel/123456");
  p.shortcut({ id: sender.id });
  await settle(); await settle();
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].filename, "fb_reel_123456.mp4");
});

test("YouTube shortcut on an open watch page downloads the best MP4", async () => {
  const yt = "https://www.youtube.com";
  const p = page(yt + "/watch?v=dQw4w9WgXcQ");
  p.shortcut({ id: sender.id });
  await settle(); await settle();
  // Current page has no inline player data in the mock, so it fetches
  // the watch page once and takes the 720p progressive format.
  assert.equal(p.requests.length, 1);
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].filename, "yt_dQw4w9WgXcQ_720p.mp4");
});

test("YouTube cipher-only video is reported, never downloaded silent", async () => {
  const yt = "https://www.youtube.com";
  const cipher = ';var ytInitialPlayerResponse = {"streamingData":{"adaptiveFormats":[' +
    '{"itag":137,"height":1080,"mimeType":"video/mp4","signatureCipher":"s=abc"}]}};';
  const p = page(yt + "/", [], yt + "/shorts/dQw4w9WgXcQ", cipher);
  p.click(true);
  await settle(); await settle();
  assert.equal(p.saved.length, 0);
  assert.match(p.elements.at(-1).textContent, /加密分段流/);
});
