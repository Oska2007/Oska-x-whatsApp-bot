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

function seasonEpisodeCaption(state, item, index, total, isCompleteSeason) {
    const heading = index === 0
        ? (isCompleteSeason ? `✅ *Complete Season ${state.season}*` : `📦 *Season ${state.season} — ${total} files*`)
        : `📀 *Season ${state.season}*`;
    return [
        `📺 *${state.title}*`,
        heading,
        `🎞 *Episode:* S${padEpisode(state.season)}E${padEpisode(item.episode)} (${index + 1}/${total})`
    ].join('\n');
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
        '_Owner can prefix a phone number/JID to route only the files, e.g. 94771234567 1._',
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
        '_Owner can prefix a phone number/JID to route only the files, e.g. 94771234567 1._',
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

    // Always enforce ascending episode order immediately before queueing. The
    // parser also sorts show links, but this protects us from later changes.
    const items = orderSeasonItems(choice.items);
    const missing = choice.missingEpisodes || [];
    const destinationJid = state.deliveryJid || from;

    let intro = `⏳ *Preparing ${items.length} episode${items.length === 1 ? '' : 's'}...*\n\n📺 *${state.title}* — Season ${state.season}\n🎞 *Quality:* ${choice.label}`;
    if (missing.length > 0) {
        intro += `\n\n⚠️ *Not available on CineSubz:* ${episodeList(missing)}`;
    }
    if (state.deliveryJid) {
        intro += `\n\n📤 *Media destination:* ${state.deliveryJid}\n_Only episode files will be sent to that JID. Menus and status updates remain in this chat._`;
    }
    intro += '\n\n_Files will be downloaded and sent one by one in episode order._';
    await reply(sock, from, msg, intro);

    const queued = [];
    const failed = [];

    // Resolve and preflight every link before starting the queue. This keeps
    // the season's episodes together and guarantees the queue insertion order.
    for (const item of items) {
        if (isShuttingDown()) break;

        try {
            const finalUrl = await resolveCineSubzFinalUrl(item.url);
            if (isShuttingDown()) break;
            const metadata = await getFileMetaData(finalUrl);
            if (isShuttingDown()) break;
            const disk = await checkDownloadDiskCapacity(metadata.sizeInBytes);
            if (isShuttingDown()) break;
            if (!disk.sufficient) {
                throw new Error(
                    `not enough disk space for ${metadata.fileSize}; free ${formatBytes(disk.freeBytes)}, ` +
                    `required ${formatBytes(disk.requiredBytes)} including the safety reserve`
                );
            }

            queued.push({
                ...item,
                url: finalUrl,
                fileName: seasonFileName(metadata.fileName, state.season, item.episode),
                fileSize: metadata.fileSize,
                sizeInBytes: metadata.sizeInBytes
            });
        } catch (error) {
            if (isShuttingDown()) break;
            console.error(
                `CineSubz episode error S${padEpisode(state.season)}E${padEpisode(item.episode)} (${state.title}):`,
                error.message || error
            );
            failed.push({ episode: item.episode, error: shortError(error) });
        }
    }

    if (isShuttingDown()) return;

    if (queued.length > 0) {
        const isCompleteSeason = queued.length === state.totalEpisodes &&
            missing.length === 0 && failed.length === 0;
        const batch = {
            title: state.title,
            season: state.season,
            quality: choice.label,
            totalEpisodes: state.totalEpisodes,
            queuedCount: queued.length,
            succeeded: 0,
            failed: 0,
            remaining: queued.length,
            from,
            msg,
            deliveryJid: destinationJid,
            cancelled: false,
            reported: false
        };

        queued.forEach((item, index) => {
            const task = {
                url: item.url,
                from,
                deliveryJid: destinationJid,
                msg,
                fileName: item.fileName,
                fileSize: item.fileSize,
                sizeInBytes: item.sizeInBytes,
                caption: seasonEpisodeCaption(state, item, index, queued.length, isCompleteSeason),
                preserveFileName: true,
                batch,
                status: 'pending'
            };
            downloadQueue.push(task);
            console.log(
                `[CineSubz] queued S${padEpisode(state.season)}E${padEpisode(item.episode)} ` +
                `"${item.fileName}" (${item.fileSize}) for ${destinationJid}`
            );
        });

        const position = downloadQueue.length - queued.length + 1;
        let summary = [
            '✅ *Season download queue updated*',
            '',
            `📺 *${state.title}*`,
            `📀 Season ${state.season}`,
            `🎞 Quality: ${choice.label}`,
            `📥 Queued: ${queued.length}/${state.totalEpisodes} episodes`,
            `🔢 First queue position: ${position}`,
            `📤 Destination: ${destinationJid}`,
            '_Episodes will be sent in ascending order (E01, E02, E03...)._'
        ].join('\n');

        if (missing.length > 0) {
            summary += `\n\n⚠️ *Not available on CineSubz:* ${episodeList(missing)}`;
        }
        await react(sock, from, msg, '✅');
        await reply(sock, from, msg, summary);
        processQueue(sock);
    } else {
        await react(sock, from, msg, '❌');
        await reply(sock, from, msg, '❌ No episode files could be prepared for this season.');
    }

    if (failed.length > 0) {
        const failureLines = failed.map(
            (failure) => `• E${padEpisode(failure.episode)} — ${failure.error}`
        );
        await reply(
            sock,
            from,
            msg,
            `❌ *Could not prepare ${failed.length} episode${failed.length === 1 ? '' : 's'}*\n\n${failureLines.join('\n')}`
        );
    }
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
            const info = await getTvSeasonInfo(parsed.url, parsed.season);
            if (isShuttingDown()) return;
            remember(key, {
                kind: 'quality',
                source: 'tv',
                title: info.title,
                season: info.season,
                totalEpisodes: info.totalEpisodes,
                choices: info.qualities
            });
            await reply(sock, from, msg, formatSeasonQualityMenu(info));
            return;
        }

        if (show.seasons.length === 1) {
            const info = await getTvSeasonInfo(parsed.url, show.seasons[0].season);
            if (isShuttingDown()) return;
            remember(key, {
                kind: 'quality',
                source: 'tv',
                title: info.title,
                season: info.season,
                totalEpisodes: info.totalEpisodes,
                choices: info.qualities
            });
            await reply(sock, from, msg, formatSeasonQualityMenu(info));
            return;
        }

        remember(key, {
            kind: 'season',
            showUrl: parsed.url,
            title: show.title,
            seasons: show.seasons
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
        const info = await getTvSeasonInfo(state.showUrl, season.season);
        if (isShuttingDown()) return;
        remember(key, {
            kind: 'quality',
            source: 'tv',
            title: info.title,
            season: info.season,
            totalEpisodes: info.totalEpisodes,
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
 * Handle a bare CineSubz URL or a numeric quality/season reply.
 * Returns true when the message belonged to this flow.
 */
export async function handleCineSubzMessage(sock, msg, from, textMessage, key, { isOwner = false } = {}) {
    if (isShuttingDown()) return true;
    const conversationKey = key || getCinesubzConversationKey(from, msg);
    const parsed = extractCineSubzUrl(textMessage);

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
    seasonEpisodeCaption,
    formatQualityMenu,
    formatSeasonQualityMenu,
    formatSeasonsMenu
};
