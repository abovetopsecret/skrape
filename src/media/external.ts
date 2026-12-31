import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { slugify } from '../store/markdown.js';
import { safeFileName } from './resources.js';
import type { ContentItem } from '../types.js';

export interface ExtractedLink {
  url: string;
  title: string;
  source: 'resource' | 'body';
}

export type ExternalAction =
  | { action: 'download'; kind: string; exportUrl: string; defaultExt: string; dedupeKey: string }
  | { action: 'manual'; kind: string; reason: string; dedupeKey: string }
  | { action: 'ignore' };

export interface ManualDownload {
  course: string;
  lesson: string;
  title: string;
  url: string | null;
  kind: string;
  reason: string;
}

export interface ExternalResourceCounts {
  saved: number;
  existing: number;
  manual: number;
}

export interface ExternalResourceOptions {
  gapMs?: number;
  fetchImpl?: typeof fetch;
  /** Called for each external file downloaded or flagged for manual download. */
  onExternal?: (event: { status: 'saved' | 'existing' | 'manual'; name: string; kind: string; reason?: string }) => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const DIRECT_FILE_EXTS = new Set([
  '.pdf', '.xlsx', '.xls', '.csv', '.tsv', '.docx', '.doc', '.pptx', '.ppt',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.txt', '.md', '.json',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.mp3', '.wav', '.m4a', '.fig', '.sketch', '.psd', '.ai', '.epub',
]);

const IGNORED_HOST_RE = /(^|\.)(skool\.com|loom\.com|vimeo\.com|youtube\.com|youtu\.be|wistia\.com|wistia\.net|mux\.com|instagram\.com|twitter\.com|x\.com|facebook\.com|fb\.com|linkedin\.com|tiktok\.com|threads\.net)$/i;

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

/** Strip common sentence-ending punctuation accidentally swept into a bare URL. */
function trimUrl(raw: string): string {
  let u = raw.trim();
  while (u.length > 0 && /[.,;:!?'"\]]$/.test(u)) u = u.slice(0, -1);
  // Balance trailing ')' only when there are more ')' than '(' in the URL.
  while (u.endsWith(')')) {
    const opens = (u.match(/\(/g) ?? []).length;
    const closes = (u.match(/\)/g) ?? []).length;
    if (closes > opens) u = u.slice(0, -1);
    else break;
  }
  return u;
}

/** Pull a readable label from text right before a URL (e.g. "Template - https://..." or "My Sheet (https://...)"). */
function inferBodyLabel(body: string, matchIndex: number, rawUrl: string): string {
  const before = body.slice(Math.max(0, matchIndex - 120), matchIndex);
  // Pattern 1: descriptionText() rich-text links render as "Label (https://...)"
  const paren = before.match(/([^\n()]{2,80})\(\s*$/);
  if (paren?.[1]) {
    const cleaned = paren[1].trim().replace(/^[-•*:\s]+/, '').trim();
    if (cleaned) return cleaned;
  }
  // Pattern 2: "Template - https://..." or "Template:\nhttps://..."
  const lines = before.split('\n').map((l) => l.trim()).filter(Boolean);
  const prev = lines[lines.length - 1] ?? '';
  if (prev && !/^https?:\/\//i.test(prev)) {
    const cleaned = prev.replace(/[\s:\-–—>]+$/, '').replace(/^[-•*]\s*/, '').trim();
    if (cleaned.length >= 2 && cleaned.length <= 80 && !/[.!?]$/.test(cleaned)) {
      return cleaned;
    }
  }
  return defaultTitleFromUrl(rawUrl);
}

function defaultTitleFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '');
    if (seg && seg !== 'edit' && seg !== 'view' && seg !== 'copy' && seg.length < 80) return seg;
    return u.hostname.replace(/^www\./, '');
  } catch {
    return 'resource';
  }
}

/** Collect every external HTTP(S) link from a lesson's Skool resources AND its description bodyText. */
export function extractLessonLinks(item: ContentItem): ExtractedLink[] {
  const out: ExtractedLink[] = [];
  const seen = new Set<string>();
  const add = (url: string, title: string, source: 'resource' | 'body') => {
    const clean = trimUrl(url);
    if (!/^https?:\/\//i.test(clean)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    out.push({ url: clean, title: title.trim() || defaultTitleFromUrl(clean), source });
  };

  for (const r of item.resources ?? []) {
    if (r.url) add(r.url, r.title, 'resource');
  }
  if (item.bodyText) {
    for (const match of item.bodyText.matchAll(URL_RE)) {
      const raw = match[0];
      const idx = match.index ?? 0;
      const clean = trimUrl(raw);
      add(clean, inferBodyLabel(item.bodyText, idx, clean), 'body');
    }
  }
  return out;
}

/** Classify an external link as auto-downloadable, manual-download-needed, or ignored non-file noise. */
export function classifyExternalUrl(rawUrl: string): ExternalAction {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { action: 'ignore' };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname;

  if (IGNORED_HOST_RE.test(host)) return { action: 'ignore' };

  // Google Workspace: Sheets, Docs, Slides, Forms
  if (host === 'docs.google.com') {
    const sheet = path.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (sheet?.[1]) {
      const id = sheet[1];
      return {
        action: 'download',
        kind: 'Google Sheet',
        exportUrl: `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`,
        defaultExt: '.xlsx',
        dedupeKey: `gsheet:${id}`,
      };
    }
    const doc = path.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    if (doc?.[1]) {
      const id = doc[1];
      return {
        action: 'download',
        kind: 'Google Doc',
        exportUrl: `https://docs.google.com/document/d/${id}/export?format=docx`,
        defaultExt: '.docx',
        dedupeKey: `gdoc:${id}`,
      };
    }
    const slides = path.match(/\/presentation\/d\/([a-zA-Z0-9_-]+)/);
    if (slides?.[1]) {
      const id = slides[1];
      return {
        action: 'download',
        kind: 'Google Slides',
        exportUrl: `https://docs.google.com/presentation/d/${id}/export/pptx`,
        defaultExt: '.pptx',
        dedupeKey: `gslides:${id}`,
      };
    }
    if (path.startsWith('/forms/')) {
      return { action: 'manual', kind: 'Google Form', reason: 'interactive Google Form — open in browser', dedupeKey: `gform:${u.origin}${path}` };
    }
  }

  // Google Drive: file vs folder
  if (host === 'drive.google.com') {
    const folder = path.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    if (folder?.[1]) {
      return { action: 'manual', kind: 'Google Drive folder', reason: 'Google Drive folder — open and download files manually', dedupeKey: `gdrive-folder:${folder[1]}` };
    }
    const file = path.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const idParam = u.searchParams.get('id');
    const id = file?.[1] || ((path === '/open' || path === '/uc') && idParam ? idParam : null);
    if (id) {
      return {
        action: 'download',
        kind: 'Google Drive file',
        exportUrl: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`,
        defaultExt: '',
        dedupeKey: `gdrive-file:${id}`,
      };
    }
  }

  // Dropbox shared file links
  if (host === 'dropbox.com' || host === 'dl.dropboxusercontent.com') {
    if (path.startsWith('/scl/fo/') || path.startsWith('/sh/')) {
      return { action: 'manual', kind: 'Dropbox folder', reason: 'Dropbox folder — open and download manually', dedupeKey: `dropbox-folder:${path}` };
    }
    if (path.startsWith('/s/') || path.startsWith('/scl/fi/')) {
      const dl = new URL(u.toString());
      dl.searchParams.set('dl', '1');
      return { action: 'download', kind: 'Dropbox file', exportUrl: dl.toString(), defaultExt: '', dedupeKey: `dropbox:${path}` };
    }
  }

  // Interactive template platforms that cannot be exported as static files without an account
  if (host === 'notion.so' || host.endsWith('.notion.site')) {
    return { action: 'manual', kind: 'Notion', reason: 'Notion page/template — open and duplicate manually', dedupeKey: `notion:${host}${path}` };
  }
  if (host === 'canva.com' && /\/design\//i.test(path)) {
    return { action: 'manual', kind: 'Canva', reason: 'Canva template — open and copy to your account', dedupeKey: `canva:${path}` };
  }
  if (host === 'figma.com' && /\/(file|design|board|proto|community)\//i.test(path)) {
    return { action: 'manual', kind: 'Figma', reason: 'Figma file — open and duplicate manually', dedupeKey: `figma:${path}` };
  }
  if (host === 'miro.com' && /\/app\/board\//i.test(path)) {
    return { action: 'manual', kind: 'Miro', reason: 'Miro board — open and copy manually', dedupeKey: `miro:${path}` };
  }
  if (host === 'airtable.com' && /\/(shr|app)/i.test(path)) {
    return { action: 'manual', kind: 'Airtable', reason: 'Airtable base — open and copy manually', dedupeKey: `airtable:${path}` };
  }

  // Direct downloadable file URL by extension
  const ext = extname(path.toLowerCase());
  if (ext && DIRECT_FILE_EXTS.has(ext)) {
    return { action: 'download', kind: 'Direct file', exportUrl: rawUrl, defaultExt: ext, dedupeKey: `url:${u.origin}${path}` };
  }

  return { action: 'ignore' };
}

/** Parse RFC 5987 filename*=UTF-8''... or filename="..." from a Content-Disposition header. */
export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const utf8 = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/);
  if (utf8?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8[1].trim().replace(/^["']|["']$/g, ''));
      if (decoded) return decoded;
    } catch {
      // fall through
    }
  }
  const plain = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim();
  return name || null;
}

function isAuthWallUrl(finalUrl: string): boolean {
  try {
    const h = new URL(finalUrl).hostname.toLowerCase();
    return h === 'accounts.google.com' || h.startsWith('login.') || h.startsWith('signin.');
  } catch {
    return false;
  }
}

function ensureExtension(name: string, defaultExt: string): string {
  if (!defaultExt) return name;
  return name.toLowerCase().endsWith(defaultExt.toLowerCase()) ? name : `${name}${defaultExt}`;
}

interface Manifest {
  [dedupeKey: string]: string; // relative path under outDir/resources
}

async function readManifest(path: string): Promise<Manifest> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as Manifest;
  } catch {
    return {};
  }
}

async function writeStreamAtomic(body: ReadableStream<Uint8Array>, dest: string): Promise<void> {
  const part = `${dest}.part`;
  try {
    await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), createWriteStream(part));
    await rename(part, dest);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/**
 * Download every publicly exportable external resource linked in lesson descriptions or Skool
 * resources (Google Sheets -> .xlsx, Google Docs -> .docx, Google Slides -> .pptx, public Google
 * Drive / Dropbox / direct PDFs/CSVs/ZIPs) into <outDir>/resources/<course>/, and return a
 * structured list of everything that could not be auto-downloaded (private links, Drive folders,
 * Notion/Canva/Figma/Miro/Airtable templates, failed downloads).
 */
export async function saveExternalResources(
  outDir: string,
  items: ContentItem[],
  options: ExternalResourceOptions = {},
): Promise<{ counts: ExternalResourceCounts; manual: ManualDownload[] }> {
  const { gapMs = 400, fetchImpl = fetch, onExternal } = options;
  const counts: ExternalResourceCounts = { saved: 0, existing: 0, manual: 0 };
  const manual: ManualDownload[] = [];
  const manifestPath = join(outDir, 'resources', '.external-manifest.json');
  const manifest = await readManifest(manifestPath);
  let manifestDirty = false;
  const seenKeys = new Set<string>();
  const takenPaths = new Set<string>();
  let networkRequests = 0;

  for (const item of items) {
    if (!item.hasAccess) continue;
    const course = item.course ?? 'Uncategorized';
    const links = extractLessonLinks(item);

    for (const link of links) {
      const classified = classifyExternalUrl(link.url);
      if (classified.action === 'ignore') continue;
      if (seenKeys.has(classified.dedupeKey)) continue;
      seenKeys.add(classified.dedupeKey);

      if (classified.action === 'manual') {
        counts.manual++;
        manual.push({ course, lesson: item.title, title: link.title, url: link.url, kind: classified.kind, reason: classified.reason });
        onExternal?.({ status: 'manual', name: link.title, kind: classified.kind, reason: classified.reason });
        continue;
      }

      // Already downloaded in a previous run and still on disk?
      const prevRel = manifest[classified.dedupeKey];
      if (prevRel && existsSync(join(outDir, 'resources', prevRel))) {
        counts.existing++;
        takenPaths.add(join(outDir, 'resources', prevRel));
        onExternal?.({ status: 'existing', name: prevRel.split('/').pop() ?? link.title, kind: classified.kind });
        continue;
      }

      if (networkRequests++ > 0 && gapMs > 0) await sleep(gapMs);

      let response: Response;
      try {
        response = await fetchImpl(classified.exportUrl, { redirect: 'follow' });
      } catch (error) {
        const reason = `network error (${error instanceof Error ? error.message : String(error)}) — download manually`;
        counts.manual++;
        manual.push({ course, lesson: item.title, title: link.title, url: link.url, kind: classified.kind, reason });
        onExternal?.({ status: 'manual', name: link.title, kind: classified.kind, reason });
        continue;
      }

      // Detect Google sign-in redirects, 401/403 private files, or missing files cleanly.
      if (isAuthWallUrl(response.url || '')) {
        await response.body?.cancel().catch(() => {});
        const reason = 'private / requires sign-in — open in browser and download manually';
        counts.manual++;
        manual.push({ course, lesson: item.title, title: link.title, url: link.url, kind: classified.kind, reason });
        onExternal?.({ status: 'manual', name: link.title, kind: classified.kind, reason });
        continue;
      }

      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        const reason =
          response.status === 401 || response.status === 403
            ? `private / access denied (HTTP ${response.status}) — open in browser and download manually`
            : response.status === 404
              ? 'link returned HTTP 404 (deleted or moved)'
              : `HTTP ${response.status} — download manually`;
        counts.manual++;
        manual.push({ course, lesson: item.title, title: link.title, url: link.url, kind: classified.kind, reason });
        onExternal?.({ status: 'manual', name: link.title, kind: classified.kind, reason });
        continue;
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      const expectsText = classified.defaultExt === '.txt' || classified.defaultExt === '.md';
      if (contentType.includes('text/html') && !expectsText) {
        await response.body?.cancel().catch(() => {});
        const reason =
          classified.kind.startsWith('Google')
            ? 'requires sign-in or access approval (Google returned HTML instead of file) — download manually'
            : 'link returned a web page instead of a file — open and download manually';
        counts.manual++;
        manual.push({ course, lesson: item.title, title: link.title, url: link.url, kind: classified.kind, reason });
        onExternal?.({ status: 'manual', name: link.title, kind: classified.kind, reason });
        continue;
      }

      const cdName = parseContentDispositionFilename(response.headers.get('content-disposition'));
      const rawName = cdName || ensureExtension(link.title, classified.defaultExt);
      const safeName = safeFileName(ensureExtension(rawName, classified.defaultExt));
      const courseSlug = slugify(course);
      const dir = join(outDir, 'resources', courseSlug);
      let dest = join(dir, safeName);

      // Avoid overwriting a different file that happened to share the same name in this course.
      if (takenPaths.has(dest)) {
        const dot = safeName.lastIndexOf('.');
        const tag = `-${classified.dedupeKey.replace(/[^a-zA-Z0-9]/g, '').slice(-8)}`;
        const unique = dot > 0 ? safeName.slice(0, dot) + tag + safeName.slice(dot) : safeName + tag;
        dest = join(dir, unique);
      }
      takenPaths.add(dest);

      await mkdir(dir, { recursive: true });
      try {
        await writeStreamAtomic(response.body as ReadableStream<Uint8Array>, dest);
      } catch (error) {
        const reason = `download interrupted (${error instanceof Error ? error.message : String(error)}) — download manually`;
        counts.manual++;
        manual.push({ course, lesson: item.title, title: link.title, url: link.url, kind: classified.kind, reason });
        onExternal?.({ status: 'manual', name: link.title, kind: classified.kind, reason });
        continue;
      }

      const finalName = dest.split('/').pop() ?? safeName;
      manifest[classified.dedupeKey] = `${courseSlug}/${finalName}`;
      manifestDirty = true;
      counts.saved++;
      onExternal?.({ status: 'saved', name: finalName, kind: classified.kind });
    }
  }

  if (manifestDirty) {
    await mkdir(join(outDir, 'resources'), { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  }

  return { counts, manual };
}

/**
 * Write <outDir>/MANUAL_DOWNLOADS.md listing every template, folder, private doc, or attachment
 * that could not be auto-downloaded so the user has an exact, clickable checklist.
 * Removes any stale MANUAL_DOWNLOADS.md when nothing needs manual action.
 */
export async function writeManualDownloadsReport(
  outDir: string,
  slug: string,
  items: ManualDownload[],
): Promise<void> {
  const reportPath = join(outDir, 'MANUAL_DOWNLOADS.md');
  if (items.length === 0) {
    await rm(reportPath, { force: true });
    return;
  }

  const byCourse = new Map<string, Map<string, ManualDownload[]>>();
  for (const item of items) {
    const lessons = byCourse.get(item.course) ?? new Map<string, ManualDownload[]>();
    byCourse.set(item.course, lessons);
    const list = lessons.get(item.lesson) ?? [];
    lessons.set(item.lesson, list);
    list.push(item);
  }

  const lines = [
    `# Manual downloads needed: skool.com/${slug}`,
    '',
    `**${items.length} item${items.length === 1 ? '' : 's'}** could not be auto-downloaded (private links, folders, interactive templates, or Skool uploads). Open each link below to grab it manually:`,
    '',
  ];

  for (const [course, lessons] of byCourse) {
    lines.push(`## ${course}`, '');
    for (const [lesson, list] of lessons) {
      lines.push(`### ${lesson}`, '');
      for (const m of list) {
        const label = m.title.replace(/[[\]]/g, '\\$&');
        const link = m.url ? `[${label}](${m.url})` : label;
        lines.push(`- ${link} · \`${m.kind}\` — ${m.reason}`);
      }
      lines.push('');
    }
  }

  lines.push(`_Checked ${new Date().toISOString()}_`, '');
  await mkdir(outDir, { recursive: true });
  await writeFile(reportPath, lines.join('\n'), 'utf-8');
}

export interface LessonFile {
  title: string;
  kind: string;
  url: string | null;
  /** Path under outDir when it's on disk. */
  file: string | null;
  /** Why it needs a manual download, when it isn't on disk. */
  reason: string | null;
}

/**
 * Write <outDir>/resources/.lessons.json: every lesson's templates, docs and attachments, keyed by
 * library item id, each with its saved path or why to grab it by hand. Built from disk, so it is
 * right whichever download steps ran. The library reads it to show a lesson's files.
 */
export async function writeLessonFilesIndex(outDir: string, slug: string, items: ContentItem[], manual: ManualDownload[]): Promise<void> {
  const manifest = await readManifest(join(outDir, 'resources', '.external-manifest.json'));
  const onDisk = (rel: string) => (existsSync(join(outDir, rel)) ? rel : null);
  const index: Record<string, LessonFile[]> = {};

  for (const item of items) {
    if (!item.hasAccess) continue;
    const files: LessonFile[] = [];
    for (const link of extractLessonLinks(item)) {
      const c = classifyExternalUrl(link.url);
      if (c.action === 'ignore') continue;
      const saved = c.action === 'download' && manifest[c.dedupeKey] ? onDisk(`resources/${manifest[c.dedupeKey]}`) : null;
      const reason = saved ? null
        : c.action === 'manual' ? c.reason
          : manual.find((m) => m.url === link.url)?.reason ?? 'not downloaded — open the link to get it';
      files.push({ title: link.title, kind: c.kind, url: link.url, file: saved, reason });
    }
    const course = slugify(item.course ?? 'Uncategorized');
    for (const r of item.resources ?? []) {
      if (r.url || !r.fileId) continue;
      const name = safeFileName(r.fileName ?? r.title);
      const dot = name.lastIndexOf('.');
      const tagged = dot > 0 ? `${name.slice(0, dot)}-${r.fileId.slice(0, 8)}${name.slice(dot)}` : `${name}-${r.fileId.slice(0, 8)}`;
      const saved = onDisk(`resources/${course}/${tagged}`) ?? onDisk(`resources/${course}/${name}`);
      const reason = saved ? null
        : manual.find((m) => m.lesson === item.title && m.title === name)?.reason ?? 'uploaded to Skool — download it on the lesson page';
      files.push({ title: r.fileName ?? r.title, kind: 'Skool upload', url: item.url, file: saved, reason });
    }
    if (files.length > 0) index[`${slug}:${item.type}:${item.nativeId}`] = files;
  }

  await mkdir(join(outDir, 'resources'), { recursive: true });
  await writeFile(join(outDir, 'resources', '.lessons.json'), JSON.stringify(index, null, 2) + '\n', 'utf-8');
}
