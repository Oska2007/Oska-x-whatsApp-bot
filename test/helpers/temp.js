import fs from 'node:fs';
import path from 'node:path';

// Test fixtures must never live in os.tmpdir(): lib/temp.js intentionally
// redirects TMPDIR to BAILEYS_TEMP_DIR, which production cleanup clears after
// each upload. Keep reusable HTTP source fixtures in a sibling directory that
// upload cleanup cannot touch. The runner removes the whole isolated root.
export const TEST_FIXTURE_TMPDIR = path.resolve(
    process.env.TEST_FIXTURE_TMPDIR || path.join(process.cwd(), '.test-tmp')
);

fs.mkdirSync(TEST_FIXTURE_TMPDIR, { recursive: true });
