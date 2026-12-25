## v7.5.2 – Sinhala filename compatibility

- Bot එක queue/log/status තුළ මුල් Sinhala filename එක තබාගන්නවා.
- WhatsApp වෙත යවන document metadata එකේ පමණක් ASCII-safe filename එකක් යොදනවා. Sinhala අකුරු තිබුණොත් English අකුරු/අංක/episode number සහ extension තබාගන්න උත්සාහ කරනවා; ASCII නමක් ඉතිරි නොවුණොත් `CineSubz-Video.ext` යොදනවා.
- Original video bytes, codec, container, detected MIME type හෝ local download path වෙනස් කරන්නේ නැහැ.

# WhatsApp Bot v7.5.1 – Downloads Cleanup & Restart Update (සිංහල)

මෙම update එක `wa-bot` (Bot 1) එකේ disk cleanup සහ restart cleanup නිවැරදි කරයි. `wa-bot-2` හෝ `tipiz-admin` process එකට code එකෙන් කිසිම බලපෑමක් කරන්නේ නැහැ.

## v7.5.1 සහ v7.5 cleanup වෙනස්කම්

- Bot 1 start වන සෑම වාරයකම තමන්ගේ `temp/instance-pm2-<id>/` folder එක සම්පූර්ණයෙන් ඉවත් කර හිස් `downloads/`, `baileys-tmp/`, `chrome-tmp/` folders නැවත හදනවා. ඒ නිසා restart එකට කලින් තිබුණු completed downloads, partial downloads, encrypted upload copies සහ Chrome cache සියල්ල ඉවත් වෙනවා.
- PM2 `SIGINT`/`SIGTERM` restart/stop signal ලැබුණාම active download එක, season prefetch එක, upload socket එක නවත්වලා Chrome process එක close කරලා temp files clear කරන graceful shutdown handler එකක් එකතු කරලා තියෙනවා.
- Process එක hard-kill වුණත් ඊළඟ startup එකේ කලින් PM2 id එකේ temp folder එක wipe කරනවා. PM2 id එක වෙනස් වී තිබුණොත් PID මගින් dead bot instance folder එක හඳුනාගෙන ඉවත් කරනවා.
- Chrome detached process එකක් orphan වී තිබුණොත්, එහි `--user-data-dir` එක මේ Bot 1 temp root එකටම අයත් බව `/proc` හරහා තහවුරු කරලා පමණක් එහි process group එක kill කරනවා. වෙනත් Chrome/browser හෝ `wa-bot-2` process මකා දමන්නේ නැහැ.
- Chrome disk cache 16 MB සහ media cache 8 MB ලෙස cap කරනවා.
- Chrome browser එකට video file එකක් `~/Downloads` තුළ save කරන්න නොදෙන්න CDP `Browser.setDownloadBehavior: deny` (පැරණි Chromium සඳහා Page-domain fallback) යොදනවා. Resolver එකට අවශ්‍ය වන්නේ signed URL එක හඳුනාගැනීම පමණයි; වෙනම video copy එකක් Chrome මඟින් download විය යුතු නැහැ.
- පරණ versions නිසා `~/Downloads` තුළ ඉතිරි වූ files restart/startup cleanup එකේදී සීමිතව ඉවත් කරනවා: නම තුළ `CineSubz` තියෙන top-level video files (`mp4/mkv/webm/m4v/avi/mov`) සහ `Unconfirmed <number>.crdownload` partial Chrome files පමණයි. `CineSubz` නම ඇති `.crdownload`, `.part`, `.download` partial files ද ඉවත් කරනවා. අනෙක් Downloads files, folders සහ symlinks මකන්නේ නැහැ. වෙනත් process එකක් තවමත් open කරගෙන සිටින matching file එකක් ද මකා නොදමා skip කරනවා.
- Bot 1 PM2 log files දෙක පමණක් rotate කරන script එකක් එකතු කරලා තියෙනවා. PM2-global logrotate module එකක් install කරන්නේ නැහැ.
- WhatsApp `session/`, `.env`, `node_modules/`, source files හෝ වෙනත් app folders delete කරන්නේ නැහැ.

මෙය `~/Downloads` cleanup සම්බන්ධ v7.5.1 fix එකයි. කලින් output එකේ පෙනුණු `CineSubz` නමින් තිබුණු video files සහ `Unconfirmed 581857.crdownload` වැනි Chrome partial file එක default Downloads folder එකේ තිබුණු නිසා `temp/instance-pm2-1/` reset එකෙන් ඒවාට ළඟා වුණේ නැහැ. දැන් ඒ legacy pattern පමණක් cleanup කරනවා.

## Update කරන පියවර

1. දැනට active download/upload එකක් ඉවර වෙන තුරු ඉන්න. WhatsApp `.q` මඟින් queue එක හිස් බව බලන්න.
2. ZIP එක extract කරලා project files replace කරන්න. `.env`, `session/`, `node_modules/`, `temp/`, `.git/` overwrite කරන්න එපා.
3. Ubuntu terminal එකේ:

