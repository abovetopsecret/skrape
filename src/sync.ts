import { listClassroom, listLessons } from './discover/skool.js';
import { getTranscript } from './media/index.js';
import { downloadVideo, hasYtDlp } from './media/download.js';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { saveResources, type ResourceCounts, type SignFile } from './media/resources.js';
import {
  saveExternalResources,
  writeLessonFilesIndex,
  writeManualDownloadsReport,
  type ExternalResourceCounts,
  type ExternalResourceOptions,
  type ManualDownload,
} from './media/external.js';
import { legacyPath, slugify, transcriptPath, videoPath, writeTranscript } from './store/markdown.js';
import { buildPlaybooks, type PlaybookCounts } from './playbook/index.js';
import { CLAUDE_MISSING, hasClaude } from './playbook/generate.js';
import type { Db } from './store/db.js';
import type { ContentItem, Fetcher } from './types.js';

export type Outcome = 'ok' | 'skipped' | 'no-video' | 'no-access' | 'unavailable' | 'failed';

export interface Problem {
  outcome: Outcome;
  course: string;
  title: string;
  reason: string;
}

export interface ProgressEvent {
  /** Lessons are fetched first, then each one becomes a playbook. */
  phase?: 'lessons' | 'playbooks';
  outcome: Outcome;
  course: string;
  title: string;
  done: number;
  total: number;
}

export interface SyncSummary {
  counts: Record<Outcome, number>;
  problems: Problem[];
  totalWords: number;
  /** Present only when the sync was asked to download videos. */
  videos?: VideoCounts;
  /** Present only when the sync was asked to save lesson attachments. */
  resources?: ResourceCounts;
  /** External templates/docs/sheets/files found in lesson descriptions & resources. */
  external?: ExternalResourceCounts;
  /** Templates, private docs, folders, or uploads that could not be auto-downloaded. */
  manualDownloads?: ManualDownload[];
  /** Present only when the sync was asked to write playbooks. */
  playbooks?: PlaybookCounts;
  coverage: Coverage;
}

/**
 * What Skool says the community holds against what is on disk after this run. A sync is only
 * complete when the two agree; anything else must be reported loudly, never as a quiet success.
 */
export interface Coverage {
  /** Skool's own totals; null when Skool didn't say, which means the run can't be verified. */
  expectedCourses: number | null;
  expectedLessons: number | null;
  courses: number;
  lockedCourses: string[];
  lessons: number;
  saved: number;
  /** Lessons found but with no file on disk, with why. */
  missing: Array<{ course: string; title: string; reason: string }>;
  complete: boolean;
  /** Courses and modules you switched off before the sync, by name. */
  leftOut: string[];
}

export interface VideoCounts {
  downloaded: number;
  existing: number;
  failed: number;
}

export interface SyncOptions {
  slug: string;
  outDir: string;
  db: Db;
  fetcher: Fetcher;
  concurrency?: number;
  /** Courses (`courseId`) and modules (`selectionKey(courseId, sectionIndex)`) to leave out. */
  skip?: string[];
  /** Also download each lesson's video (needs yt-dlp on PATH). */
  videos?: boolean;
  /** Also save uploaded lesson attachments, signing each download with this. */
  signFile?: SignFile;
  /** Auto-download public linked files (Google Sheets/Docs/Slides/Drive, PDFs) & write MANUAL_DOWNLOADS.md (default true). */
  externalResources?: boolean;
  /** Custom fetch implementation for external linked files (primarily for tests). */
  externalFetch?: typeof fetch;
  /** Also write a playbook PDF per lesson with the local Claude Code CLI. */
  playbooks?: { model?: string };
  onResource?: (name: string, error?: string) => void;
  onExternal?: ExternalResourceOptions['onExternal'];
  onProgress?: (event: ProgressEvent) => void;
}

/** Run tasks with a bounded number in flight. */
async function pooled<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let cursor = 0;
  // Clamp to at least 1 worker: a caller passing 0, a negative number, or NaN must never
  // produce a zero-worker pool that silently processes nothing.
  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  const workers = Array.from({ length: Math.min(safeLimit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const index = cursor++;
      results[index] = await tasks[index]!();
    }
  });
  await Promise.all(workers);
  return results;
}

/** Extract a readable message from any thrown value, not just Error instances. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** A lesson paired with the pad width its own course was assigned, carried with the data
 *  rather than looked up later by a (possibly colliding) course-title key. */
