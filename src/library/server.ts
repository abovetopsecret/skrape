import { createServer, type Server } from 'node:http';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { slugify } from '../store/markdown.js';

// Copied next to the compiled server by `npm run build`.
const PAGE = readFileSync(new URL('./page.html', import.meta.url), 'utf-8');

interface Row { [key: string]: unknown }

const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8' };

export interface LibraryOptions {
  dbFile: string;
  outRoot: string;
  port: number;
}

// Listing a big videos folder per lesson would be slow, so each folder is listed at most once a few seconds.
const listings = new Map<string, { at: number; files: string[] }>();
function listFiles(root: string): string[] {
  const hit = listings.get(root);
  if (hit && Date.now() - hit.at < 3000) return hit.files;
  const files = existsSync(root) ? (readdirSync(root, { recursive: true }) as string[]).map((f) => f.split(sep).join('/')) : [];
  listings.set(root, { at: Date.now(), files });
  return files;
}

/**
 * Where sync put one of a lesson's files (kind: videos, playbooks or .playbooks), checking each candidate
 * community folder in order. The db doesn't keep the folder numbering, so match the lesson's file name
 * inside its course folder; this finds both the classroom layout (NN-course/NN-module/NN-lesson) and the
 * pre-0.5 flat one.
 */
export function findLessonFile(communityDirs: string[], kind: string, ext: string, course: string | null, position: number, title: string, section: string | null = null): string | null {
  const file = new RegExp(`(^|/)\\d+-${slugify(title)}\\.${ext}$`);
  const inCourse = new RegExp(`^(\\d+-)?${slugify(course ?? 'uncategorized')}/`);
  // In the classroom layout the module folder tells apart two lessons with the same title in one course.
  const inModule = (rel: string) => {
    const parts = rel.split('/');
    return parts.length < 3 || parts[1]!.replace(/^\d+-/, '') === slugify(section ?? '');
  };
  for (const communityDir of communityDirs) {
    const root = join(communityDir, kind);
    const hits = listFiles(root).filter((rel) => file.test(rel) && inCourse.test(rel) && inModule(rel));
    // Two lessons can share a title; the one at this position wins.
    const exact = hits.find((rel) => new RegExp(`^0*${position}-`).test(rel.split('/').pop()!));
    if (hits.length) return join(root, exact ?? hits[0]!);
  }
  return null;
}

export const findVideo = (dirs: string[], course: string | null, position: number, title: string) =>
  findLessonFile(dirs, 'videos', 'mp4', course, position, title);

/** Every string in a playbook, as one block of text to search. */
export function playbookText(json: string): string {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => k !== 'type' && k !== 'tone' && walk(x));
  };
  try { walk(JSON.parse(json)); } catch { return ''; }
  return out.join(' ');
}

/** A short excerpt around the first hit, so search results show why they matched. */
export function snippet(text: string, query: string, radius = 90): string {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return text.slice(0, radius * 2).replace(/\[\d+:\d{2}\] /g, '');
  const start = Math.max(0, at - radius);
  return (start > 0 ? '…' : '') + text.slice(start, at + query.length + radius).replace(/\[\d+:\d{2}\] /g, '') + '…';
}

