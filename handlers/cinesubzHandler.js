import {
    extractCineSubzUrl,
    getMovieInfo,
    getEpisodeInfo,
    getTvShowInfo,
    getTvSeasonInfo
} from '../lib/cinesubz.js';
import { resolveCineSubzFinalUrl } from '../lib/cinesubzResolver.js';
import { getFileMetaData, formatBytes, cleanFileName } from '../lib/utils.js';
import { downloadQueue, processQueue, checkDownloadDiskCapacity, isShuttingDown } from '../lib/downloader.js';

const SELECTION_TTL_MS = 10 * 60 * 1000;
const pendingSelections = new Map();

const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, state] of pendingSelections) {
        if (state.expiresAt <= now) pendingSelections.delete(key);
    }
}, 60_000);
cleanupTimer.unref?.();

function numberEmoji(number) {
    return NUMBER_EMOJIS[number - 1] || `${number}.`;
}

function padEpisode(number) {
    return String(number).padStart(2, '0');
}

export function orderSeasonItems(items) {
    return [...(items || [])].sort((a, b) => Number(a.episode) - Number(b.episode));
}

function shortError(error) {
    return String(error?.message || error || 'Unknown error').replace(/\s+/g, ' ').slice(0, 180);
}

function episodeList(numbers) {
    const visible = numbers.slice(0, 8).map((number) => `E${padEpisode(number)}`);
    if (numbers.length > visible.length) visible.push(`+${numbers.length - visible.length} more`);
    return visible.join(', ');
}

/**
 * In group chats, keep each sender's menu separate. In DMs the chat itself
 * is the natural key.
 */
export function getCinesubzConversationKey(from, msg) {
    if (!from.endsWith('@g.us')) return from;
    return `${from}:${msg?.key?.participant || msg?.participant || ''}`;
}

function remember(key, state) {
    pendingSelections.set(key, {
        ...state,
        expiresAt: Date.now() + SELECTION_TTL_MS
    });
}

function peek(key) {
    const state = pendingSelections.get(key);
    if (!state) return null;
    if (state.expiresAt <= Date.now()) {
        pendingSelections.delete(key);
        return null;
    }
    return state;
}

function parseSelection(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    if (/^0$/.test(trimmed) || /^cancel$/i.test(trimmed)) return 0;

    // Accept plain numbers as well as keycap replies such as 1️⃣.
    if (trimmed.length <= 5) {
        const digits = trimmed.replace(/[^0-9]/g, '');
        if (digits && Number(digits) > 0) return Number(digits);
    }

    return null;
}

/**
 * Normalize a phone number or supported WhatsApp JID for season delivery.
 * We deliberately reject broadcast/newsletter JIDs and arbitrary domains.
 */
export function normalizeDeliveryJid(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;

    if (/^\+?[1-9]\d{6,14}$/.test(raw)) {
        return `${raw.replace(/\D/g, '')}@s.whatsapp.net`;
    }

    const phoneJid = raw.match(/^(\d{7,20})(?::\d+)?@(s\.whatsapp\.net|lid)$/i);
    if (phoneJid) return `${phoneJid[1]}@${phoneJid[2].toLowerCase()}`;

    const groupJid = raw.match(/^([\d-]{5,40})@g\.us$/i);
    if (groupJid) return `${groupJid[1]}@g.us`;

    return null;
}

/**
 * Numeric selection syntax:
 *   2                         -> deliver into the current chat
 *   9477xxxxxxx 2             -> deliver media to that phone's WhatsApp JID
 *   9477xxxxxxx@s.whatsapp.net 2 -> deliver media to the supplied JID
 */
export function parseSelectionReply(text) {
    const parts = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 1) {
        const selection = parseSelection(parts[0]);
        return selection === null ? null : { selection, deliveryJid: null };
    }
    if (parts.length === 2) {
        const deliveryJid = normalizeDeliveryJid(parts[0]);
        const selection = parseSelection(parts[1]);
        if (!deliveryJid || selection === null) return null;
        return { selection, deliveryJid };
    }
    return null;
}

