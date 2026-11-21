import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpStatusError, safeFileName, saveResources } from '../../src/media/resources.js';
import type { ContentItem, Resource } from '../../src/types.js';

const lesson = (title: string, resources: Resource[], hasAccess = true): ContentItem => ({
  nativeId: title, type: 'lesson', title, index: 0, course: 'Course One', section: null, url: null,
  videoUrl: null, durationMs: 0, hasAccess, publishedAt: null, bodyText: null, resources,
});
const file = (fileId: string, fileName: string): Resource => ({ title: fileName, url: null, fileName, fileId });

describe('saveResources', () => {
  it('saves files once, skips what is on disk, retries, and reports failures with their status', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'skrape-res-'));
    const signs: string[] = [];
    let flaky = 0;
    const sign = async (id: string) => {
      signs.push(id);
      if (id === 'gone') throw new HttpStatusError(429, 'asking Skool for the download link');
      if (id === 'flaky' && flaky++ === 0) throw new TypeError('fetch failed');
      return `https://files.skool.com/f/${id}?Signature=x`;
    };
    const fetchImpl = (async (url: string) => new Response(`body of ${new URL(url).pathname}`)) as typeof fetch;
    const items = [
      lesson('Intro', [file('a', 'guide.pdf'), { title: 'Doc', url: 'https://docs.example.com/d' }]),
      lesson('Next', [file('a', 'guide.pdf'), file('b', 'guide.pdf'), file('flaky', 'w/ork:sheet.zip'), file('gone', 'lost.pdf')]),
      lesson('Locked', [file('c', 'secret.pdf')], false),
    ];
    const options = { gapMs: 0, retryWaitsMs: [0, 0], fetchImpl };

    const first = await saveResources(outDir, items, sign, options);
    expect(first.counts).toEqual({ ok: 3, fail: 1, skip: 0 });
    expect(first.failures[0]!.reason).toBe('attachment: HTTP 429 asking Skool for the download link');
    expect(signs.filter((id) => id === 'gone')).toHaveLength(3); // first try + 2 retries
    expect(signs).not.toContain('c');

    const dir = join(outDir, 'resources', 'course-one');
    expect((await readdir(dir)).sort()).toEqual(['guide-b.pdf', 'guide.pdf', 'w-ork-sheet.zip']);
    expect(await readFile(join(dir, 'guide.pdf'), 'utf8')).toBe('body of /f/a');
    expect(await readFile(join(outDir, 'resources', 'LINKS.md'), 'utf8')).toContain('## Course One\n\n### Intro\n\n- [Doc](https://docs.example.com/d)');

    signs.length = 0;
    const second = await saveResources(outDir, items, sign, options);
    expect(second.counts).toEqual({ ok: 0, fail: 1, skip: 3 });
    expect(signs.every((id) => id === 'gone')).toBe(true);
  });

  it('cleans names that are not allowed in file names', () => {
    expect(safeFileName('a/b\\c:d*e?"f<g>h|i')).toBe('a-b-c-d-e--f-g-h-i');
    expect(safeFileName(' ..')).toBe('file');
  });
});
