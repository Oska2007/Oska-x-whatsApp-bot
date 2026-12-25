# Oska x WhatsApp Bot — CineSubz v7.5.2 Unicode Filename Compatibility

A WhatsApp automation bot built with Baileys. This release hardens the Bot 1 temporary-storage lifecycle so an interrupted download/upload does not remain on disk after a PM2 restart.

## v7.5.2 WhatsApp filename compatibility

- Keeps the original Sinhala/Unicode file title inside the bot for queue status and logs.
- Sends an ASCII-safe filename in WhatsApp document metadata when the source title contains Sinhala or other non-ASCII characters. Latin letters, digits, episode numbers and the verified extension are retained where possible; a safe `CineSubz-Video` fallback is used when the title contains no ASCII characters.
- Does not rename or alter the downloaded media bytes, video codec, container or detected MIME type. The change is limited to the outgoing WhatsApp `fileName` metadata field.
- Adds regression tests for Sinhala-only, mixed Sinhala/English and regular English filenames.

## v7.5.1 Downloads-folder cleanup and v7.5 restart hardening

- On every startup, removes the complete `temp/instance-<this-pm2-id>/` tree before accepting WhatsApp jobs. This removes completed downloads, partial/in-progress downloads left by the previous process, Baileys encrypted upload files, and Chrome profiles/cache files. The `session/` directory is outside this tree and is preserved.
- On `.restart`, `pm2 restart`, `pm2 stop`, `SIGINT`, `SIGTERM`, or PM2 shutdown message, stops new queue work, aborts the active download and season prefetch, closes the WhatsApp socket when needed to interrupt a Bailey's upload, stops Chrome, waits for bounded cleanup, then empties this PM2 instance's temp root.
- During startup cleanup, detects detached Chrome/Chromium processes whose exact `--user-data-dir` points inside this bot instance's `chrome-tmp/` and terminates only those process groups before removing the profile folder. It does not kill other browsers.
- Continues to isolate `downloads/`, `baileys-tmp/` and `chrome-tmp/` by PM2 instance id. Stale instance folders belonging to dead bot processes are removed; folders owned by live processes are preserved.
- Keeps streaming downloads on disk and reserves enough space for the original file plus Baileys' encrypted upload copy. It does not load the whole video into RAM.
- Caps Chrome's disk cache and media cache to reduce temporary peaks while resolving CineSubz links.
- Explicitly denies Chrome-initiated media downloads through the Chrome DevTools Protocol. The resolver only needs to observe the signed URL; it must not save another copy into the Linux default `~/Downloads` folder.
- On startup and graceful restart, removes legacy files left by older resolver builds in `~/Downloads`, but only top-level files whose names contain `CineSubz` and have a video extension or `.crdownload`/`.part`/`.download` partial extension, plus Chrome's `Unconfirmed <number>.crdownload` partial-download files. Other Downloads items and subfolders are preserved, and any matching file still open by a process is skipped so an active download is not interrupted.
- Adds Bot 1-only log rotation. It watches only `~/.pm2/logs/wa-bot-out.log` and `wa-bot-error.log`, rotates at 10 MB and keeps five compressed archives. It does not install the PM2-global `pm2-logrotate` module and does not rotate `wa-bot-2` or `tipiz-admin` logs.
- Does not delete or rewrite `session/`, `.env`, source files, `node_modules/`, or any other PM2 application's temporary files.

### Install Bot 1-only PM2 log rotation

Run as the normal Ubuntu user that owns `wa-bot` (not with `sudo`):

```bash
cd ~/Oska-x-whatsApp-bot
bash scripts/setup-wa-bot-logrotate.sh
```

The script creates a user cron check every five minutes and targets only the two `wa-bot` log files.

### PM2 restart timeout

PM2's default graceful-stop timeout is 1600 ms. Set a longer timeout so the bot can abort active streams and remove its temporary tree before PM2 force-kills the process:

```bash
pm2 restart wa-bot --kill-timeout 30000 --update-env
pm2 save
```

