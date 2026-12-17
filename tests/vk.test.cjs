// Offline integration tests for the grid button, content script and download worker.
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const read = file => readFileSync(path.join(__dirname, "..", file), "utf8");
const origin = "https://vk.ru";
const target = "-100001_200002";
const card = origin + "/clip" + target;
const correct = "https://vkvd123.okcdn.ru/?clip=chosen&quality=720";
const other = "https://vkvd123.okcdn.ru/?clip=other";
const chosen = { owner_id: -100001, id: 200002, files: { mp4_720: correct } };
const recommended = { owner_id: -100001, id: 200003, files: { mp4_1080: other } };
const html = (...items) => "<script>window.items = " + JSON.stringify(items) + ";</script>";

function grid({ detail = html(chosen), player = "", scripts = [], href = card, page = origin + "/clips" } = {}) {
  const saved = [], calls = [], notices = [];
  let handle;
  const runtime = { id: "local", onMessage: { addListener(fn) { handle = fn; } } };
  vm.runInNewContext(read("background.js"), {
    URL, chrome: {
      runtime, commands: { onCommand: { addListener() {} } },
      downloads: {
        download: async item => saved.push(item),
        onChanged: { addListener() {} },
      },
    },
  });
  const location = new URL(page);
  const sender = { id: runtime.id, tab: { id: 1 }, frameId: 0, url: page, origin: location.origin };
  const link = {
    href, dataset: {}, style: {}, querySelector: () => ({}),
    getBoundingClientRect: () => ({ width: 160, height: 280 }),
    appendChild(btn) { this.button = btn; },
  };
  const document = {
    body: { appendChild(el) { if (el.textContent) notices.push(el.textContent); } },
    querySelector: () => null,
    querySelectorAll: selector => selector === "script:not([src])"
      ? scripts.map(textContent => ({ textContent }))
      : selector.startsWith('a[href*="/clip"]') ? [link] : [],
    createElement: () => ({
      style: {}, classList: { add() {} },
      addEventListener(name, fn) { this[name] = fn; },
    }),
  };
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    const body = opts.method === "POST" ? player : detail;
    if (body instanceof Error) throw body;
    return { ok: true, text: async () => body };
  };
  vm.runInNewContext(read("content.js"), {
    URL, URLSearchParams, location, document, fetch,
    MutationObserver: class { observe() {} }, setTimeout() {}, setInterval() {}, getComputedStyle: () => ({}),
    chrome: { runtime: { id: runtime.id, onMessage: { addListener() {} },
      sendMessage: (msg, reply) => handle(msg, sender, reply) } },
  });
  async function click(isTrusted = true) {
    link.button.click({ isTrusted, preventDefault() {}, stopPropagation() {} });
    await new Promise(resolve => setImmediate(resolve));
  }
  return { link, click, saved, calls, notices };
}

test("the higher resolution first recommendation never replaces the clicked clip", async () => {
  const p = grid({ detail: html(recommended, chosen, { ...chosen, owner_id: 100001,
    files: { mp4_2160: other } }) });
  await p.click();
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].url, correct);
  assert.equal(p.saved[0].filename, "vk_clip" + target + ".mp4");
  assert.equal(p.calls.length, 1);
});

test("scrolling replaces the link after the button was inserted", async () => {
  const p = grid({ href: origin + "/clip-100001_200003" });
  p.link.href = card;
  await p.click();
  assert.equal(p.calls[0].url, card);
  assert.equal(p.saved[0].url, correct);
});

test("both modal formats select the active clip, not the underlying page", async () => {
  for (const z of ["clip" + target, "clip/token123/" + target + "?tracker=5"]) {
    const p = grid({ href: origin + "/clip100_101?z=" + encodeURIComponent(z) });
    await p.click();
    assert.equal(p.calls[0].url, card);
    assert.equal(p.saved[0].url, correct);
  }
});

test("match owner and video before choosing the highest available quality", async () => {
  const p = grid({ detail: html({ ownerId: "-100001", videoId: "200002",
    player: { params: [{ url240: other, url720: correct }] }, recommended: [recommended] }) });
  await p.click();
  assert.equal(p.saved[0].url, correct);
});

test("unidentified media, different owners, nested recommendations and missing files are rejected", async () => {
  for (const detail of [html({ mp4_720: other }), html(recommended), html({ ...chosen, owner_id: 111 }),
    html({ ...chosen, files: null, recommendations: [{ url1080: other }] }),
    html({ ...chosen, files: { ...recommended, url1080: other } }), ""]) {
    const p = grid({ detail });
    await p.click();
    assert.equal(p.saved.length, 0);
    assert.ok(p.notices.at(-1).includes(target));
  }
});

test("an empty or redirected detail page falls back only to the same-origin target player", async () => {
  const player = "<!--" + JSON.stringify({ payload: ["0", [null, html(recommended), {
    mvData: { oid: -100001, vid: 200002 }, player: { params: [{ url720: correct }] },
  }]] });
  for (const detail of [html(recommended), new Error("redirect")]) {
    const p = grid({ detail, player });
    await p.click();
    assert.equal(p.calls[1].url, origin + "/al_video.php");
    assert.equal(p.calls[1].opts.body.get("video"), target);
    for (const { opts } of p.calls) {
      assert.equal(opts.redirect, "error");
      assert.equal(opts.credentials, "same-origin");
    }
    assert.equal(p.saved[0].url, correct);
  }
});