interface LessonEntry {
  item: ContentItem;
  padWidth: number;
}

export async function syncClassroom(options: SyncOptions): Promise<SyncSummary> {
  const {
    slug, outDir, db, fetcher, concurrency = 4, videos = false, signFile,
    externalResources = true, externalFetch, playbooks, onResource, onExternal, onProgress, skip = [],
  } = options;

  if (playbooks && !(await hasClaude())) throw new Error(CLAUDE_MISSING);

  if (videos && !(await hasYtDlp())) {
    throw new Error(
      'Video downloads need yt-dlp, which was not found on your PATH. ' +
        'Install it (macOS: brew install yt-dlp ffmpeg; others: https://github.com/yt-dlp/yt-dlp#installation) and try again.',
    );
  }
  const videoCounts: VideoCounts | undefined = videos ? { downloaded: 0, existing: 0, failed: 0 } : undefined;

  const counts: Record<Outcome, number> = {
    ok: 0, skipped: 0, 'no-video': 0, 'no-access': 0, unavailable: 0, failed: 0,
  };
  const problems: Problem[] = [];
  let totalWords = 0;

  db.upsertCommunity(slug, slug, outDir);

  const { courses, totals } = await listClassroom(slug, fetcher);
  const off = new Set(skip);
  const leftOut = courses.filter((course) => off.has(course.id)).map((course) => course.title);
  const accessible = courses.filter((course) => course.hasAccess && !off.has(course.id));

  for (const locked of courses.filter((course) => !course.hasAccess)) {
    counts['no-access']++;
    problems.push({
      outcome: 'no-access', course: locked.title, title: '(entire course)',
      reason: 'hasAccess is 0, not entitled, skipped without probing',
    });
  }

  // One course's listing failing (network blip, malformed payload) must not take down the whole
  // sync. Each course's fetch is isolated in its own try/catch so Promise.all can never reject —
  // a failure here is recorded as a course-level 'failed' problem and the rest of the run
  // continues.
  const courseResults = await Promise.all(
    accessible.map(async (course) => {
      try {
        const { items, skipped } = await listLessons(slug, course, fetcher);
        return { course, items, skipped, error: null as string | null };
      } catch (error) {
        return { course, items: [] as ContentItem[], skipped: [] as Array<{ reason: string }>, error: errorMessage(error) };
      }
    }),
  );

  const lessonEntries: LessonEntry[] = [];
  for (const { course, items, skipped, error } of courseResults) {
    if (error !== null) {
      counts.failed++;
      problems.push({
        outcome: 'failed', course: course.title, title: '(entire course)',
        reason: `could not list lessons: ${error}`,
      });
      continue;
    }
    // Deviation from brief (see task-10-brief.md DEVIATION note 1): writeTranscript now takes an
    // optional padWidth so filename index prefixes sort lexicographically past 99 items. Compute
    // a width per course, based on that course's own lesson count, and carry it alongside each
    // lesson so it's never looked up by a course-title key that two courses could share.
    const padWidth = Math.max(2, String(items.length).length);
    const courseIndex = courses.indexOf(course);
    const offModules = new Set<string>();
    for (const item of items) {
      if (off.has(selectionKey(course.id, item.sectionIndex ?? null))) {
        offModules.add(`${course.title} › ${item.section ?? 'lessons outside a module'}`);
        continue;
      }
      lessonEntries.push({ item: { ...item, courseIndex }, padWidth });
    }
    leftOut.push(...offModules);

    // A node that parsed but had no usable title (or was a null/non-object tombstone) must not
    // vanish uncounted — the acceptance criterion is a lesson count. Fold it into 'failed' rather
    // than adding a new Outcome member, which would ripple through the CLI and summary.
    for (const skip of skipped) {
      counts.failed++;
      problems.push({ outcome: 'failed', course: course.title, title: '(skipped node)', reason: skip.reason });
    }
  }

  let done = 0;
  const total = lessonEntries.length;

  const record = (outcome: Outcome, item: ContentItem, reason?: string) => {
    counts[outcome]++;
    if (reason) {
      problems.push({ outcome, course: item.course ?? '-', title: item.title, reason });
    }
    done++;
    // Progress reporting is cosmetic. A caller's callback throwing must never fail the sync.
    try {
      onProgress?.({ outcome, course: item.course ?? '-', title: item.title, done, total });
    } catch {
      // swallow — the caller's callback is not our concern
    }
  };

  // A SQLite error from any of the three store calls below (disk full, locked db, FK
  // violation) must become a per-lesson 'failed' outcome, not a run-ending rejection: a Promise.all
  // over the worker pool would reject on the first such error while sibling workers are still in
  // flight, and the CLI's finally-block browser.close() would then race a live worker into
  // launching a brand-new Chrome context that nothing ever closes. Wrap every db call here.
  const safeSaveTranscript = (id: string, result: Parameters<Db['saveTranscript']>[1]): string | null => {
    try {
      db.saveTranscript(id, result);
      return null;
    } catch (error) {
      return `could not save transcript status: ${errorMessage(error)}`;
    }
  };

  /** A lesson with no transcript still gets a file: its description, attachments and Skool link. */
  const writeWithoutTranscript = async (item: ContentItem, padWidth: number, note: string): Promise<string | null> => {
    try {
      await writeTranscript(outDir, item, `_${note}_`, { wordCount: 0, sourceUrl: item.url ?? item.videoUrl ?? '-' }, padWidth);
      return null;
    } catch (error) {
      return `could not write lesson file: ${errorMessage(error)}`;
    }
  };

  await pooled(
    lessonEntries.map(({ item, padWidth }) => async () => {
      let id: string;
      try {
        ({ id } = db.upsertItem(slug, item));
      } catch (error) {
        // No item id was ever created, so there's nothing further to key a transcript row to —
        // still record the lesson so it isn't silently dropped from the counts.
        return record('failed', item, `could not save item: ${errorMessage(error)}`);
      }

      if (!item.hasAccess) return record('no-access', item, 'lesson locked');
      await moveLegacy(outDir, item, padWidth);
      if (!item.videoUrl) {
        const writeError = await writeWithoutTranscript(item, padWidth, 'this lesson has no video');
        return record(writeError ? 'failed' : 'no-video', item, writeError ?? 'lesson has no video attached');
      }

      // Download before the transcript step so an already-transcribed lesson still gets its video.
      if (videoCounts) {
        const download = await downloadVideo(item.videoUrl, videoPath(outDir, item, padWidth));
        if (download.status === 'failed') {
          videoCounts.failed++;
          problems.push({
            outcome: 'failed', course: item.course ?? '-', title: item.title,
            reason: `video download: ${download.reason}`,
          });
        } else {
          videoCounts[download.status === 'downloaded' ? 'downloaded' : 'existing']++;
        }
      }

      let status: string | null;
      try {
        status = db.getTranscriptStatus(id);
      } catch (error) {
        return record('failed', item, `could not read transcript status: ${errorMessage(error)}`);
      }
      // 'ok' in the db only means it was written *somewhere*; skip only when the file is in this outDir.
      if (status === 'ok' && existsSync(transcriptPath(outDir, item, padWidth))) return record('skipped', item);

      let result;
      try {
        result = await getTranscript(item.videoUrl, fetcher);
      } catch (error) {
        // A provider should never throw, but one bad lesson must not end the run.
        result = { status: 'failed' as const, reason: errorMessage(error), provider: 'unknown' };
      }

      if (result.status === 'ok') {
        // Write the file BEFORE committing the DB row. If the write fails (disk full, permission
        // denied) and the DB already said 'ok', resumability would skip this lesson forever on
        // every future run — a permanent silent data loss. Writing first means the only failure
        // mode is a DB save failing after a successful write, which is harmless: the next run
        // just redoes the lesson and overwrites an identical file.
        try {
          await writeTranscript(outDir, item, result.text, {
            wordCount: result.wordCount, sourceUrl: result.sourceUrl,
          }, padWidth);
        } catch (error) {
          const reason = `could not write transcript file: ${errorMessage(error)}`;
          safeSaveTranscript(id, { status: 'failed', reason, provider: result.provider });
          return record('failed', item, reason);
        }
        const saveError = safeSaveTranscript(id, result);
        if (saveError) return record('failed', item, saveError);
        totalWords += result.wordCount;
        return record('ok', item);
      }

      const saveError = safeSaveTranscript(id, result);
      if (saveError) return record('failed', item, saveError);
      // Keep the lesson's text and links on disk even when its video can't be transcribed.
      // Only when no transcript file exists yet: a re-run that fails must not clobber a good one.
      if (!existsSync(transcriptPath(outDir, item, padWidth))) {
        const writeError = await writeWithoutTranscript(item, padWidth, `no transcript (${result.reason})`);
        if (writeError) return record('failed', item, writeError);
      }
      return record(result.status, item, result.reason);
    }),
    concurrency,
  );

  // Sequential and throttled on purpose, after the lessons, so Skool's rate limit can't stall transcripts.
  let resourceCounts: ResourceCounts | undefined;
  const manualDownloads: ManualDownload[] = [];
  const allItems = lessonEntries.map((e) => e.item);
  if (signFile) {
    const { counts: saved, failures } = await saveResources(outDir, allItems, signFile, { onFile: onResource });
    resourceCounts = saved;
    for (const failure of failures) {
      problems.push({ outcome: 'failed', ...failure });
      const [lessonTitle, fileName] = failure.title.split(' › ');
      const matched = allItems.find((i) => (i.course ?? 'Uncategorized') === failure.course && i.title === lessonTitle);
      manualDownloads.push({
        course: failure.course,
        lesson: lessonTitle ?? failure.title,
        title: fileName ?? failure.title,
        url: matched?.url ?? null,
        kind: 'Skool upload',
        reason: `${failure.reason} — download on Skool`,
      });
    }
  } else {
    // Flag Skool-hosted uploaded files so the user knows to re-run with --resources or grab them on Skool.
    const seenUploads = new Set<string>();
    for (const item of allItems) {
      if (!item.hasAccess) continue;
      for (const r of item.resources ?? []) {
        if (r.url || !r.fileId || seenUploads.has(r.fileId)) continue;
        seenUploads.add(r.fileId);
        manualDownloads.push({
          course: item.course ?? 'Uncategorized',
          lesson: item.title,
          title: r.fileName ?? r.title,
          url: item.url,
          kind: 'Skool upload',
          reason: 'uploaded to Skool — re-run with --resources or download on Skool',
        });
      }
    }
  }

  let externalCounts: ExternalResourceCounts | undefined;
  if (externalResources) {
    const ext = await saveExternalResources(outDir, allItems, {
      fetchImpl: externalFetch,
      onExternal,
    });
    manualDownloads.push(...ext.manual);
    if (ext.counts.saved > 0 || ext.counts.existing > 0 || manualDownloads.length > 0) {
      externalCounts = { ...ext.counts, manual: manualDownloads.length };
    }
    try {
      await writeManualDownloadsReport(outDir, slug, manualDownloads);
    } catch (error) {
      problems.push({ outcome: 'failed', course: '-', title: 'MANUAL_DOWNLOADS.md', reason: `could not write manual downloads report: ${errorMessage(error)}` });
    }
  }

  try {
    await writeLessonFilesIndex(outDir, slug, allItems, manualDownloads);
  } catch (error) {
    problems.push({ outcome: 'failed', course: '-', title: 'resources/.lessons.json', reason: `could not write the lesson files index: ${errorMessage(error)}` });
  }

  await removeEmptyLegacyDirs(outDir, courses.map((c) => c.title));

  let playbookCounts: PlaybookCounts | undefined;
  if (playbooks) {
    playbookCounts = await buildPlaybooks(outDir, {
      model: playbooks.model,
      onLesson: ({ course, title, outcome, done: n, total: of }) => {
        try {
          onProgress?.({ phase: 'playbooks', outcome: outcome === 'made' ? 'ok' : outcome === 'existing' ? 'skipped' : 'failed', course, title, done: n, total: of });
        } catch {
          // cosmetic
        }
      },
    });
    for (const f of playbookCounts.failed) problems.push({ outcome: 'failed', course: 'playbook', title: f.lesson, reason: f.reason });
  }

  const coverage = measureCoverage(courses.filter((c) => !off.has(c.id)), totals, lessonEntries, problems, outDir, leftOut);
  try {
    await writeCoverageReport(outDir, slug, coverage);
  } catch (error) {
    // The verdict is still in the summary; losing the file must not throw away a finished sync.
    problems.push({ outcome: 'failed', course: '-', title: 'COVERAGE.md', reason: `could not write coverage report: ${errorMessage(error)}` });
  }

  db.markSynced(slug);
  return {
    counts,
    problems,
    totalWords,
    videos: videoCounts,
    resources: resourceCounts,
    external: externalCounts,
    manualDownloads: manualDownloads.length > 0 ? manualDownloads : undefined,
    playbooks: playbookCounts,
    coverage,
  };
}

