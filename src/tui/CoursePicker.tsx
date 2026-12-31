import React from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import { ACCENT } from './theme.js';
import type { ScanCourse, ScanModule } from './scan.js';

type Row = { course: ScanCourse; module?: ScanModule };

const hours = (minutes: number) => (minutes >= 60 ? `${Math.floor(minutes / 60)}h ${String(Math.round(minutes % 60)).padStart(2, '0')}m` : `${Math.round(minutes)}m`);

function totals(modules: ScanModule[]) {
  return modules.reduce((t, m) => ({ lessons: t.lessons + m.lessons, videos: t.videos + m.videos, minutes: t.minutes + m.minutes }), { lessons: 0, videos: 0, minutes: 0 });
}

function stats(modules: ScanModule[]): string {
  const t = totals(modules);
  return `${t.lessons} lesson${t.lessons === 1 ? '' : 's'} · ${t.videos} video${t.videos === 1 ? '' : 's'} · ${hours(t.minutes)}`;
}

/** Modules get their own rows unless the course is one untitled block of lessons. */
function rowsFor(courses: ScanCourse[]): Row[] {
  return courses.flatMap((course) => {
    const showModules = course.modules.length > 1 || Boolean(course.modules[0]?.title);
    return [{ course }, ...(showModules ? course.modules.map((module) => ({ course, module })) : [])];
  });
}

export function moduleOn(off: Set<string>, course: ScanCourse, module: ScanModule): boolean {
  return !course.locked && !off.has(course.id) && !off.has(module.key);
}

export function courseOn(off: Set<string>, course: ScanCourse): boolean {
  return !course.locked && !off.has(course.id) && (course.modules.length === 0 || course.modules.some((m) => !off.has(m.key)));
}

/** Space on a row: a course switches with all its modules; a module switches alone. */
export function toggle(off: Set<string>, row: Row): Set<string> {
  const next = new Set(off);
  const { course, module } = row;
  if (course.locked) return next;
  if (!module) {
    if (courseOn(off, course)) next.add(course.id);
    else [course.id, ...course.modules.map((m) => m.key)].forEach((k) => next.delete(k));
  } else if (off.has(course.id)) {
    // Turning one module back on in a switched-off course: just that one comes back.
    next.delete(course.id);
    for (const m of course.modules) if (m.key !== module.key) next.add(m.key);
  } else if (next.has(module.key)) next.delete(module.key);
  else next.add(module.key);
  return next;
}

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function CoursePicker({ courses, loading, onDone }: { courses: ScanCourse[]; loading: boolean; onDone: (off: Set<string>) => void }): React.JSX.Element {
  const { exit } = useApp();
  const [cursor, setCursor] = React.useState(0);
  const [off, setOff] = React.useState<Set<string>>(new Set());
  const [frame, setFrame] = React.useState(0);
  const rows = rowsFor(courses);

  React.useEffect(() => {
    if (!loading) return;
    const timer = setInterval(() => setFrame((f) => (f + 1) % SPIN.length), 80);
    return () => clearInterval(timer);
  }, [loading]);

  const chosen = courses.filter((c) => courseOn(off, c)).flatMap((c) => c.modules.filter((m) => moduleOn(off, c, m)));
  const anyOn = courses.some((c) => courseOn(off, c));

  useInput((input, key) => {
    if (key.upArrow || input === 'k') setCursor((c) => (c - 1 + rows.length) % Math.max(1, rows.length));
    else if (key.downArrow || input === 'j') setCursor((c) => (c + 1) % Math.max(1, rows.length));
    else if (input === ' ' && rows[cursor]) setOff((o) => toggle(o, rows[cursor]!));
    else if (input === 'a') setOff((o) => (courses.some((c) => courseOn(o, c)) ? new Set(courses.map((c) => c.id)) : new Set()));
    else if (key.return && !loading && anyOn) onDone(off);
    else if (input === 'q' || key.escape) exit();
  });

  // Keep the cursor on screen in a long classroom.
  const height = Math.max(6, (process.stdout.rows || 30) - 14);
  const start = Math.min(Math.max(0, cursor - Math.floor(height / 2)), Math.max(0, rows.length - height));
  const visible = rows.slice(start, start + height);
  const width = Math.min(48, Math.max(...rows.map((r) => (r.module ? (r.module.title ?? 'lessons outside a module').length + 4 : r.course.title.length))));

  return (
    <Box flexDirection="column">
      {start > 0 && <Text dimColor>  ↑ {start} more</Text>}
      {visible.map((row, i) => {
        const index = start + i;
        const active = index === cursor;
        const { course, module } = row;
        const on = module ? moduleOn(off, course, module) : courseOn(off, course);
        const label = module ? `    ${module.title ?? 'lessons outside a module'}` : course.title;
        const box = course.locked ? '[-]' : on ? '[x]' : '[ ]';
        const detail = course.locked ? 'locked · this account has no access'
          : course.state === 'loading' ? `${SPIN[frame]} scanning`
            : course.state === 'failed' ? `couldn't list: ${course.error ?? ''}`.slice(0, 60)
              : stats(module ? [module] : course.modules);
        return (
          <Text key={module?.key ?? course.id}>
            <Text color={ACCENT}>{active ? '❯ ' : '  '}</Text>
            <Text color={course.locked ? 'gray' : on ? ACCENT : 'gray'}>{box} </Text>
            <Text color={on && !course.locked ? undefined : 'gray'} bold={active && !module}>{label.slice(0, width).padEnd(width)}</Text>
            <Text dimColor={!on || course.locked || course.state !== 'ready'} color={course.state === 'failed' ? 'red' : undefined}>   {detail}</Text>
          </Text>
        );
      })}
      {start + height < rows.length && <Text dimColor>  ↓ {rows.length - start - height} more</Text>}
      <Text> </Text>
      <Text>
        <Text color={ACCENT} bold>{loading ? `${SPIN[frame]} ` : '◆ '}</Text>
        <Text bold>{anyOn ? stats(chosen) : 'nothing selected'}</Text>
        <Text dimColor>{loading ? '  · still scanning' : '  selected'}</Text>
      </Text>
      <Text dimColor>{'\n'}↑↓ move · space switch on/off · a all · enter continue · q quit</Text>
    </Box>
  );
}
