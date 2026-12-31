import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPlaybook, timeUrl } from '../../src/playbook/render.js';
import { parseLessonHeader } from '../../src/playbook/index.js';
import { writeTranscript } from '../../src/store/markdown.js';
import type { Playbook } from '../../src/playbook/schema.js';

const meta = {
  lessonTitle: 'Fix CPMs', course: 'Ads', section: 'Basics', minutes: 10,
  lessonUrl: 'https://www.skool.com/demo/classroom/abc?md=l1', videoUrl: 'https://www.loom.com/share/aaa',
};

const book: Playbook = {
  kicker: 'Meta ads', title: 'Fix your **CPMs**', speaker: 'Adam', summary: 'Short <script>alert(1)</script>',
  stats: [{ value: '$20 → $150', label: 'same toy' }],
  takeaways: ['Your creative is your targeting'],
  sections: [{ heading: 'Steps', timestamp: '6:28', blocks: [
    { type: 'steps', steps: [{ title: 'Audit', text: 'Look at copy', timestamp: '1:02:03' }] },
    { type: 'table', columns: ['Word', 'Vertical'], rows: [], blankRows: 3 },
    { type: 'links', links: [{ label: 'Bad', url: 'javascript:alert(1)', note: null }] },
  ] }],
};

describe('renderPlaybook', () => {
  const html = renderPlaybook(book, meta);

  it('escapes everything Claude wrote and only allows bold and italic', () => {
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Fix your <strong>CPMs</strong>');
    expect(html).not.toContain('javascript:');
  });

  it('links timestamps into the video and the header to the Skool lesson', () => {
    expect(html).toContain('href="https://www.loom.com/share/aaa?t=388"');
    expect(html).toContain('?t=3723');
    expect(html).toContain('href="https://www.skool.com/demo/classroom/abc?md=l1"');
  });

  it('draws a blank worksheet with the asked-for rows', () => {
    expect(html.match(/<tr><td><\/td><td><\/td><\/tr>/g)).toHaveLength(3);
  });
});

describe('timeUrl', () => {
  it('uses each host\'s own time format and refuses non-web links', () => {
    expect(timeUrl('https://youtu.be/x', '1:30')).toBe('https://youtu.be/x?t=90');
    expect(timeUrl('https://vimeo.com/1', '0:05')).toBe('https://vimeo.com/1#t=5s');
    expect(timeUrl('file:///etc/passwd', '0:05')).toBeNull();
    expect(timeUrl('https://youtu.be/x', 'soon')).toBeNull();
  });
});

describe('parseLessonHeader', () => {
  it('reads back what writeTranscript wrote', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skool-pb-'));
    const path = await writeTranscript(dir, {
      nativeId: 'l1', type: 'lesson', title: 'Fix CPMs', index: 0, course: 'Ads', section: 'Basics',
      url: meta.lessonUrl, videoUrl: meta.videoUrl, durationMs: 600_000, hasAccess: true, publishedAt: null, bodyText: null,
    }, '[0:00] hi', { wordCount: 1, sourceUrl: meta.videoUrl });
    expect(parseLessonHeader(await readFile(path, 'utf-8'))).toEqual(meta);
  });
});