/** Key for one module of a course in `skip`; lessons outside any module use null. */
export function selectionKey(courseId: string, sectionIndex: number | null): string {
  return `${courseId}#${sectionIndex ?? '-'}`;
}

/** Move a lesson's transcript and video from the pre-0.5 flat layout into the classroom layout. */
async function moveLegacy(outDir: string, item: ContentItem, padWidth: number): Promise<void> {
  for (const [kind, ext, to] of [['transcripts', 'md', transcriptPath], ['videos', 'mp4', videoPath]] as const) {
    const from = legacyPath(outDir, kind, ext, item, padWidth);
    const dest = to(outDir, item, padWidth);
    if (from === dest || !existsSync(from) || existsSync(dest)) continue;
    try {
      await mkdir(dirname(dest), { recursive: true });
      await rename(from, dest);
    } catch {
      // Not moved: the lesson is fetched again into the new place, the old file stays put.
    }
  }
}

/** The old flat course folders, once emptied by moveLegacy (a stray .DS_Store doesn't count). */
async function removeEmptyLegacyDirs(outDir: string, courseTitles: string[]): Promise<void> {
  for (const kind of ['transcripts', 'videos']) {
    for (const title of courseTitles) {
      const dir = join(outDir, kind, slugify(title));
      try {
        const left = (await readdir(dir)).filter((name) => name !== '.DS_Store');
        if (left.length) continue;
        await rm(dir, { recursive: true });
      } catch {
        // Missing folder: nothing to clean.
      }
    }
  }
}

