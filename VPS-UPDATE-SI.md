# WhatsApp Bot v7.1 Hotfix – VPS Update Guide (සිංහල)

මෙම update එක CineSubz Season processing, queue/progress visibility, WhatsApp upload timeout handling සහ group completion messages යාවත්කාලීන කරයි. Update කිරීමට පෙර දැනට ක්‍රියාත්මක download/upload jobs අවසන් වන තුරු ඉන්න. `.env` හෝ `session/` folder එක overwrite/delete කරන්න එපා. එකම `session/` folder එකට PM2 processes දෙකක් run කරන්න එපා; ඒවාට වෙන වෙනම in-memory queues තියෙන නිසා `.q` වෙනත් process එකේ queue එක පෙන්විය හැකියි.

## v7.1 hotfix එකෙන් හදන Error එක

Quality number එක reply කළ විට `ReferenceError: index is not defined` කියලා එන crash එක හදලා තියෙනවා. Season queue එකේ `items.forEach()` callback එකට `index` parameter එක නොතිබුණත් task එකේ `batchPosition: index + 1` භාවිත කළ නිසයි ඒ error එක ඇතිවුණේ. දැන් callback එකට `(item, index)` දෙකම ලැබෙනවා; regression test එකකුත් එකතු කරලා තියෙනවා.

## මේ update එකේ වෙනස්කම්

- TV Season එකේ episode pages එකින් එකට සීමා නොකර, concurrency 2කින් load කරලා transient page failures retry කරනවා. එක episode page එක fail වුණත් ඉතිරි episode menu එක ලබාදෙනවා.
- Season tasks `S01E01`, `S01E02`, `S01E03` ලෙස sort කරලා FIFO queue එකට දානවා.
- එක් episode එක download වෙන්න queue එකේ ඉදිරියට ආපු වෙලාවේ පමණක් short-lived final URL එක resolve කරනවා. ඒ නිසා කලින් resolve කරපු signed links පරණ වෙලා expire වීම අඩු වෙනවා.
- Final URL resolver එක attempts 3ක් දක්වා retry කරනවා. Failed browser attempt එකකින් පස්සේ Chrome process/profile එක close කරලා අලුත් browser එකකින් නැවත උත්සාහ කරනවා.
- HTTP 403/404/410, 408/429/5xx සහ network interruption වගේ download errors වලදී CineSubz final URL එක නැවත resolve කරලා download එක නැවත උත්සාහ කරනවා.
- එක episode එක අවසානයේ download/upload failure වුණත් ඉතිරි episodes continue කරනවා.
- HTML/JSON challenge pages, Access Denied pages සහ invalid payloads video files ලෙස යවන්නේ නැහැ. Actual video file signature එක validate කරලා පසුව පමණක් WhatsApp upload කරනවා; MIME header එක පමණක් විශ්වාස කරන්නේ නැහැ.
- HTML/invalid payload ලැබුණොත් ඒවා මකා දාලා fresh CineSubz URL එකක් සමඟ නැවත උත්සාහ කරනවා.
- එකම quality එකට CineSubz එකෙන් multiple server links ලබාදුන්නොත් primary link fail වුණාම alternate linksත් උත්සාහ කරනවා.
- Ownerට එකවර phone/LID/group JID 20ක් දක්වා season media යවන්න පුළුවන්. එක් episode එක download කරන්නේ එක්වරක් පමණයි. පළමු සාර්ථක destination එකට upload/encrypt කළ පසු එම media payload එක නැවත upload නොකර raw relay එකෙන් අනෙක් JID/group වෙත යවනවා. මේක සාමාන්‍ය WhatsApp Forward ක්‍රියාව නොවන නිසා `Forwarded` tag එකක් එකතු කරන්නේ නැහැ.
- Raw relay එක අසාර්ථක/unsupported නම් අදාළ destination එකට පමණක් direct upload fallback එකක් කරනවා.
- Destination group chats වලට Season එක අවසානයේ පමණක් `*Season 01✅*` (සාර්ථක) හෝ `*Season 01⚠️*` (partial) යන කෙටි message එක පමණක් යවනවා. Personal JID destinations වලට media files පමණයි. Full counts, errors සහ technical details මුල් request chat එකට පමණක් යවනවා.
- `.q` දැන් active job එක වෙනම පෙන්වනවා; URL resolving, download, verifying, encrypt/upload, relay සහ finalizing stages පෙන්වනවා. Active job එක temporary queue array එකෙන් ඉවත් වුණත් `.q`/`.du` එකෙන් පෙනෙනවා.
- `.du` download progress, speed සහ ETA පෙන්වනවා. WhatsApp upload percentage Baileys එකෙන් ලබාගත නොහැකි නිසා current destination, delivery index සහ upload stage පෙන්වනවා.
- Baileys media upload එක සඳහා default 10-minute socket no-activity timeout එකක් සහ retry attempts 3ක් යොදා තිබෙනවා. ඒ නිසා socket/media host එක නිහඬව hang වුණොත් queue එක අසීමිත කාලයක් block නොවී error එකක් වාර්තා වෙනවා.
- CineSubz links සඳහා `.cine <link>` command එක යොදාගන්න.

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
git commit -m "Fix CineSubz season quality selection index error"
git push origin main
```

## 2. VPS එකේ project backup එකක් ගන්න

Ubuntu SSH session එකේ:

```bash
cd ~/Oska-x-whatsApp-bot

