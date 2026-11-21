import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isNewer, updateNotice } from '../src/update.js';

describe('update notice', () => {
  it('compares versions numerically', () => {
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('0.3.0', '0.3.0')).toBe(false);
    expect(isNewer('0.2.9', '0.3.0')).toBe(false);
  });

  it('tells you to update, asks npm once a day, and stays quiet offline', async () => {
    const cache = join(await mkdtemp(join(tmpdir(), 'skrape-upd-')), 'update-check.json');
    let calls = 0;
    const npm = (async () => { calls++; return Response.json({ version: '0.4.0' }); }) as typeof fetch;
    const offline = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;

    expect(await updateNotice('0.3.0', cache, { now: 0 + 1, fetchImpl: npm })).toMatch(/0\.4\.0 is out \(you have 0\.3\.0\).*npm install -g @mogulmoretti\/skrape@latest/);
    expect(await updateNotice('0.3.0', cache, { now: 1000, fetchImpl: npm })).not.toBeNull();
    expect(calls).toBe(1); // second run used the cache
    expect(await updateNotice('0.4.0', cache, { now: 1000, fetchImpl: npm })).toBeNull();
    expect(await updateNotice('0.3.0', join(cache, '..', 'none.json'), { fetchImpl: offline })).toBeNull();
  });
});
