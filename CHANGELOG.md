# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Internal
- Create the draft release before electron-builder uploads to it. Its parallel uploads gave v1.14.0 a second draft.

## [1.14.0] - 2027-01-01

### Security
- **In-app browser**: stop adding cross-origin (`Access-Control-*`) headers to every response. They let any page in the Browser tab read the replies of other sites the user is signed in to. Headers that forbid framing are now only removed for the players of known video hosts.
- Update Electron from 41, which stopped getting security fixes in August 2026, to 45.

### Added
- **New version notice**: the check for yt-dlp and FFmpeg updates also looks for a newer version of the app. The sidebar shows the running version and, when there is a newer one, a button to the download page. Nothing is installed without you.
- **Playlist question**: a link that names both a video and its playlist asks which one to download, with "Only this video" picked. It used to download the whole playlist without asking.
- **SRT subtitles**: choose SRT (the default, for Premiere Pro and DaVinci Resolve) or VTT in the Subtitles tab. Every file used to be saved as VTT.
- **Cancel** buttons for Video Divider, Video to GIF and Music Finder.
- YouTube videos opened in the Browser tab appear in the detected-media list and can be downloaded from there.
- Compress, its preview and the Divider continue on the processor when the graphics card cannot encode a video, such as H.264 above 4096 pixels or very small sizes.
- A **Try Again** button, with the reason next to it, when setting up yt-dlp and FFmpeg fails. A note when MP4 stops at 1080p (with a button that switches to MKV for 4K), and a note when the Divider or GIF player cannot show a format.

### Changed
- **FFmpeg 9.1**: Windows gets FFmpeg from the gyan.dev builds, which follow every release. The source until now, ffbinaries, stopped at 6.1 in 2023, so FFmpeg never got a real update. The download is 119 MB instead of 55 MB. AV1 on a PC whose graphics card cannot encode it takes two to three times as long and makes smaller files, because these builds have no SVT-AV1.
- PCs with an NVIDIA driver older than 610 get FFmpeg 8.1.1, the last version that can encode on them. NVIDIA has no newer driver for GTX 900 and GTX 10 cards. Compress says so when a driver is too old for GPU encoding.
- Error messages say what happened and what to do next instead of "failed with code 1", and the link goes back into its box after a failure or a cancel.
- yt-dlp always has a JavaScript runtime for YouTube: the app runs itself as Node.js for it, so an installed Node.js is no longer needed to get every format.
- The hint about switching yt-dlp builds appears after a download has failed, not before the first one.
- Enter starts the download in every link box. Recents shows file names and links to the source site.
- The window opens at 1060x800 instead of 950x700, and low windows get a smaller greeting, so **Start Download** is visible without scrolling.
- New installs show Fahrenheit only in countries that use it.
- Name the controls that screen readers could not announce (time fields, Divider modes, address bar, preview close button).

### Fixed
- **Downloads**
  - Vertical videos get the quality that was picked. A Short at "1080p" used to be saved at 480x854.
  - A playlist with private or deleted videos finishes and says how many are missing, instead of ending in an error.
  - Very long titles, deep folders and a `%` in a folder name no longer make a download fail.
  - A save folder on a drive that is not connected gives an error instead of a download that never ends.
  - Audio downloads work on sites that only offer picture and sound in one file.
  - Downloading every subtitle language saves the uploaded ones and leaves out machine translations. YouTube used to stop it after a few files with "Too Many Requests".
- **In-app browser**: YouTube and other sites load and play again (the added headers blocked requests that the sites allowed). Words typed in the address bar are searched, a page that cannot be loaded says so, and video stops when you leave the tab.
- **Previews** of Twitch VODs and detected media play again instead of failing with `ERR_BLOCKED_BY_CLIENT`.
- **Video to GIF**: the GIF is as long as the selection. Ten seconds used to become 85.
- **Updates**
  - "Everything is up to date" is only said when everything was really checked, together with the installed versions.
  - Installing one tool no longer deletes another tool's unfinished download, and a channel picked during an update is the one that stays.
  - FFmpeg builds named after a date no longer count as newer than a release.
- **Setup**: the welcome and setup dialogs scroll in low windows. On a small laptop screen the last button was out of reach, so a new user could not get past them.
- **Music Finder**: stopping a scan also stops its running lookups, and a new scan can start right away. The privacy note names what the chosen service really gets.
- **Compress**: the queue shows a file with the same size as File details and Windows Explorer. It used to say 85.0 MB for an 81.1 MB file.
- **Video Divider and Video to GIF** turn away files that are not videos and say so when a picked file was moved away. Recents says when a file was moved or deleted.
- Website: correct what the safety answer says about the weather card, and complete the list of outside services on the privacy page.

### Removed
- Remove the unused `fluent-ffmpeg` package, and leave everything out of the installer that the app does not need at run time.

### Internal
- Add `test/reliability-sweep.test.js`, which runs the download, subtitle, scan, GIF and browser handlers against stand-ins for yt-dlp and FFmpeg.

