# WhatsApp Bot v4 – VPS Update Guide (සිංහල)

මෙම update එක CineSubz Season processing එක නැවත සකස් කරයි. Update කිරීමට පෙර දැනට ක්‍රියාත්මක download/upload jobs අවසන් වන තුරු ඉන්න. `.env` හෝ `session/` folder එක overwrite/delete කරන්න එපා.

## මේ update එකේ වෙනස්කම්

- TV Season එකේ episode pages එකින් එකට සීමා නොකර, concurrency 2කින් load කරලා transient page failures retry කරනවා. එක episode page එක fail වුණත් ඉතිරි episode menu එක ලබාදෙනවා.
- Season tasks `S01E01`, `S01E02`, `S01E03` ලෙස sort කරලා FIFO queue එකට දානවා.
- එක් episode එක download වෙන්න queue එකේ ඉදිරියට ආපු වෙලාවේ පමණක් short-lived final URL එක resolve කරනවා. ඒ නිසා කලින් resolve කරපු signed links පරණ වෙලා expire වීම අඩු වෙනවා.
- Final URL resolver එක attempts 3ක් දක්වා retry කරනවා. Failed browser attempt එකකින් පස්සේ Chrome process/profile එක close කරලා අලුත් browser එකකින් නැවත උත්සාහ කරනවා.
- HTTP 403/404/410, 408/429/5xx සහ network interruption වගේ download errors වලදී CineSubz final URL එක නැවත resolve කරලා download එක නැවත උත්සාහ කරනවා.
- එක episode එක අවසානයේ download/upload failure වුණත් ඉතිරි episodes continue කරනවා.
- Season media documents වල captions, quoted messages සහ per-episode status texts ඉවත් කළා.
- වෙනත් JID එකකට යවන විට එම JID එකට media documents පමණක් යවනවා. Per-file error/progress messages යවන්නේ නැහැ. අවසාන Season summary එක request කළ chat එකට පමණක් යවනවා.
- CineSubz links සඳහා `.cine <link>` command එක එකතු කළා.

## 1. VS Code / GitHub Update

ZIP එක extract කරලා project files ඔයා Clone කරපු GitHub repository folder එකට copy/replace කරන්න. `.git`, `.env`, `session/`, `node_modules/`, `temp/` folders overwrite කරන්න එපා.

VS Code Terminal එකේ:

```powershell
npm install
npm test

git add -A
git status
```

`git status` එකේ `.env`, `session`, `node_modules` හෝ private credentials staged වෙලා නැති බව බලන්න. ඉන්පසු:

```powershell
git commit -m "Improve CineSubz season retries and JID media delivery"
git push origin main
```

## 2. VPS එකේ project backup එකක් ගන්න

Ubuntu SSH session එකේ:

```bash
cd ~/Oska-x-whatsApp-bot

pm2 show wa-bot
pm2 status
```

`exec cwd` එක `~/Oska-x-whatsApp-bot` බව තහවුරු කරන්න. `wa-bot-2` process එකත් තිබේ නම් එහි `exec cwd` පරීක්ෂා කරන්න. එයත් මේ folder එක සහ එකම `session/` folder එක භාවිත කරනවා නම් duplicate process එකක් ලෙස ක්‍රියාත්මක නොකරන්න; update කිරීමට පෙර ඒ process එකත් stop කරන්න. Bot එක active download/upload එකක් කරන අතරතුර update කරන්න එපා.

```bash
BACKUP="$HOME/wabot-code-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP"
cp -a index.js config.js handlers lib package.json package-lock.json README.md "$BACKUP/"
echo "Backup created: $BACKUP"
```

## 3. GitHub එකෙන් නව code එක Pull කරන්න

```bash
cd ~/Oska-x-whatsApp-bot
pm2 stop wa-bot

git status --short
```

`package-lock.json` එකේ පමණක් VPS-local changes තිබුණොත්, backup කරලා tracked version එකට පමණක් ආපසු ගන්න:

```bash
cp package-lock.json "$HOME/package-lock-before-cinesubz-v4-$(date +%Y%m%d-%H%M%S).json"
git restore package-lock.json
```

ඉන්පසු:

```bash
git pull --ff-only
nnpm ci --omit=dev
npm test
```

`npm test` අවසානයේ සියලු tests pass වුණොත් පමණක් restart කරන්න.

## 4. Chrome සහ Cheerio check කරලා Bot restart කරන්න

```bash
npm ls cheerio --depth=0
google-chrome-stable --version
which google-chrome-stable
```

ඒවා හරි නම්:

```bash
pm2 restart wa-bot --update-env
pm2 logs wa-bot --lines 80
```

`CHROME_NO_SANDBOX=1` අවශ්‍ය VPS එකක bot එක එම environment variable සමඟ PM2 හරහා start කරලා තිබිය යුතුයි. දැනට process එක ඒ setting එක සමඟ run වෙනවා නම් එය වෙනස් කරන්න අවශ්‍ය නැහැ.

Restart එක සාර්ථකද බලන්න:

```bash
pm2 status
pm2 save
```

## 5. WhatsApp වලින් CineSubz භාවිතය

CineSubz movie/TV link එක:

```text
.cine https://cinesubz.net/tvshows/show-name/
```

Season menu එකේ `1` වගේ season choice එකක් යවන්න. Quality menu එකේ `2` වගේ quality choice එකක් යවන්න.

වෙනත් JID එකකට media යැවීමට quality number එකට පෙර phone number/JID එක දාන්න:

```text
94771234567 2
94771234567@s.whatsapp.net 2
250298413097117@lid 2
```

මෙහි `2` යනු quality menu එකේ දෙවැනි quality එකයි. JID එකක් දාන්න පුළුවන් Ownerට පමණයි.

JID එකට ලැබෙන්නේ episode files පමණයි. Files වල නම `S02E01 - ...`, `S02E02 - ...` ලෙස යනවා. Captions සහ per-episode error messages යවන්නේ නැහැ. Season එක අවසානයේ `Complete Season 2 delivered` හෝ missing/failed episodes සහිත summary එක request කළ මුල් chat එකට ලැබෙනවා.

## 6. CineSubz final URL තවමත් timeout වුණොත්

එක් episode එකක් retry attempts ඉවර වූ පසුත් resolve නොවුණොත් bot එක ඒ episode එක skip කරලා ඊළඟ එකට යනවා. අවසාන summary එකේ `Download links could not be resolved after retries` යටතේ episode number පෙන්වනවා.

Logs බලන්න:

```bash
pm2 logs wa-bot --lines 150
```

CineSubz හෝ එහි file host එක anti-bot check වෙනස් කිරීම, Access Denied ලබාදීම, link එක ඉවත් කිරීම හෝ temporary outage එකක් ඇති කිරීම bot code එකෙන් 100% වළක්වන්න බැහැ. මෙම update එක transient failures වලට retry සහ recovery දෙනවා; source එක link එක ලබා නොදුන්නොත් එය complete ලෙස වැරදිව පෙන්වන්නේ නැහැ.

## 7. Rollback අවශ්‍ය නම්

Update එකෙන් පස්සේ bot එක start නොවුණොත්, Step 2 එකේ පෙන්වූ backup folder path එක භාවිත කරන්න:

```bash
cd ~/Oska-x-whatsApp-bot
cp -a "$BACKUP"/. .
npm ci --omit=dev
pm2 restart wa-bot --update-env
```

`session/` folder එක delete කරන්න එපා. එය WhatsApp pairing credentials තබාගන්නා folder එකයි.