function seasonFileName(sourceName, season, episode) {
    const prefix = `S${padEpisode(season)}E${padEpisode(episode)} - `;
    const safeName = cleanFileName(sourceName || 'episode');
    if (safeName.startsWith(prefix)) return safeName;

    const extMatch = safeName.match(/(\.[a-z0-9]{2,8})$/i);
    const extension = extMatch?.[1] || '';
    const base = extension ? safeName.slice(0, -extension.length) : safeName;
    const safeBase = cleanFileName(`${prefix}${base}`).slice(0, Math.max(1, 175 - extension.length));
    return `${safeBase}${extension}`;
}

function formatQualityMenu(info) {
    const icon = info.kind === 'movie' ? '🎬' : '📺';
    const lines = [
        `${icon} *${info.title}*`,
        '',
        '*Select a quality.* Reply with its number:',
        ''
    ];

    info.options.forEach((option, index) => {
        lines.push(`${numberEmoji(index + 1)} ${option.label}`);
    });

    lines.push('', '_Reply 0 to cancel._');
    return lines.join('\n');
}

function formatSeasonQualityMenu(info) {
    const lines = [
        `📺 *${info.title}*`,
        `📀 *Season ${info.season}* • ${info.totalEpisodes} episodes`,
        '',
        '*Select a quality for all episodes.* Reply with its number:',
        '_Owner: put the destination phone/JID before the quality number to send media only, e.g. 94771234567 2._',
        ''
    ];

    info.qualities.forEach((quality, index) => {
        const availability = quality.coverage === quality.totalEpisodes
            ? `all ${quality.totalEpisodes} episodes`
            : `${quality.coverage}/${quality.totalEpisodes} episodes • missing ${episodeList(quality.missingEpisodes)}`;
        lines.push(`${numberEmoji(index + 1)} ${quality.label} — ${availability}`);
    });

    lines.push('', '_Reply 0 to cancel._');
    return lines.join('\n');
}

function formatSeasonsMenu(show) {
    const lines = [
        `📺 *${show.title}*`,
        '',
        '*Select a season.* Reply with its number:',
        '_Owner: put the destination phone/JID before the season number, e.g. 94771234567 1._',
        ''
    ];

    show.seasons.forEach((season, index) => {
        lines.push(`${numberEmoji(index + 1)} Season ${season.season} — ${season.episodeCount} episodes`);
    });

    lines.push('', '_Reply 0 to cancel._');
    return lines.join('\n');
}

async function react(sock, from, msg, emoji) {
    try {
        await sock.sendMessage(from, { react: { text: emoji, key: msg.key } });
    } catch {
        // A failed reaction must never interrupt the actual download flow.
    }
}

async function reply(sock, from, msg, text) {
    return sock.sendMessage(from, { text }, { quoted: msg });
}

async function queueSingleChoice(sock, from, msg, state, choice) {
    if (isShuttingDown()) return;
    await reply(
        sock,
        from,
        msg,
        `⏳ *Preparing download...*\n\n${state.source === 'episode' ? '📺' : '🎬'} *${state.title}*\n🎞 *Quality:* ${choice.quality}`
    );

    let finalUrl;
    let metadata;
    try {
        finalUrl = await resolveCineSubzFinalUrl(choice.url);
        if (isShuttingDown()) return;
        metadata = await getFileMetaData(finalUrl);
        if (isShuttingDown()) return;
    } catch (error) {
        if (isShuttingDown()) return;
        console.error(`CineSubz resolve error (${state.title} ${choice.quality}):`, error.message || error);
        await react(sock, from, msg, '❌');
        await reply(sock, from, msg, `❌ *Could not prepare the download.*\n\n${shortError(error)}`);
        return;
    }

    if (isShuttingDown()) return;
    const disk = await checkDownloadDiskCapacity(metadata.sizeInBytes);
    if (!disk.sufficient) {
        await react(sock, from, msg, '❌');
        await reply(
            sock,
            from,
            msg,
            `❌ *Not Enough Disk Space*\n\n📄 *File:* ${metadata.fileName}\n📊 *Size:* ${metadata.fileSize}\n💽 *Free Disk:* ${formatBytes(disk.freeBytes)}\n🛡️ *Required (including safety reserve):* ${formatBytes(disk.requiredBytes)}\n\n_Delete old files or increase VPS storage, then try again._`
        );
        return;
    }

    if (isShuttingDown()) return;
    downloadQueue.push({
        url: finalUrl,
        from,
        msg,
        fileName: metadata.fileName,
        fileSize: metadata.fileSize,
        sizeInBytes: metadata.sizeInBytes,
        status: 'pending'
    });

    const position = downloadQueue.length;
    console.log(
        `[CineSubz] queued "${metadata.fileName}" (${metadata.fileSize}) for ${from} at position ${position}`
    );

    await reply(
        sock,
        from,
        msg,
        `📥 *Added to Queue*\n\n📄 *File:* ${metadata.fileName}\n📊 *Size:* ${metadata.fileSize}\n🔢 *Queue Position:* ${position}\n\n_The file will be sent here automatically when it finishes._`
    );
    processQueue(sock);
}

