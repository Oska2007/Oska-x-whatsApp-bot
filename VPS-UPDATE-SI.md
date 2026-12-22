# WhatsApp Bot v8.0 — VPS Update (සිංහල)

මෙම version එකේ ප්‍රධාන වෙනස: **එක් file එකක් upload/send අවසන් වූ වහාම එම job එකේ download file සහ Baileys encrypted upload temp files ඉවත් කරලා ඊළඟ queue file එක පටන් ගන්නවා.** Season එකේ files සියල්ල අවසන් වන තුරු කලින් files disk එකේ තබන්නේ නැහැ.

## Update කරන්න කලින්

දැනට Download/Upload වෙන job එක අවසන් වීමට දෙන්න. Duplicate PM2 process එකක් හෝ එකම WhatsApp `session/` එක භාවිත කරන `wa-bot-2` වැනි process එකක් තිබේ නම් මුලින් එය හඳුනාගන්න:

```bash
pm2 status
pm2 show wa-bot
pm2 show wa-bot-2
```

එකම `session/` folder එකට processes දෙකක් එකවර run කරන්න එපා.

## 1. VS Code / GitHub Update

Updated ZIP එක extract කරලා ඔයාගේ cloned repo folder එකට source files copy/replace කරන්න. `.git`, `.env`, `session/`, `node_modules/` copy/replace කරන්න එපා. ඉන්පසු PC එකේ:

```powershell
npm install
npm test
git add -A
git status
git commit -m "Clean per-file WhatsApp upload temporary files"
git push origin main
```

`git status` තුළ `.env` හෝ session credentials commit වෙන්න යනවා නම් නවත්වන්න.

## 2. VPS එකට Pull කරන්න

```bash
cd ~/Oska-x-whatsApp-bot
pm2 stop wa-bot
git pull --ff-only
npm ci --omit=dev
npm test
```

Tests pass වුණොත්:

```bash
pm2 restart wa-bot --update-env
pm2 status
pm2 logs wa-bot --lines 100
```

`wa-bot-2` එක වෙනම WhatsApp session එකක් නම් අවශ්‍ය නම් ඒක වෙනම update කරන්න. එකම session එකට duplicate process දෙකක් run කරන්න එපා.

## 3. Disk එක දැන්ම පිරිසිදු කරගන්න (පරණ files)

පරණ version එකේ temp files වෙනත් folder එකක හෝ කලින් PM2 id එකක ඉතිරි වෙලා තියෙන්න පුළුවන්. පළමුව usage බලන්න:

```bash
cd ~/Oska-x-whatsApp-bot
df -h
du -h -d 3 temp 2>/dev/null | sort -h | tail -30
sudo du -h -d 1 /tmp 2>/dev/null | sort -h | tail -20
```

`pm2 show wa-bot` output එකෙන් PM2 id එක සටහන් කරගන්න. `wa-bot` නවත්වලා, **එම නවතා ඇති process එකට අයත් බව තහවුරු කළ** `temp/instance-pm2-N` folder එක පමණක් ඉවත් කරන්න (`N` වෙනුවට PM2 id එක):

```bash
pm2 stop wa-bot
# N වෙනුවට pm2 show wa-bot output එකේ ID එක දාන්න
du -sh "temp/instance-pm2-N" 2>/dev/null
rm -rf -- "temp/instance-pm2-N"
```

`/tmp` සම්පූර්ණයෙන් හෝ `temp/` මුළු folder එකම delete කරන්න එපා. වෙනත් PM2 instance එකක files ඉවත් විය හැකියි. `session/` සහ `.env` කිසිවිටෙක delete කරන්න එපා.

ඊළඟට bot එක නැවත start කරන්න:

```bash
pm2 restart wa-bot --update-env
```

## 4. v8.0 එකෙන් automatic cleanup වෙන්නේ මෙහෙමයි

1. එක් file එක `temp/instance-pm2-N/downloads/` වෙත stream කරලා download කරනවා.
2. WhatsApp upload එකට අවශ්‍ය Baileys encrypted temp files `baileys-tmp/` තුළට දානවා.
3. එක් destination එකකට media send අවසන් වූ පසු Baileys temp files clear කරනවා. Upload fail/retry වුණත් ඊළඟ retry එකට පෙර cleanup කරනවා.
4. JID කිහිපයකට relay කරන විට original downloaded file එක අවශ්‍ය වන තුරු තබනවා. සියලු destinations අවසන් වූ පසු original file එක ඉවත් කරනවා.
5. `finally` block එකේ downloads සහ baileys-tmp දෙකේම ඉතිරි files/folders ඉවත් කරනවා.
6. ඒ cleanup අවසන් වූ පසු ඊළඟ queue file එක පටන් ගන්නවා.

Chrome browser profile එක වෙනම `cinesubz-browser/` folder එකකයි. Upload එකෙන් පසු එය මකන්නේ නැහැ; active Chrome session එකට අවශ්‍ය නිසා. `.restart` සහ process startup එකේදී එම PM2 instance එකේ profile එකත් clear වෙනවා.

## 5. Test කරන්න

පළමුව තනි පොඩි file එකක් යවලා logs බලන්න:

```bash
pm2 logs wa-bot --lines 100
```

එක් එක් item එක අවසානයේ මෙවැනි log එකක් පෙනෙන්න ඕනේ:

```text
[Temp cleanup] <filename>: removed <size> of temporary data before next queue item.
```

Cleanup කිරීමේදී error එකක් තිබුණොත් `[Temp cleanup]` warning එක logs වල පෙන්වයි.

ඉන්පසු Season files 2–3ක් සහ JID දෙකකට test කරන්න. `df -h` සහ පහත command එකෙන් bot temp usage එක බලන්න:

```bash
du -h -d 3 ~/Oska-x-whatsApp-bot/temp | sort -h | tail -20
```

## 6. වැදගත් සීමාව

Upload එක සම්පූර්ණ වීමට පෙර source/encrypted file මකන්න බැහැ. ඒ නිසා upload එක ක්‍රියාත්මක වන කාලයේදී original file එක සහ encrypted temp copy එක දෙකම disk එකේ තිබිය හැකියි. Upload එක complete/fail වුණ වහාම ඒ temporary copies ඉවත් කරනවා. 1.2GB file එකකට upload අතරතුර ආසන්න 2.7GB free disk space තබාගන්න.

Hard kill / power failure එකකදී running `finally` cleanup එක ක්‍රියාත්මක නොවිය හැකියි. ඊළඟ startup එකේ එම PM2 id එකේ temp root එක clear කරනවා. PM2 id එක වෙනස් වී ඇත්නම් පරණ `instance-pm2-*` folder එක manual ලෙස හඳුනාගෙන පිරිසිදු කළ යුතුයි.