test("a conflicting or unavailable player cannot start a download", async () => {
  for (const player of [
    { payload: ["8", []] },
    { payload: [0, [{ mvData: chosen, player: { params: [{ oid: 123, vid: 200002, url720: other }] } }]] },
    { payload: [0, [{ player: { params: [{ url720: other }] } }]] },
  ]) {
    const p = grid({ detail: "", player: JSON.stringify(player) });
    await p.click();
    assert.equal(p.saved.length, 0);
  }
});

test("the open grid can supply the exact record when the detail page has no MP4", async () => {
  const p = grid({
    detail: html({ ownerId: "-100001", videoId: "200002" }),
    scripts: [html(recommended), html({ ...chosen, files: { mp4_720: correct } }, recommended)],
  });
  await p.click();
  assert.equal(p.saved.length, 1);
  assert.equal(p.saved[0].url, correct);
  assert.equal(p.calls.length, 1);
});

test("non-VK links and synthetic clicks never start a request", async () => {
  for (const href of ["https://example.invalid/clip" + target, origin + "/other/clip" + target]) {
    const p = grid({ href });
    await p.click();
    assert.equal(p.calls.length, 0);
  }
  const p = grid();
  await p.click(false);
  assert.equal(p.calls.length, 0);
});

test("unknown sources disclose only the host, never the path or signature", async () => {
  const p = grid({ detail: html({ ...chosen, files: { mp4_720: "https://example.invalid/private.mp4?sig=secret" } }) });
  await p.click();
  assert.equal(p.saved.length, 0);
  assert.match(p.notices.at(-1), /被拦截.*example\.invalid/);
  assert.doesNotMatch(p.notices.at(-1), /private|secret|sig=/);
});

test("verified VK edge hosts preserve signed URLs", async () => {
  for (const host of ["vk6-9.vkuser.net", "vkvd113.mycdn.me", "vkvd673.okcdn.ru", "cs1.vkuservideo.net"]) {
    const url = "https://" + host + "/?clip=chosen&sig=d%2Bv%3D";
    const p = grid({ detail: html({ ...chosen, files: { mp4_720: url } }) });
    await p.click();
    assert.deepEqual(p.saved.map(x => x.url), [url]);
    assert.equal(p.calls.length, 1);
  }
});

test("the highest allowed quality for the same clip wins exactly once", async () => {
  const files = { mp4_1080: "https://unknown.invalid/1080", mp4_240: other, mp4_720: correct };
  const p = grid({ detail: html(recommended, { ...chosen, files }), scripts: [html(chosen)] });
  await p.click();
  assert.deepEqual(p.saved.map(x => x.url), [correct]);
  assert.equal(p.calls.length, 1);
});

test("after a rejected source the grid and player can provide the same ID only", async () => {
  const detail = html({ ...chosen, files: { mp4_720: "https://unknown.invalid/v" } });
  const player = JSON.stringify({ payload: ["0", [{ player: { params: [chosen] } }]] });
  for (const scripts of [[html(recommended)], [html(chosen)]]) {
    const p = grid({ detail, scripts, player });
    await p.click();
    assert.deepEqual(p.saved.map(x => x.url), [correct]);
    assert.equal(p.calls.length, scripts[0] === html(chosen) ? 1 : 2);
  }
});

test("lookalikes, credentials and nonstandard ports cannot enter through fallback URLs", async () => {
  const files = {
    mp4_2160: "https://other.invalid/file",
    mp4_1080: "https://vkvd113.mycdn.me.invalid/file",
    mp4_720: "https://user:pass@vk6-9.vkuser.net/file",
    mp4_480: "https://vk6-9.vkuser.net:444/file",
    mp4_360: "https://notvkuser.net/file",
    mp4_240: "https://other.mycdn.me/file",
  };
  const p = grid({ detail: html({ ...chosen, files }), scripts: [html(recommended)] });
  await p.click();
  assert.equal(p.saved.length, 0);
  assert.doesNotMatch(p.notices.at(-1), /pass|\/file/);
});

test("the three supported origins request their own detail page even for a cross-site card", async () => {
  for (const site of [origin, "https://vk.com", "https://vkvideo.ru"]) {
    const p = grid({ page: site + "/clips", href: card + "?from=feed" });
    await p.click();
    assert.equal(p.calls[0].url, site + "/clip" + target);
    assert.equal(p.saved[0].url, correct);
  }
});

test("regular VK videos still work with player IDs and escaped JSON strings", async () => {
  const record = { oid: -100001, vid: 200002, url720: correct };
  const detail = html(recommended, record).replaceAll("/", "\\/").replaceAll("&", "\\u0026");
  const p = grid({ href: origin + "/video" + target, detail });
  await p.click();
  assert.equal(p.saved[0].url, correct);
  assert.equal(p.saved[0].filename, "vk_video" + target + ".mp4");
});
