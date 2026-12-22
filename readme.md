# Oska x WhatsApp Bot

A WhatsApp automation bot built with Baileys. It supports direct-file downloads, a single ordered download queue, CineSubz movie/episode/TV-season selection, disk-space checks, and owner-controlled clean restarts.

## Main features

- Downloads files as a stream to disk instead of loading the whole file into RAM.
- Checks free disk space before and during downloads. It also accounts for Baileys' temporary encrypted upload copy.
- Processes one download/upload job at a time.
- Keeps each PM2 instance's download and Baileys temporary files in separate folders.
- CineSubz movie, individual episode and TV-series season quality menus.
- TV-season episodes are queued, downloaded and uploaded one at a time in ascending order: `S01E01`, `S01E02`, `S01E03`, and so on.
- Each season file is named with its season/episode number and is sent without a caption, quoted message, or per-file status text.
- The bot owner can route only the season's media files to another WhatsApp phone number/JID. The destination receives media files only; the final season summary is sent to the chat that requested the download.
- Each episode's short-lived CineSubz final URL is resolved just before that episode downloads. Link resolution uses retries and restarts the browser between failed attempts; temporary HTTP/download errors are retried too. Missing episodes do not cancel the rest of the season.
- `.restart` cancels the current job, clears the remaining queue and this bot instance's temporary files, then lets PM2 restart the process. The WhatsApp session is kept.

## 1. VPS requirements

This guide is for a fresh Ubuntu 22.04/24.04 x86-64 or ARM64 VPS.

Recommended minimum for normal use:

- 2 vCPU
- 2 GB RAM (more RAM is helpful when Chrome resolves CineSubz links)
- At least 10 GB free disk space for setup and temporary downloads
- A WhatsApp account to link to the bot
- A domain is not required; the bot runs as a background process

Large media files need disk space, not matching free RAM. While sending a file, the original download and Baileys' encrypted upload temporary copy can coexist. Keep roughly two times the largest file size plus the configured safety reserve free. The default reserve is 256 MB. For a 1.2 GB file, plan for about 2.7 GB free on the relevant filesystem.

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

Run this from the directory containing `package.json` and `package-lock.json`:

```bash
cd ~/Oska-x-whatsApp-bot
npm ci --omit=dev
```

Check the important CineSubz dependency and browser:

```bash
npm ls cheerio --depth=0
google-chrome-stable --version
```

`cheerio` is required to read CineSubz movie, show and episode pages. Chrome is required to resolve the final download URL. If either is missing, the CineSubz feature will fail before downloading.

### Baileys dependency security note

This project snapshot retains the original `package-lock.json`, which pins `@whiskeysockets/baileys` to `7.0.0`. The Baileys maintainers now advise using `7.2.2` or later because older releases have reported security issues. Before using this snapshot for a production bot, update the dependency in your local project, test it, and commit both package files:

```bash
npm install --save-exact @whiskeysockets/baileys@7.2.4
npm test
git add package.json package-lock.json
git commit -m "Update Baileys to a supported security release"
git push origin main
```

The feature tests in this delivered update were run with the project's existing locked dependencies, not with Baileys `7.2.4`. Back up the private `session/` folder before changing the WhatsApp library version.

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
CHROME_NO_SANDBOX=1 pm2 start index.js --name wa-bot --time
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
pm2 restart wa-bot --update-env
pm2 stop wa-bot
pm2 start wa-bot
```

Do not start two PM2 processes against the same `session/` folder. If you need a second independent bot, use a separate project copy and a separate session directory.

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
5. Each episode downloads and uploads before the next episode starts. The file name begins with `SxxExx - `. Season documents are sent without a caption, quote, reaction, or per-file status message.
6. At the end, one summary is sent to the chat that requested the season. A fully successful season is labelled `Complete Season N`; missing, unresolved or failed episodes are listed in the summary.

### Send season files to another JID (owner only)

At the season menu, you may optionally prefix the season number with a destination number/JID. At the quality menu, the destination can be supplied immediately before the quality number (this is the preferred syntax):

```text
94771234567 2
94771234567@s.whatsapp.net 2
250298413097117@lid 2
```

Here `2` is the quality menu choice. The same format works with a full WhatsApp PN JID, an LID JID, or a phone number that can be converted to a PN JID. Only the owner can set an alternate destination.

The destination JID receives **media documents only**: no menus, captions, quoted messages, progress updates, or per-episode error notices. The requesting chat receives one final season summary. The bot cannot create a real WhatsApp folder, so the `SxxExx - ` filenames keep the files in order in the destination chat.

### CineSubz recovery behavior

- Episode-page scraping retries temporary failures and continues with other episodes if one page still fails.
- Final-link resolution retries up to the configured/default attempt count and starts a clean headless browser after a failed attempt.
- If a final link has expired or a download endpoint returns a temporary HTTP/network error, the next download attempt resolves a fresh link and tries again.
- An episode that still cannot be resolved/downloaded is skipped; the rest of the season continues. The final summary distinguishes page/quality gaps, link-resolution failures and download/upload failures.
- No bot can guarantee 100% availability when CineSubz or its file host blocks requests, changes its page structure, removes a file, or returns an invalid link. The bot logs the exact episode and reason and continues rather than falsely reporting a complete season.

## 10. WhatsApp commands

All commands use the `.` prefix by default.

| Command | Description |
|---|---|
| `.menu` | Show command list |
| `.cine <CineSubz URL>` | Open the CineSubz movie, episode or TV-season selector |
| `.dl <direct-url>` | Add a direct file URL to the queue |
| `.qf <queue-number>` | Move a queued item toward the front |
| `.qf <direct-url>` | Add a direct URL as the next priority item |
| `.du` | Show active download/upload progress |
| `.q` | Show the queue |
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
npm ci --omit=dev
npm test
pm2 restart wa-bot --update-env
pm2 logs wa-bot --lines 60
```

If the lock file has local modifications and blocks the pull, back it up first, then restore only that generated lock file to the tracked version before pulling:

```bash
cp package-lock.json "$HOME/package-lock-backup-$(date +%Y%m%d-%H%M%S).json"
git restore package-lock.json
git pull --ff-only
```

Only use `git restore package-lock.json` if you are happy to discard the VPS-only lock-file change after backing it up. If there are source-code changes, handle those separately.

## 12. Disk space and large files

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
npm ci --omit=dev
npm ls cheerio --depth=0
pm2 restart wa-bot --update-env
```

### `Chrome/Chromium was not found`

```bash
google-chrome-stable --version
which google-chrome-stable
```

If Chrome is installed in a different path, set `CHROME_PATH` in the PM2 environment to the full executable path. If it needs no-sandbox mode, start it with `CHROME_NO_SANDBOX=1`.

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
├── package-lock.json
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
