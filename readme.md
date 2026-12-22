# Oska x WhatsApp Bot — CineSubz v8.0 Per-File Disk Cleanup

This build keeps the existing CineSubz movie/episode/season workflow and multi-JID/group media delivery, and fixes temporary disk growth during long queues.

## v8.0 — automatic temporary-file cleanup

- Every download is streamed to a file under this PM2 instance's `temp/instance-*/downloads/` directory. The full media file is not buffered into RAM.
- Before any Baileys media send, `TMPDIR`, `TMP`, and `TEMP` are set to this PM2 instance's private `baileys-tmp/` directory by `lib/tempPaths.js`, imported before Baileys in `index.js`.
- After each successful or failed media upload attempt, the bot removes the temporary encrypted-upload files Baileys left in that private directory. Failed attempts are cleaned before a retry.
- After each queued file finishes, the bot removes the downloaded source and clears any remaining files/subdirectories in both `downloads/` and `baileys-tmp/` before the next queue item starts. Thus the queue should retain only the currently active file's temporary data, not a copy for every previously completed episode.
- Chrome's persistent profile is now isolated under `cinesubz-browser/`, so upload cleanup cannot accidentally remove the active browser profile. Chrome cache is disabled/restricted. The profile is removed on clean restart or next startup for the same PM2 instance.
- `.restart` still clears the full private temporary root for this PM2 process. It never deletes `session/` or another PM2 instance's temporary files.
- Cleanup failures are logged with `[Temp cleanup]`; they do not trigger duplicate media sends.

## Main features

- CineSubz movie, individual episode and TV-season quality menus. Use `.cine <URL>`.
- TV-season episodes are processed in ascending order (`S01E01`, `S01E02`, ...), one at a time.
- Up to 20 phone JIDs/LIDs/groups can be destinations in one owner selection. One file is downloaded once, sent to the first destination, then the media payload is relayed without WhatsApp's normal Forwarded marker to the other destinations. A direct upload fallback is attempted only for a destination where relay fails.
- Personal destination chats receive media only. Destination groups receive a final compact marker such as `*Season 01✅*` or `*Season 01⚠️*`. The original request chat gets the full summary and diagnostic details.
- Actual file signatures are checked. HTML/challenge/error pages are rejected even when a host labels them as MP4/octet-stream.
- Link resolution and file download use bounded retries. Failed episodes do not stop later season episodes.
- `.q` shows the active job and pending queue; `.du` shows the current stage/progress.
- `.restart` cancels the active task, drops pending jobs, clears this instance's temporary files, and lets PM2 restart the process while keeping the WhatsApp session.

## 1. VPS requirements

Recommended: Ubuntu 22.04/24.04, x86-64 or ARM64, Node.js 20+, 2 vCPU, 2 GB RAM or more, Google Chrome, and enough disk space for the largest file.

For a large file, the original download and Baileys' encrypted upload temp can coexist during the first direct send. Keep about **2 × largest file + 256 MB reserve** free on the filesystem used for bot temp files. Example: for a 1.2 GB file, aim for about 2.7 GB free while it is being sent. After the send completes, v8.0 cleans those files before processing the next queue item.

Swap is not a substitute for disk space. The media file is streamed to disk and should not need RAM equal to its file size.

## 2. Install system packages

```bash
sudo apt update
sudo apt install -y ca-certificates curl git unzip wget xz-utils
```

## 3. Install Node.js