async function queueSeasonChoice(sock, from, msg, state, choice) {
    if (isShuttingDown()) return;

    // The queue is FIFO. Sort once and enqueue in episode order. Resolve each
    // short-lived CineSubz URL only when its episode reaches the front of the
    // queue, not while preparing the whole season. This avoids signed links
    // expiring while earlier episodes are being downloaded/uploaded.
    const items = orderSeasonItems(choice.items);
    const destinationJid = state.deliveryJid || from;
    const unavailableEpisodes = [...new Set(choice.missingEpisodes || [])].sort((a, b) => a - b);
    const scrapeFailedSet = new Set((state.scrapeFailures || []).map((item) => Number(item.episode)));
    const pageFailedEpisodes = unavailableEpisodes.filter((number) => scrapeFailedSet.has(number));
    const qualityMissingEpisodes = unavailableEpisodes.filter((number) => !scrapeFailedSet.has(number));

    if (items.length === 0) {
        await reply(sock, from, msg, [
            `⚠️ *Season ${state.season} could not be queued.*`,
            '',
            `📺 *${state.title}*`,
            `No episode has a ${choice.label} download link on CineSubz.`,
            pageFailedEpisodes.length ? `Episode pages unavailable: ${episodeList(pageFailedEpisodes)}.` : ''
        ].filter(Boolean).join('\n'));
        return;
    }

    const disk = await checkDownloadDiskCapacity(0);
    if (!disk.sufficient) {
        await reply(sock, from, msg,
            `❌ *Not enough disk space to start this season.*\n\n` +
            `💽 Free: ${formatBytes(disk.freeBytes)}\n` +
            `🛡️ Keep at least ${formatBytes(disk.requiredBytes)} free, including the safety reserve.`
        );
        return;
    }

    const batch = {
        title: state.title,
        season: state.season,
        quality: choice.label,
        totalEpisodes: state.totalEpisodes,
        queuedCount: items.length,
        succeeded: 0,
        failed: 0,
        remaining: items.length,
        from,
        msg,
        deliveryJid: destinationJid,
        unavailableEpisodes: qualityMissingEpisodes,
        pageFailedEpisodes,
        resolveFailedEpisodeNumbers: [],
        deliveryFailedEpisodeNumbers: [],
        cancelled: false,
        reported: false
    };

    items.forEach((item) => {
        const baseName = `${state.title} ${choice.quality || choice.label}.mp4`;
        const fileName = seasonFileName(baseName, state.season, item.episode);
        const task = {
            // This is the CineSubz intermediate page. downloader.js resolves
            // it just before each download, with retry/fresh-browser handling.
            url: item.url,
            resolveUrl: () => resolveCineSubzFinalUrl(item.url),
            from,
            deliveryJid: destinationJid,
            msg,
            fileName,
            preserveFileName: false,
            fileSize: 'Unknown until download',
            sizeInBytes: 0,
            seasonNumber: state.season,
            episodeNumber: item.episode,
            batch,
            status: 'pending'
        };
        downloadQueue.push(task);
        console.log(
            `[CineSubz] queued S${padEpisode(state.season)}E${padEpisode(item.episode)} ` +
            `(${choice.quality || choice.label}) for delivery to ${destinationJid}`
        );
    });

    const firstPosition = Math.max(1, downloadQueue.length - items.length + 1);
    await react(sock, from, msg, '✅');
    await reply(sock, from, msg, [
        `📥 *Season ${state.season} added to the download queue.*`,
        '',
        `📺 *${state.title}*`,
        `🎞 Quality: ${choice.label}`,
        `📦 Files in queue: ${items.length}/${state.totalEpisodes}`,
        `🔢 First queue position: ${firstPosition}`,
        state.deliveryJid ? `📤 Media destination: ${destinationJid}` : '',
        '_Episodes will be resolved, downloaded and sent one by one in ascending episode order._',
        '_The destination receives media files only. Final status is sent to this chat._'
    ].filter(Boolean).join('\n'));

    processQueue(sock);
}
async function handleLink(sock, msg, from, key, parsed) {
    if (isShuttingDown()) return;
    pendingSelections.delete(key);
    await react(sock, from, msg, '🔍');

    try {
        if (parsed.kind === 'movie' || parsed.kind === 'episode') {
            const info = parsed.kind === 'movie'
                ? await getMovieInfo(parsed.url)
                : await getEpisodeInfo(parsed.url);
            if (isShuttingDown()) return;

            remember(key, {
                kind: 'quality',
                source: info.kind,
                title: info.title,
                choices: info.options
            });

            await reply(sock, from, msg, formatQualityMenu(info));
            return;
        }

        const show = await getTvShowInfo(parsed.url);
        if (isShuttingDown()) return;

        if (parsed.season !== null) {
            const info = await getTvSeasonInfo(parsed.url, parsed.season, show);
            if (isShuttingDown()) return;
            remember(key, {
                kind: 'quality',
                source: 'tv',
                title: info.title,
                season: info.season,
                totalEpisodes: info.totalEpisodes,
                scrapeFailures: info.scrapeFailures || [],
                choices: info.qualities
            });
            await reply(sock, from, msg, formatSeasonQualityMenu(info));
            return;
        }

        if (show.seasons.length === 1) {
            const info = await getTvSeasonInfo(parsed.url, show.seasons[0].season, show);
            if (isShuttingDown()) return;
            remember(key, {
                kind: 'quality',
                source: 'tv',
                title: info.title,
                season: info.season,
                totalEpisodes: info.totalEpisodes,
                scrapeFailures: info.scrapeFailures || [],
                choices: info.qualities
            });
            await reply(sock, from, msg, formatSeasonQualityMenu(info));
            return;
        }

        remember(key, {
            kind: 'season',
            showUrl: parsed.url,
            title: show.title,
            seasons: show.seasons,
            episodes: show.episodes
        });
        await reply(sock, from, msg, formatSeasonsMenu(show));
    } catch (error) {
        if (isShuttingDown()) return;
        console.error('CineSubz link error:', error.message || error);
        pendingSelections.delete(key);
        await react(sock, from, msg, '❌');
        await reply(
            sock,
            from,
            msg,
            `❌ *Could not load this CineSubz link.*\n\n${shortError(error)}\n\nPlease check the link and send it again.`
        );
    }
}

