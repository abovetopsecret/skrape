import { describe, it, expect } from 'vitest';
import { skipList, summariseCourse, type ScanCourse } from '../../src/tui/scan.js';
import { courseOn, moduleOn, toggle } from '../../src/tui/CoursePicker.js';
import type { ContentItem } from '../../src/types.js';

const lesson = (section: string | null, sectionIndex: number | null, videoUrl: string | null, durationMs = 0) =>
  ({ section, sectionIndex, videoUrl, durationMs }) as ContentItem;

describe('course scan', () => {
  it('groups lessons into modules with lesson, video and minute counts', () => {
    const modules = summariseCourse('c1', [lesson(null, null, 'v', 60_000), lesson('A', 1, 'v', 120_000), lesson('A', 1, null)]);
    expect(modules).toEqual([
      { key: 'c1#-', title: null, lessons: 1, videos: 1, minutes: 1 },
      { key: 'c1#1', title: 'A', lessons: 2, videos: 1, minutes: 2 },
    ]);
  });

  const course: ScanCourse = { id: 'c1', title: 'One', locked: false, state: 'ready', modules: summariseCourse('c1', [lesson('A', 0, null), lesson('B', 1, null)]) };
  const locked: ScanCourse = { id: 'c2', title: 'Two', locked: true, state: 'ready', modules: [] };
  const [a, b] = course.modules as [ScanCourse['modules'][0], ScanCourse['modules'][0]];

  it('switches a course with its modules, and a module alone', () => {
    let off = toggle(new Set(), { course, module: a });
    expect([moduleOn(off, course, a), moduleOn(off, course, b), courseOn(off, course)]).toEqual([false, true, true]);
    expect(skipList([course, locked], off)).toEqual(['c1#0']);
    off = toggle(off, { course, module: b });
    expect(courseOn(off, course)).toBe(false);
    expect(skipList([course], off)).toEqual(['c1']);
    off = toggle(off, { course });
    expect([moduleOn(off, course, a), moduleOn(off, course, b)]).toEqual([true, true]);
    off = toggle(toggle(off, { course }), { course, module: b });
    expect(skipList([course], off)).toEqual(['c1#0']);
  });

  it('never switches a locked course on or into the skip list', () => {
    expect(courseOn(toggle(new Set(), { course: locked }), locked)).toBe(false);
    expect(skipList([locked], new Set())).toEqual([]);
  });
});