Use Node.js 20 or newer (an active LTS release is recommended):

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node --version
npm --version
```

## 4. Install Google Chrome for CineSubz

```bash
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in amd64|arm64) ;; *) echo "Unsupported Chrome architecture: $ARCH"; exit 1 ;; esac
wget -O /tmp/google-chrome-stable.deb "https://dl.google.com/linux/direct/google-chrome-stable_current_${ARCH}.deb"
sudo apt install -y /tmp/google-chrome-stable.deb
rm -f /tmp/google-chrome-stable.deb
google-chrome-stable --version
```

## 5. Clone the repository

```bash
cd ~
git clone https://github.com/Oska2007/Oska-x-whatsApp-bot.git
cd ~/Oska-x-whatsApp-bot
```

If you already have the repository, use that folder. Do not clone over an existing working directory.

## 6. Install dependencies

```bash
cd ~/Oska-x-whatsApp-bot
npm ci --omit=dev
npm ls cheerio --depth=0
google-chrome-stable --version
```

Keep `package.json` and `package-lock.json` together. Do not manually delete the `session/` directory.

## 7. First WhatsApp pairing

Run once in the foreground:

```bash
cd ~/Oska-x-whatsApp-bot
CHROME_NO_SANDBOX=1 npm start
```

Choose pairing-code or QR mode, enter the owner/allowed numbers, and complete WhatsApp **Linked devices** pairing. After it connects, press `Ctrl+C`. The `session/` directory stores login state; keep it private and do not push it to GitHub.

## 8. Run with PM2

```bash
sudo npm install -g pm2
cd ~/Oska-x-whatsApp-bot
CHROME_NO_SANDBOX=1 pm2 start index.js --name wa-bot --time
pm2 save
pm2 startup
```

Run the exact `sudo ... pm2 startup ...` command printed by PM2, then `pm2 save` again. Run only one PM2 process per WhatsApp `session/` directory. Duplicate processes have separate queues and separate temporary directories and can cause confusing queue output/session conflicts.

## 9. CineSubz usage

```text
.cine https://cinesubz.net/tvshows/series-name/
```

Select the season. In the quality reply, destinations can be entered before the final quality number:

```text
94771234567,94770000001,250298413097117@lid,120363000000000001@g.us 2
```

The final `2` is the second quality option. Owner-only destination selection supports up to 20 recipients.

## 10. Queue and owner commands

- `.q` — active and waiting queue jobs.
- `.du` — active download/upload stage and progress.
- `.dq` — cancel active download and clear pending jobs.
- `.restart` — cancel jobs and clear this process's temporary folders, then restart through PM2.
- `.sys` — RAM, swap and disk information.

## 11. Disk cleanup behaviour and troubleshooting

Normal operation should now follow this lifecycle for each queue item:

1. Download one item to `temp/instance-<PM2-id>/downloads/`.
2. Upload it to the first destination. Baileys temporary encrypted files are placed in `baileys-tmp/`.
3. Remove Baileys upload temp artifacts after the send attempt completes (or fails).
4. Relay to additional destinations; if a relay fails and a direct upload fallback is needed, clean that upload's temp files too.
5. Remove the downloaded source and clear both private per-job directories in the queue item's `finally` block.
6. Only then continue to the next queued file.

The Chrome profile is separate and is not deleted after each media send because the resolver may still be using it. It is cleaned on a clean restart or next startup for the same PM2 instance.

Check disk usage:

```bash
cd ~/Oska-x-whatsApp-bot
df -h
du -h -d 3 temp 2>/dev/null | sort -h | tail -30
sudo du -h -d 1 /tmp 2>/dev/null | sort -h | tail -20
pm2 status
```

If the bot was previously run with an older version or its PM2 id changed, an old `temp/instance-pm2-*` folder may remain. **Do not delete the whole `/tmp` directory or another PM2 process's instance folder.** First stop only the bot instance whose old folder you have identified, inspect its folder size, and delete only that stopped instance's confirmed stale folder. Keep `session/` untouched.

```bash
pm2 show wa-bot
# Note the PM2 id, then inspect (replace N with that id):
du -sh temp/instance-pm2-N 2>/dev/null
```

After confirming that this exact instance is stopped and no live bot process uses that directory, it can be removed with:

```bash
rm -rf -- "temp/instance-pm2-N"
```

The next start recreates the required directories. Do not remove `session/`, `.env`, `node_modules/`, or the whole project `temp/` folder while another bot instance is using it.

If `[Temp cleanup]` warnings continue, send the exact warning plus `df -h` and `du -h -d 3 temp | tail -30`; do not blindly remove system temp files.

## 12. GitHub update workflow

On the development PC, copy the updated project files into the cloned repository, keep `.git`, `.env`, `session/` and `node_modules/` out of the copy, then:

```bash
npm install
npm test
git add -A
git status
git commit -m "Clean per-file WhatsApp upload temporary files"
git push origin main
```

On the VPS, after current jobs finish:

```bash
cd ~/Oska-x-whatsApp-bot
pm2 stop wa-bot
git pull --ff-only
npm ci --omit=dev
npm test
pm2 restart wa-bot --update-env
pm2 logs wa-bot --lines 80
```

If more than one PM2 process shares the same `session/` directory, resolve that duplicate before restarting. Do not run two live processes with the same WhatsApp credentials.

## 13. Tests and verification notes

Run `npm test` after installing dependencies. The project includes tests for download streaming, queue state, episode order, file validation, retries, multi-recipient delivery, restart cleanup, and per-file temporary directory cleanup.

The development-container package installation timed out during preparation, so only JavaScript syntax checks and the dependency-free temporary-cleanup test were run here. The full integration suite and real WhatsApp/CineSubz transfer still need to be run on the VPS after `npm ci`.
