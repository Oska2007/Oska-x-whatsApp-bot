<div align="center">

# 🤖 Baileys Assistant Bot

**A lightweight, disk-aware WhatsApp bot built with [Baileys](https://github.com/WhiskeySockets/Baileys)**

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=node.js&logoColor=white)
![Baileys](https://img.shields.io/badge/Baileys-7.0.0-25D366?style=for-the-badge&logo=whatsapp&logoColor=white)

_📥 Streamed downloads • ⚡ Priority queue • 💽 Disk-space protection • 🔐 Auto owner detection_

</div>

---

## 📖 Table of Contents

- [✨ Features](#-features)
- [🚀 Quick Start](#-quick-start)
- [⚙️ Configuration](#️-configuration)
- [📱 Deployment](#-deployment)
- [🎮 Commands](#-commands)
- [🧠 How It Works](#-how-it-works)
- [📁 Project Structure](#-project-structure)
- [🔧 Troubleshooting](#-troubleshooting)

---

## ✨ Features

|                        |                                                           |
| ---------------------- | --------------------------------------------------------- |
| 📥 **Smart Downloads** | Streamed downloads with disk-space checks                  |
| ⚡ **Priority Queue**  | Reorder or fast-track downloads anytime                   |
| 🔐 **Flexible Auth**   | Interactive prompt, owner-only, or whitelist              |
| 🎯 **LID Resolution**  | Works with phone numbers **or** LIDs                      |
| ☁️ **Cloud-Ready**     | Environment variable support for Railway / Koyeb / Render |
| 🖥️ **System Info**     | OS, RAM, swap, disk, CPU, and uptime at a glance          |

---

## 🚀 Quick Start

**Prerequisites:** Node.js v20+ and an active WhatsApp account.

```bash
git clone https://github.com/Oska2007/Oska-x-whatsApp-bot.git
cd baileys-assistant-bot
npm install
npm start
```

### 🎬 First Run

The bot prompts you on startup:

```text
───────────────────────────────────────────────────────
🤖  Bot Startup Setup
───────────────────────────────────────────────────────

  1) 🔑 Pairing Code
  2) 📷 QR Code

  Choose [1/2]: _
```

**Steps:**

1. Choose `1` (pairing) or `2` (QR)
2. _(Pairing only)_ Enter your WhatsApp number — **digits only**, e.g. `94768830907`
3. Enter allowed users separated by commas — **or press Enter for owner-only** 🔒
4. Enter the pairing code in WhatsApp → **Linked Devices**

**✅ Done!** Your bot is now live.

---

## ⚙️ Configuration

Pick **one** of three methods (priority order):

### 🥇 1. Environment Variables _(recommended for cloud)_

Set in **Railway / Koyeb / Render → Variables** tab:

| Variable           | Example                   |
| ------------------ | ------------------------- |
| `USE_PAIRING_CODE` | `true`                    |
| `PAIRING_NUMBER`   | `94711111111`             |
| `ALLOWED_USERS`    | `94711111111,94722222222` |

### 🥈 2. `config.js` _(recommended for VPS)_

```js
export default {
  prefix: ".",
  botName: "Baileys Assistant Bot",

  usePairingCode: true, // true = Pairing | false = QR
  pairingNumber: "94111111111", // digits only

  allowedUsers: ["94711111111", "94722222222"],
  // [] = owner only 🔒
};
```

### 🥉 3. Interactive Prompt _(local only)_

Do nothing — the bot asks on startup.

> 📊 **Priority:** Env Vars → `config.js` → Prompt

---

## 📱 Deployment

### 🚂 Railway

1. Push your code to GitHub
2. **New Project** → **Deploy from GitHub repo**
3. **Variables** tab → add:
   ```
   USE_PAIRING_CODE=true
   PAIRING_NUMBER=94711111111
   ALLOWED_USERS=94711111111,94722222222
   ```
4. **Deployments → View Logs** → copy the pairing code
5. Enter it in WhatsApp → **Linked Devices**

> ⚠️ Railway has no interactive terminal — environment variables are required.

### 🎨 Koyeb / Render / Heroku

Same approach: push to GitHub, add env vars, deploy, check logs for the pairing code.

### 🖥️ VPS / Raspberry Pi

```bash
npm install -g pm2
npm start
```

---

## 🎮 Commands

> All commands use the prefix `.` (configurable)

### 📥 Download

| Command            | Description                          |
| ------------------ | ------------------------------------ |
| **`.dl <link>`**   | Download a file from a direct link   |
| **`.qf <number>`** | Move a queue item to the top         |
| **`.qf <link>`**   | Add an urgent link next in line      |
| **`.du`**          | Check active download progress       |
| **`.q`**           | View the full download queue         |
| **`.dq`**          | Cancel active download + clear queue |

### ⚙️ Utility

| Command          | Description                           |
| ---------------- | ------------------------------------- |
| **`.menu`**      | Show command menu                     |
| **`.fw <jids>`** | Forward a replied message without tag |
| **`.jid`**       | Show current chat JID                 |
| **`.restart`**   | Cancel all jobs, clear this bot's temp files, and restart through PM2 (owner only; session is kept) |
| **`.sys`**       | Show OS, RAM, CPU, uptime             |

### 💡 Examples

```bash
# Download a file
.dl https://example.com/file.pdf

# Add an urgent link (jumps queue)
.qf https://example.com/urgent.zip

# Move queue item #4 to the top
.qf 4

# Check progress
.du

# View queue
.q

# Cancel everything
.dq

# Forward to 2 recipients
.fw 94711111111 94722222222

# System info
.sys
```

---

## 🧠 How It Works

### 🔐 Authorization

```text
New message
    │
    ├─ Owner?             → ✅ Allow
    ├─ allowedUsers []?   → 🔒 Owner only
    ├─ In allowed list?   → ✅ Allow
    └─ Otherwise          → ❌ Ignore
```

### 🎯 LID → Phone Resolution

Modern WhatsApp uses **LIDs** (`102404955582676@lid`) instead of raw phone numbers. The bot resolves them via a 4-step fallback chain:

1. **Cache** — instant after first lookup
2. **`signalRepository.lidMapping.getPNForLID()`** — official Baileys API
3. **Contacts sync** — background population
4. **Manual `config.lidMapping`** — emergency fallback

### 💾 Streamed Large-File Downloads

Downloads are streamed from the source URL to a temporary file. The bot does not load the complete file into RAM and does not reject a file just because its size is larger than currently free RAM or swap. Only one download/upload job runs at a time.

Before downloading, the bot checks free disk space on both the download folder and the OS temporary folder. Baileys 7 creates an encrypted temporary copy while the original downloaded file is still present, so when both folders are on the same filesystem the bot needs space for approximately **two copies of the file plus a safety reserve**. The default reserve is 256 MB. It checks disk space again while downloading and immediately before WhatsApp upload.

Optional environment settings:

```env
MIN_FREE_DISK_MB=256
DOWNLOAD_DISK_CHECK_MB=32
DOWNLOAD_TIMEOUT_MS=0
```

`MIN_FREE_DISK_MB` controls the free-space reserve (minimum accepted value: 64 MB). `DOWNLOAD_DISK_CHECK_MB` controls how often free disk space is rechecked while streaming. `DOWNLOAD_TIMEOUT_MS=0` means no fixed Axios download timeout. Use a larger disk rather than reducing the safety reserve for very large files.

The `.sys` command reports physical RAM, swap, and free disk separately. Swap does not increase filesystem capacity; the downloaded file and Baileys encrypted upload copy must fit on disk. Each PM2 bot instance now has its own isolated download and Baileys temp folders. A WhatsApp `.restart` command cancels that instance's active download/upload, drops every queued job, stops in-flight CineSubz preparation, clears its own temporary job files, and then exits so PM2 can start it again. Other PM2 bot instances' temp folders and the `session/` login data are not deleted. Startup also clears leftover temp files belonging to that same PM2 instance.

---

## 📁 Project Structure

```text
baileys-assistant-bot/
├── index.js                  # Main entry + WhatsApp socket
├── config.js                 # Static configuration
├── package.json
├── lib/
│   ├── startup.js            # Interactive setup prompt
│   ├── utils.js              # Disk, swap, formatting, OS helpers
│   └── downloader.js         # Queue processor
├── handlers/
│   └── commandHandler.js     # Command dispatcher
├── session/                  # (auto) WhatsApp auth state
└── temp/                     # (auto) Temporary downloads
```

---

## 🔧 Troubleshooting

**❌ Bot reconnecting (status 401)**
Delete `session/` and re-pair:

```bash
rm -rf session && npm start
```

**❌ Pairing code never appears**
Use Node.js 20 or newer and enter the phone number with its country code (digits only). The code is requested when Baileys reports `connection: "connecting"`, not after a fixed timer. Check the terminal for the full pairing error.

**❌ Pairing was interrupted and it will not ask again**
An unfinished pairing attempt may leave `session/creds.json` behind. This version checks `creds.json` for `registered: true` instead of assuming that every existing credentials file is a completed session. It also reuses the saved pairing setup. To start completely fresh, stop the bot and run `rm -rf session`, then start it again.

**❌ Railway deploy hangs**
No TTY. Use environment variables instead of the interactive prompt.

**❌ Allowed users can't trigger commands**
Wait 2–3 minutes for contacts sync. The **owner always works**; only whitelist users are affected by LID delay.

**❌ Command not working**
Check the [Commands](#-commands) section for the correct command names. The `.restart` command is owner-only and requires PM2 supervision; it cancels all jobs for this bot instance, removes its isolated temporary job files, then exits so PM2 starts it again. The `session/` login data is preserved.

**❌ Large files are rejected**
Check `df -h` on the VPS. The download and WhatsApp upload temporarily need two file copies on the same filesystem, plus the configured disk reserve. Increase disk space before reducing `MIN_FREE_DISK_MB`.

**❌ EMFILE: too many open files**
File handle leak from aborted downloads. Ensure `downloader.js` calls `writer.destroy()` in the abort / error / `finally` paths.

**❌ Disk full after deleting a file (Linux)**
Open file handle keeps space reserved. Restart the bot, then update `downloader.js`.

---

<div align="center">

**⭐ If this project helped you, consider giving it a star!**

</div>
