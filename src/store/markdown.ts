import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ContentItem, Resource } from '../types.js';

export function slugify(text: string, maxLength = 60): string {
  const cleaned = text
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || 'untitled';
}

const numbered = (n: number, width: number, title: string) => `${String(n + 1).padStart(width, '0')}-${slugify(title)}`;

/** Mirrors the classroom: NN-course/NN-module/NN-lesson, numbered from 1 in Skool's order. */
export function lessonRelPath(item: ContentItem, padWidth = 2): string {
  const width = Math.max(2, padWidth);
  const course = item.courseIndex === undefined ? slugify(item.course ?? 'uncategorized') : numbered(item.courseIndex, 2, item.course ?? 'uncategorized');
  const section = item.section && item.sectionIndex != null ? [numbered(item.sectionIndex, width, item.section)] : [];
  return join(course, ...section, numbered(item.position ?? item.index, width, item.title));
}

/** Where skrape before 0.5 put a lesson, so a re-sync can move old files instead of fetching them again. */
export function legacyPath(outDir: string, kind: string, ext: string, item: ContentItem, padWidth = 2): string {
  const name = `${String(item.index).padStart(Math.max(2, padWidth), '0')}-${slugify(item.title)}.${ext}`;
  return join(outDir, kind, slugify(item.course ?? 'uncategorized'), name);
}

function lessonPath(outDir: string, kind: string, ext: string, item: ContentItem, padWidth: number): string {
  return join(outDir, kind, `${lessonRelPath(item, padWidth)}.${ext}`);
}

export function transcriptPath(outDir: string, item: ContentItem, padWidth = 2): string {
  return lessonPath(outDir, 'transcripts', 'md', item, padWidth);
}

export function videoPath(outDir: string, item: ContentItem, padWidth = 2): string {
  return lessonPath(outDir, 'videos', 'mp4', item, padWidth);
}

/** Files uploaded to Skool have no public link, so point at the lesson where they can be downloaded. */
function resourceLine(resource: Resource, lessonUrl: string | null): string {
  if (resource.url) return `- [${resource.title.replace(/[[\]]/g, '\\$&')}](${resource.url})`;
  const where = lessonUrl ? `[download on Skool](${lessonUrl})` : 'download on Skool';
  return `- ${resource.title}${resource.fileName && resource.fileName !== resource.title ? ` (${resource.fileName})` : ''}: ${where}`;
}

export async function writeTranscript(
  outDir: string,
  item: ContentItem,
  body: string,
  meta: { wordCount: number; sourceUrl: string },
  padWidth = 2,
): Promise<string> {
  const path = transcriptPath(outDir, item, padWidth);
  await mkdir(dirname(path), { recursive: true });

  const minutes = Math.round(item.durationMs / 60_000);
  const cleanTitle = item.title.replace(/\s+/g, ' ');
  const cleanCourse = (item.course ?? '-').replace(/\s+/g, ' ');
  const cleanSection = item.section?.replace(/\s+/g, ' ');

  const header = [
    `# ${cleanTitle}`,
    '',
    `> Course: ${cleanCourse}` +
      (cleanSection ? `  |  Section: ${cleanSection}` : '') +
      `  |  ${minutes} min  |  ${meta.wordCount.toLocaleString('en-US')} words`,
    `> Source: ${meta.sourceUrl}`,
    ...(item.url ? [`> Lesson: ${item.url}`] : []),
    '',
    ...(item.bodyText ? [item.bodyText, ''] : []),
    ...(item.resources?.length
      ? ['**Resources**', '', ...item.resources.map((r) => resourceLine(r, item.url)), '']
      : []),
    '---',
    '',
  ].join('\n');

  await writeFile(path, `${header}${body}\n`, 'utf-8');
  return path;
}
