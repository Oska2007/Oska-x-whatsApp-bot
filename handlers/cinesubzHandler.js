import {
    extractCineSubzUrl,
    getMovieInfo,
    getEpisodeInfo,
    getTvShowInfo,
    getTvSeasonInfo
} from '../lib/cinesubz.js';
import { resolveCineSubzFinalUrl } from '../lib/cinesubzResolver.js';
import { getFileMetaData, formatBytes } from '../lib/utils.js';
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
    const items = choice.items;
    const missing = choice.missingEpisodes || [];

    let intro = `⏳ *Preparing ${items.length} episode${items.length === 1 ? '' : 's'}...*\n\n📺 *${state.title}* — Season ${state.season}\n🎞 *Quality:* ${choice.label}`;
    if (missing.length > 0) {
        intro += `\n\n⚠️ *Not available on CineSubz:* ${episodeList(missing)}`;
    }
    intro += '\n\n_Files are downloaded and sent here one by one._';
    await reply(sock, from, msg, intro);

    const queued = [];
    const failed = [];

    for (let index = 0; index < items.length; index++) {
        if (isShuttingDown()) break;
        const item = items[index];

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

            downloadQueue.push({
                url: finalUrl,
                from,
                msg,
                fileName: metadata.fileName,
                fileSize: metadata.fileSize,
                sizeInBytes: metadata.sizeInBytes,
                status: 'pending'
            });

            queued.push({ episode: item.episode, fileName: metadata.fileName, fileSize: metadata.fileSize });
            console.log(
                `[CineSubz] queued S${padEpisode(state.season)}E${padEpisode(item.episode)} "${metadata.fileName}" (${metadata.fileSize}) for ${from}`
            );
            processQueue(sock);
        } catch (error) {
            if (isShuttingDown()) break;
            console.error(
                `CineSubz episode error S${padEpisode(state.season)}E${padEpisode(item.episode)} (${state.title}):`,
                error.message || error
            );
            failed.push({ episode: item.episode, error: shortError(error) });
        }

        if (items.length > 5 && (index + 1) % 5 === 0 && index + 1 < items.length) {
            await reply(
                sock,
                from,
                msg,
                `⏳ Prepared ${index + 1}/${items.length} episode links for *${state.title}* Season ${state.season}...`
            );
        }
    }

    if (isShuttingDown()) return;

    if (queued.length > 0) {
        await react(sock, from, msg, '✅');
        let summary = [
            '✅ *Download queue updated*',
            '',
            `📺 *${state.title}*`,
            `📀 Season ${state.season}`,
            `🎞 Quality: ${choice.label}`,
            `📥 Queued: ${queued.length}/${state.totalEpisodes} episodes`
        ].join('\n');

        if (missing.length > 0) {
            summary += `\n\n⚠️ *Not available on CineSubz:* ${episodeList(missing)}`;
        }

        await reply(sock, from, msg, summary);
    } else {
        await react(sock, from, msg, '❌');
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

async function handleSeasonSelection(sock, msg, from, key, state, index) {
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
            choices: info.qualities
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
export async function handleCineSubzMessage(sock, msg, from, textMessage, key) {
    if (isShuttingDown()) return true;
    const conversationKey = key || getCinesubzConversationKey(from, msg);
    const parsed = extractCineSubzUrl(textMessage);

    if (parsed) {
        await handleLink(sock, msg, from, conversationKey, parsed);
        return true;
    }

    const state = peek(conversationKey);
    if (!state) return false;

    const selection = parseSelection(textMessage);
    if (selection === null) return false;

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
        await handleSeasonSelection(sock, msg, from, conversationKey, state, selection - 1);
        return true;
    }

    const choice = state.choices[selection - 1];
    pendingSelections.delete(conversationKey);
    await react(sock, from, msg, '⏳');

    try {
        if (state.source === 'tv') {
            await queueSeasonChoice(sock, from, msg, state, choice);
        } else {
            await queueSingleChoice(sock, from, msg, state, choice);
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
    formatQualityMenu,
    formatSeasonQualityMenu,
    formatSeasonsMenu
};