## [1.13.0] - 2026-12-24

### Performance
- **Compress & FFmpeg**: disk-cache verified encoder capabilities in `compress-capabilities.json` with vendor-gated hardware probing (4.3x faster cold probe, 2,700x+ faster warm restart), use fast `-ss` + `-copyts` before burned subtitles, sample 4 frames in `detectCrop` (3.6x faster), pre-probe the next queued job, and lazy-initialize the Compress tab on first open.
- **Setup, Divider & Music Finder**: extract archives on Windows with `tar.exe` instead of PowerShell `Expand-Archive` (19.7x faster), run Divider splits/crops in parallel (up to 4 workers) with GPU H.264 reuse, remove `fluent-ffmpeg` from `scan.js` in favor of direct FFmpeg slicing with a parallel worker pool, and run `yt-dlp` downloads with `--concurrent-fragments 8`.
- **In-app browser & Renderer**: remove `Network.enable` CDP response buffering, cache the active guest page URL, cap concurrent background sniffer probes, update the sniffer list incrementally, defer Settings tool version checks until tab open, coalesce timeline drags with `requestAnimationFrame`, make Google Fonts non-blocking, and remove empty `src=""` attributes.

### Security
- **In-app browser**: enable `sandbox: true` and `webSecurity: true` on the guest `WebContentsView`, remove the unused `browser-proxy://` protocol, block private/loopback/link-local SSRF targets in `media-preview://`, resolve `fs.realpathSync` case-insensitively on Windows for local preview paths, and drop `srcdoc`/unsandbox iframe hydration.

### Fixed
- **Twitch VODs & Clipper**: play `.m3u8` Twitch VOD previews via `hls.js`, block non-progressive/DRM streams in Clipper, fix `clockToSeconds` validation, and lock concurrent Clipper preview builds.
- **Divider, GIF & Compress**: even-round spatial crop dimensions (`trunc(iw/4)*2`) so odd-half resolutions like 854x480 no longer fail, reject GIF clips over 60s with a clear message and expose `cancel-gif`/`cancel-scan`, fix `pcm_s16le` MP4 remux audio compatibility, fix `loudnorm` 48 kHz resampling and multichannel layout parsing, and guard `ipapi.co` JSON parsing in the weather widget.
- **Settings & Core**: flush settings asynchronously with dirty tracking, avoid caching failed playlist probes, and fix `folders.js` mappings for `divider` and `compress`.

### Internal
- Add `test/bugfixes-and-perf.test.js` covering main-process, browser-view, media, and renderer regressions.

## [1.12.1] - 2026-12-24

### Fixed
- **Active download card**
  - Transition the active download card into a persistent **Completed** state (with Open Folder, Open File, Copy Path, native file drag-out, and Dismiss) or **Error** state instead of hiding it immediately when a download ends.
  - Keep the active download card visible across all tabs (and resize the in-app Browser view around it), and show an immediate indeterminate indicator while probing playlists or extracting subtitles and unknown-duration streams.
  - Fix completion card routing for video and browser-stream downloads so switching tabs mid-download no longer places results on the wrong tab or hides them.
  - Fix progress parsing and race conditions: process all `\r`/`\n` lines so post-processor phases (`[Merger]`, `[ExtractAudio]`, `[VideoConvertor]`) are not skipped, cancel pending animation frames on stop/complete/error, clear stale speed/ETA values, strip `.fNNN` stream suffixes from titles, and isolate Divider tab progress/errors by task owner.
  - Prevent flex clipping and broken text truncation on short windows or taller terminals, fix thumbnail fallback/thrashing, and replace the static spinner icon.
- **Downloads**: prevent a zombie `yt-dlp` spawn when cancelling during async setup (e.g. Instagram channel sync/cookie export), report an error instead of a blank success when no subtitles exist for the selected language, and pass `alreadyExisted` for Twitch VODs.

### Internal
- Move the GitHub Actions workflow to the v7 actions, which run on Node.js 24.
- Extract pure download progress/routing helpers into `renderer/download-helpers.js` and add `test/active-download-card.test.js`.

## [1.12.0] - 2026-12-21

### Added
- Add a **Clear List** button to Recents. It empties the list only; the files stay.
- The download-complete card says **Already Downloaded** when yt-dlp found the file on disk and saved nothing new.

### Changed
- **Resolution caps now limit the short side**, so "1080p" means 1920x1080 or 1080x1920. Vertical videos keep their detail: the Instagram Reels preset used to shrink a 1080x1920 clip to 608x1080.
- **Convert only** keeps every audio and subtitle track the container can hold. Tracks that do not fit are re-encoded or listed as left out; before, all but the first audio track and all subtitles were dropped silently.
- A tight size target lowers the audio bitrate (down to 48 kbps) before giving up, so more long videos fit under Discord's 10 MB.
- The in-app browser refuses camera, microphone, location and notification requests, which it used to grant to every site, and reports the Chrome version it is really built on.
- Links in the app open in your browser, a second copy of the app focuses the first, and the window has a minimum size.
- The Clipper keeps only its 10 newest remuxed previews on disk.

