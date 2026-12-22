import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../handlers/cinesubzHandler.js';
import { extractCineSubzUrl, aggregateSeasonQualities } from '../lib/cinesubz.js';

const { parseSelectionReply, normalizeDeliveryJid, orderSeasonItems, seasonFileName } = __test;

test('plain CineSubz numeric reply keeps delivery in the current chat', () => {
    assert.deepEqual(parseSelectionReply('2'), { selection: 2, deliveryJid: null });
    assert.deepEqual(parseSelectionReply('1️⃣'), { selection: 1, deliveryJid: null });
    assert.deepEqual(parseSelectionReply('0'), { selection: 0, deliveryJid: null });
});

test('phone number before the selection routes to a WhatsApp PN JID', () => {
    assert.deepEqual(parseSelectionReply('94771234567 2'), {
        selection: 2,
        deliveryJid: '94771234567@s.whatsapp.net'
    });
});

test('explicit PN, LID and group JIDs are accepted while unsupported addresses are rejected', () => {
    assert.equal(normalizeDeliveryJid('94771234567@s.whatsapp.net'), '94771234567@s.whatsapp.net');
    assert.equal(normalizeDeliveryJid('123456789012@lid'), '123456789012@lid');
    assert.equal(normalizeDeliveryJid('123456789-987654321@g.us'), '123456789-987654321@g.us');
    assert.equal(normalizeDeliveryJid('123456789@newsletter'), null);
    assert.equal(normalizeDeliveryJid('https://example.com'), null);
    assert.deepEqual(parseSelectionReply('94771234567@s.whatsapp.net 3'), {
        selection: 3,
        deliveryJid: '94771234567@s.whatsapp.net'
    });
});

test('season filenames are prefixed with zero-padded season and episode numbers', () => {
    assert.equal(seasonFileName('The Show - Episode 1.mp4', 1, 1), 'S01E01 - The Show - Episode 1.mp4');
    assert.equal(seasonFileName('episode.mkv', 12, 3), 'S12E03 - episode.mkv');
});

test('season episodes are sorted by ascending episode number before queueing', () => {
    const items = [{ episode: 10 }, { episode: 2 }, { episode: 1 }, { episode: 3 }];
    assert.deepEqual(orderSeasonItems(items).map((item) => item.episode), [1, 2, 3, 10]);
    assert.deepEqual(items.map((item) => item.episode), [10, 2, 1, 3], 'sorting does not mutate the source array');
});


test('explicit .cine command accepts a valid CineSubz link', () => {
    const parsed = extractCineSubzUrl('.cine https://cinesubz.net/tvshows/avatar-the-last-airbender/');
    assert.equal(parsed?.kind, 'tv');
    assert.equal(parsed?.slug, 'avatar-the-last-airbender');
});

test('quality reply accepts a LID destination before the quality number', () => {
    assert.deepEqual(parseSelectionReply('250298413097117@lid 2'), {
        selection: 2,
        deliveryJid: '250298413097117@lid'
    });
});

test('season quality aggregation counts all episodes and marks unavailable ones', () => {
    const qualities = aggregateSeasonQualities([
        { season: 1, episode: 1, url: 'https://cinesubz.net/episodes/a-1x1/', options: [{ quality: '720p', label: '720p', url: 'https://example.com/1' }] },
        { season: 1, episode: 3, url: 'https://cinesubz.net/episodes/a-1x3/', options: [{ quality: '720p', label: '720p', url: 'https://example.com/3' }] }
    ], [1, 2, 3]);
    assert.equal(qualities[0].coverage, 2);
    assert.equal(qualities[0].totalEpisodes, 3);
    assert.deepEqual(qualities[0].missingEpisodes, [2]);
});


test('quality selection accepts multiple destination JIDs separated by commas', () => {
    assert.deepEqual(parseSelectionReply('94771234567,250298413097117@lid 2'), {
        selection: 2,
        deliveryJid: null,
        deliveryJids: ['94771234567@s.whatsapp.net', '250298413097117@lid']
    });
});

test('quality selection accepts multiple destination JIDs separated by spaces and deduplicates them', () => {
    assert.deepEqual(parseSelectionReply('94771234567 250298413097117@lid 94771234567 3'), {
        selection: 3,
        deliveryJid: null,
        deliveryJids: ['94771234567@s.whatsapp.net', '250298413097117@lid']
    });
});

test('multi-destination parsing accepts up to twenty unique JIDs and rejects larger fan-outs', () => {
    assert.equal(parseSelectionReply('123456789@newsletter 2'), null);
    const twenty = Array.from({ length: 20 }, (_, index) => `${94770000000 + index}`).join(',') + ' 2';
    assert.equal(parseSelectionReply(twenty).deliveryJids.length, 20);
    const twentyOne = Array.from({ length: 21 }, (_, index) => `${94770000000 + index}`).join(',') + ' 2';
    assert.equal(parseSelectionReply(twentyOne), null);
});

test('same-quality alternate download buttons are retained as fallback URLs', () => {
    const qualities = aggregateSeasonQualities([
        { season: 1, episode: 1, url: 'https://cinesubz.net/episodes/show-1x1/', options: [
            { quality: '720p', label: '720p Server 1', url: 'https://example.com/primary' },
            { quality: '720p', label: '720p Server 2', url: 'https://example.com/fallback' }
        ] }
    ], [1]);
    assert.equal(qualities[0].items.length, 1);
    assert.equal(qualities[0].items[0].url, 'https://example.com/primary');
    assert.deepEqual(qualities[0].items[0].fallbackUrls, ['https://example.com/fallback']);
});


test('CineSubz resolver accepts opaque links only after a media-like response header', async () => {
    const { CineSubzBrowser } = await import('../lib/cinesubzResolver.js');
    const browser = new CineSubzBrowser();
    browser._acceptFinalUrl = true;

    assert.equal(browser._isMediaResponseCandidate(
        'https://files.example.test/dl/opaque-token',
        'Document',
        { status: 200, headers: { 'content-type': 'application/octet-stream' } }
    ), true);
    assert.equal(browser._isMediaResponseCandidate(
        'https://files.example.test/dl/opaque-token',
        'Fetch',
        { status: 206, headers: { 'content-type': 'video/mp4' } }
    ), true);
    assert.equal(browser._isMediaResponseCandidate(
        'https://files.example.test/dl/opaque-token',
        'Document',
        { status: 200, headers: { 'content-type': 'text/html' } }
    ), false);
    assert.equal(browser._isMediaResponseCandidate(
        'https://files.example.test/api/data',
        'XHR',
        { status: 200, headers: { 'content-type': 'application/json' } }
    ), false);
});