Even if the process is force-killed, the next startup performs a full cleanup of the previous `wa-bot` instance temp tree and attempts to stop orphan Chrome processes before reconnecting. The WhatsApp session remains untouched.
## v7.4 speed and Baileys update

- Pins the current Baileys stable release, `@whiskeysockets/baileys@7.3.0`, and uses the official default socket import. Baileys 7.3.0 includes media/reliability fixes and no public API removals; preserve a backup of `session/` before updating because this project is upgrading from 7.0.0.
- Wraps the persisted Signal key store with `makeCacheableSignalKeyStore` to reduce repeated key-file disk reads during message encryption/decryption. It keeps the existing multi-file session on disk; the cache is in-memory and trades a small amount of RAM for less disk I/O.
- During a TV season, downloads at most one next episode while the current episode is uploading. WhatsApp uploads remain strictly one-at-a-time, and the next episode is not sent until the current upload finishes.
- Gives every episode its own private download workspace. A completed upload only deletes its own files, so it cannot remove a prefetched episode.
- Separates `chrome-tmp/` from `baileys-tmp/`; the current upload's cleanup can no longer delete a Chrome profile used by the concurrent next-episode resolver.
- Use `SEASON_PREFETCH=0` to disable next-episode prefetching. Default: enabled for consecutive tasks in the same season batch.


## v7.4.2 test temp isolation fix

- Fixes the `queue snapshot always exposes the active resolver and waiting jobs` regression test. The test previously stored its reusable HTTP source file in `os.tmpdir()`, but the bot deliberately redirects `TMPDIR` to `baileys-tmp/`; normal upload cleanup could therefore delete the fixture while the test server was still serving it.
- The test runner now creates a separate `TEST_FIXTURE_TMPDIR` outside every bot instance's `baileys-tmp/` directory. Test fixture files are kept separate from production upload scratch files and the runner removes the isolated test root at the end.
- Applies the fixture path to downloader, storage and temp-cleanup tests so future cleanup tests cannot accidentally use the production Baileys scratch folder. No WhatsApp runtime, Baileys version, session or download behavior is changed.

## v7.3 storage cleanup update

- Keeps every bot PM2 instance's downloads, Baileys encrypted-upload files and Chrome temporary profiles inside its own `temp/instance-*` folder.
- Deletes the downloaded source and clears Baileys/OS temp files after each completed/failed/cancelled job; startup also removes abandoned instance folders only when the recorded process is no longer running (legacy PID-named folders are checked against their Node PID; unidentifiable ownerless PM2 folders are preserved safely).
- Earlier versions documented a PM2-global log-rotation module. v7.5 supersedes that setup with a Bot 1-only logrotate script so other PM2 applications are not changed.
- Keeps V8 reference release/GC after every job when Node runs with `--expose-gc`.

### Check Bot 1 temporary storage and logs

```bash
du -sh ~/Oska-x-whatsApp-bot/temp/instance-* 2>/dev/null
du -sh ~/.pm2/logs/wa-bot-out.log ~/.pm2/logs/wa-bot-error.log 2>/dev/null
```

For Bot 1-only log rotation, use `scripts/setup-wa-bot-logrotate.sh` as described above. Do not install the PM2-global `pm2-logrotate` module when you want to leave `wa-bot-2` and `tipiz-admin` logs unchanged.

## v7.2 cleanup update

- Removes the downloaded media file and isolated Baileys/OS temporary upload files after every WhatsApp media send attempt, including failed retries.
- Closes the CineSubz Chrome process and removes its temporary profile after the downloaded file is ready, before the WhatsApp upload begins.
- Clears both per-instance temp folders again in the job finalizer for success, failure and cancellation; startup/restart cleanup remains isolated to the current PM2 instance.
- Releases completed task references and requests V8 garbage collection when Node is started with `--expose-gc`.

## v7.1 hotfix