function measureCoverage(
  courses: Array<{ title: string; hasAccess: boolean }>,
  totals: { courses: number | null; lessons: number | null },
  lessonEntries: LessonEntry[],
  problems: Problem[],
  outDir: string,
  leftOut: string[] = [],
): Coverage {
  const reasons = new Map(problems.map((p) => [`${p.course}\u0000${p.title}`, p.reason]));
  const missing = lessonEntries
    .filter(({ item, padWidth }) => !existsSync(transcriptPath(outDir, item, padWidth)))
    .map(({ item }) => ({
      course: item.course ?? '-', title: item.title,
      reason: reasons.get(`${item.course ?? '-'}\u0000${item.title}`) ?? 'no file written',
    }));
  // Courses whose lessons couldn't even be listed are missing wholesale.
  for (const p of problems) {
    if (p.title === '(entire course)' && p.outcome === 'failed') missing.push({ course: p.course, title: p.title, reason: p.reason });
  }
  const lockedCourses = courses.filter((c) => !c.hasAccess).map((c) => c.title);
  const saved = lessonEntries.length - missing.filter((m) => m.title !== '(entire course)').length;
  const complete = leftOut.length === 0 && totals.courses !== null && totals.lessons !== null
    && missing.length === 0 && lockedCourses.length === 0
    && courses.length >= totals.courses && saved >= totals.lessons;
  return {
    expectedCourses: totals.courses, expectedLessons: totals.lessons,
    courses: courses.length, lockedCourses, lessons: lessonEntries.length, saved, missing, complete, leftOut,
  };
}

