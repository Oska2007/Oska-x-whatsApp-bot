# WhatsApp Bot v6 – VPS Update Guide (සිංහල)

මෙම update එක CineSubz Season processing, HTML file validation, one-upload media relay සහ destination completion summaries යාවත්කාලීන කරයි. Update කිරීමට පෙර දැනට ක්‍රියාත්මක download/upload jobs අවසන් වන තුරු ඉන්න. `.env` හෝ `session/` folder එක overwrite/delete කරන්න එපා.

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
- Destination JID/group වලට files අතරතුර progress/error/caption messages යවන්නේ නැහැ. Season එක අවසානයේ එක් එක් destination එකට `Complete Season N` හෝ partial summary එකක් සහ එම chat එකට ලැබුණු file ගණන යවනවා. Request කළ chat එක destination එකක් නොවේ නම් ඒකටත් මුළු ප්‍රතිඵල සහ technical failure details සහිත consolidated summary එකක් යවනවා.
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
cp -a index.js config.js handlers lib test package.json package-lock.json README.md "$BACKUP/"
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

Destination JID/group වලට episodes `S02E01 - ...`, `S02E02 - ...` ලෙස පිළිවෙළට ලැබෙනවා. පළමු JID එකට media upload එක කළ පසු ඉතිරි JID/group වලට එම media payload එක forwarding metadata නැතිව relay කරනවා; සාමාන්‍ය `Forwarded` tag එකක් නොදැමීමට එය සකස් කරලා තියෙනවා. Relay එක fail වුණොත් අදාළ chat එකට direct upload fallback එකක් යනවා. Files අතරතුර captions, quoted messages, progress හෝ per-episode error messages යවන්නේ නැහැ. Season එක අවසානයේ එක් එක් destination JID/group එකට `Complete Season 2 delivered` හෝ partial result එකක් සහ තමන්ට ලැබුණු file ගණන යවනවා. Request කළ මුල් chat එක destination list එකේ නැත්නම් එයටත් consolidated summary එකක් ලැබෙනවා.

## 6. HTML files හෝ CineSubz final URL timeout ආවොත්

HTML/error page response එකක් ලැබුණොත් එය send නොකර remove කර fresh URL එකක් retry කරනවා. Opaque download URLs හඳුනාගැනීමට Chrome network response එකේ media-like headers ද සලකනවා; නමුත් upload කිරීමට පෙර bytes signature එක අනිවාර්යයෙන් පරීක්ෂා කරනවා. Destination upload එකක transient socket/network error එකක් වුණොත් send attempts 3ක් දක්වා retry කරනවා. එක් episode එකක් retry attempts ඉවර වූ පසුත් resolve නොවුණොත් bot එක ඒ episode එක skip කරලා ඊළඟ එකට යනවා. අවසාන summary එකේ `Download links could not be resolved after retries` යටතේ episode number පෙන්වනවා.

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