- Fixes the CineSubz season-quality selection crash `ReferenceError: index is not defined`. The season queue callback now declares and uses its episode index when assigning `batchPosition`.
- Adds a dependency-free regression test for this exact queue-index bug.

## Main features

- Downloads files as a stream to disk instead of loading the whole file into RAM.
- Checks free disk space before and during downloads. It also accounts for Baileys' temporary encrypted upload copy.
- Processes one WhatsApp upload at a time; season batches may prefetch exactly one next episode while the current upload runs.
- Keeps each PM2 instance's downloads, Baileys upload temp files and Chrome profiles in separate folders, and prunes abandoned folders from stopped processes safely at startup.
- After every successful, failed or cancelled media job, removes the downloaded file and clears the instance's Baileys/OS temp folder after each WhatsApp send attempt (including retries); CineSubz Chrome is closed and its temporary profile is removed before cleanup.
- Drops completed job references and requests V8 garbage collection (when Node is started with `--expose-gc`) so unused upload/download buffers can be reclaimed.
- CineSubz movie, individual episode and TV-series season quality menus.
- TV-season episodes remain uploaded in ascending order (`S01E01`, `S01E02`, ...); while one uploads, only the immediate next episode can be downloaded in parallel.
- Each season file is named with its season/episode number and is sent without a caption, quoted message, or per-file status text.
- The bot owner can send one season to up to 20 WhatsApp phone numbers/JIDs/groups in one selection. Each episode is downloaded once and uploaded/encrypted once for the first reachable destination; the returned direct media payload is relayed to the remaining destinations without adding WhatsApp forwarding metadata. This is a raw media relay, not the normal Forward action, so it should not display a `Forwarded` label.
- If raw media relay is unavailable or fails for one destination, that destination falls back to a normal direct media upload. Other destinations and later episodes continue.
- Destination chats receive episode files without captions, quotes, progress messages, or per-episode error notices. At the end, non-requesting group destinations receive only the compact marker `*Season 01✅*` (or `*Season 01⚠️*` for a partial result). Personal JID destinations receive media only. The original requesting chat receives the complete summary and technical details, even when it is also a destination.
- CineSubz downloads are checked against the actual file signature before upload. HTTP headers alone are not trusted; HTML/challenge/error pages are rejected even when the host labels them as `application/octet-stream` or `video/mp4`. The saved extension is taken from the detected media type, not a misleading `.html` Content-Disposition filename.
- Each episode's short-lived CineSubz final URL is resolved just before that episode downloads. Resolution and download use bounded retries, and alternate same-quality links are retained as fallbacks. Missing or failed episodes do not cancel the rest of the season.
- `.restart` cancels the current job, clears the remaining queue and this bot instance's temporary files, then lets PM2 restart the process. The WhatsApp session is kept.
- Queue status uses a separate active-task reference instead of relying only on the queue array. `.q` therefore continues to show the current job even during resolver work, retries, uploads and cleanup; `.du` identifies the precise phase and episode.
- Baileys media sends have a bounded media-upload inactivity timeout (`WHATSAPP_MEDIA_UPLOAD_TIMEOUT_MS`, default 10 minutes). Temporary WhatsApp transport failures are retried, and a timed-out upload is reported as failed rather than leaving the single queue worker blocked indefinitely.

## 1. VPS requirements

This guide is for a fresh Ubuntu 22.04/24.04 x86-64 or ARM64 VPS.

Recommended minimum for normal use:

- 2 vCPU
- 2 GB RAM (more RAM is helpful when Chrome resolves CineSubz links)
- At least 10 GB free disk space for setup and temporary downloads
- A WhatsApp account to link to the bot
- A domain is not required; the bot runs as a background process

Large media files need disk space, not matching free RAM. While sending a file, the original download and Baileys' encrypted upload temporary copy can coexist. Keep roughly two times the largest file size plus the configured safety reserve free. The default reserve is 256 MB. For a 1.2 GB file, plan for about 2.7 GB free on the relevant filesystem.

### Automatic file and memory cleanup

