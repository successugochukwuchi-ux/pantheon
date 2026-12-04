import fs from 'fs';
import path from 'path';
// Resolve storage file path safely in both CJS bundle and TSX/ESM dev
const possiblePaths = [
  path.resolve(process.cwd(), 'server', 'processed_uids.json'),
  path.resolve(process.cwd(), 'processed_uids.json'),
  typeof __dirname !== 'undefined' ? path.resolve(__dirname, 'server', 'processed_uids.json') : '',
  typeof __dirname !== 'undefined' ? path.resolve(__dirname, 'processed_uids.json') : '',
].filter(Boolean);

const FILE_PATH = possiblePaths.find(p => fs.existsSync(p)) || path.resolve(process.cwd(), 'server', 'processed_uids.json');

export class ProcessedUidsTracker {
  private uids: Set<number> = new Set();
  private uidvalidity: number | null = null;

  constructor() {
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(FILE_PATH)) {
        const raw = fs.readFileSync(FILE_PATH, 'utf-8');
        const data = JSON.parse(raw);
        if (Array.isArray(data)) {
          this.uids = new Set(data.map(Number).filter((n) => Number.isFinite(n) && n > 0));
        } else if (data && typeof data === 'object') {
          this.uidvalidity = typeof data.uidvalidity === 'number' ? data.uidvalidity : null;
          if (Array.isArray(data.uids)) {
            this.uids = new Set(data.uids.map(Number).filter((n: number) => Number.isFinite(n) && n > 0));
          }
        }
      }
    } catch (e) {
      console.warn('[UID Tracker] Initializing fresh set.');
    }
  }

  public setUidValidity(nextValidity: number | null) {
    if (!nextValidity || !Number.isFinite(nextValidity)) return;
    if (this.uidvalidity !== null && this.uidvalidity !== nextValidity) {
      console.log(`[UID Tracker] Mailbox UIDVALIDITY changed (${this.uidvalidity} -> ${nextValidity}), resetting tracked UIDs.`);
      this.uids.clear();
    }
    this.uidvalidity = nextValidity;
    this.save();
  }

  public save() {
    try {
      const dir = path.dirname(FILE_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // Keep recent 5000 UIDs to prevent unbounded file growth
      const all = Array.from(this.uids);
      const bounded = all.length > 5000 ? all.slice(-5000) : all;
      if (bounded.length !== all.length) {
        this.uids = new Set(bounded);
      }
      fs.writeFileSync(
        FILE_PATH,
        JSON.stringify({ uidvalidity: this.uidvalidity, uids: bounded }),
        'utf-8'
      );
    } catch (e) {
      console.warn('[UID Tracker] Could not save processed_uids.json:', e);
    }
  }

  public has(uid: number): boolean {
    return this.uids.has(Number(uid));
  }

  public add(uid: number) {
    this.uids.add(Number(uid));
    this.save();
  }

  public addMany(uids: number[]) {
    for (const uid of uids) {
      this.uids.add(Number(uid));
    }
    this.save();
  }

  public size(): number {
    return this.uids.size;
  }
}

export const uidTracker = new ProcessedUidsTracker();
