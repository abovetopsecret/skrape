import { createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { slugify } from '../store/markdown.js';
import type { ContentItem } from '../types.js';

/** Turns a Skool file id into a short-lived signed download URL, using the signed-in session. */
export type SignFile = (fileId: string) => Promise<string>;

export class HttpStatusError extends Error {
  constructor(readonly status: number, what: string) {
    super(`HTTP ${status} ${what}`);
  }
}

export interface ResourceCounts {
  ok: number;
  fail: number;
  skip: number;
}

export interface ResourceFailure {
  course: string;
  title: string;
  reason: string;
}

export interface ResourceOptions {
  /** Pause between downloads. Skool starts refusing after ~200 quick requests. */
  gapMs?: number;
  /** Waits before each retry of a failed file. */
  retryWaitsMs?: number[];
  fetchImpl?: typeof fetch;
  /** Called after each file that needed a download. */
  onFile?: (name: string, error?: string) => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A file name safe on macOS, Windows and Linux. */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 200);
  return cleaned || 'file';
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function downloadOnce(fileId: string, dest: string, sign: SignFile, fetchImpl: typeof fetch): Promise<void> {
  const signed = (await sign(fileId)).trim();
  if (!signed.startsWith('https://')) throw new Error(`unexpected download URL response: ${signed.slice(0, 80)}`);
  const response = await fetchImpl(signed);
  if (!response.ok || !response.body) throw new HttpStatusError(response.status, 'fetching the file');
  // Write to .part and rename, so an interrupted download never looks finished to the next run.
  const part = `${dest}.part`;
  try {
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(part));
    await rename(part, dest);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/**
 * Save every uploaded lesson attachment to <outDir>/resources/<course>/<file name>, and write
 * link-only attachments to <outDir>/resources/LINKS.md. Files already on disk are skipped, and a
 * file attached to several lessons is saved once.
 */
export async function saveResources(
  outDir: string,
  items: ContentItem[],
  sign: SignFile,
  options: ResourceOptions = {},
): Promise<{ counts: ResourceCounts; failures: ResourceFailure[] }> {
  const { gapMs = 1200, retryWaitsMs = [15_000, 30_000, 45_000, 60_000], fetchImpl = fetch, onFile } = options;
  const counts: ResourceCounts = { ok: 0, fail: 0, skip: 0 };
  const failures: ResourceFailure[] = [];
  const seen = new Set<string>();
  const taken = new Map<string, string>(); // path -> file id that claimed it this run
  const links = new Map<string, Map<string, string[]>>(); // course -> lesson -> lines
  let downloaded = 0;

  for (const item of items) {
    if (!item.hasAccess) continue;
    const course = item.course ?? 'Uncategorized';
    for (const resource of item.resources ?? []) {
      if (resource.url) {
        const lessons = links.get(course) ?? new Map<string, string[]>();
        links.set(course, lessons);
        const lines = lessons.get(item.title) ?? [];
        lessons.set(item.title, lines);
        lines.push(`- [${resource.title.replace(/[[\]]/g, '\\$&')}](${resource.url})`);
        continue;
      }
      const { fileId } = resource;
      if (!fileId || seen.has(fileId)) continue;
      seen.add(fileId);

      const dir = join(outDir, 'resources', slugify(course));
      const name = safeFileName(resource.fileName ?? resource.title);
      let dest = join(dir, name);
      // Two different files with one name in a course: the later one gets its id in the name.
      if (taken.has(dest)) {
        const dot = name.lastIndexOf('.');
        const tag = `-${fileId.slice(0, 8)}`;
        dest = join(dir, dot > 0 ? name.slice(0, dot) + tag + name.slice(dot) : name + tag);
      }
      taken.set(dest, fileId);

      if (await exists(dest)) {
        counts.skip++;
        continue;
      }
      await mkdir(dir, { recursive: true });
      if (downloaded++ > 0) await sleep(gapMs);

      let lastError: unknown;
      for (let attempt = 0; attempt <= retryWaitsMs.length; attempt++) {
        if (attempt > 0) await sleep(retryWaitsMs[attempt - 1]!);
        try {
          await downloadOnce(fileId, dest, sign, fetchImpl);
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (lastError === undefined) {
        counts.ok++;
        onFile?.(name);
      } else {
        counts.fail++;
        const reason = lastError instanceof Error ? lastError.message : String(lastError);
        failures.push({ course, title: `${item.title} › ${name}`, reason: `attachment: ${reason}` });
        onFile?.(name, reason);
      }
    }
  }

  if (links.size > 0) {
    const out = ['# Lesson links', ''];
    for (const [course, lessons] of links) {
      out.push(`## ${course}`, '');
      for (const [lesson, lines] of lessons) out.push(`### ${lesson}`, '', ...lines, '');
    }
    await mkdir(join(outDir, 'resources'), { recursive: true });
    await writeFile(join(outDir, 'resources', 'LINKS.md'), out.join('\n'));
  }
  return { counts, failures };
}