Each episode has its own workspace under `temp/instance-<id>/downloads/`. Baileys/Node upload files use `baileys-tmp/`, while Chrome profiles use `chrome-tmp/`. A season can have the current source file uploading while only the next episode is being downloaded. Finishing an upload deletes only that task workspace; it never clears another episode workspace. Baileys temp files are cleared after each send attempt, Chrome is closed and its profile removed after URL resolution, and completed task references are released before V8 garbage collection is requested. The WhatsApp `session/` folder is never part of this cleanup.

V8 garbage collection can reclaim unreachable JavaScript objects and Buffers, but Linux may keep freed memory in the Node process allocator for reuse; therefore the process RSS shown by `.sys` is not guaranteed to fall by the exact file size after each upload. The bot does not read the entire video into a single Buffer.

## 2. Connect to Ubuntu and install system packages

Connect to your VPS over SSH as the normal Ubuntu user (for example `ubuntu`). Do not run the bot itself with `sudo`.

```bash
sudo apt update
sudo apt install -y ca-certificates curl git unzip wget xz-utils
```

## 3. Install Node.js and npm

Use a supported Node.js LTS release. Baileys requires Node.js 20 or later. Node.js 24 LTS is a suitable choice for this project.

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs

node --version
npm --version
```

Make sure `node --version` reports `v24.x` or another supported LTS version at least `v20`.

## 4. Install Google Chrome for CineSubz

CineSubz link resolution opens a headless Chrome/Chromium browser. Installing the Node packages alone does not install the browser.

The following chooses the official Google Chrome Debian package for the VPS architecture:

```bash
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in
  amd64|arm64) ;;
  *) echo "Unsupported Chrome architecture: $ARCH"; exit 1 ;;
esac

wget -O /tmp/google-chrome-stable.deb \
  "https://dl.google.com/linux/direct/google-chrome-stable_current_${ARCH}.deb"
sudo apt install -y /tmp/google-chrome-stable.deb
rm -f /tmp/google-chrome-stable.deb

