import { db } from 'db';

/**
 * Records how each monitored story was first noticed. Telegram only sends story
 * updates for some accounts, and nothing in the API says which, so the only
 * reliable test is to compare what the update stream delivered with what the
 * hourly check found.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS story_first_seen (
    target_id TEXT NOT NULL,
    story_id INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('update', 'poll')),
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (target_id, story_id)
  );
`);

const RETENTION_SECONDS = 30 * 24 * 60 * 60;

const insertStmt = db.prepare(
  `INSERT OR IGNORE INTO story_first_seen (target_id, story_id, source, seen_at) VALUES (?, ?, ?, ?)`,
);
const pruneStmt = db.prepare(`DELETE FROM story_first_seen WHERE seen_at < ?`);
const summaryStmt = db.prepare(
  `SELECT target_id,
          SUM(source = 'update') AS via_update,
          SUM(source = 'poll') AS via_poll
     FROM story_first_seen
    GROUP BY target_id`,
);

// Stories posted before the listener started could never have arrived as an
// update, so counting them would make every account look unsupported.
let listeningSince: number | null = null;

export function startCoverage(now = Math.floor(Date.now() / 1000)): void {
  listeningSince = now;
  pruneStmt.run(now - RETENTION_SECONDS);
}

export function recordSeenByUpdate(targetId: string, storyId: number): void {
  insertStmt.run(targetId, storyId, 'update', Math.floor(Date.now() / 1000));
}

export function recordSeenByPoll(targetId: string, stories: { id?: number; date?: number }[]): void {
  if (listeningSince === null) return;
  for (const story of stories) {
    if (typeof story?.id !== 'number' || typeof story.date !== 'number') continue;
    if (story.date < listeningSince) continue;
    insertStmt.run(targetId, story.id, 'poll', Math.floor(Date.now() / 1000));
  }
}

export interface StoryCoverage {
  viaUpdate: number;
  viaPoll: number;
}

export function getStoryCoverage(): Map<string, StoryCoverage> {
  const rows = summaryStmt.all() as { target_id: string; via_update: number; via_poll: number }[];
  return new Map(
    rows.map((row) => [row.target_id, { viaUpdate: row.via_update, viaPoll: row.via_poll }]),
  );
}
