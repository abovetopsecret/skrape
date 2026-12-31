import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import type { Server } from 'node:http';
import { openDb } from '../../src/store/db.js';
import { videoPath } from '../../src/store/markdown.js';
import { startLibrary, snippet } from '../../src/library/server.js';
import type { ContentItem } from '../../src/types.js';

const lesson: ContentItem = {
  nativeId: 'l1', type: 'lesson', title: 'Pricing 100%', index: 1, course: 'Offers', section: 'Module',
  url: null, videoUrl: 'https://www.loom.com/share/a', durationMs: 60_000, hasAccess: true, publishedAt: null, bodyText: null,
};

const other: ContentItem = { ...lesson, nativeId: 'l2', title: 'Elsewhere' };
// Same title as `lesson`, in another module: must not pick up lesson's playbook.
const twin: ContentItem = { ...lesson, nativeId: 'l3', section: 'Other Module' };

describe('library server', () => {
  let dir: string, server: Server, url: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'skrape-lib-'));
    const db = openDb(join(dir, 'skool.db'));
    db.upsertCommunity('demo', 'demo');
    const { id } = db.upsertItem('demo', lesson);
    db.saveTranscript(id, { status: 'ok', text: '[0:00] Sell the outcome.\n\n[0:30] Deliver the system.', wordCount: 6, provider: 'loom', sourceUrl: 'x' });
    db.upsertItem('demo', twin);
    // A second community synced with -o somewhere else: its folder is recorded, not under outRoot.
    db.upsertCommunity('elsewhere', 'elsewhere', join(dir, 'custom', 'elsewhere'));
    db.upsertItem('elsewhere', other);
    db.close();
    for (const video of [videoPath(join(dir, 'out', 'demo'), lesson, 2), videoPath(join(dir, 'custom', 'elsewhere'), other, 3)]) {
      mkdirSync(dirname(video), { recursive: true });
      writeFileSync(video, '0123456789');
    }
    // A playbook in the classroom layout, with Claude's content kept beside it for search.
    const pb = join(dir, 'out', 'demo', 'playbooks', '01-offers', '01-module', '01-pricing-100.pdf');
    mkdirSync(dirname(pb), { recursive: true });
    writeFileSync(pb, '%PDF-1.4 test');
    const json = join(dir, 'out', 'demo', '.playbooks', '01-offers', '01-module', '01-pricing-100.json');
    mkdirSync(dirname(json), { recursive: true });
    writeFileSync(json, JSON.stringify({ type: 'x', takeaways: ['Anchor the price to the outcome'] }));
    ({ server, url } = await startLibrary({ dbFile: join(dir, 'skool.db'), outRoot: join(dir, 'out'), port: 0 }));
  });
  afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

  it('lists communities with their lessons and finds videos on disk', async () => {
    const communities = await (await fetch(`${url}api/library`)).json();
    const demo = communities.find((c: { slug: string }) => c.slug === 'demo');
    expect(demo.items).toHaveLength(2);
    expect(demo.items[0]).toMatchObject({ title: 'Pricing 100%', status: 'ok', has_video: true, has_playbook: true });
    expect(demo.items[1]).toMatchObject({ title: 'Pricing 100%', has_playbook: false });
  });

  it('finds videos in the folder a sync recorded, even outside the default', async () => {
    const communities = await (await fetch(`${url}api/library`)).json();
    expect(communities.find((c: { slug: string }) => c.slug === 'elsewhere').items[0].has_video).toBe(true);
    const res = await fetch(`${url}video?id=${encodeURIComponent('elsewhere:lesson:l2')}`);
    expect(res.status).toBe(200);
  });

  it('searches transcripts and treats % literally', async () => {
    expect(await (await fetch(`${url}api/search?q=system`)).json()).toHaveLength(1);
    expect(await (await fetch(`${url}api/search?q=${encodeURIComponent('100%')}`)).json()).toHaveLength(2);
    expect(await (await fetch(`${url}api/search?q=${encodeURIComponent('g%')}`)).json()).toHaveLength(0);
  });

  it('finds, serves and searches playbooks', async () => {
    const item = await (await fetch(`${url}api/item?id=${encodeURIComponent('demo:lesson:l1')}`)).json();
    expect(item.has_playbook).toBe(true);
    const res = await fetch(`${url}playbook?id=${encodeURIComponent('demo:lesson:l1')}`);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(await res.text()).toBe('%PDF-1.4 test');
    const hits = await (await fetch(`${url}api/search?q=anchor+the+price`)).json();
    expect(hits).toEqual([expect.objectContaining({ id: 'demo:lesson:l1', snippet: expect.stringContaining('Anchor the price') })]);
    expect((await fetch(`${url}playbook?id=${encodeURIComponent('elsewhere:lesson:l2')}`)).status).toBe(404);
  });

  it('serves byte ranges so the player can seek', async () => {
    const res = await fetch(`${url}video?id=${encodeURIComponent('demo:lesson:l1')}`, { headers: { range: 'bytes=2-4' } });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe('234');
  });

  it('refuses requests for another host name', async () => {
    const { request } = await import('node:http');
    const status = await new Promise((resolve) => request(`${url}api/library`, { headers: { host: 'evil.example' } }, (r) => resolve(r.statusCode)).end());
    expect(status).toBe(403);
  });

  it('cuts a snippet around the match without timestamps', () => {
    expect(snippet('[0:00] aaa needle bbb', 'needle', 4)).toBe('…aaa needle bbb…');
  });
});