```bash
cd ~/Oska-x-whatsApp-bot
npm test
```

සියලු tests pass වුණොත් පමණක් Bot 1 restart කරන්න:

```bash
pm2 restart wa-bot --kill-timeout 30000 --update-env
pm2 save
pm2 status
```

`--kill-timeout 30000` එකෙන් PM2 හට shutdown cleanup සඳහා 30 seconds දෙනවා. PM2 default එක 1600 ms පමණක් නිසා මෙය යොදන එක වැදගත්. මෙය `wa-bot` නමැති process එකට පමණයි.

## Bot 1 log rotation (වෙනත් apps වලට බලපෑමක් නැහැ)

```bash
cd ~/Oska-x-whatsApp-bot
bash scripts/setup-wa-bot-logrotate.sh
```

මෙය `~/.pm2/logs/wa-bot-out.log` සහ `wa-bot-error.log` දෙක පමණක් සෑම මිනිත්තු 5කට වරක් පරීක්ෂා කර 10 MB ඉක්මවූ විට rotate කරනවා. `wa-bot-2` සහ `tipiz-admin` log files වෙනස් කරන්නේ නැහැ.

## Cleanup verify කිරීම

Bot එක online වූ පසු:

```bash
pm2 status
du -sh ~/Oska-x-whatsApp-bot/temp/instance-* 2>/dev/null
find ~/Oska-x-whatsApp-bot/temp/instance-* -type f -printf '%s %p\n' 2>/dev/null | sort -nr | head -20
```

Restart cleanup අවසානයේ `.owner.json` හැර downloads, Baileys encrypted temp හෝ Chrome cache files ඉතිරි නොවිය යුතුයි. WhatsApp session එක වෙනම `session/` folder එකේ තිබෙන නිසා login එක රැකෙනවා.

---


මෙම update එක CineSubz Season processing, queue/progress visibility, WhatsApp upload timeout handling සහ group completion messages යාවත්කාලීන කරයි. Update කිරීමට පෙර දැනට ක්‍රියාත්මක download/upload jobs අවසන් වන තුරු ඉන්න. `.env` හෝ `session/` folder එක overwrite/delete කරන්න එපා. එකම `session/` folder එකට PM2 processes දෙකක් run කරන්න එපා; ඒවාට වෙන වෙනම in-memory queues තියෙන නිසා `.q` වෙනත් process එකේ queue එක පෙන්විය හැකියි.


## v7.4.2 test temp isolation fix

`npm test` හි අවසන් `queue snapshot always exposes the active resolver and waiting jobs` test එකේ `ENOENT` error එක හදලා තියෙනවා. එම test එක reusable HTTP source file එක `os.tmpdir()` යටතේ සාදලා තිබුණා. Bot එක `lib/temp.js` තුළ `TMPDIR` එක `baileys-tmp/` වෙත යොමු කරන නිසා media upload cleanup එක test server එකට තවම අවශ්‍ය source file එක මකා දමන්න පුළුවන් වුණා.

දැන් `scripts/run-tests.js` මඟින් `TEST_FIXTURE_TMPDIR` නමින් වෙනම test fixture folder එකක් සාදනවා. ඒක `baileys-tmp/` වලින් පිටත නිසා upload cleanup එකෙන් test source files මැකෙන්නේ නැහැ. Test run එක අවසන් වූ පසු isolated test root එක සමඟ fixtures ද ඉවත් වෙනවා. මේක test harness එකේ වෙනසක් පමණයි; WhatsApp session, Baileys version හෝ bot media runtime එක වෙනස් කරන්නේ නැහැ.

## v7.4 Speed + Baileys 7.3.0 update

- Baileys version එක `7.0.0` සිට `7.3.0` stable release එකට update කරලා තියෙනවා. WhatsApp connection/session files වෙනස් කිරීමට පෙර `session/` folder එක backup කරන්න. Update කරනකොට `session/` delete හෝ overwrite කරන්න එපා.
- Signal key files නැවත නැවත disk එකෙන් කියවන එක අඩු කරන්න `makeCacheableSignalKeyStore` එක එකතු කරලා තියෙනවා. මෙය disk I/O අඩු කරන in-memory cache එකක් නිසා සුළු RAM ප්‍රමාණයක් භාවිත කරනවා.
- Season එකක දැනට තියෙන episode එක WhatsApp upload වෙන අතරතුර ඊළඟ episode එක පමණක් download වෙනවා. WhatsApp uploads දෙකක් එකවර සිදුවන්නේ නැහැ. Episode order එක වෙනස් වෙන්නේ නැහැ.
- එක් episode එකකට වෙනම temp workspace එකක්. Current upload cleanup එකෙන් prefetch කරපු next episode එක මැකෙන්නේ නැහැ.
- `chrome-tmp/` සහ `baileys-tmp/` folders වෙන් කරලා තියෙන නිසා upload temp cleanup එකෙන් prefetch Chrome profile එක delete වෙන්නේ නැහැ.
- Prefetch disable කරන්න `SEASON_PREFETCH=0` environment variable එක යොදන්න. Default එක enabled.

