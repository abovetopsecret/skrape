import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { browserLaunchOptions } from '../auth/session.js';
import { generatePlaybook } from './generate.js';
import { renderPlaybook, type LessonMeta } from './render.js';
import type { Playbook } from './schema.js';

export interface PlaybookCounts {
  made: number;
  existing: number;
  failed: Array<{ lesson: string; reason: string }>;
}

export interface PlaybookOptions {
  model?: string;
  concurrency?: number;
  onLesson?: (event: { course: string; title: string; outcome: 'made' | 'existing' | 'failed'; done: number; total: number; reason?: string }) => void;
}

/** Course, module, length and links back out of the header writeTranscript puts on every lesson file. */
export function parseLessonHeader(file: string): LessonMeta {
  const line = (prefix: string) => file.match(new RegExp(`^> ${prefix}: (.*)$`, 'm'))?.[1]?.trim() ?? null;
  const fields = (line('Course') ?? '').split(/\s{2}\|\s{2}/);
  const section = fields.find((f) => f.startsWith('Section: '))?.slice(9) ?? null;
  const minutes = Number(fields.find((f) => / min$/.test(f))?.replace(/ min$/, '')) || 0;
  const source = line('Source');
  return {
    lessonTitle: file.match(/^# (.*)$/m)?.[1]?.trim() ?? 'Untitled lesson',
    course: fields[0] && fields[0] !== '-' ? fields[0] : null,
    section,
    minutes,
    videoUrl: source && /^https?:/.test(source) && !/skool\.com/.test(source) ? source : null,
    lessonUrl: line('Lesson') ?? (source && /skool\.com/.test(source) ? source : null),
  };
}

async function transcriptFiles(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  return ((await readdir(root, { recursive: true })) as string[]).filter((rel) => rel.endsWith('.md')).sort();
}

/**
 * Turn every saved transcript into a playbook PDF at the same place in the classroom tree:
 * transcripts/NN-course/NN-module/NN-lesson.md → playbooks/NN-course/NN-module/NN-lesson.pdf.
 * Claude's content is kept in .playbooks/ so a design change re-renders without asking again.
 */
export async function buildPlaybooks(outDir: string, { model, concurrency = 3, onLesson }: PlaybookOptions = {}): Promise<PlaybookCounts> {
  const files = await transcriptFiles(join(outDir, 'transcripts'));
  const counts: PlaybookCounts = { made: 0, existing: 0, failed: [] };
  let done = 0;
  const shared: { browser?: Promise<PdfBrowser> } = {};
  const getBrowser = () =>
    (shared.browser ??= import('playwright').then(({ chromium }) => chromium.launch({ ...browserLaunchOptions(), headless: true }) as Promise<PdfBrowser>));

  const one = async (rel: string) => {
    const base = rel.replace(/\.md$/, '');
    const pdf = join(outDir, 'playbooks', `${base}.pdf`);
    const cache = join(outDir, '.playbooks', `${base}.json`);
    let meta: LessonMeta | null = null;
    const report = (outcome: 'made' | 'existing' | 'failed', reason?: string) => {
      done++;
      if (outcome === 'failed') counts.failed.push({ lesson: base, reason: reason! });
      else counts[outcome]++;
      const event = { course: meta?.course ?? base.split('/')[0]!, title: meta?.lessonTitle ?? base, outcome, done, total: files.length, reason };
      try { onLesson?.(event); } catch { /* cosmetic */ }
    };
    try {
      const file = await readFile(join(outDir, 'transcripts', rel), 'utf-8');
      meta = parseLessonHeader(file);
      if (existsSync(pdf)) return report('existing');
      let book: Playbook;
      if (existsSync(cache)) book = JSON.parse(await readFile(cache, 'utf-8')) as Playbook;
      else {
        book = await generatePlaybook(file, { model });
        await mkdir(dirname(cache), { recursive: true });
        await writeFile(cache, JSON.stringify(book, null, 2));
      }
      await writePdf(await getBrowser(), renderPlaybook(book, meta), pdf);
      report('made');
    } catch (error) {
      report('failed', (error as Error).message);
    }
  };

  // ponytail: simple shared-cursor pool; sync.ts has the same shape.
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, files.length)) }, async () => {
    while (cursor < files.length) await one(files[cursor++]!);
  });
  try {
    await Promise.all(workers);
  } finally {
    if (shared.browser) await (await shared.browser.catch(() => null))?.close().catch(() => undefined);
  }
  return counts;
}

interface PdfBrowser {
  newPage(): Promise<PdfPage>;
  close(): Promise<void>;
}

interface PdfPage {
  setContent(html: string, opts: object): Promise<void>;
  pdf(opts: object): Promise<Buffer>;
  close(): Promise<void>;
}

async function writePdf(browser: PdfBrowser, html: string, path: string): Promise<void> {
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, await page.pdf({ preferCSSPageSize: true, printBackground: true }));
  } finally {
    await page.close();
  }
}
