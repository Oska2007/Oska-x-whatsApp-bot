import axios from 'axios';
import * as cheerio from 'cheerio';

export const CINESUBZ_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PAGE_TIMEOUT_MS = 30_000;
const MAX_PAGE_BYTES = 20 * 1024 * 1024;

const pageClient = axios.create({
    timeout: PAGE_TIMEOUT_MS,
    maxContentLength: MAX_PAGE_BYTES,
    maxBodyLength: MAX_PAGE_BYTES,
    maxRedirects: 5,
    headers: {
        'User-Agent': CINESUBZ_USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
    }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const squish = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/**
 * Fetch a CineSubz page, retrying temporary network errors a couple of times.
 */
export async function fetchCineSubzPage(url, { retries = 2 } = {}) {
    let lastError;

    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const response = await pageClient.get(url, {
                responseType: 'text',
                headers: { Referer: 'https://cinesubz.net/' }
            });

            if (response.status === 200 && typeof response.data === 'string' && response.data.length > 0) {
                return response.data;
            }

            lastError = new Error(`Unexpected response (HTTP ${response.status})`);
        } catch (error) {
            lastError = error;
            const status = error.response?.status;

            // A permanent client error (other than rate limiting) will not get better on retry.
            if (status && status >= 400 && status < 500 && status !== 429) break;
        }

        if (attempt < retries) await sleep(700 * (attempt + 1));
    }

    const status = lastError?.response?.status;
    const reason = status ? `HTTP ${status}` : (lastError?.code || lastError?.message || 'network error');
    throw new Error(`Could not load the CineSubz page (${reason}).`);
}

/**
 * Recognise the CineSubz links this bot supports:
 *   /movies/<slug>/
 *   /tvshows/<slug>/
 *   /tvshows/<slug>/Season01
 *   /episodes/<slug>-1x1/
 *
 * Returns null for any URL that is not a supported CineSubz page.
 */
export function parseCineSubzUrl(rawUrl) {
    let parsed;

    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        return null;
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (hostname !== 'cinesubz.net' && hostname !== 'cinesubz.lk') return null;

    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const canonical = (path) => `${parsed.origin}${path}/`;
    let match;

    if ((match = pathname.match(/^\/movies\/([^/]+)$/i))) {
        return { kind: 'movie', slug: match[1], url: canonical(pathname) };
    }

    if ((match = pathname.match(/^\/tvshows\/([^/]+)\/season-?(\d+)$/i))) {
        const season = Number.parseInt(match[2], 10);
        if (!Number.isInteger(season) || season < 1) return null;
        return { kind: 'tv', slug: match[1], season, url: canonical(pathname) };
    }

    if ((match = pathname.match(/^\/tvshows\/([^/]+)$/i))) {
        return { kind: 'tv', slug: match[1], season: null, url: canonical(pathname) };
    }

    if ((match = pathname.match(/^\/episodes\/([^/]+)$/i))) {
        const episodeMatch = match[1].match(/(?:^|-)(\d+)x(\d+)$/i);
        if (!episodeMatch) return null;

        return {
            kind: 'episode',
            slug: match[1],
            season: Number.parseInt(episodeMatch[1], 10),
            episode: Number.parseInt(episodeMatch[2], 10),
            url: canonical(pathname)
        };
    }

    return null;
}

/**
 * Find the first supported CineSubz URL in a WhatsApp message.
 */
export function extractCineSubzUrl(text) {
    if (typeof text !== 'string') return null;

    const candidates = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
    for (const candidate of candidates) {
        const cleaned = candidate.replace(/[)\],.!?;:]+$/g, '');
        const parsed = parseCineSubzUrl(cleaned);
        if (parsed) return parsed;
    }

    return null;
}

function titleFromPage($, kind) {
    let title = squish($('.details-title').first().text());

    if (!title) {
        title = squish($('title').first().text())
            .replace(/\s*[-|]\s*CineSubz\..*$/i, '')
            .replace(/\s*\|\s*සිංහල.*$/i, '');
    }

    if (kind === 'movie') {
        title = title
            .replace(/\s*[|–-]\s*CineSubz.*$/i, '')
            .replace(/\s+Sinhala Subtitles.*$/i, '')
            .trim();
    } else if (kind === 'tv') {
        title = title.replace(/\s*\(\d{4}\)\s+TV\b.*$/i, '').trim();
    }

    return title || 'CineSubz download';
}

