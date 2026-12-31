import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyPath, slugify, transcriptPath, writeTranscript } from '../../src/store/markdown.js';
import type { ContentItem } from '../../src/types.js';

const item: ContentItem = {
  nativeId: 'l1', type: 'lesson', title: 'How To Create a FB Ad Account!', index: 3,
  course: 'Facebook Ads Masterclass 2.0', section: 'Prepare Ad Account', url: null,
  videoUrl: 'https://www.loom.com/share/aaa', durationMs: 991895,
  hasAccess: true, publishedAt: null, bodyText: null,
};

describe('slugify', () => {
  it('lowercases and hyphenates', () => {
    expect(slugify('How To Create')).toBe('how-to-create');
  });
  it('drops punctuation', () => {
    expect(slugify('FB Ad Account!')).toBe('fb-ad-account');
  });
  it('collapses runs of separators', () => {
    expect(slugify('a   --  b')).toBe('a-b');
  });
  it('falls back for an empty result rather than producing an empty filename', () => {
    expect(slugify('!!!')).toBe('untitled');
  });
  it('handles emoji-laden titles', () => {
    expect(slugify('🚀ROAD TO 8-FIGURES🚀')).toBe('road-to-8-figures');
  });
});

describe('transcriptPath', () => {
  it('mirrors the classroom: numbered course, module and lesson folders, counted from 1', () => {
    const placed = { ...item, courseIndex: 1, sectionIndex: 0, position: 2 };
    expect(transcriptPath('/out', placed)).toBe(
      '/out/transcripts/02-facebook-ads-masterclass-20/01-prepare-ad-account/03-how-to-create-a-fb-ad-account.md');
  });

  it('puts a lesson outside any module straight in its course folder', () => {
    const loose = { ...item, section: null, courseIndex: 0, sectionIndex: null, position: 0 };
    expect(transcriptPath('/out', loose)).toBe('/out/transcripts/01-facebook-ads-masterclass-20/01-how-to-create-a-fb-ad-account.md');
  });

  it('falls back to the course-wide index when no position is known', () => {
    expect(transcriptPath('/out', item)).toBe('/out/transcripts/facebook-ads-masterclass-20/04-how-to-create-a-fb-ad-account.md');
  });

  it('pads to padWidth so 9, 10, 99, 100 sort in order', () => {
    const names = [8, 9, 98, 99].map((index) => transcriptPath('/out', { ...item, index }, 3).split('/').pop());
    expect([...names].sort()).toEqual(names);
    expect(names[0]).toMatch(/^009-/);
    expect(names[3]).toMatch(/^100-/);
  });
});

describe('legacyPath', () => {
  it('is the pre-0.5 flat layout, so old files can be moved', () => {
    expect(legacyPath('/out', 'transcripts', 'md', item)).toBe('/out/transcripts/facebook-ads-masterclass-20/03-how-to-create-a-fb-ad-account.md');
  });
});

describe('writeTranscript', () => {
  it('writes a file with a title, metadata line, source link and body', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skool-'));
    const path = await writeTranscript(dir, item, '[0:01] Hello there.', {
      wordCount: 3275, sourceUrl: 'https://www.loom.com/share/aaa',
    });
    const content = await readFile(path, 'utf-8');
    expect(content).toContain('# How To Create a FB Ad Account!');
    expect(content).toContain('Facebook Ads Masterclass 2.0');
    expect(content).toContain('Prepare Ad Account');
    expect(content).toContain('17 min');
    expect(content).toContain('3,275 words');
    expect(content).toContain('https://www.loom.com/share/aaa');
    expect(content).toContain('[0:01] Hello there.');
  });

  it('creates missing parent directories', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skool-'));
    const path = await writeTranscript(dir, item, 'body', { wordCount: 1, sourceUrl: 'u' });
    expect(await readFile(path, 'utf-8')).toContain('body');
  });

  it('collapses whitespace runs in title and metadata', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skool-'));
    const itemWithWhitespace = {
      ...item,
      title: 'Title  with\n  multiple   spaces',
      course: 'Course\n  Name',
      section: 'Section\t\twith\t\ttabs',
    };
    const path = await writeTranscript(dir, itemWithWhitespace, 'body', {
      wordCount: 100,
      sourceUrl: 'https://example.com',
    });
    const content = await readFile(path, 'utf-8');
    expect(content).toContain('# Title with multiple spaces');
    expect(content).toContain('Course Name');
    expect(content).toContain('Section with tabs');
  });

  it('supports optional padWidth parameter for writeTranscript', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skool-'));
    const highIndexItem = { ...item, index: 99 };
    const path = await writeTranscript(dir, highIndexItem, 'body', {
      wordCount: 1,
      sourceUrl: 'u',
    }, 3);
    expect(path).toContain('/100-');
  });
});

describe('writeTranscript resources', () => {
  it('lists links, and points uploaded files at the lesson on Skool', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skrape-md-'));
    const path = await writeTranscript(dir, {
      ...item, url: 'https://www.skool.com/demo/classroom/abcd1234?md=l1', bodyText: 'Watch this first.',
      resources: [{ title: 'Doc [v2]', url: 'https://docs.example.com/doc' }, { title: 'Worksheet', url: null, fileName: 'worksheet.pdf' }],
    }, 'body', { wordCount: 1, sourceUrl: 'x' });
    const text = await readFile(path, 'utf-8');
    expect(text).toContain('Watch this first.');
    expect(text).toContain('- [Doc \\[v2\\]](https://docs.example.com/doc)');
    expect(text).toContain('- Worksheet (worksheet.pdf): [download on Skool](https://www.skool.com/demo/classroom/abcd1234?md=l1)');
  });
});
