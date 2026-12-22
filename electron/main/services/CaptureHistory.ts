import type { DatabaseSync } from 'node:sqlite';
import type { CaptureEntry, CaptureSettings } from '../../shared/capture';

// Apply only to Capture. Fn dictation must remain verbatim.
export function ignoreCapture(text: string): boolean {
  const words = text.trim().replace(/[\p{P}\s]+/gu, ' ').trim();
  return !words || /^(?:thank you|you know|yeah ha ha)$/i.test(words) ||
    words.split(' ').every(word => /^(?:yeah|ok(?:ay)?|um+|hm+|mm+)$/i.test(word));
}

const defaults: CaptureSettings = {
  enabled: false, mic: true, system: true, saveAudio: false, retentionDays: 0, audioDays: 7,
};

export function validateSettings(settings: CaptureSettings): CaptureSettings {
  const { enabled, mic, system, saveAudio, retentionDays, audioDays } = settings;
  if (![enabled, mic, system, saveAudio].every(v => typeof v === 'boolean')
      || ![retentionDays, audioDays].every(d => Number.isInteger(d) && d >= 0 && d <= 36500)
      || (enabled && !mic && !system)) throw new Error('Invalid capture settings.');
  return { enabled, mic, system, saveAudio, retentionDays, audioDays };
}

export interface Utterance {
  source: 'mic' | 'system';
  pcm: string;
  startedAt: number;
  app: string;
  title: string;
}

export type SavedClip = Omit<Utterance, 'source'> & { source: CaptureEntry['source'] };

// Keep audio separate so transcript searches never scan megabytes of PCM.
export class CaptureHistory {
  constructor(private db: DatabaseSync) {
    db.function('capture_hidden', { deterministic: true }, text => Number(ignoreCapture(String(text))));
    db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON;
      PRAGMA auto_vacuum=FULL;
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries(
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, startedAt INTEGER NOT NULL,
        app TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS capture_time ON entries(startedAt DESC,id DESC);
      CREATE TABLE IF NOT EXISTS audio(
        id INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE, pcm BLOB NOT NULL);
    `);
  }

  settings(): CaptureSettings {
    const row = this.db.prepare('SELECT value FROM settings WHERE id=1').get();
    return row ? validateSettings(JSON.parse(String(row.value))) : { ...defaults };
  }

  save(settings: CaptureSettings): void {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(JSON.stringify(validateSettings(settings)));
  }

  insert({ source, startedAt, app, title, pcm }: SavedClip, text: string, saveAudio: boolean): void {
    const { lastInsertRowid } = this.db.prepare(
      'INSERT INTO entries(source,startedAt,app,title,text) VALUES(?,?,?,?,?)'
    ).run(source, startedAt, app, title, text);
    if (saveAudio && pcm) this.db.prepare('INSERT INTO audio VALUES(?,?)').run(lastInsertRowid, Buffer.from(pcm, 'base64'));
  }

  prune({ retentionDays, audioDays }: CaptureSettings): void {
    const cutoff = (days: number) => Date.now() - days * 86_400_000;
    if (retentionDays) this.db.prepare('DELETE FROM entries WHERE startedAt<?').run(cutoff(retentionDays));
    if (audioDays) this.db.prepare('DELETE FROM audio WHERE id IN (SELECT id FROM entries WHERE startedAt<?)')
      .run(cutoff(audioDays));
  }

  search(query: string, offset = 0): CaptureEntry[] {
    if (typeof query !== 'string' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid query.');
    const rows = this.db.prepare(`
      SELECT e.*, a.id IS NOT NULL AS hasAudio FROM entries e LEFT JOIN audio a ON a.id=e.id
      WHERE (? OR NOT capture_hidden(e.text)) AND (?='' OR instr(lower(e.text || char(10) || e.app || char(10) || e.title),lower(?))>0)
      ORDER BY e.startedAt DESC, e.id DESC LIMIT 100 OFFSET ?
    `).all(Number(!!query.trim() && ignoreCapture(query)), query.trim(), query.trim(), offset);
    return rows.map(row => ({ ...row, hasAudio: !!row.hasAudio }) as CaptureEntry);
  }

  delete(id: number): void {
    if (!Number.isSafeInteger(id)) throw new Error('Invalid capture ID.');
    this.db.prepare('DELETE FROM entries WHERE id=?').run(id);
  }

  audio(id: number): string | null {
    if (!Number.isSafeInteger(id)) return null;
    const pcm = this.db.prepare('SELECT pcm FROM audio WHERE id=?').get(id)?.pcm;
    if (!(pcm instanceof Uint8Array)) return null;
    const header = Buffer.from('524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000','hex');
    header.writeUInt32LE(pcm.length + 36, 4);
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]).toString('base64');
  }

  close(): void { this.db.close(); }
}
