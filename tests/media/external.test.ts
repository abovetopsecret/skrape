import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyExternalUrl,
  extractLessonLinks,
  parseContentDispositionFilename,
  saveExternalResources,
  writeLessonFilesIndex,
  writeManualDownloadsReport,
} from '../../src/media/external.js';
import type { ContentItem } from '../../src/types.js';

const lesson = (title: string, bodyText: string | null, resources: ContentItem['resources'] = []): ContentItem => ({
  nativeId: title,
  type: 'lesson',
  title,
  index: 0,
  course: 'Growth Metrics',
  section: null,
  url: `https://www.skool.com/demo/classroom/c1?md=${title}`,
  videoUrl: null,
  durationMs: 0,
  hasAccess: true,
  publishedAt: null,
  bodyText,
  resources,
});

describe('extractLessonLinks', () => {
  it('extracts Google Sheet URLs from plain lesson descriptions with inferred label', () => {
    const item = lesson(
      'Daily Dashboard',
      'Learn how to track profitable growth.\n\nTemplate -\nhttps://docs.google.com/spreadsheets/d/1ZchV3wjQNKao9la1Nm7UdQxcBfDQyh-gpyHM1-nbp0g/edit?usp=sharing',
    );
    const links = extractLessonLinks(item);
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({
      url: 'https://docs.google.com/spreadsheets/d/1ZchV3wjQNKao9la1Nm7UdQxcBfDQyh-gpyHM1-nbp0g/edit?usp=sharing',
      title: 'Template',
      source: 'body',
    });
  });

  it('extracts rich-text parenthesized links and deduplicates against Skool resources', () => {
    const url = 'https://docs.google.com/document/d/abc123XYZ/edit';
    const item = lesson(
      'SOP',
      `Grab the SOP Guide (${url}). Also see https://notion.so/my-workspace/playbook.`,
      [{ title: 'Official SOP', url }],
    );
    const links = extractLessonLinks(item);
    expect(links).toHaveLength(2);
    expect(links[0]!.title).toBe('Official SOP');
    expect(links[1]!.url).toBe('https://notion.so/my-workspace/playbook');
  });
});

describe('classifyExternalUrl', () => {
  it('maps Google Sheets, Docs, Slides, Drive files, Dropbox, and direct PDFs to download actions', () => {
    expect(classifyExternalUrl('https://docs.google.com/spreadsheets/d/1ZchV3wjQNKao9la1Nm7/edit?usp=sharing')).toEqual({
      action: 'download',
      kind: 'Google Sheet',
      exportUrl: 'https://docs.google.com/spreadsheets/d/1ZchV3wjQNKao9la1Nm7/export?format=xlsx',
      defaultExt: '.xlsx',
      dedupeKey: 'gsheet:1ZchV3wjQNKao9la1Nm7',
    });
    expect(classifyExternalUrl('https://docs.google.com/document/d/DOC_ID_1/edit')).toMatchObject({
      action: 'download',
      kind: 'Google Doc',
      exportUrl: 'https://docs.google.com/document/d/DOC_ID_1/export?format=docx',
      defaultExt: '.docx',
    });
    expect(classifyExternalUrl('https://docs.google.com/presentation/d/SLIDE_1/edit')).toMatchObject({
      action: 'download',
      kind: 'Google Slides',
      exportUrl: 'https://docs.google.com/presentation/d/SLIDE_1/export/pptx',
      defaultExt: '.pptx',
    });
    expect(classifyExternalUrl('https://drive.google.com/file/d/DRV_99/view?usp=sharing')).toMatchObject({
      action: 'download',
      kind: 'Google Drive file',
      exportUrl: 'https://drive.google.com/uc?export=download&id=DRV_99',
    });
    expect(classifyExternalUrl('https://www.dropbox.com/s/abc/checklist.pdf?dl=0')).toMatchObject({
      action: 'download',
      kind: 'Dropbox file',
      exportUrl: 'https://www.dropbox.com/s/abc/checklist.pdf?dl=1',
    });
    expect(classifyExternalUrl('https://cdn.example.com/files/deck.pdf')).toMatchObject({
      action: 'download',
      kind: 'Direct file',
      defaultExt: '.pdf',
    });
  });

  it('flags folders and interactive templates as manual downloads and ignores video/social noise', () => {
    expect(classifyExternalUrl('https://drive.google.com/drive/folders/FOLDER_123')).toMatchObject({
      action: 'manual',
      kind: 'Google Drive folder',
    });
    expect(classifyExternalUrl('https://myteam.notion.site/Template-123')).toMatchObject({
      action: 'manual',
      kind: 'Notion',
    });
    expect(classifyExternalUrl('https://www.canva.com/design/DAF123/view')).toMatchObject({
      action: 'manual',
      kind: 'Canva',
    });
    expect(classifyExternalUrl('https://www.loom.com/share/abc')).toEqual({ action: 'ignore' });
    expect(classifyExternalUrl('https://www.skool.com/demo/classroom')).toEqual({ action: 'ignore' });
    expect(classifyExternalUrl('https://instagram.com/someone')).toEqual({ action: 'ignore' });
  });
});

describe('parseContentDispositionFilename', () => {
  it('prefers RFC 5987 UTF-8 filename over ASCII fallback', () => {
    const header = `attachment; filename="OriginPerformanceTrackingDashboard.xlsx"; filename*=UTF-8''Origin%20Performance%20Tracking%20Dashboard.xlsx`;
    expect(parseContentDispositionFilename(header)).toBe('Origin Performance Tracking Dashboard.xlsx');
  });
});