export function extractQuality(label) {
    const value = String(label || '');
    const match = value.match(/\b(2160p|1440p|1080p|720p|480p|360p|240p)\b/i);
    if (match) return match[1].toLowerCase();
    if (/\b4k\b/i.test(value)) return '2160p';
    return null;
}

function qualityRank(quality) {
    return Number.parseInt(String(quality || '').replace(/[^0-9]/g, ''), 10) || 0;
}

/**
 * Parse the "Direct & Telegram Download Links" buttons on a movie or episode page.
 * Only the buttons on the page are considered - never arbitrary links in comments/ads.
 */
export function parseDownloadOptions(html, pageUrl) {
    const $ = cheerio.load(html);
    const options = [];
    const seen = new Set();

    $('a.movie-download-button, a.download-button').each((_, element) => {
        const button = $(element);
        const href = button.attr('href');
        if (!href) return;

        let url;
        try {
            url = new URL(href, pageUrl).href;
        } catch {
            return;
        }

        if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
        seen.add(url);

        const label = squish(
            button.find('.movie-download-meta, .download-meta').first().text()
        ) || squish(
            button.find('.movie-download-type, .download-type').first().text()
        ) || 'Download';

        const quality = extractQuality(label) || extractQuality(url) || 'download';
        const sizeMatch = label.match(/\b(\d+(?:\.\d+)?\s*(?:KB|MB|GB|TB))\b/i);

        options.push({
            url,
            label,
            quality,
            sizeLabel: sizeMatch ? sizeMatch[1] : null
        });
    });

    return options.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
}

export function parseEpisodeLinks(html, pageUrl) {
    const $ = cheerio.load(html);
    const episodes = new Map();

    $('a[href*="/episodes/"]').each((_, element) => {
        const href = $(element).attr('href');
        if (!href) return;

        let absolute;
        try {
            absolute = new URL(href, pageUrl).href.split('#')[0];
        } catch {
            return;
        }

        const parsed = parseCineSubzUrl(absolute);
        if (!parsed || parsed.kind !== 'episode') return;
        if (!episodes.has(parsed.url)) episodes.set(parsed.url, parsed);
    });

    return [...episodes.values()].sort(
        (a, b) => a.season - b.season || a.episode - b.episode
    );
}

export async function getMovieInfo(url) {
    const html = await fetchCineSubzPage(url);
    const $ = cheerio.load(html);
    const options = parseDownloadOptions(html, url);

    if (options.length === 0) {
        throw new Error('No download quality was found on this movie page.');
    }

    return {
        kind: 'movie',
        url,
        title: titleFromPage($, 'movie'),
        options
    };
}

export async function getEpisodeInfo(url) {
    const html = await fetchCineSubzPage(url);
    const $ = cheerio.load(html);
    const options = parseDownloadOptions(html, url);

    if (options.length === 0) {
        throw new Error('No download quality was found on this episode page.');
    }

    return {
        kind: 'episode',
        url,
        title: titleFromPage($, 'episode'),
        options
    };
}

export async function getTvShowInfo(url) {
    const html = await fetchCineSubzPage(url);
    const $ = cheerio.load(html);
    const episodes = parseEpisodeLinks(html, url);

    if (episodes.length === 0) {
        throw new Error('No episodes were found on this TV show page.');
    }

    const seasonCounts = new Map();
    for (const episode of episodes) {
        seasonCounts.set(episode.season, (seasonCounts.get(episode.season) || 0) + 1);
    }

    return {
        kind: 'tv',
        url,
        title: titleFromPage($, 'tv'),
        episodes,
        seasons: [...seasonCounts.entries()]
            .map(([season, episodeCount]) => ({ season, episodeCount }))
            .sort((a, b) => a.season - b.season)
    };
}

function qualityGroupLabel(option) {
    const beforeSize = option.label.split('•')[0].trim();
    return beforeSize || option.quality.toUpperCase();
}

