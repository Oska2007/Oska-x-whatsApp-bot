# WhatsApp Bot – VPS Update (Sinhala)

මෙම update එක දැනට තිබෙන WhatsApp session එක, `.env`, සහ `node_modules` overwrite කරන්නේ නැහැ. `.restart` command එකෙන් එම PM2 instance එකේ active/queued jobs නවත්වලා එහිම temporary job files clear කරනවා. වෙනත් PM2 instance එකක temp files හෝ WhatsApp session එක delete කරන්නේ නැහැ.

## 1. ZIP එක VPS එකට upload කරන්න

`Oska-x-whatsApp-bot-clean-restart-v2.zip` file එක WinSCP හරහා `/home/ubuntu/` වෙත upload කරන්න.

## 2. දැනට run වෙන bot එකේ folder එක හඳුනාගන්න

```bash
pm2 show wa-bot
pm2 show wa-bot-2
```

Output එකේ `exec cwd` සහ `script path` බලන්න. මෙම project එකේ `index.js` file එක තියෙන folder එකට යන්න. PM2 process එකේ `exec cwd` එකත් ඒ folder එකම විය යුතුයි.

## 3. Source backup එකක් ගෙන update කරන්න

පහත command block එකේ `BOT_DIR` සහ `PM2_NAME` values දෙක පමණක් ඔයාගේ `pm2 show` output එක අනුව වෙනස් කරන්න.

```bash
BOT_DIR="$HOME/Oska-x-whatsApp-bot"
PM2_NAME="wa-bot"
ARCHIVE="$HOME/Oska-x-whatsApp-bot-clean-restart-v2.zip"

cd "$BOT_DIR"
test -f index.js && test -f package.json || { echo "Wrong BOT_DIR: index.js/package.json not found"; exit 1; }
test -f "$ARCHIVE" || { echo "ZIP not found: $ARCHIVE"; exit 1; }

BACKUP="$HOME/whatsapp-bot-source-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP"
cp -a index.js config.js handlers lib test package.json package-lock.json readme.md "$BACKUP/"
echo "Source backup: $BACKUP"

unzip -o "$ARCHIVE" -d "$BOT_DIR"
if [ ! -d node_modules ]; then npm ci; fi
npm test
```

`npm test` එකේ සියලු tests pass වුණොත් පමණක් ඊළඟ command එක run කරන්න. Dependencies නැත්නම් ඉහත command එකෙන් `npm ci` install වෙනවා:

```bash
pm2 restart "$PM2_NAME" --update-env
pm2 logs "$PM2_NAME" --lines 60
```

## 4. Rollback අවශ්‍ය නම්

Update එකෙන් පස්සේ bot එක start නොවුණොත්, ඉහත පෙන්වූ `BACKUP` path එක භාවිත කර source නැවත දමන්න:

```bash
cp -a "$BACKUP"/. "$BOT_DIR"/
pm2 restart "$PM2_NAME" --update-env
```

Rollback කරන වෙලාවේත් `BOT_DIR` සහ `PM2_NAME` කලින් තෝරාගත් ඒවාම විය යුතුයි.

## 5. WhatsApp command

Bot එක reconnect වුණාට පස්සේ owner WhatsApp account එකෙන් මෙය යවන්න:

```text
.restart
```

මෙය පළමුව active download එක cancel කරනවා; WhatsApp upload එකක් යනවා නම් socket එක වසා upload එක නවත්වනවා; queue එකේ ඉතිරි සියලු jobs ඉවත් කරනවා; CineSubz quality/season selections සහ in-flight browser resolution නවත්වනවා; එම bot process එකට අයත් downloads සහ Baileys encrypted-upload temp files clear කරලා PM2 restart එකට exit වෙනවා. `session/` folder එක හෝ `.env` එක delete කරන්නේ නැති නිසා නැවත pair කරන්න අවශ්‍ය නැහැ. වෙනත් PM2 instance එකක jobs clear කරන්නේ නැහැ. වෙනත් users ලාට restart කරන්න බැහැ.

## ලොකු files ගැන

Downloads RAM ප්‍රමාණයෙන් limit කරන්නේ නැහැ; disk එකට stream කරනවා. හැබැයි Baileys upload කරන විට downloaded file එකට අමතරව encrypted temporary copy එකක්ද disk එකේ තාවකාලිකව තබනවා. ඒ නිසා 1.2 GB file එකකට එකම filesystem එකේ ආසන්න වශයෙන් 2.7 GB free disk ඉඩක් අවශ්‍යයි (256 MB safety reserve ඇතුළුව). Swap memory එකෙන් disk ඉඩ වැඩි වෙන්නේ නැහැ.

මෙම update එකේ automated checks අතර 12 MB stream download test එක සහ per-instance temporary-folder cleanup test එක තියෙනවා. මෙහි container එකේ dependencies සම්පූර්ණයෙන් download නොවූ නිසා test suite එක run කරලා pass බව තහවුරු කළේ නැහැ. VPS එකේ live WhatsApp upload test එකක් ද මෙතැනින් සිදු කරලා නැහැ.