async function handleSeasonSelection(sock, msg, from, key, state, index, deliveryJid = null) {
    if (isShuttingDown()) return;
    const season = state.seasons[index];
    pendingSelections.delete(key);
    await react(sock, from, msg, '⏳');
    await reply(
        sock,
        from,
        msg,
        `⏳ Loading *Season ${season.season}* (${season.episodeCount} episodes) and available qualities...`
    );

    try {
        const info = await getTvSeasonInfo(state.showUrl, season.season, {
            kind: 'tv', url: state.showUrl, title: state.title,
            seasons: state.seasons, episodes: state.episodes || []
        });
        if (isShuttingDown()) return;
        remember(key, {
            kind: 'quality',
            source: 'tv',
            title: info.title,
            season: info.season,
            totalEpisodes: info.totalEpisodes,
            scrapeFailures: info.scrapeFailures || [],
            choices: info.qualities,
            deliveryJid: deliveryJid || state.deliveryJid || null
        });
        await reply(sock, from, msg, formatSeasonQualityMenu(info));
    } catch (error) {
        if (isShuttingDown()) return;
        console.error('CineSubz season load error:', error.message || error);
        await react(sock, from, msg, '❌');
        await reply(
            sock,
            from,
            msg,
            `❌ *Could not load Season ${season.season}.*\n\n${shortError(error)}\n\nPlease send the link again to retry.`
        );
    }
}