export function startLibrary({ dbFile, outRoot, port }: LibraryOptions): Promise<{ server: Server; url: string }> {
  // Read-only: the library never writes, so it can stay open while a sync runs.
  const db = existsSync(dbFile) ? new DatabaseSync(dbFile, { readOnly: true }) : null;
  const all = (sql: string, ...args: (string | number)[]): Row[] => (db ? (db.prepare(sql).all(...args) as Row[]) : []);

  const lessonRow = (id: string): Row | undefined => all(
    `SELECT i.id, i.community, i.course, i.section, i.position, i.title, i.url, i.duration_ms,
            i.body_text, i.resources, t.status, t.reason, t.text, t.word_count, t.source_url
     FROM items i LEFT JOIN transcripts t ON t.item_id = i.id WHERE i.id = ?`, id)[0];

  // Where the last sync wrote (recorded since 0.3.0), then the default folder for older syncs.
  // A db last written before 0.3.0 has no out_dir column, and read-only can't add it.
  const hasOutDir = all('PRAGMA table_info(communities)').some((c) => c.name === 'out_dir');
  const dirsFor = (slug: string): string[] => {
    const recorded = hasOutDir ? all('SELECT out_dir FROM communities WHERE slug = ?', slug)[0]?.out_dir : null;
    return [...new Set([recorded, join(outRoot, slug)].filter((d): d is string => typeof d === 'string'))];
  };
  const fileFor = (row: Row, kind: string, ext: string): string | null =>
    findLessonFile(dirsFor(String(row.community)), kind, ext, row.course as string | null, Number(row.position), String(row.title), (row.section as string | null) ?? null);
  const videoFor = (row: Row) => fileFor(row, 'videos', 'mp4');
  // A lesson's templates and attachments, as sync last saw them (resources/.lessons.json), with the
  // absolute path of each one on disk. Paths are checked to stay inside the sync folder.
  const filesFor = (row: Row): Array<Row & { path: string | null }> => {
    for (const dir of dirsFor(String(row.community))) {
      let index: Record<string, Row[]>;
      try { index = JSON.parse(readFileSync(join(dir, 'resources', '.lessons.json'), 'utf-8')); } catch { continue; }
      return (index[String(row.id)] ?? []).map((f) => {
        const path = typeof f.file === 'string' ? resolve(dir, f.file) : null;
        return { ...f, path: path && path.startsWith(resolve(dir) + sep) && existsSync(path) ? path : null };
      });
    }
    return [];
  };
  const playbookFor = (row: Row) => fileFor(row, 'playbooks', 'pdf');

  const routes: Record<string, (q: URLSearchParams) => unknown> = {
    '/api/library': () => {
      const communities = all('SELECT slug, name, last_synced_at FROM communities ORDER BY last_synced_at DESC');
      const items = all(
        `SELECT i.id, i.community, i.course, i.section, i.position, i.title, i.duration_ms, i.has_access,
                t.status, t.word_count
         FROM items i LEFT JOIN transcripts t ON t.item_id = i.id
         WHERE i.type = 'lesson' ORDER BY i.community, i.rowid`);
      for (const item of items) {
        item.has_video = videoFor(item) !== null;
        item.has_playbook = playbookFor(item) !== null;
      }
      return communities
        .map((c) => ({ ...c, items: items.filter((i) => i.community === c.slug) }))
        .filter((c) => c.items.length > 0);
    },
    '/api/item': (q) => {
      const row = lessonRow(q.get('id') ?? '');
      if (!row) return null;
      const files = filesFor(row).map(({ path, file: _file, ...f }) => ({ ...f, saved: path !== null, name: path && basename(path) }));
      return { ...row, has_video: videoFor(row) !== null, has_playbook: playbookFor(row) !== null, files };
    },
    '/api/search': (q) => {
      const term = (q.get('q') ?? '').trim();
      if (term.length < 2) return [];
      const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      // ponytail: LIKE scan over every transcript, then a read of every playbook; move to FTS5 if libraries get past ~10k lessons.
      const hits = all(
        `SELECT i.id, i.community, i.course, i.title, t.text
         FROM items i LEFT JOIN transcripts t ON t.item_id = i.id
         WHERE i.type = 'lesson' AND (i.title LIKE ?1 ESCAPE '\\' OR t.text LIKE ?1 ESCAPE '\\')
         LIMIT 60`, like,
      ).map(({ text, ...rest }): Row => ({ ...rest, snippet: snippet(String(text ?? ''), term) }));
      // Playbooks live on disk, not in the db: match their text too, so a takeaway or step is findable.
      const seen = new Set(hits.map((h) => h.id));
      const needle = term.toLowerCase();
      for (const row of all(`SELECT id, community, course, section, position, title FROM items WHERE type = 'lesson' ORDER BY community, rowid`)) {
        if (hits.length >= 60) break;
        if (seen.has(row.id)) continue;
        const json = fileFor(row, '.playbooks', 'json');
        const text = json ? playbookText(readFileSync(json, 'utf-8')) : '';
        if (text.toLowerCase().includes(needle)) hits.push({ id: row.id, community: row.community, course: row.course, title: row.title, snippet: snippet(text, term) });
      }
      return hits;
    },
  };

  const server = createServer((req, res) => {
    // Only answer to our own address, so another website can't read your library via DNS rebinding.
    const host = req.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(req.url ?? '/', `http://${host}`);

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
      return;
    }

    if (url.pathname === '/playbook') {
      const row = lessonRow(url.searchParams.get('id') ?? '');
      const path = row && playbookFor(row);
      if (!path) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': statSync(path).size });
      createReadStream(path).pipe(res);
      return;
    }

    if (url.pathname === '/file') {
      const row = lessonRow(url.searchParams.get('id') ?? '');
      const path = row && filesFor(row)[Number(url.searchParams.get('n'))]?.path;
      if (!path) {
        res.writeHead(404).end();
        return;
      }
      // Browsers show PDFs and images inline; anything else downloads under its real name.
      const type = MIME[extname(path).toLowerCase()];
      res.writeHead(200, {
        'content-type': type ?? 'application/octet-stream', 'content-length': statSync(path).size,
        'x-content-type-options': 'nosniff', 'content-disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(basename(path))}`,
      });
      createReadStream(path).pipe(res);
      return;
    }

    if (url.pathname === '/video') {
      const row = lessonRow(url.searchParams.get('id') ?? '');
      const path = row && videoFor(row);
      if (!path) {
        res.writeHead(404).end();
        return;
      }
      // Range support is what lets the <video> element seek when a timestamp is clicked.
      const size = statSync(path).size;
      const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '');
      if (!range) {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': size, 'accept-ranges': 'bytes' });
        createReadStream(path).pipe(res);
        return;
      }
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
        return;
      }
      res.writeHead(206, {
        'content-type': 'video/mp4', 'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes',
      });
      createReadStream(path, { start, end }).pipe(res);
      return;
    }

    const route = routes[url.pathname];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    try {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(route(url.searchParams)));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (error as Error).message }));
    }
  });
  server.on('close', () => db?.close());

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const actual = typeof address === 'object' && address ? address.port : port;
      resolve({ server, url: `http://127.0.0.1:${actual}/` });
    });
  });
}