/**
 * Combine per-episode download options into one choice per quality resolution.
 * Episodes that do not have a given quality are recorded in `missingEpisodes`.
 */
export function aggregateSeasonQualities(episodes, allEpisodeNumbers = (episodes || []).map((episode) => episode.episode)) {
    const groups = new Map();

    for (const episode of episodes) {
        const usedInThisEpisode = new Set();

        for (const option of episode.options) {
            if (!groups.has(option.quality)) {
                groups.set(option.quality, {
                    quality: option.quality,
                    label: qualityGroupLabel(option),
                    items: []
                });
            }

            const group = groups.get(option.quality);
            const existing = group.items.find((item) => Number(item.episode) === Number(episode.episode));
            if (existing) {
                // Keep alternate servers for the same episode/quality. If the
                // first server returns an expired link or HTML challenge page,
                // the queue can try the next URL without skipping the episode.
                existing.fallbackUrls ||= [];
                if (option.url !== existing.url && !existing.fallbackUrls.includes(option.url)) {
                    existing.fallbackUrls.push(option.url);
                }
            } else {
                usedInThisEpisode.add(option.quality);
                group.items.push({
                    season: episode.season,
                    episode: episode.episode,
                    episodeUrl: episode.url,
                    url: option.url,
                    fallbackUrls: [],
                    label: option.label,
                    sizeLabel: option.sizeLabel
                });
            }
        }
    }

    const normalizedEpisodeNumbers = [...new Set((allEpisodeNumbers || []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
    const totalEpisodes = normalizedEpisodeNumbers.length;

    return [...groups.values()]
        .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))
        .map((group) => {
            const available = new Set(group.items.map((item) => item.episode));
            return {
                ...group,
                totalEpisodes,
                coverage: group.items.length,
                missingEpisodes: normalizedEpisodeNumbers.filter((number) => !available.has(number))
            };
        });
}

async function mapWithConcurrency(items, concurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;

    const workers = Array.from(
        { length: Math.min(concurrency, items.length) },
        async () => {
            while (nextIndex < items.length) {
                const index = nextIndex++;
                results[index] = await mapper(items[index], index);
            }
        }
    );

    await Promise.all(workers);
    return results;
}

/**
 * Load every episode page for a season and return the quality choices.
 * Note: CineSubz serves the whole show on /SeasonNN pages, so the episode
 * links are filtered by the season number embedded in each episode URL.
 */
export async function getTvSeasonInfo(url, season, knownShowInfo = null) {
    const show = knownShowInfo || await getTvShowInfo(url);
    const wanted = Number.parseInt(String(season), 10);
    const episodes = show.episodes.filter((episode) => episode.season === wanted)
        .sort((a, b) => a.episode - b.episode);

    if (episodes.length === 0) {
        const available = show.seasons.map((item) => item.season).join(', ');
        throw new Error(`Season ${wanted} was not found on this show page. Available seasons: ${available}.`);
    }

    // One slow or temporarily unavailable episode page must not cancel the
    // whole season. Retry each episode page, collect individual failures, and
    // keep the rest of the season usable. A low concurrency avoids flooding
    // CineSubz or exhausting a small VPS.
    const pageAttempts = Math.max(1, Math.min(4, Number.parseInt(process.env.CINESUBZ_EPISODE_PAGE_ATTEMPTS || '3', 10) || 3));
    const pageConcurrency = Math.max(1, Math.min(3, Number.parseInt(process.env.CINESUBZ_PAGE_CONCURRENCY || '2', 10) || 2));
    const results = await mapWithConcurrency(episodes, pageConcurrency, async (episode) => {
        let lastError = null;
        for (let attempt = 1; attempt <= pageAttempts; attempt++) {
            try {
                const html = await fetchCineSubzPage(episode.url, { retries: 2 });
                const options = parseDownloadOptions(html, episode.url);
                if (options.length === 0) {
                    throw new Error('No download quality buttons were found on the episode page.');
                }
                return { ...episode, options, scrapeError: null };
            } catch (error) {
                lastError = error;
                if (attempt < pageAttempts) {
                    await sleep(900 * attempt);
                }
            }
        }
        console.warn(
            `[CineSubz] Could not read episode page S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')} after ${pageAttempts} attempts: ${lastError?.message || lastError}`
        );
        return { ...episode, options: [], scrapeError: String(lastError?.message || lastError || 'Unknown error') };
    });

    const episodesWithOptions = results.filter((episode) => episode.options.length > 0);
    const scrapeFailures = results
        .filter((episode) => episode.options.length === 0)
        .map((episode) => ({ episode: episode.episode, reason: episode.scrapeError || 'Episode page unavailable' }));
    const allEpisodeNumbers = episodes.map((episode) => episode.episode);
    const qualities = aggregateSeasonQualities(episodesWithOptions, allEpisodeNumbers);

    if (qualities.length === 0) {
        const failedNumbers = scrapeFailures.map((item) => `E${String(item.episode).padStart(2, '0')}`).join(', ');
        throw new Error(`No downloadable qualities could be read for Season ${wanted}.${failedNumbers ? ` Unavailable episode pages: ${failedNumbers}.` : ''}`);
    }

    return {
        kind: 'tv',
        url,
        title: show.title,
        season: wanted,
        totalEpisodes: episodes.length,
        episodes: episodesWithOptions,
        scrapeFailures,
        qualities
    };
}

/**
 * A zt-links/api download page contains a placeholder link and a JS urlMappings
 * table. Apply that mapping without running the page's countdown or ads.
 */
export function mapDownloadPageToDriveUrl(html, pageUrl) {
    const $ = cheerio.load(html);
    const originalHref = $('#link').first().attr('href');

    if (!originalHref) {
        throw new Error('The download page did not contain its download button.');
    }

    let original;
    try {
        original = new URL(originalHref, pageUrl).href;
    } catch {
        throw new Error('The download page returned an invalid download link.');
    }

    const mappings = [];
    const mappingPattern = /\{\s*search\s*:\s*\[([^\]]+)\]\s*,\s*replace\s*:\s*["']([^"']+)["']\s*\}/g;
    let mappingMatch;

    while ((mappingMatch = mappingPattern.exec(html)) !== null) {
        const searches = [...mappingMatch[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
        mappings.push({ searches, replace: mappingMatch[2] });
    }

    let modified = original;
    let changed = false;

    outer:
    for (const mapping of mappings) {
        for (const search of mapping.searches) {
            if (original.includes(search)) {
                modified = original.split(search).join(mapping.replace);
                changed = true;
                break outer;
            }
        }
    }

    // Some links on the site are already hosted on the drive host. Only accept
    // that known host as a fallback - never follow an arbitrary placeholder.
    if (!changed && /^https?:\/\/drive3\.csplayer2\.space\//i.test(original)) {
        modified = original;
        changed = true;
    }

    if (!changed) {
        if (/^https?:\/\/(?:t\.me|telegram\.me)\//i.test(original)) {
            throw new Error('This quality is Telegram-only and has no direct download link.');
        }
        throw new Error('The direct download link mapping was not found. The site format may have changed.');
    }

    // This mirrors the site's own conversion: file.mp4 -> file?ext=mp4.
    for (const extension of ['mp4', 'mkv', 'zip']) {
        const codeSuffix = `.${extension}?bot=cscloud2bot&code=`;
        if (modified.includes(codeSuffix)) {
            modified = modified.replace(codeSuffix, `?ext=${extension}&bot=cscloud2bot&code=`);
        } else if (modified.toLowerCase().includes(`.${extension}`)) {
            const index = modified.toLowerCase().indexOf(`.${extension}`);
            modified = `${modified.slice(0, index)}?ext=${extension}${modified.slice(index + extension.length + 1)}`;
        }
    }

    let finalUrl;
    try {
        finalUrl = new URL(modified);
    } catch {
        throw new Error('The direct download page link could not be resolved.');
    }

    if (finalUrl.protocol !== 'https:' && finalUrl.protocol !== 'http:') {
        throw new Error('The direct download page link is not an HTTP link.');
    }

    return finalUrl.href;
}