pm2 show wa-bot
pm2 status
```

`exec cwd` එක `~/Oska-x-whatsApp-bot` බව තහවුරු කරන්න. `wa-bot-2` process එකත් තිබේ නම් එහි `exec cwd` පරීක්ෂා කරන්න. එයත් මේ folder එක සහ එකම `session/` folder එක භාවිත කරනවා නම් ඒ duplicate process එක `pm2 stop wa-bot-2` මඟින් නවත්වන්න. ඒ දෙකම එකම WhatsApp session එකට connect කරලා තබන්න එපා; process දෙකකට queues වෙන වෙනම තියෙන නිසා `.q`/`.du` output එක වැරදි process එකෙන් ලැබෙන්න පුළුවන්. වෙනම bot account එකක් run කරනවා නම් පමණක් වෙනම project copy/session එකක් භාවිත කරන්න. Bot එක active download/upload එකක් කරන අතරතුර update කරන්න එපා.

```bash
BACKUP="$HOME/wabot-code-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP"
cp -a index.js config.js handlers lib test package.json package-lock.json README.md "$BACKUP/"
echo "Backup created: $BACKUP"
```

## 3. GitHub එකෙන් නව code එක Pull කරන්න

```bash
cd ~/Oska-x-whatsApp-bot
pm2 stop wa-bot
# If wa-bot-2 uses the same exec cwd/session folder, stop it too:
# pm2 stop wa-bot-2

git status --short
```

`package-lock.json` එකේ පමණක් VPS-local changes තිබුණොත්, backup කරලා tracked version එකට පමණක් ආපසු ගන්න:

```bash
cp package-lock.json "$HOME/package-lock-before-cinesubz-v7-$(date +%Y%m%d-%H%M%S).json"
git restore package-lock.json
```

ඉන්පසු:

```bash
git pull --ff-only
npm ci --omit=dev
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

වෙනත් JID එකකට හෝ JID කිහිපයකට media යැවීමට quality number එකට පෙර phone number/JID ලැයිස්තුව දාන්න:

```text
94771234567 2
94771234567@s.whatsapp.net 2
250298413097117@lid 2
94771234567,250298413097117@lid 2
```

මෙහි `2` යනු quality menu එකේ දෙවැනි quality එකයි. JID කිහිපයක් comma හෝ space වලින් වෙන් කරන්න. Duplicate JID ඉවත් වෙනවා; උපරිම unique JID 20යි. JID ලැයිස්තුවක් දාන්න පුළුවන් Ownerට පමණයි.

Destination JID/group වලට episodes `S02E01 - ...`, `S02E02 - ...` ලෙස පිළිවෙළට ලැබෙනවා. වෙනත් destination group chat එකකට Season එක සම්පූර්ණ නම් අවසානයේ `*Season 02✅*` යන එකම message එක යනවා; partial නම් `*Season 02⚠️*` යනවා. Main request chat එකට පමණක් file counts, download/upload errors සහ detailed completion report ලැබෙනවා. Personal JID වලට media files පමණයි. පළමු destination එකට media upload එක කළ පසු ඉතිරි destinations වලට එම media payload එක forwarding metadata නැතිව relay කරනවා; සාමාන්‍ය `Forwarded` tag එකක් නොදැමීමට එය සකස් කරලා තියෙනවා. Relay එක fail වුණොත් අදාළ chat එකට direct upload fallback එකක් යනවා. Files අතරතුර captions, quoted messages, progress හෝ per-episode error messages යවන්නේ නැහැ. Season එක අවසානයේ මුල් request chat එක නොවන destination group chats වලට පමණක් `*Season 02✅*` හෝ partial නම් `*Season 02⚠️*` යන exact short marker එක පමණක් යනවා. Personal JID destinations වලට media files පමණයි. සියලු counts, errors සහ episode විස්තර මුල් request chat එකට පමණක් ලැබෙනවා.

