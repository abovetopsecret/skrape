import { listClassroom, listLessons } from '../discover/skool.js';
import { selectionKey } from '../sync.js';
import type { ContentItem, Fetcher } from '../types.js';

export interface ScanModule {
  /** What `skip` takes to leave this module out. */
  key: string;
  /** null for lessons that sit outside any module. */
  title: string | null;
  lessons: number;
  videos: number;
  minutes: number;
}

export interface ScanCourse {
  id: string;
  title: string;
  locked: boolean;
  state: 'loading' | 'ready' | 'failed';
  error?: string;
  modules: ScanModule[];
}

/** One course's lessons grouped into its modules, in Skool's order. */
export function summariseCourse(courseId: string, items: ContentItem[]): ScanModule[] {
  const modules = new Map<string, ScanModule>();
  for (const item of items) {
    const key = selectionKey(courseId, item.sectionIndex ?? null);
    const m = modules.get(key) ?? { key, title: item.section, lessons: 0, videos: 0, minutes: 0 };
    modules.set(key, m);
    m.lessons++;
    if (item.videoUrl) m.videos++;
    m.minutes += item.durationMs / 60_000;
  }
  return [...modules.values()];
}

/**
 * Everything skrape can see in a community, course by course, reported as each one loads so the
 * screen fills in live. Locked courses are listed too, so a missing course is never a mystery.
 */
export async function scanClassroom(slug: string, fetcher: Fetcher, onUpdate: (courses: ScanCourse[]) => void): Promise<ScanCourse[]> {
  const { courses } = await listClassroom(slug, fetcher);
  let state: ScanCourse[] = courses.map((c) => ({ id: c.id, title: c.title, locked: !c.hasAccess, state: c.hasAccess ? 'loading' : 'ready', modules: [] }));
  const set = (id: string, patch: Partial<ScanCourse>) => {
    state = state.map((c) => (c.id === id ? { ...c, ...patch } : c));
    onUpdate(state);
  };
  onUpdate(state);
  // ponytail: sync lists each course again; pass these trees through if the double fetch gets slow.
  const queue = courses.filter((c) => c.hasAccess);
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
    for (let course = queue.shift(); course; course = queue.shift()) {
      try {
        const { items } = await listLessons(slug, course, fetcher);
        set(course.id, { state: 'ready', modules: summariseCourse(course.id, items) });
      } catch (error) {
        set(course.id, { state: 'failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
  }));
  return state;
}

/** What to pass as `skip`: a whole course when every module is off, else just the off modules. */
export function skipList(courses: ScanCourse[], off: Set<string>): string[] {
  const skip: string[] = [];
  for (const c of courses) {
    if (c.locked) continue;
    if (off.has(c.id) || (c.modules.length > 0 && c.modules.every((m) => off.has(m.key)))) skip.push(c.id);
    else skip.push(...c.modules.filter((m) => off.has(m.key)).map((m) => m.key));
  }
  return skip;
}