/**
 * Handle .cine <CineSubz URL>, a bare CineSubz URL, or a numeric reply.
 * Returns true when the message belonged to this flow.
 */
export async function handleCineSubzMessage(sock, msg, from, textMessage, key, { isOwner = false } = {}) {
    if (isShuttingDown()) return true;
    const conversationKey = key || getCinesubzConversationKey(from, msg);
    const incomingText = String(textMessage || '').trim();
    const isCineCommand = /^\.cine(?:\s|$)/i.test(incomingText);
    const cinePayload = isCineCommand ? incomingText.replace(/^\.cine\s*/i, '').trim() : incomingText;
    const parsed = extractCineSubzUrl(cinePayload);

    if (isCineCommand && !parsed) {
        await reply(sock, from, msg, 'Use: `.cine https://cinesubz.net/movies/...` or `.cine https://cinesubz.net/tvshows/...`');
        return true;
    }

    if (parsed) {
        await handleLink(sock, msg, from, conversationKey, parsed);
        return true;
    }

    const state = peek(conversationKey);
    if (!state) return false;

    const parsedReply = parseSelectionReply(textMessage);
    if (!parsedReply) return false;

    if (parsedReply.deliveryJid && !isOwner) {
        await reply(sock, from, msg, '⛔ Only the bot owner can send season files to another WhatsApp JID.');
        return true;
    }
    if (parsedReply.deliveryJid && state.kind === 'quality' && state.source !== 'tv') {
        await reply(sock, from, msg, 'ℹ️ JID delivery is currently supported for TV season downloads only.');
        return true;
    }

    const selection = parsedReply.selection;
    const deliveryJid = parsedReply.deliveryJid || state.deliveryJid || null;

    if (selection === 0) {
        pendingSelections.delete(conversationKey);
        await react(sock, from, msg, '✅');
        await reply(sock, from, msg, '❎ Selection cancelled.');
        return true;
    }

    const max = state.kind === 'season' ? state.seasons.length : state.choices.length;
    if (selection > max) {
        await reply(
            sock,
            from,
            msg,
            `⚠️ Invalid choice. Reply with a number from 1 to ${max}, or 0 to cancel.`
        );
        return true;
    }

    if (state.kind === 'season') {
        await handleSeasonSelection(sock, msg, from, conversationKey, state, selection - 1, deliveryJid);
        return true;
    }

    const choice = state.choices[selection - 1];
    pendingSelections.delete(conversationKey);
    const selectedState = { ...state, deliveryJid };
    await react(sock, from, msg, '⏳');

    try {
        if (state.source === 'tv') {
            await queueSeasonChoice(sock, from, msg, selectedState, choice);
        } else {
            await queueSingleChoice(sock, from, msg, selectedState, choice);
        }
    } catch (error) {
        if (isShuttingDown()) return true;
        console.error('CineSubz selection error:', error);
        pendingSelections.delete(conversationKey);
        await react(sock, from, msg, '❌');
        await reply(sock, from, msg, `❌ *Could not start the download.*\n\n${shortError(error)}`);
    }

    return true;
}

// Drop all interactive menus when a clean restart is requested.
export function clearCineSubzState() {
    pendingSelections.clear();
}

// Exported for tests.
export const __test = {
    pendingSelections,
    parseSelection,
    parseSelectionReply,
    normalizeDeliveryJid,
    orderSeasonItems,
    seasonFileName,
    formatQualityMenu,
    formatSeasonQualityMenu,
    formatSeasonsMenu
};