## 6. Queue සහ Upload status පරීක්ෂා කිරීම

Download/season queue එකේ active file එක සහ waiting files පෙන්වන්න:

```text
.q
```

මෙය active task එක සහ waiting tasks වෙන වෙනම පෙන්වනවා. Active task එක `.q` output එකෙන් අතුරුදහන් වෙන්නේ නැහැ; resolver, download, verify, encrypt, upload හෝ relay stage එකේදීත් පෙන්වනවා. Active task එකේ current episode, stage එක සහ stage එකේ ගතවූ කාලය පෙන්වනවා. `.du` එකෙන් තවත් detail බලන්න.

Progress, speed සහ ETA බලන්න:

```text
.du
```

Download phase එකේ bytes, percentage, speed සහ ETA පෙන්වනවා. WhatsApp media upload percentage එක Baileys library එකෙන් ලබාගත නොහැකි නිසා upload phase එකේ current destination, destination number සහ upload stage එක පෙන්වනවා. Baileys media upload request එකට default 10-minute socket no-activity timeout එකක් තියෙනවා. මෙය total upload duration එකට limit එකක් නොවේ; data සක්‍රියව යන විට විශාල file එකකට 10 minutes ඉක්මවා යන්න පුළුවන්. කිසිදු network activity එකක් නොමැතිව නතර වුණොත් send attempt එක timeout වී retries කරනවා; ඒවාත් අසාර්ථක වුණොත් එම episode එක failed ලෙස ලකුණු කරලා queue එක ඊළඟ task එකට යනවා. `.du` එකේ stage time එක දිගටම වැඩි වෙනවා නම් `pm2 logs wa-bot --lines 150` සමඟ main chat එකට ලැබුණු status එකත් පරීක්ෂා කරන්න.

`.q` එකෙන් file එක නොපෙනෙනවා නම් හෝ `.du` එකේ stage එක දිගටම වෙනස් නොවී තියෙනවා නම්, main chat එකෙන් `.q` සහ `.du` දෙකම යවලා output එක බලන්න. VPS logs:

```bash
pm2 logs wa-bot --lines 120
```

## 7. HTML files හෝ CineSubz final URL timeout ආවොත්

HTML/error page response එකක් ලැබුණොත් එය send නොකර remove කර fresh URL එකක් retry කරනවා. Opaque download URLs හඳුනාගැනීමට Chrome network response එකේ media-like headers ද සලකනවා; නමුත් upload කිරීමට පෙර bytes signature එක අනිවාර්යයෙන් පරීක්ෂා කරනවා. Destination upload එකක transient socket/network error එකක් වුණොත් send attempts 3ක් දක්වා retry කරනවා. එක් episode එකක් retry attempts ඉවර වූ පසුත් resolve නොවුණොත් bot එක ඒ episode එක skip කරලා ඊළඟ එකට යනවා. අවසාන summary එකේ `Download links could not be resolved after retries` යටතේ episode number පෙන්වනවා.

Logs බලන්න:

```bash
pm2 logs wa-bot --lines 150
```

CineSubz හෝ එහි file host එක anti-bot check වෙනස් කිරීම, Access Denied ලබාදීම, link එක ඉවත් කිරීම හෝ temporary outage එකක් ඇති කිරීම bot code එකෙන් 100% වළක්වන්න බැහැ. මෙම update එක transient failures වලට retry සහ recovery දෙනවා; source එක link එක ලබා නොදුන්නොත් එය complete ලෙස වැරදිව පෙන්වන්නේ නැහැ.

## 8. Rollback අවශ්‍ය නම්

Update එකෙන් පස්සේ bot එක start නොවුණොත්, Step 2 එකේ පෙන්වූ backup folder path එක භාවිත කරන්න:

```bash
cd ~/Oska-x-whatsApp-bot
cp -a "$BACKUP"/. .
npm ci --omit=dev
pm2 restart wa-bot --update-env
```

`session/` folder එක delete කරන්න එපා. එය WhatsApp pairing credentials තබාගන්නා folder එකයි.
