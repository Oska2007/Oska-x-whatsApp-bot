import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../handlers/cinesubzHandler.js';

const { parseSelectionReply, normalizeDeliveryJid, orderSeasonItems, seasonFileName, seasonEpisodeCaption } = __test;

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

test('first season file caption clearly labels a complete season and episode position', () => {
    const caption = seasonEpisodeCaption({ title: 'The Show', season: 1 }, { episode: 1 }, 0, 10, true);
    assert.match(caption, /Complete Season 1/);
    assert.match(caption, /S01E01 \(1\/10\)/);
});

test('season episodes are sorted by ascending episode number before queueing', () => {
    const items = [{ episode: 10 }, { episode: 2 }, { episode: 1 }, { episode: 3 }];
    assert.deepEqual(orderSeasonItems(items).map((item) => item.episode), [1, 2, 3, 10]);
    assert.deepEqual(items.map((item) => item.episode), [10, 2, 1, 3], 'sorting does not mutate the source array');
});