describe('saveExternalResources & writeManualDownloadsReport', () => {
  it('downloads public Sheets with real filename, skips on re-run, and flags private/HTML/Notion links for manual dl', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'skrape-ext-'));
    const fetched: string[] = [];

    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      fetched.push(url);
      if (url.includes('PUBLIC_SHEET')) {
        return new Response('PK-fake-xlsx-bytes', {
          status: 200,
          headers: {
            'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'content-disposition': `attachment; filename="Fallback.xlsx"; filename*=UTF-8''Origin%20Performance%20Tracking%20Dashboard.xlsx`,
          },
        });
      }
      if (url.includes('PRIVATE_DOC')) {
        return new Response('<html>Sign in - Google Accounts</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.includes('FORBIDDEN_PDF')) {
        return new Response('Forbidden', { status: 403 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const items = [
      lesson(
        'Tracking Lesson',
        [
          'Template -',
          'https://docs.google.com/spreadsheets/d/PUBLIC_SHEET/edit?usp=sharing',
          'Private SOP - https://docs.google.com/document/d/PRIVATE_DOC/edit',
          'Drive Vault - https://drive.google.com/drive/folders/DRV_FOLDER_1',
          'Notion Hub - https://www.notion.so/growth-os-123',
        ].join('\n'),
        [{ title: 'Locked PDF', url: 'https://files.example.com/secret/FORBIDDEN_PDF.pdf' }],
      ),
    ];

    const first = await saveExternalResources(outDir, items, { gapMs: 0, fetchImpl });
    expect(first.counts).toEqual({ saved: 1, existing: 0, manual: 4 });
    expect(fetched).toHaveLength(3); // public sheet, private doc, forbidden pdf (folder & notion didn't waste network)

    const dir = join(outDir, 'resources', 'growth-metrics');
    expect(await readdir(dir)).toEqual(['Origin Performance Tracking Dashboard.xlsx']);
    expect(await readFile(join(dir, 'Origin Performance Tracking Dashboard.xlsx'), 'utf-8')).toBe('PK-fake-xlsx-bytes');

    await writeManualDownloadsReport(outDir, 'demo', first.manual);
    const report = await readFile(join(outDir, 'MANUAL_DOWNLOADS.md'), 'utf-8');
    expect(report).toContain('4 items');
    expect(report).toContain('Private SOP');
    expect(report).toContain('Google returned HTML instead of file');
    expect(report).toContain('Drive Vault');
    expect(report).toContain('Notion Hub');
    expect(report).toContain('Locked PDF');
    expect(report).toContain('HTTP 403');

    // Second run skips the already-downloaded public sheet without fetching it again.
    fetched.length = 0;
    const second = await saveExternalResources(outDir, items, { gapMs: 0, fetchImpl });
    expect(second.counts).toEqual({ saved: 0, existing: 1, manual: 4 });
    expect(fetched.some((u) => u.includes('PUBLIC_SHEET'))).toBe(false);

    // Clearing manual downloads removes stale MANUAL_DOWNLOADS.md.
    await writeManualDownloadsReport(outDir, 'demo', []);
    expect(existsSync(join(outDir, 'MANUAL_DOWNLOADS.md'))).toBe(false);
  });
});

describe('writeLessonFilesIndex', () => {
  it('records each lesson file as saved on disk or with why to grab it by hand', async () => {
    const out = await mkdtemp(join(tmpdir(), 'skrape-index-'));
    const sheet = 'https://docs.google.com/spreadsheets/d/1ZchV3wjQNKao9la1Nm7UdQxcBfDQyh-gpyHM1-nbp0g/edit?usp=sharing';
    await mkdir(join(out, 'resources', 'growth-metrics'), { recursive: true });
    await writeFile(join(out, 'resources', 'growth-metrics', 'Dashboard.xlsx'), 'x');
    await writeFile(join(out, 'resources', 'growth-metrics', 'Guide.pdf'), 'x');
    await writeFile(join(out, 'resources', '.external-manifest.json'), JSON.stringify({ 'gsheet:1ZchV3wjQNKao9la1Nm7UdQxcBfDQyh-gpyHM1-nbp0g': 'growth-metrics/Dashboard.xlsx' }));
    const items = [
      lesson('Daily Dashboard', `Template -\n${sheet}\nAlso https://www.notion.so/team/Plan-123`, [
        { title: 'Guide', url: null, fileId: 'f1aaaaaaaa', fileName: 'Guide.pdf' },
        { title: 'Swipe file', url: null, fileId: 'f2bbbbbbbb', fileName: 'Swipes.zip' },
      ]),
      lesson('No files', 'Just talk, and a https://www.youtube.com/watch?v=x video.'),
    ];
    await writeLessonFilesIndex(out, 'demo', items, []);
    const index = JSON.parse(await readFile(join(out, 'resources', '.lessons.json'), 'utf-8'));

    expect(Object.keys(index)).toEqual(['demo:lesson:Daily Dashboard']);
    const files = index['demo:lesson:Daily Dashboard'];
    expect(files.map((f: { title: string; file: string | null }) => [f.title, f.file])).toEqual([
      ['Template', 'resources/growth-metrics/Dashboard.xlsx'],
      [expect.any(String), null],
      ['Guide.pdf', 'resources/growth-metrics/Guide.pdf'],
      ['Swipes.zip', null],
    ]);
    expect(files[1].kind).toBe('Notion');
    expect(files[1].reason).toMatch(/manually/);
    expect(files[3].reason).toMatch(/download it on the lesson page/);
    expect(files[3].url).toBe(items[0]!.url);
  });
});
