import type { Outcome, SyncSummary } from '../sync.js';
import { OUTCOME_STYLE, type OutcomeColor } from './theme.js';

/** Colors a piece of text; identity by default so output stays plain for tests and pipes. */
export type Paint = (color: OutcomeColor | 'bold' | 'dim', text: string) => string;
const plain: Paint = (_color, text) => text;

export function formatVideoLine(summary: SyncSummary): string | null {
  const v = summary.videos;
  if (!v) return null;
  return `${v.downloaded} downloaded · ${v.existing} already on disk · ${v.failed} failed`;
}

const SEVERITY: Outcome[] = ['failed', 'unavailable', 'no-access', 'no-video', 'skipped', 'ok'];

/** Problems worst-first, so real failures aren't buried under routine "no video" lessons. */
export function sortedProblems(summary: SyncSummary): SyncSummary['problems'] {
  return [...summary.problems].sort((a, b) => SEVERITY.indexOf(a.outcome) - SEVERITY.indexOf(b.outcome));
}

/** True when nothing was transcribed at all — the case that must never be
 *  rendered as a cheerful, empty-looking summary. */
export function nothingTranscribed(summary: SyncSummary): boolean {
  return summary.counts.ok === 0 && summary.totalWords === 0;
}

/** The completeness verdict. Leads the summary because a partial copy must never read as a finished one. */
export function coverageLine(summary: SyncSummary): { ok: boolean; text: string } {
  const c = summary.coverage;
  if (c.complete) return { ok: true, text: `✓ Complete: all ${c.expectedLessons} lessons in ${c.expectedCourses} courses saved` };
  if (c.expectedLessons === null) return { ok: false, text: `✗ UNVERIFIED: Skool didn't report its totals; saved ${c.saved} lessons, completeness unknown` };
  const parts = [`saved ${c.saved} of ${c.expectedLessons} lessons Skool lists`];
  if (c.leftOut.length) parts.push(`you left out ${c.leftOut.length}: ${c.leftOut.join(', ')}`);
  if (c.lockedCourses.length) parts.push(`${c.lockedCourses.length} course${c.lockedCourses.length === 1 ? '' : 's'} locked: ${c.lockedCourses.join(', ')}`);
  if (c.expectedCourses !== null && c.courses < c.expectedCourses) parts.push(`${c.expectedCourses - c.courses} course(s) not visible at all`);
  if (c.missing.length) parts.push(`${c.missing.length} found but not saved`);
  return { ok: false, text: `✗ INCOMPLETE: ${parts.join(' · ')}. See COVERAGE.md` };
}

function headline(summary: SyncSummary, paint: Paint): string {
  if (!nothingTranscribed(summary)) {
    return paint('green', `✓ Transcribed ${summary.totalWords.toLocaleString('en-US')} words`);
  }
  // A re-sync where every lesson was already on disk is a success, not an empty run.
  if (summary.counts.skipped > 0) return paint('green', '✓ Up to date, nothing new to transcribe.');
  return paint('yellow', '⚠ Nothing was transcribed.');
}

export function formatSummary(summary: SyncSummary, outDir: string, paint: Paint = plain): string[] {
  const lines: string[] = [];

  const coverage = coverageLine(summary);
  lines.push(paint(coverage.ok ? 'green' : 'red', coverage.text), headline(summary, paint), '');

  for (const [outcome, count] of Object.entries(summary.counts) as Array<[Outcome, number]>) {
    if (count === 0) continue;
    const style = OUTCOME_STYLE[outcome];
    lines.push(`  ${paint(style.color, style.icon)} ${style.label.padEnd(14)} ${count}`);
  }
  const videoLine = formatVideoLine(summary);
  if (videoLine) lines.push(`  ${paint('dim', '▸')} ${'videos'.padEnd(14)} ${videoLine}`);
  const r = summary.resources;
  if (r) lines.push(`  ${paint('dim', '▸')} ${'attachments'.padEnd(14)} ${r.ok} saved · ${r.skip} already on disk · ${r.fail} failed`);
  const ext = summary.external;
  if (ext) {
    const parts = [`${ext.saved} saved`, `${ext.existing} already on disk`];
    if (ext.manual > 0) parts.push(`${ext.manual} manual dl (see MANUAL_DOWNLOADS.md)`);
    lines.push(`  ${paint('dim', '▸')} ${'linked files'.padEnd(14)} ${parts.join(' · ')}`);
  }
  const p = summary.playbooks;
  if (p) lines.push(`  ${paint('dim', '▸')} ${'playbooks'.padEnd(14)} ${p.made} written · ${p.existing} already on disk · ${p.failed.length} failed`);

  const manual = summary.manualDownloads ?? [];
  if (manual.length > 0) {
    lines.push('', paint('bold', `Manual downloads needed (${manual.length}) — full list in MANUAL_DOWNLOADS.md`));
    for (const item of manual.slice(0, 12)) {
      lines.push(`  ${paint('yellow', '⚠')} ${item.course} › ${item.lesson} · ${item.title}  ${paint('dim', `${item.kind}: ${item.reason}`)}`);
      if (item.url) lines.push(`    ${paint('dim', item.url)}`);
    }
    if (manual.length > 12) {
      lines.push(`  ${paint('dim', `… and ${manual.length - 12} more in MANUAL_DOWNLOADS.md`)}`);
    }
  }

  if (summary.problems.length > 0) {
    lines.push('', paint('bold', `Needs attention (${summary.problems.length})`));
    for (const problem of sortedProblems(summary)) {
      const style = OUTCOME_STYLE[problem.outcome];
      lines.push(`  ${paint(style.color, style.icon)} ${problem.course} › ${problem.title}  ${paint('dim', problem.reason)}`);
    }
  }

  lines.push('', `${paint('dim', 'Saved to')} ${outDir}`);
  return lines;
}