/** COVERAGE.md sits next to the transcripts, so the gap travels with the files, not just the terminal. */
async function writeCoverageReport(outDir: string, slug: string, c: Coverage): Promise<void> {
  const n = (v: number | null) => (v === null ? 'unknown' : String(v));
  const lines = [
    `# Coverage: skool.com/${slug}`,
    '',
    c.complete ? '**Complete.** Every lesson Skool lists is saved here.' : '**INCOMPLETE.** This folder does not hold everything Skool lists.',
    '',
    '| | Skool says | Saved here |',
    '| --- | ---: | ---: |',
    `| Courses | ${n(c.expectedCourses)} | ${c.courses - c.lockedCourses.length} |`,
    `| Lessons | ${n(c.expectedLessons)} | ${c.saved} |`,
    '',
    ...(c.expectedLessons === null ? ['Skool did not report its totals, so this run could not be checked against them.', ''] : []),
    ...(c.leftOut.length ? ['## Left out on purpose (switched off before the sync)', '', ...c.leftOut.map((t) => `- ${t}`), ''] : []),
    ...(c.lockedCourses.length ? ['## Locked courses (this account has no access)', '', ...c.lockedCourses.map((t) => `- ${t}`), ''] : []),
    ...(c.missing.length ? ['## Lessons found but not saved', '', ...c.missing.map((m) => `- ${m.course} › ${m.title}: ${m.reason}`), ''] : []),
    `_Checked ${new Date().toISOString()}_`,
    '',
  ];
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'COVERAGE.md'), lines.join('\n'), 'utf-8');
}
