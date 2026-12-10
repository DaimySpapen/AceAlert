import { mkdirSync } from "fs";
import { DatabaseSync } from "node:sqlite";
import path from "path";

const dataDir = process.env.DATA_DIR || './data';
const databasePath = path.join(dataDir, 'bot.db');

mkdirSync(dataDir, {recursive: true});

const db = new DatabaseSync(databasePath, {timeout: 5000});

db.exec('PRAGMA journal_mode = DELETE');
db.exec('PRAGMA synchronous = FULL');

if (db.prepare('PRAGMA schema_version').get().schema_version === 0) {
    // Both tables become visible together if two instances start on an empty database.
    db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS videos (
            id TEXT PRIMARY KEY,
            published_at TEXT NOT NULL,
            status TEXT NOT NULL
                CHECK (status IN ('pending', 'sent', 'skipped')),
            processed_at TEXT NOT NULL
                DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        COMMIT;
    `);
} else {
    const result = db.prepare('PRAGMA integrity_check').get();

    if (result.integrity_check !== 'ok') {
        throw new Error('SQLite integrity check failed');
    }

    const tables = db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
            AND name IN ('videos', 'settings')
    `).all();

    if (tables.length !== 2) {
        throw new Error(`Existing database has an invalid schema`);
    }
}

const statements = {
    getVideo: db.prepare(`
        SELECT status, processed_at,
            datetime(processed_at) <= datetime('now', '-1 minute') AS retry_due
        FROM videos WHERE id = ?
    `),
    addVideo: db.prepare(`
        INSERT OR IGNORE INTO videos
            (id, published_at, status, processed_at)
        VALUES (?, ?, ?, ?)
    `),
    reclaimPending: db.prepare(`
        UPDATE videos SET processed_at = ?
        WHERE id = ? AND status = 'pending' AND processed_at = ?
    `),
    releasePending: db.prepare(`
        DELETE FROM videos WHERE id = ? AND status = 'pending' AND processed_at = ?
    `),
    markVideoSent: db.prepare("UPDATE videos SET status = 'sent' WHERE id = ? AND status = 'pending'"),
    getVideos: db.prepare(`
        SELECT * FROM videos
        ORDER BY published_at DESC
        LIMIT ?
    `),
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare(`
        INSERT INTO settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value
    `)
};

function addVideo(id, publishedAt, status = 'sent', processedAt = new Date().toISOString()) {
    if (typeof id !== 'string' || !id) {
        throw new Error(`Invalid video ID: ${id}`);
    }
    if (typeof publishedAt !== 'string' || !publishedAt) {
        throw new Error(`Invalid publishedAt for video ${id}: ${publishedAt}`);
    }

    return statements.addVideo.run(id, publishedAt, status, processedAt).changes === 1;
}

function getVideos(limit = 20) {
    return statements.getVideos.all(limit);
}

function isInitialized() {
    return statements.getSetting.get('initialized')?.value === 'true';
}

function initialize(videos) {
    db.exec('BEGIN IMMEDIATE');

    try {
        if (!isInitialized()) {
            for (const video of videos) {
                addVideo(video.id, video.publishedAt, 'skipped');
            }

            statements.setSetting.run('initialized', 'true');
        }
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK')
        throw err;
    }
}

function healthCheck() {
    try {
        const results = db.prepare('PRAGMA quick_check').all();
        const healthy = results.length === 1 && results[0].quick_check === 'ok';
        if (!healthy) {
            console.error('SQLite health check failed:', results);
        }
        return healthy;
    } catch (err) {
        console.error('Error during database health check: ', err);
        return false;
    }
}

export default {
    hasVideo: id => statements.getVideo.get(id) !== undefined,
    getVideo: id => statements.getVideo.get(id),
    addVideo,
    reclaimPending: (id, previous, now) => statements.reclaimPending.run(now, id, previous).changes === 1,
    releasePending: (id, attempt) => statements.releasePending.run(id, attempt),
    markVideoSent: id => statements.markVideoSent.run(id),
    getVideos,
    isInitialized,
    initialize,
    healthCheck,
    close: () => db.close()
};