### Disk + PM2 Logs cleanup update

Media job එකක් success/fail/cancel වුණාම source video එකත් Baileys encrypted upload temp files ටිකත් delete කරනවා. දැන් temp folder එකට owner PID marker එකක් දානවා. VPS restart/crash එකකින් ඉතිරි වුණු folder එකක owner process එක තවම run වෙනවා නම් ඒක delete කරන්නේ නැහැ; dead process එකක folder එක පමණක් startup එකේ ඉවත් කරනවා. පරණ version එකේ PID නම folder වල PID එක process list එකෙන් පරීක්ෂා කරනවා; PID එකක් verify කරන්න බැරි ownerless PM2 folders ආරක්ෂාවට delete කරන්නේ නැහැ.

PM2 logs සඳහා මෙම release එක Bot 1-only log rotation script එකක් ලබාදෙනවා: `bash scripts/setup-wa-bot-logrotate.sh`. එය `wa-bot-out.log` සහ `wa-bot-error.log` පමණක් 10 MB ඉක්මවූ විට rotate කරනවා. `pm2-logrotate` global module එක භාවිත කරන්නේ නැහැ; ඒ නිසා `wa-bot-2` සහ `tipiz-admin` logs නොවෙනස්ව පවතිනවා.

### Media cleanup update

දැන් සෑම media job එකක්ම WhatsApp upload එක අවසන් වූ පසු (හෝ fail/cancel වූ පසු) downloaded source file එක සහ Baileys/OS temporary upload files දෙකම automatic ලෙස delete කරනවා. CineSubz job එකක් නම් Chrome process එකත් close කරලා එහි temporary profile එක ඉවත් කරලා පසුව temp folders clear කරනවා. Completed task references release කරලා Node.js GC එකත් request කරනවා. `session/` folder එකට කිසිම වෙනසක් කරන්නේ නැහැ. Linux/Node allocator එක freed RAM නැවත භාවිතයට තබාගත හැකි නිසා `.sys` එකේ RSS අගය හැම upload එකකින්ම file size එකට සමාන ලෙස අඩුවීම සහතික කළ නොහැකියි.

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


### PM2 memory cleanup flag

VPS එකේ bot එක දැනට PM2 හරහා `index.js` direct run කරනවා නම් explicit V8 GC enable කරන්න PM2 app එක එක වරක් recreate කරන්න. දැනට bot එකේ queue එක හිස් බව `.q` මඟින් තහවුරු කරලා, VPS terminal එකෙන්:

```bash
pm2 delete wa-bot
cd ~/Oska-x-whatsApp-bot
CHROME_NO_SANDBOX=1 pm2 start index.js --name wa-bot --time --node-args="--expose-gc"
pm2 save
pm2 status
```

මේක WhatsApp session folder එක delete කරන්නේ නැහැ. `session/` එක අත නොතබන්න.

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
cp -a index.js config.js handlers lib test package.json README.md "$BACKUP/"
if [ -f package-lock.json ]; then cp -a package-lock.json "$BACKUP/"; fi
if [ -d session ]; then cp -a session "$BACKUP/"; fi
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

`package-lock.json` එක දැනටමත් තිබේ නම් එය backup එකේ තබාගන්න. නව package.json අනුව npm install එකෙන් lock file එක update වෙනවා.

```bash
if [ -f package-lock.json ]; then cp package-lock.json "$HOME/package-lock-before-cinesubz-v7-$(date +%Y%m%d-%H%M%S).json"; fi
```

ඉන්පසු:

```bash
git pull --ff-only
npm install --omit=dev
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
pm2 restart wa-bot --kill-timeout 30000 --update-env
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
npm install --omit=dev
pm2 restart wa-bot --kill-timeout 30000 --update-env
```

`session/` folder එක delete කරන්න එපා. එය WhatsApp pairing credentials තබාගන්නා folder එකයි.


## Test runner isolation fix (v7.4.1)

`npm test` දැන් `test/` folder එකේ `*.test.js` files පමණක් run කරනවා. Tests සඳහා `/tmp` යටතේ වෙනම temporary folder එකක් හදන නිසා Chrome `SingletonCookie` වගේ runtime entries test files ලෙස scan වෙන්නේ නැහැ. ඒ වගේම running PM2 bot එකේ `temp/instance-pm2-*` folder එක test cleanup එකෙන් touch වෙන්නේ නැහැ. Tests අවසන් වූ පසු test temporary folder එකත් remove කරනවා.
