// Real layout in an isolated headless Chrome. Only local HTML and mock media APIs.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const browser = [
  process.env.CHROME_BIN,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].find(bin => bin && fs.existsSync(bin));

async function checkGrid(runExtension) {
  const checks = [];
  function check(condition, name) {
    if (!condition) throw new Error(name);
    checks.push(name);
  }
  const location = new URL("https://www.instagram.com/test.user/reels/");
  const requests = [], downloads = [];
  const chrome = { runtime: {
    onMessage: { addListener() {} },
    sendMessage(msg, done) { downloads.push(msg.items); done({ started: msg.items.length }); }
  } };
  let photoOnly = false;
  const fetch = async (url, opts) => {
    requests.push(url);
    const pk = new URL(url).pathname.split("/")[4];
    const media = { pk, image_versions2: { candidates: [{ url: "https://s.cdninstagram.com/poster.jpg" }] } };
    if (!photoOnly) media.video_versions = [{ url: "https://s.cdninstagram.com/" + pk + ".mp4" }];
    return { ok: true, json: async () => ({ items: [media] }) };
  };
  // Dispatch ordinary untrusted clicks first. Invoke the captured listener with
  // a simulated trusted event separately, without changing production code.
  const handlers = new WeakMap();
  const original = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, fn, ...args) {
    if (type === "click") handlers.set(this, fn);
    return original.call(this, type, fn, ...args);
  };
  let scan;
  runExtension(location, chrome, fetch, fn => { scan = fn; });
  const tile = name => document.getElementById(name);
  const button = name => tile(name).querySelector(".igms-grid-btn");
  const click = async name => {
    handlers.get(button(name))({ isTrusted: true, preventDefault() {}, stopPropagation() {} });
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  scan();
  check(!tile("tabs").querySelector(".igms-download-btn"), "profile tabs stay clean");
  check(document.querySelectorAll(".igms-bar-btn").length === 1 &&
    tile("post-actions").querySelector(".igms-bar-btn"), "one real post action");
  for (const name of ["image", "css", "preview", "empty", "noLink", "wrapped", "layers", "cache"]) {
    const cell = tile(name);
    check(cell.querySelectorAll(".igms-grid-btn").length === 1, name + " one button");
    const box = cell.getBoundingClientRect();
    const b = button(name).getBoundingClientRect();
    check(Math.abs(b.left + b.width / 2 - box.left - box.width / 2) <= 1 &&
      Math.abs(b.top + b.height / 2 - box.top - box.height / 2) <= 1, name + " centered");
  }
  button("css").click();
  check(!requests.length, "ignore synthetic clicks");
  await click("css");
  check(requests[0].endsWith("/media/2/info/") && downloads[0][0].url.endsWith("/2.mp4"), "specific Reel");
  tile("css").href = "/test.user/reels/G/";
  await click("css");
  check(downloads.at(-1)[0].url.endsWith("/6.mp4"), "recycled link uses new Reel");
  await click("noLink");
  check(downloads.at(-1)[0].url.endsWith("/12345.mp4"), "linkless cover");
  Object.defineProperty(tile("cache").querySelector("img"), "currentSrc", {
    value: "https://s.cdninstagram.com/cover.jpg?ig_cache_key=" + btoa("67890") + ".1"
  });
  await click("cache");
  check(downloads.at(-1)[0].url.endsWith("/67890.mp4"), "thumbnail cache key");
  await click("layers");
  check(downloads.at(-1)[0].url.endsWith("/7.mp4"), "prefer overlay link over background");
  photoOnly = true;
  const count = downloads.length;
  await click("image");
  check(downloads.length === count, "never substitute a poster for a Reel");
  button("image").remove();
  scan();
  check(!!button("image"), "restore replaced button");
  location.pathname = "/test.user/";
  tile("grid").innerHTML = '<a id="regular" href="/test.user/p/B/"><img></a>';
  scan();
  await click("regular");
  check(downloads.at(-1)[0].url.endsWith("poster.jpg"), "regular photos still work");
  location.pathname = "/test.user/reels/";
  tile("grid").innerHTML = '<a href="/reels/C/"></a><a href="/reel/D/"></a>';
  scan();
  scan();
  check(document.querySelectorAll(".igms-grid-btn").length === 2, "switch back without duplicates");
  return checks;
}

test("Instagram profile tabs, grid geometry and media selection", { skip: !browser }, () => {
  const source = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8");
  const file = path.join(os.tmpdir(), "igms-grid-" + process.pid + ".html");
  const html = `<!doctype html><meta charset="utf-8"><style>
    #grid { display:grid; grid-template-columns:repeat(3,180px); }
    #grid > *, #grid img, #grid video, .cover { display:block; width:180px; height:282px; }
    #tabs,#post-actions { display:flex; width:600px; height:48px; }
    svg { width:20px; height:20px; }
    </style>
    <main>
      <div id="tabs">
        <a href="/test.user/reels/"><svg aria-label="Reels"></svg></a>
        <a href="/test.user/saved/"><svg aria-label="收藏"></svg></a>
        <a href="/test.user/tagged/"><svg aria-label="Tagged"></svg></a>
      </div>
      <div id="grid">
        <a id="image" href="/test.user/reel/B/"><img></a>
        <a id="css" href="/reels/C/?x=1"><div class="cover" style="background-image:linear-gradient(red, pink)"></div></a>
        <a id="preview" href="/test.user/reels/D/"><video></video></a>
        <a id="empty" href="/reel/E/"></a>
        <div id="noLink" role="button" data-media-id="12345_67"><img></div>
        <div id="wrapped"><a style="display:contents" href="/reel/F/"><img></a></div>
        <div id="layers" style="position:relative">
          <div class="cover" style="background-image:linear-gradient(red, pink)"></div>
          <a style="position:absolute;inset:0" href="/reels/H/"></a>
        </div>
        <div id="cache" role="button"><img></div>
      </div>
      <article><div id="post-actions">
        <button><svg aria-label="Like"></svg></button><button><svg aria-label="Comment"></svg></button>
        <button><svg aria-label="Save"></svg></button>
      </div></article>
    </main>
    <script>
      const finish = msg => { document.title = msg; };
      (${checkGrid})(function(location, chrome, fetch, setInterval) {
        ${source}
      }).then(checks => finish("PASS " + checks.length), error => finish("FAIL " + error.message));
    </script>`;
  fs.writeFileSync(file, html, { flag: "wx" });
  try {
    const out = execFileSync(browser, [
      "--headless", "--no-first-run", "--disable-background-networking", "--disable-extensions",
      "--disable-sync", "--virtual-time-budget=1200", "--dump-dom", pathToFileURL(file).href,
    ], { windowsHide: true, encoding: "utf8", timeout: 25000, stdio: ["ignore", "pipe", "pipe"] });
    const result = out.match(/<title>(.*?)<\/title>/)?.[1];
    assert.match(result || "No browser test result", /^PASS /);
    console.log("Instagram layout checks:", result);
  } finally {
    fs.unlinkSync(file);
  }
});