google-chrome-stable --version
```

The resolver detects `/usr/bin/google-chrome-stable` automatically. On a VPS where Chrome requires no-sandbox mode, start PM2 with `CHROME_NO_SANDBOX=1` as shown below. Do not run Chrome or the bot as root.

## 5. Clone this repository

```bash
cd ~
git clone https://github.com/Oska2007/Oska-x-whatsApp-bot.git
cd ~/Oska-x-whatsApp-bot
```

If the folder already exists, do not clone over it. Enter the existing project folder and use `git pull --ff-only` after dealing with any local Git changes.

## 6. Install project dependencies

Run this from the directory containing `package.json`. This update intentionally ships without the old lock file because it pinned Baileys 7.0.0; npm will generate a fresh lock file for 7.3.0:

```bash
cd ~/Oska-x-whatsApp-bot
npm install --omit=dev
```

Check the important CineSubz dependency and browser:

```bash
npm ls cheerio --depth=0
google-chrome-stable --version
```

`cheerio` is required to read CineSubz movie, show and episode pages. Chrome is required to resolve the final download URL. If either is missing, the CineSubz feature will fail before downloading.

After the first install, keep the newly generated `package-lock.json` together with `package.json` and commit both to your repository. Back up `session/` before upgrading Baileys; do not delete or overwrite it during the update.

## 7. First-time WhatsApp pairing

The first run asks whether to link by pairing code or QR code, then asks for the owner/allowed user numbers.

Start it once in the foreground so you can answer the prompts:

```bash
cd ~/Oska-x-whatsApp-bot
CHROME_NO_SANDBOX=1 npm start
```

At the prompt:

1. Choose `1` for a pairing code or `2` for a QR code.
2. For pairing code, enter the WhatsApp phone number with country code, digits only (example: `94771234567`).
3. Enter allowed user phone numbers separated by commas/spaces. Press Enter to make it owner-only.
4. On the phone, open WhatsApp → **Linked devices** and complete pairing.
5. Wait until the terminal confirms that WhatsApp is connected.

The bot saves its login credentials and startup settings in `session/`. Once it is connected, press `Ctrl+C` to stop the foreground process. This does not delete the saved session.

**Keep `session/` private and backed up. Never upload it to GitHub or share it.** The `.gitignore` excludes it, along with `node_modules/`, `temp/` and environment files.

## 8. Run in the background with PM2

Install PM2 globally, then start the bot as the normal Ubuntu user:

```bash
sudo npm install -g pm2
cd ~/Oska-x-whatsApp-bot
CHROME_NO_SANDBOX=1 pm2 start index.js --name wa-bot --time --node-args="--expose-gc"
pm2 status
pm2 logs wa-bot --lines 50
```

After confirming that the bot is online, save PM2's process list and enable startup after VPS reboot:

```bash
pm2 save
pm2 startup
```

`pm2 startup` prints one `sudo ... pm2 startup ...` command. Copy and run the exact command printed by your VPS, then run:

```bash
pm2 save
```

Useful PM2 commands:

```bash
pm2 status
pm2 logs wa-bot --lines 100
pm2 restart wa-bot --kill-timeout 30000 --update-env
pm2 stop wa-bot
pm2 start wa-bot
```

Do not start two PM2 processes against the same `session/` folder. Each process has its own in-memory queue, so duplicate sessions can cause messages to be handled by one process while you query the queue of the other. That can make `.q` look empty or make jobs appear to be stuck. Run one process per session. If you need a second independent bot, use a separate project copy and a separate session directory.

## 9. CineSubz: movie and TV-season flow

Start a CineSubz flow with the explicit command:

```text
.cine https://cinesubz.net/movies/movie-name/
.cine https://cinesubz.net/tvshows/show-name/
```

Bare supported CineSubz links are also accepted for backward compatibility. A TV season page or individual episode page is supported too.

For a TV show:

1. The bot reads the available seasons and asks you to choose one.
2. It reads episode pages with low concurrency and retries. If one episode page is temporarily unavailable, the other episodes remain available and the quality menu shows which episodes do not have that quality.
3. Select the quality. The selected episode tasks enter the single FIFO queue in numeric order (`S01E01`, `S01E02`, `S01E03`...).
4. The bot resolves each short-lived final download URL only when that episode reaches the front of the queue. This reduces the chance that a signed link expires while earlier episodes are downloading or uploading.
5. Each episode downloads and is delivered before the next episode starts. The file name begins with `SxxExx - `. Season documents are sent without a caption, quote, reaction, or per-file status message.
6. For multiple destinations, the bot sends the media once to the first reachable destination, then relays the same encrypted media payload to the others without setting WhatsApp's forwarded markers. That avoids a second file upload on the normal path and should not show the `Forwarded` label. If relaying fails, the affected destination gets a direct-upload fallback.
7. At the end, each destination group other than the requesting chat receives only `*Season 01✅*` for a complete season, or `*Season 01⚠️*` if some episode was missed. Personal JID destinations receive files only. The requesting chat always receives the full consolidated report, detailed episode failures and delivery counts.

### Send season files to another JID (owner only)

At the season menu, you may optionally prefix the season number with a destination number/JID. At the quality menu, the destination can be supplied immediately before the quality number (this is the preferred syntax):

Up to 20 unique destination JIDs can be supplied. Separate them with commas or spaces:

```text
94771234567,250298413097117@lid 2
94771234567@s.whatsapp.net 250298413097117@lid 2
```

Here `2` is the selected quality number. Phone numbers are converted to PN JIDs. Duplicate JIDs are removed. Only the owner can set alternate destinations.

Each destination JID/group receives the media document without a caption, quote, progress update or per-episode error notice. The first successful destination receives the uploaded media; the remaining destinations receive the same raw media message payload through `relayMessage`, with `isForwarded` and `forwardingScore` removed. This is not the normal WhatsApp forward operation, so no `Forwarded` label is intentionally added. If raw relay is not supported or fails, that destination falls back to a direct media upload. At the end, destination group chats (except the original requesting chat) receive only the short marker `*Season 01✅*` for a complete season or `*Season 01⚠️*` for a partial season. Personal JID destinations receive files only. The original requesting chat receives the detailed overall summary and technical failure details. Temporary WhatsApp transport failures are retried up to three times; a permanent failure for one destination does not block the remaining destinations or later episodes. The bot cannot create a real WhatsApp folder, so the `SxxExx - ` filenames keep the files in order in the destination chat.

### CineSubz recovery behavior

- Episode-page scraping retries temporary failures and continues with other episodes if one page still fails.
- Final-link resolution retries up to the configured/default attempt count and starts a clean headless browser after a failed attempt.
- If a final link has expired, the server returns an HTML/challenge page, or the download endpoint returns a temporary HTTP/network error, the bot rejects the invalid payload and the next attempt resolves a fresh link. When CineSubz lists multiple buttons for the same quality, the remaining same-quality URLs are tried as alternate servers.
- An episode that still cannot be resolved/downloaded is skipped; the rest of the season continues. The final summary distinguishes page/quality gaps, link-resolution failures and download/upload failures.
- No bot can guarantee 100% availability when CineSubz or its file host blocks requests, changes its page structure, removes a file, or returns an invalid link. The bot logs the exact episode and reason and continues rather than falsely reporting a complete season. A CineSubz download is sent only after the downloaded bytes have a recognised video signature. A video MIME header by itself is never enough.

## 10. WhatsApp commands

All commands use the `.` prefix by default.

Optional stability settings (add to the PM2 environment or `.env` if needed):

```dotenv
WHATSAPP_MEDIA_UPLOAD_TIMEOUT_MS=600000
WHATSAPP_MEDIA_SEND_ATTEMPTS=3
MULTI_JID_SEND_DELAY_MS=350
```

The 10-minute media timeout is a socket no-activity timeout applied by Baileys to each media upload request, not a total transfer-duration limit. A large file can take longer than 10 minutes as long as the upload connection continues making progress. `.du` shows the current stage, how long it has been in that stage, the destination and send-attempt number; `.q` shows the active job separately from waiting jobs.

| Command | Description |
|---|---|
| `.menu` | Show command list |
| `.cine <CineSubz URL>` | Open the CineSubz movie, episode or TV-season selector |
| `.dl <direct-url>` | Add a direct file URL to the queue |
| `.qf <queue-number>` | Move a queued item toward the front |
| `.qf <direct-url>` | Add a direct URL as the next priority item |
| `.du` | Show the active stage: CineSubz link resolving, downloading with speed/ETA, media verification, WhatsApp encryption/upload, relay or final summary |
| `.q` | Show the active job separately from all waiting jobs, including the current episode and processing stage |
| `.dq` | Cancel the active download and clear the queue |
| `.jid` | Show the current chat JID |
| `.fw <JID/phone>` | Forward a replied message without the forwarded tag |
| `.sys` | Show OS, RAM, swap and disk information |
| `.restart` | Owner-only clean restart; cancels this instance's jobs and keeps WhatsApp login |

## 11. Update the bot from GitHub

Run from the project folder. The bot should not be actively downloading/uploading files while updating.

```bash
cd ~/Oska-x-whatsApp-bot
pm2 stop wa-bot
git status
```

If `git status` shows local code changes, back them up or commit/stash them before pulling. Do not use `git reset --hard` unless you intentionally want to discard local changes.

```bash
git pull --ff-only
npm install --omit=dev
npm test
pm2 restart wa-bot --kill-timeout 30000 --update-env
pm2 logs wa-bot --lines 60
```

If `package-lock.json` is already tracked in your own repository, commit your local lock-file update before pulling or back it up separately. Then run `npm install --omit=dev` so npm can reconcile the lock file with the pinned Baileys release.

## 12. Disk space, temp files and PM2 logs

Media temp files are removed automatically after each job. The startup cleanup also removes abandoned bot instance temp folders only when the owner PID is no longer alive; a live second bot instance is never cleaned. Do not manually remove the active `temp/instance-*` folder while a download/upload is in progress.

PM2 stores logs in `~/.pm2/logs` by default. Configure rotation for Bot 1 only with:

```bash
cd ~/Oska-x-whatsApp-bot
bash scripts/setup-wa-bot-logrotate.sh
du -sh ~/.pm2/logs ~/Oska-x-whatsApp-bot/temp 2>/dev/null
```

The Bot 1-only script rotates only `wa-bot-out.log` and `wa-bot-error.log` at 10 MB, retaining five compressed archives. It does not rotate `wa-bot-2` or `tipiz-admin`.

### Disk space and large files

The bot streams the source file to disk, so it does not need enough free RAM to hold the whole file. Swap does not increase disk capacity.

The original download file and Baileys' encrypted upload copy may coexist until the WhatsApp upload completes. Check free space with:

```bash
df -h /
df -h ~/Oska-x-whatsApp-bot/temp
free -h
```

The default safety reserve is 256 MB. Keep enough free disk space for both file copies plus that reserve. Do not lower the reserve just to force a file through; increase VPS storage or remove unrelated files safely.

## 13. Troubleshooting

### `Cannot find package 'cheerio'`

Run from the project directory:

```bash
cd ~/Oska-x-whatsApp-bot
npm install --omit=dev
npm ls cheerio --depth=0
pm2 restart wa-bot --kill-timeout 30000 --update-env
```

### `Chrome/Chromium was not found`

```bash
google-chrome-stable --version
which google-chrome-stable
```

If Chrome is installed in a different path, set `CHROME_PATH` in the PM2 environment to the full executable path. If it needs no-sandbox mode, start it with `CHROME_NO_SANDBOX=1`.

### `.q` looks empty or the wrong job appears

The queue is held in memory by each Node process. Run only one PM2 process against a given `session/` directory. Check both process working directories:

```bash
pm2 show wa-bot
pm2 show wa-bot-2
```

If both processes use the same project folder/session, stop the duplicate (for example `pm2 stop wa-bot-2`). Do not stop it if it is a separate bot with a different project and session. Then use `.q` and `.du` in the chat handled by the remaining process.

### CineSubz final download URL timeout

The resolver retries and creates a fresh Chrome profile after a failed attempt. If all attempts fail, the episode is skipped and listed in the final season summary. The site/file host can still block requests or change its page; this cannot be guaranteed away by bot code. Check the current log first:

```bash
pm2 logs wa-bot --lines 100
```

A working Chrome install does not guarantee the source website will always return a valid link.

### Bot is offline after a reboot

```bash
pm2 status
pm2 resurrect
pm2 save
```

If it still does not start, inspect `pm2 logs wa-bot --lines 100` and verify that the PM2 startup service was installed for the same Linux user that owns this project.

### WhatsApp session issue

Do not delete `session/` as a routine troubleshooting step. Removing it forces a new device pairing. Back up the folder before attempting to repair a session.

---

## Project structure

```text
Oska-x-whatsApp-bot/
├── index.js
├── config.js
├── package.json
├── package-lock.json  # generated by npm install on first setup
├── README.md
├── handlers/
│   ├── commandHandler.js
│   └── cinesubzHandler.js
├── lib/
│   ├── cinesubz.js
│   ├── cinesubzResolver.js
│   ├── downloader.js
│   ├── startup.js
│   └── utils.js
├── test/
├── session/       # created on first link; private WhatsApp credentials
└── temp/          # created automatically; temporary jobs only
```


### Test runner isolation (v7.4.1)

`npm test` runs only `*.test.js` files inside `test/`. It creates a unique temporary root for the test workers and removes it afterward. This prevents Node's automatic test discovery from encountering Chrome runtime entries such as `SingletonCookie`, and prevents cleanup tests from touching a live PM2 instance's `temp/instance-pm2-*` directory.