### Fixed
- **Downloads**
  - Non-English titles no longer break Open Folder, Play and Copy Path on Windows (yt-dlp's output is now read as UTF-8).
  - A second post from the same Instagram account no longer returns the first one. File names now end in the post id.
  - Clips, Divider imports and Music Finder scans take one video when the link also names a playlist.
  - The chosen quality also applies to sites that only offer combined formats.
  - A yt-dlp call that times out is stopped completely instead of leaving a process behind.
- **Video Clipper**: downloads the video that is loaded, even if the link box was edited since; shows real progress; refuses an empty range; works with direct video links that report no length.
- **Video Divider**: a second cut of the same video no longer overwrites the first; precise cuts far into a long video start right away; the "imported" message stays visible.
- **Compress**
  - The estimate, summary and bitrate follow crop and rotation, and a trimmed Convert only estimate covers the kept part.
  - Previews use the bitrate of the finished file in size mode, and no longer fail for VP8, ProRes and TrueHD sources in Convert only.
  - Fix jobs that failed on mono Opus above 256 kbps, on MP4 subtitles copied to MKV, and on a crop larger than the picture.
  - A cover image stored before the video is no longer compressed instead of it.
  - Reopening Compare quickly no longer shows the previous pair.
- **Settings**: a picked cookies.txt is saved, a damaged settings file is kept as `settings.json.damaged` instead of being overwritten, and saving no longer starts yt-dlp twice each time.
- **Setup and updates**: FFmpeg can be updated while it is encoding (the update used to be skipped but reported as done), a download that drops halfway reports an error instead of waiting forever, Windows user names with an apostrophe and a start from PowerShell 7 work, and no update check runs when automatic updates are off.
- GIFs are no longer wider than the source, a time field with invalid text counts as 0, and a damaged Recents list no longer stops the app from starting.
- Website: correct the "H.264 up to 4K" claim (YouTube has H.264 up to 1080p) and complete the privacy page.

### Internal
- Move yt-dlp output parsing into `src/main/ytdlp-output.js` and add `test/quality-sweep.test.js`. The Compress tests now compare estimates with real FFmpeg output.

## [1.11.0] - 2026-11-18

### Added
- Add a **Compress** tab for shrinking videos, HandBrake-style. Drop or browse files (or batch them), then pick one of 12 presets (Discord 10 MB / Nitro, WhatsApp, Email, Telegram, X, Reels, YouTube, Half size, HEVC archive, AV1 smallest, Convert to MP4) or tune it yourself:
  - **Size or quality**: hit a target size (MB or % of the original, always staying under it) or pick a quality level, or just change the container without re-encoding.
  - **Codecs and hardware**: H.264, HEVC, AV1 and VP9, using the GPU (NVENC / Quick Sync / AMF) automatically when it is available, with two-pass encoding for software encoders.
  - **Picture and audio**: resolution and frame-rate caps, trim (with I / O keys), crop with auto-detect, rotate and flip, playback speed, audio bitrate / channels / loudness normalisation / track choice, and burned-in or kept subtitles.
  - **Live estimate and preview**: the projected output size updates as you change settings, and **Preview 10 s** encodes a sample and opens it in a wipe / side-by-side compare against the original.
  - **Queue**: several jobs run in order with progress, cancel, retry and compare; outputs are saved next to the original as `<name> (compressed).<ext>` and never overwrite an existing file.
  - **Custom presets and automation**: save your own presets, auto-compress every finished download, or watch a folder and compress whatever lands in it.
- Add a **Compress** button with quick presets to the download-complete card, next to Open Folder, Play and Copy Path.

### Changed
- Redesign the website (`website/`) in the birol.tech house style shared by the other project sites: thin Newsreader headlines with one faded phrase, Geist sans, black / charcoal / paper sections, pill controls and a floating pill header. The homepage is now seven short sections: a hero with a real app recording split into three clickable chapters, a one-line "why", a features bento of real screenshots plus an eight-tool list, three reasons (it keeps working, nothing shady, full quality), three steps, a nine-question FAQ and a final download call. Copy is rewritten around what first-time visitors ask about (auto-updates, safety, quality, Premiere compatibility, playlists and members-only videos, other sites, price). `pricing.html`, `privacy.html` and `404.html` use the same design. The privacy page now lists every outside service the app can contact. JSON-LD, `llms.txt`, `pricing.md`, `sitemap.xml`, `site.webmanifest` and the social card are refreshed, and DESIGN.md Part B describes the new site.
- Trim 26 off-topic splash lines from the dashboard greeting subtitles (now 192 subtitles; titles unchanged at 111).
- Bring `README.md`, `project_reference.md` and `DESIGN.md` up to date with the modular `src/main/*` + `renderer/*` architecture, every tab (Instagram, Clipper, Twitch VODs, Divider, GIF, Music Finder, in-app browser / media sniffer), cookie modes, automatic component updates, channel hot-swapping, tests and CI.
- Correct documented specifics: WAV output is 16-bit PCM at the source sample rate (not 24-bit / 48 kHz), MP3 uses LAME V0 (`--audio-quality 0`), binary-replacement retries use linear (not exponential) backoff, subtitle downloads use the scoped `--sub-langs` list, and repository links point to `birol-dev/YT-DLP-GUI-`.
- Refresh stale code comments in `src/main/deps.js`, `src/main/folders.js` and `src/main/browser-view.js`, and reword test titles / assertion messages that named `main.js` / `renderer.js` while actually checking the whole main-process / renderer source.

### Fixed
- **In-app browser isolation**: the Browser tab now runs in its own persistent session (`persist:in-app-browser`). "Clear browser data" no longer wipes the app's own saved state (recents, Twitch preferences, weather cache), and the browser's request hooks no longer replace the Clipper's preview headers or leak the visited page's Referer onto the app's own requests. Existing in-app-browser cookies are moved to the new session once, and the "app-browser" cookie mode reads from it.
- Escape page titles, URLs, codec names, error text and recognition results before they reach `innerHTML` (media sniffer list, Recents, download / Divider errors, Music Finder results, weather widget), via a shared `renderer/html.js` helper.
- Media sniffer: already-seen media is reported again after navigating away and back or pressing Clear; previews are fetched through the in-app browser session, support seeking (Range), and are no longer listed as detected media; `hls.js` is pinned to an exact version with an integrity hash.
- Sniffed stream downloads no longer write a DASH manifest plus chunk files for `.mpd` URLs, and audio-only streams are copied into a matching container or transcoded to MP3 instead of stream-copied into `.mp3`.
- **Cancel** now stops only downloads and Divider jobs. It no longer kills a running Music Finder scan, GIF export or metadata probe, no longer kills other applications' `yt-dlp.exe`, and no longer raises error states in idle tabs. Cancelled tasks report a clean "cancelled" status instead of "failed with code null".
- The throttled progress sender no longer drops non-progress lines or sends the last line twice.
- A second click during the playlist probe can no longer start a second download.
- The download-complete thumbnail no longer stacks click / drag handlers for every earlier file.
- Child processes (yt-dlp, FFmpeg) are stopped when the app quits.
- Music Finder no longer demands an AcoustID key and `fpcalc` when ACRCloud is selected; AcoustID query values are URL-encoded; the empty-results text names the active service.
- Divider precise cuts and spatial crops of `.webm` (and other non-H.264 containers) are written as `.mp4` with AAC audio instead of failing.
- Failed or timed-out video probes are no longer cached for the rest of the session.
- `fpcalc` on `PATH` is detected (`-version`), and FFmpeg nightly / `n7.1`-style builds are no longer "updated" down to the bundled release.
- Divider and GIF output names keep non-ASCII letters instead of turning them into underscores.
- Settings: a typed weather city is geocoded instead of being saved with the previous city's coordinates, picking a suggestion saves immediately, changes made while a save is in flight are no longer dropped, and the weather widget and greeting refresh as soon as city, unit or name change.
- Onboarding no longer falls back to San Francisco when the IP location lookup fails; the weather widget shows an error instead of loading forever on a malformed response.
- Correct the MP3 (LAME V0) and WAV (16-bit) descriptions in the app, and the weather wording on the privacy page.

### Removed
- Remove the old website's pain-card illustrations (`website/assets/pain/*.svg`) and hero poster (`website/assets/ythero-poster.jpg`), along with its theme picker, comparison table, persona bands and YouTube facade.

## [1.10.0] - 2026-10-13

### Added
- Greatly expand the rotating dashboard greeting: 111 titles and 218 subtitles (up from 12 each), including Minecraft-splash-style one-liners and day-of-week lines. The same title or subtitle is never shown twice in a row. Text pools live in `renderer/greetings.js`.
- Add a **Twitch VODs** tab for downloading Twitch past broadcasts, highlights and clips. Accepts `twitch.tv/videos/<id>`, channel-scoped VOD links, clip links, bare VOD IDs, and `?t=1h2m3s` links (which pre-set the in point).
- Add a resolution selector populated from the VOD's real renditions (e.g. `1080p60 (Source)`, `720p60`, `480p`, `160p`) with bitrates, plus MP4 / MKV container choice and a separate **Download Audio Only** action.
- Add in/out point trimming for Twitch VODs: draggable timeline handles, typed time fields, **Set Current** from the preview player, **Select Full VOD**, and clickable chapter chips with chapter ticks on the timeline.
- Add an in-app Twitch preview player (native HLS playback and seeking), a live selection summary with estimated file size, a frame-accurate cut toggle, a metadata / chapter embedding toggle, and a parallel-connections setting for full VOD downloads.
- Add `src/main/twitch.js` (IPC: `fetch-twitch-info`, `download-twitch-vod`) and pure `src/main/twitch-helpers.js`; trimmed downloads translate FFmpeg progress into percentage / size / ETA for the shared progress banner.
- Add `test/twitch-vod.test.js` covering URL classification, quality parsing, download arguments, progress translation and app wiring.

### Changed
- Active download banner and download complete cards accept a thumbnail URL, so non-YouTube downloads can show artwork. Twitch downloads save to `Downloads/twitch-vods/` and get their own completion card and Recents icon.

## [1.9.5] - 2026-09-22

### Fixed
- Fixed GitHub Actions / `npm test` failing on Windows when npm@latest blocks Electron install scripts: moved `extractStreamUrls` into pure `src/main/clipper-streams.js` so unit tests no longer load Electron, and allowed `electron` / `electron-winstaller` install scripts in `package.json`.
- Re-release of the v1.9.4 clipper preview and download-complete card fixes (the `v1.9.4` tag publish never completed because CI failed before packaging).

## [1.9.4] - 2026-09-21

### Fixed
- Fixed Video Clipper "Preview Unavailable - This video codec is not supported by Chromium" error by updating `fetch-video-info` to parse DASH video and audio streams independently, selecting lightweight H.264/AVC1 MP4 streams and companion M4A audio with native Chromium playback.
- Added hidden `<audio id="clipper-audio-player">` with bidirectional playback and seek synchronization to support preview audio on modern YouTube formats.
- Configured Electron session web request headers to bypass YouTube googlevideo CORS and Referer restrictions for smooth in-browser playback.
- Fixed Video Clipper download complete card getting cut off at the bottom and horizontally crowded by moving `#clipper-download-complete-card` out of the inner card workspace into the tab root.
- Added bottom padding to `#clipper-tab` and scroll-margin to `.download-complete-card` to ensure action buttons are fully visible when scrolled into view.
- Added automated unit test suite `test/clipper-preview.test.js` covering stream extraction, layout unconstrained hierarchy, and audio synchronization.

## [1.9.3] - 2026-09-18

### Fixed
- Native file-drag icon paths now resolve from the project root (`website/assets`, `build/icon.png`) instead of the broken `src/main/website/...` location after the main-process split.
- Open Folder fallback for Subtitles / Clipper / GIF completion cards now opens `yt-subs`, `yt-videos`, or `gif-exports` instead of always defaulting to `yt-videos`.
- Download, clip, divider-import, scan, stream, and GIF handlers no longer throw when the window is closed mid-task; spawn `error` (e.g. missing yt-dlp) surfaces as a download/scan error instead of an uncaught exception.
- GIF conversion validates input path and positive duration before spawning FFmpeg.
- `media-preview` local `file:` URLs are restricted to userData, downloads, and temp directories (blocks arbitrary filesystem reads).
- Dependency downloads fall back to a default User-Agent if the browser module has not attached one yet.

## [1.9.2] - 2026-09-17

### Fixed
- Clipper preview now works for modern YouTube streams that Chromium cannot play directly (no progressive MP4).
- Hybrid preview path: prefer Chromium-safe H.264/AAC when available; otherwise remux a local H.264+AAC preview via yt-dlp + FFmpeg.
- Inject Node JS runtime and FFmpeg location into yt-dlp so H.264 DASH formats stay extractable.
- Serve remuxed local previews through `media-preview` without the guest session/Referer (large `file://` playback was breaking).
- Cap remux preview at 480p with `faststart` so long videos load more reliably.
- Mute Clipper player by default so missing audio devices do not kill video decode.
- Clarified Preview Unavailable copy when a playable remux cannot be prepared.

## [1.9.1] - 2026-09-17

### Fixed
- Prevented FFmpeg updater from downgrading modern system PATH builds (e.g. v7.1+) to older static packages (v6.1), with automatic detection and semver version comparison.
- Added automatic recovery to restore system FFmpeg if an older local binary exists.
- Fixed stale status summary text in Settings: `#dependency-update-result-box` now immediately synchronizes when individual components update.
- Fixed update toast sticking on "Installing FFmpeg... Extracting..." by emitting completion IPC events, adding auto-dismissal on completion, and introducing safety fallback timeouts.
- Compacted long build suffixes in UI status badges (e.g., `v7.1` instead of `v7.1-essentials_build-www.gyan.dev`) while preserving full strings in tooltips.
- Separated toast auto-dismiss timeouts and fade-out animation timers to eliminate race conditions on retry or rapid clicks.
- Resolved illegal section nesting in `index.html` to guarantee clean DOM hierarchy across Settings.

## [1.9.0] - 2026-09-17

### Added
- Automatic background updates for yt-dlp and FFmpeg on application startup and on demand.
- Real-time glassmorphism update notification toast with status indicators, download progress, and auto-dismissal.
- Dedicated Component Updates & Management section in Settings with an Automatic Background Updates toggle.
- Status badges and version information for both yt-dlp and FFmpeg, including detection source (local vs system PATH).
- One-click "Check Updates Now" and manual "Update FFmpeg" controls in Settings.
- Comprehensive automated test suite for dependency update flows and concurrency guards.

### Fixed
- FFmpeg updates now download prebuilt releases from ffbinaries, extract into local binary directories, and maintain executable permissions.
- Concurrency guards prevent duplicate or conflicting background update tasks during startup and manual checks.

## [1.8.9] - 2026-09-03

### Added
- Split `renderer.js` and `main.js` into focused modules so features live in files instead of 5000-line blobs.
- Cancel in-progress downloads from the active download card.
- Empty-URL validation with a shake animation and terminal warning on download inputs.

### Fixed
- Copy Path paints green **Copied!** immediately, before the clipboard IPC, so a slow roundtrip cannot hide the feedback.

## [1.8.8] - 2026-08-21

### Fixed
- Replaced hardcoded multi-color gradient accents on download completion cards with theme-adaptive styling (`hsl(var(--primary))`), ensuring top border lines, status icons, and badges seamlessly match the selected settings theme (or clean monochrome on default Zinc).
- Removed inline multi-color gradients on Instagram download completion icons and recent thumbnails for consistent visual harmony.

## [1.8.7] - 2026-08-21

### Added
- Rich **Active In-Progress Download Card**: Users now see comprehensive live media metadata while downloading, including the dynamic video thumbnail preview, format & resolution badge (`VIDEO • 1080P MP4`, `AUDIO • MP3`, `INSTAGRAM • REEL`, `SUBTITLES • EN`, `CLIP`), live parsed video title/destination filename, transfer metrics (downloaded/total size, download speed, ETA), and active operation phase.
- Automated unit test coverage in `test/download-complete-ui.test.js` validating the active download banner DOM elements, thumbnail rendering, and progress metrics state.

## [1.8.6] - 2026-08-21

### Added
- Dedicated **Download Complete component** with prominent **"Open Folder"** action buttons across all media download pages (**Video**, **Audio**, **Instagram**, **Subtitles**, **Video Clipper**, **Video Divider**, and **Video to GIF**).
- Direct file playback via **"Play / Open"** action and instant file path clipboard copy with animated feedback.
- Native drag-to-import support directly from the completion card thumbnail preview into Premiere Pro, After Effects, DaVinci Resolve, or File Explorer.
- Automated test coverage in `test/download-complete-ui.test.js` auditing all completion components, open-folder buttons, active download banners, and renderer state managers.

### Fixed
- Fix startup auto-update checker (`checkUpdates`): eliminate unawaited Promise passed into child process spawn arguments that caused `[object Promise]` command line crashes on update checks.
- Add automatic direct GitHub Release fallback download to the auto-checker when built-in `--update-to` fails due to Windows file locks, rate limits, or permission restrictions.
- Prevent browser cookie injection into updater commands on startup, eliminating cookie database lock errors when browsers are open.

## [1.8.5] - 2026-08-21

### Fixed
- Forcefully terminate all blocking tasks (active downloads, scans, video dividers, gif conversions, stream captures, and background child processes) when clicking **Switch Channel Now** or **Force Update yt-dlp**, immediately freeing file locks on the executable and safely hot-swapping builds.
- Enhance binary replacement recovery on Windows by terminating lingering locked processes during retry loops.

### Added
- Process tracking and process-tree termination registry (`activeProcesses`, `killProcessTree`, `stopAllBlockingTasks`) in `main.js`.
- Automated test coverage in `test/channel-switching.test.js` verifying forceful task cancellation, IPC contracts, and clean UI state reset.

## [1.8.4] - 2026-08-21

### Fixed
- Fix syntax error in `renderer.js` caused by an unclosed duplicate function block that broke all UI interactions and event handlers on startup.
- Add `dev` script alias to `package.json` (`npm run dev` / `npm start`).

### Added
- Comprehensive automated regression test suite (`npm test`) using Node's native test runner (`node:test`):
  - **Syntax & Compilation Validation**: Asserts 0 compilation errors across `main.js`, `preload.js`, and `renderer.js`.
  - **Delimiter Balance Audit**: Strict delimiter tokenizer checking balanced braces, brackets, and parentheses across all scripts.
  - **IPC Contract Audit**: Guarantees all `window.electronAPI` methods used in `renderer.js` are exposed in `preload.js`, and all IPC channels in `preload.js` are handled in `main.js`.
  - **DOM & Element Integrity Audit**: Ensures all 270+ element IDs queried in `renderer.js` exist in `index.html` and all navigation tabs have matching panes.
  - **Package & Config Audit**: Verifies script definitions and version parity between `package.json` and `CHANGELOG.md`.
- Automated test execution in GitHub Actions CI workflow to block broken builds prior to release.

## [1.8.3] - 2026-08-20

### Added
- Add **Force Update yt-dlp** button on the Settings panel with live progress, status badges, and direct binary download.
- Add seamless **Settings Auto-Save** with instant saving for dropdowns, checkboxes, sliders, and accent themes, plus debounced auto-save for text inputs.
- Add animated auto-save indicator status feedback in the Settings card.
- Add `force-update-yt-dlp` IPC handler and expose `forceUpdateYtDlp` in preload.

### Fixed
- Make yt-dlp build hot-swapping between `Stable`, `Nightly`, and `Master` foolproof, eliminating Windows file lock (`EBUSY`/`EPERM`) crashes during binary replacement using atomic swapping with exponential backoff retries.
- Fix version and release channel inspection to accurately detect build types across all GitHub release tags.
- Fix settings saving blocking on channel downloads by decoupling config saves from binary replacement operations.

## [1.8.2] - 2026-08-13

### Added
- Double-click a Recents thumbnail to open the downloaded file in the default application.

### Fixed
- Fix Recents thumbnail drag-out to Explorer and Premiere Pro by supplying a non-empty 32×32 PNG icon to `webContents.startDrag`, matching Electron's native file drag-and-drop docs. The previous code used `nativeImage.createFromPath` on the video/audio file and fell back to `createEmpty()`, which makes `startDrag` no-op.
- Fix Recents thumbnail click/double-click doing nothing after a drag attempt. Electron does not fire `dragend` after the required `preventDefault()` on `dragstart`, so the old `didDrag` flag stayed true and swallowed later clicks.

## [1.7.0] - 2026-07-01

### Added
- Add hot-swappable yt-dlp release channels in Settings: **Stable**, **Nightly**, and **Master**.
- Add `Switch Channel Now` control and live installed-version display for yt-dlp.
- Add IPC handlers `get-yt-dlp-info` and `switch-yt-dlp-channel` for channel management without restarting the app.
- Add tab-level troubleshooting hints on download tabs pointing users to yt-dlp channel settings when downloads fail.

### Changed
- Default yt-dlp channel is **Master** for fresh installs; existing installs keep **Stable** until changed in Settings.
- First-run dependency installer and startup sync now respect the selected yt-dlp channel.
- Instagram downloads ensure a local yt-dlp binary is installed on the configured channel before starting.

### Fixed
- Fix Instagram downloads failing with `empty media response` when the app was using the stable yt-dlp release.

## [1.6.2] - 2026-06-22

_Previous release._

## [1.5.0] - 2026-06-13

### Added
- Add a new "File Specifications" metadata card in the Left Pane of the Video Divider tab displaying resolution, aspect ratio, frame rate, file size, video codec, audio codec, and system path.
- Add a custom asynchronous video analysis loader spinner (`#divider-loading`) on file drops or browse file selection to prevent visual UI freezing.
- Add standard browser-fallback environment mocking to support stand-alone testing in browser pages.

### Changed
- Refactor the Video Divider configuration wizard to place Mode Selection as Step 1 (unskippable) and contextual parameter input selectors as Step 2.
- Move the "Change Divide Mode" navigation control to the top of Step 2.
- Relocate the video metadata details card persistently to the top of the right-hand configuration column.

## [1.4.0] - 2026-06-13

### Added
- Add a new "Video Divider" tab in the Electron sidebar navigation.
- Add local video file importing via drag-and-drop or browse file picker.
- Add remote YouTube video import downloading first via yt-dlp.
- Add interactive dual-slider timeline range controls with millisecond accuracy (`HH:MM:SS.mmm`).
- Add four local FFmpeg splitting modes: Fast Split (keyframe copy), Precise Split (x264 re-encode), Equal Chunks segmentation, and Spatial Canvas cropping (Left/Right/Top/Bottom halves).
- Add dynamic inline SVG icons and premium Shadcn-style minimalist vector mode diagrams.
- Add webUtils integration in preload script to support secure file path resolution in Electron v32+.

## [1.3.3] - 2026-06-05

### Fixed
- Fix weather widget city estimation to fetch and display local weather dynamically using `ipapi.co` IP geolocation when the weather location input is left blank in Settings.
- Fix settings save handler to geocode manually typed weather location names via the Open-Meteo Geocoding API if they are saved without selecting an autocomplete dropdown item.
- Fix weather widget SVG gradient rendering bug on hidden tabs (Audio and Instagram) by assigning unique gradient IDs to each widget instance.

## [1.2.2] - 2026-05-27

### Fixed
- Improve final file path detection after successful downloads by falling back to the newest completed file in the target download folder when `yt-dlp` output parsing does not provide a usable final path.

## [1.2.0] - 2026-05-25

### Added
- Add an automatic, self-contained dependency installer that verifies, downloads, and configures required `yt-dlp` and `ffmpeg` binaries automatically on first launch.
- Add a premium glassmorphism dependency installer modal overlay with visual status tracking, download progress bars, and real-time step descriptions.
- Add cross-platform download support for Windows (x64/x86), macOS, and Linux configurations using official GitHub and ffbinaries static builds.

### Changed
- Refactor the main process start sequence to run startup checks on window load before triggering background update checkers.
- Update Electron IPC bridge to stream dependency setup status, download progress percentages, extraction steps, and error details between processes.
- Refactor all YouTube media download channels to target resolved local executables and specify the `--ffmpeg-location` parameter pointing to the local bin directory when appropriate.

### Fixed
- Fix Mermaid diagram syntax in `README.md` by quoting subgraph labels containing parentheses, preventing parse errors when rendering on GitHub.

## [1.1.1] - 2026-05-19

### Fixed
- Fix command-line arguments construction bug for audio downloads, preventing `yt-dlp` exits with error code 2 when extracting to MP3 by sequentially building arguments instead of using fragile `splice` offsets.
- Fix sequential parameter building for subtitle downloads, replacing fragile `splice` logic to prevent potential argument-parsing errors in the future.
- Fix UI copywriting mismatch in "Download Video" and "Download Audio" cards, making card descriptions update dynamically to match the user's preferred format settings immediately upon load or save.

### Changed
- Align package metadata and documentation for public release, correcting repository clone placeholders in the README, aligning the package.json license descriptor to MIT, and generating a dedicated root LICENSE file.

## [1.1.0] - 2026-05-19

### Added
- Add a comprehensive and premium "Settings" tab to allow users to customize their experience (`index.html`, `styles.css`).
- Add visual, native folder selection using Electron's `dialog.showOpenDialog` to let users choose a custom base download folder, with "Reset" and "Browse" actions.
- Add dynamic theme selection with an interactive color picker supporting 6 premium accent palettes (Sleek Silver, YouTube Red, Cyan Spark, Emerald Green, Royal Velvet Purple, and Amber Gold) featuring instant live preview.
- Add real-time success chime synthesized dynamically via Web Audio API oscillators and gains when a download successfully completes.
- Add an "Auto-Open File Location" checkbox to automatically reveal files in Windows Explorer upon successful download completion.
- Add customizable download defaults pre-selected for new videos (Quality/Resolution) and subtitles (Language).
- Add customizable Preferred Video Format (MP4, MKV, WebM) and Audio Format (MP3, M4A, WAV, FLAC) selectors in Settings, including full formatting guidance (e.g. MP4 for Premiere/After Effects, WAV for lossless sound editing).
- Add a premium, Shadcn-style custom progress bar with smooth CSS width transitions that parses the yt-dlp console output in real-time to display active percentage levels during media downloads.
- Add an active download blocking locking system that warns the user with a focused dialog and a warning log if they attempt to launch new downloads before current processes conclude.
- Add responsive drag-to-resize panel support for the Status Terminal via a top resize drag-bar that allows manual height customization with precise limit bounds.
- Add quick-access folder navigation buttons ("Open Videos Folder", "Open Audios Folder") to the Recents activity tab header, instantly revealing target save locations.
- Add a premium, modern `README.md` with visual architecture diagrams and detailed system prerequisites.
- Add local project-level auto-updater skill under `.skills/changelog-updater/SKILL.md` to guide automated tools in automatically recording future workspace changes.

### Changed
- Refactor all download channels (Video, Audio, and Subtitles) to retrieve and apply the user's custom save location dynamically, falling back to the default OS Downloads directory.
- Expose secure settings retrieval, directory browse dialog, and settings saving APIs using Electron's two-way IPC `invoke` and `handle` mechanisms (`preload.js`, `main.js`, `renderer.js`).
- Refactor video and audio download routines to dynamically request and map container formats (WebM/MKV/MP4) and audio codecs (MP3/M4A/WAV/FLAC) in yt-dlp arguments, preserving strict H.264 MP4 and high VBR MP3 as editing-compatible defaults.
- Refactor the main dashboard layout to make the status terminal panel more compact (default height of 160px with top-resize handle styling).
- Hide the status terminal and progress bar elements from view entirely when transitioning to the settings tab to preserve a clean and premium setup aesthetic.
- Refactor final file path matches in download streams to support direct WebM, uncompressed WAV, lossless FLAC, and standard M4A files while strictly excluding intermediate stream fragments (.fXXX) and .ytdl files, keeping all history thumbnail click folder reveal and highlight actions fully functional.
- Add filesystem fallback checks to standard file opening methods, automatically opening containing directory folders in Windows Explorer if the downloaded media files themselves are deleted or renamed.

## [1.0.0] - 2026-04-11

### Added
- Add Electron wrapper with modern Shadcn-inspired responsive user interface (`index.html`, `styles.css`, `renderer.js`).
- Add robust `yt-dlp` integration supporting high-quality video (Adobe After Effects compatible H.264 MP4), audio-only (MP3 320kbps), and subtitle extraction (`main.js`).
- Add asynchronous background update checkers for `yt-dlp` and `ffmpeg` availability on launch.
- Add file path tracking to capture final downloaded file paths from `yt-dlp` stdout.
- Add beautiful Recents list with YouTube thumbnails fetched synchronously from video IDs (`renderer.js`).
- Add secure folder opening on Windows Explorer when clicking history cards, calling Electron's `shell.showItemInFolder()` via IPC.
- Add standard NPM packaging scripts and `electron-builder` configuration for distributables.
