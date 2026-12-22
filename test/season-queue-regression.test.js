import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '../handlers/cinesubzHandler.js'), 'utf8');

test('season queue callback declares the index used for batchPosition', () => {
    assert.match(
        source,
        /items\.forEach\(\(item,\s*index\)\s*=>\s*\{/,
        'season queue must declare the callback index before using index + 1'
    );
    assert.match(source, /batchPosition:\s*index\s*\+\s*1/);
});
