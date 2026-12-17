# Media Grab下载 (IG / FB / YT / VK)

## ⬇️ Download / 下载

**[⬇️ Click here to download (ZIP) / 点这里下载插件包](https://github.com/NewEra-NewHumans/media-grab/archive/refs/heads/main.zip)**

No GitHub account needed. / 不用注册 GitHub，点开直接下载。

One-click download for Instagram posts, **Reels (short videos)**,
**carousels (all images/videos in the set)** and Stories, **Facebook
Reels**, **YouTube videos/Shorts**, plus **VK clips and videos** — in the highest available
quality, originals untouched.

给 Instagram 帖子、**短视频（Reels）**、**轮播图（整套全部下载）**、
快拍、**Facebook Reels**、**YouTube 视频/Shorts**，以及 **VK 短视频**加一键下载按钮，最高画质。

## Features

- Download buttons on Instagram posts, Reels grid thumbnails, Stories, Facebook Reels and VK clips
- Facebook Reels download in HD when available (SD fallback), saved as `fb_reel_<id>.mp4`
- YouTube: saves the progressive MP4 (audio+video in one file, usually 360p/720p) as `yt_<id>_<height>p.mp4` when the player data carries a plain URL; cipher-only segmented streams cannot be saved by the extension and are reported instead of downloading a silent track
- Save an entire carousel in one click, up to 20 files per batch
- VK checks the owner and video ID before choosing an allowed media URL. If it cannot verify the clip, the download stops.
- Highest available resolution via Instagram's own web API
- Keyboard shortcut: Ctrl+Shift+D (Cmd+Shift+D on Mac)
- Files named `ig_<username>_<post>_<n>.jpg/mp4`, `vk_clip<owner>_<id>.mp4` or `vk_video<owner>_<id>.mp4`
- No data collection, no accounts, runs locally in your browser

## Install (developer mode, free)

1. [Download the ZIP](https://github.com/NewEra-NewHumans/media-grab/archive/refs/heads/main.zip) and unzip it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder
   (the one containing `manifest.json`).
5. Open Instagram, Facebook, YouTube or VK and refresh the page — download buttons appear.

To update: unzip the new version over the old folder, then click the
reload (↻) button on `chrome://extensions` and refresh the page.

## 中文安装说明

1. [点这里下载 ZIP](https://github.com/NewEra-NewHumans/media-grab/archive/refs/heads/main.zip)，解压。
2. Chrome 地址栏输入 `chrome://extensions` 回车。
3. 打开右上角「开发者模式」开关。
4. 点「加载已解压的扩展程序」，选择解压出来的文件夹
   （里面有 `manifest.json` 的那个）。
5. 打开 Instagram、Facebook、YouTube 或 VK 刷新页面，就有下载按钮了。

Facebook Reels：在 Reels 网格封面中央、播放中的视频右上角，或打开单条 Reel 后点右下角圆钮，都可以下载，优先 HD、没有 HD 时用 SD，文件名为 `fb_reel_编号.mp4`。

YouTube：Shorts 网格封面中央、播放中的视频右上角，或打开视频后点右下角圆钮/快捷键下载。插件只能保存带声音的完整 MP4（通常 360p/720p）；只有加密分段流的视频会提示下不了，不会下成没声音的视频轨。

更新：把新版解压覆盖旧文件夹，再到 `chrome://extensions` 点 ↻ 刷新，
然后刷新网页。

Instagram 个人主页的帖子和 Reels 栏都可以点击封面中央的下载按钮。轮播图支持整组下载，每批最多 20 个文件。快拍按钮在右上角。

VK 可以点击卡片上的下载按钮，也可以打开短视频后点右下角的彩色圆钮。插件会核对发布者和视频编号，无法确认时会停止下载。

快捷键 Ctrl+Shift+D 下载当前帖子。

## Note

For personal use. Respect creators' rights and the platforms' terms when
reposting downloaded content.

## License

MIT
