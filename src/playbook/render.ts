import type { Block, Playbook } from './schema.js';

export interface LessonMeta {
  lessonTitle: string;
  course: string | null;
  section: string | null;
  minutes: number;
  /** The lesson on Skool, for the "Open the lesson" link. */
  lessonUrl: string | null;
  /** The video itself, for timestamp links. */
  videoUrl: string | null;
}

const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Escaped text with **bold** and *italic*, the only markup Claude is trusted with. */
const inline = (text: string) =>
  esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>');

const safeUrl = (url: string | null) => (url && /^https?:\/\//i.test(url) ? url : null);

function seconds(stamp: string): number | null {
  const parts = stamp.trim().split(':').map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

/** A link that opens the video at that moment, where the host supports it. */
export function timeUrl(videoUrl: string | null, stamp: string): string | null {
  const url = safeUrl(videoUrl);
  const at = seconds(stamp);
  if (!url || at === null) return null;
  try {
    const u = new URL(url);
    if (/vimeo\.com$/.test(u.hostname)) return `${url.split('#')[0]}#t=${at}s`;
    if (/(loom\.com|youtube\.com|youtu\.be)$/.test(u.hostname)) u.searchParams.set('t', String(at));
    return u.toString();
  } catch {
    return null;
  }
}

function chip(stamp: string | null, meta: LessonMeta): string {
  if (!stamp?.trim()) return '';
  const href = timeUrl(meta.videoUrl, stamp);
  return href ? `<a class="ts" href="${esc(href)}">${esc(stamp)}</a>` : `<span class="ts">${esc(stamp)}</span>`;
}

function renderBlock(block: Block, meta: LessonMeta): string {
  switch (block.type) {
    case 'text':
      return `<p>${inline(block.text)}</p>`;
    case 'cards':
      return `<div class="cards">${block.cards.map((c) => `<div class="card">
        ${c.label || c.timestamp ? `<div class="label">${esc(c.label ?? '')} ${chip(c.timestamp, meta)}</div>` : ''}
        <h3>${inline(c.title)}</h3><p>${inline(c.text)}</p></div>`).join('')}</div>`;
    case 'callout':
      return `<div class="callout ${block.tone === 'warning' ? 'warn' : 'note'}">${inline(block.text)} ${chip(block.timestamp, meta)}</div>`;
    case 'table': {
      const width = block.columns.length;
      const rows = [...block.rows, ...Array.from({ length: block.blankRows ?? 0 }, () => Array<string>(width).fill(''))];
      // Short tables stay whole; a long one may break between rows rather than leave half a page empty.
      const cls = [block.rows.length ? '' : 'blank', rows.length > 6 ? 'long' : ''].join(' ').trim();
      return `<table class="${cls}"><thead><tr>${block.columns.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${Array.from({ length: width }, (_, i) => `<td>${inline(r[i] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    }
    case 'steps':
      return `<ol class="steps">${block.steps.map((s) => `<li><strong>${inline(s.title)}</strong> ${chip(s.timestamp, meta)} ${inline(s.text)}</li>`).join('')}</ol>`;
    case 'checklist':
      return `<ul class="checklist">${block.items.map((i) => `<li>${inline(i)}</li>`).join('')}</ul>`;
    case 'prompt':
      return `<div class="prompt"><div class="label">${esc(block.label)} ${chip(block.timestamp, meta)}</div><div class="body">${esc(block.text).replace(/\n/g, '<br>')}</div></div>`;
    case 'links':
      return `<div class="links">${block.links.map((l) => {
        const url = safeUrl(l.url);
        const target = url ? `<a href="${esc(url)}">${esc(url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''))}</a>` : '';
        return `<div><strong>${inline(l.label)}</strong>${target ? `: ${target}` : ''}${l.note ? `<span class="note">${inline(l.note)}</span>` : ''}</div>`;
      }).join('')}</div>`;
    default:
      return '';
  }
}

export function renderPlaybook(book: Playbook, meta: LessonMeta): string {
  const lessonUrl = safeUrl(meta.lessonUrl);
  const byline = [
    book.speaker,
    [meta.course, meta.section].filter(Boolean).join(' › '),
    meta.minutes ? `${meta.minutes} min` : null,
    lessonUrl ? `<a href="${esc(lessonUrl)}">Open the lesson</a>` : null,
  ].filter(Boolean).map((part) => (part!.startsWith('<a ') ? part : esc(part!))).join('<span class="sep">|</span>');
  const running = esc(book.kicker);
  const foot = esc([book.speaker, meta.lessonTitle].filter(Boolean).join(' | '));

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(book.title)}</title><style>
  @page { size: Letter; margin: 0.6in 0.62in 0.7in;
    @top-left { content: "${running}"; font: 700 7.5pt/1 var(--font); letter-spacing: .12em; text-transform: uppercase; color: #5f7a74; vertical-align: bottom; padding-bottom: 8pt; border-bottom: 0.75pt solid #d5e3df; }
    @top-right { content: "${esc(meta.course ?? '')}"; font: 700 7.5pt/1 var(--font); letter-spacing: .12em; text-transform: uppercase; color: #5f7a74; vertical-align: bottom; padding-bottom: 8pt; border-bottom: 0.75pt solid #d5e3df; }
    @bottom-left { content: "${foot}"; font: 7.5pt/1 var(--font); color: #6b7b78; vertical-align: top; padding-top: 8pt; border-top: 0.75pt solid #d5e3df; }
    @bottom-right { content: counter(page) " / " counter(pages); font: 7.5pt/1 var(--font); color: #6b7b78; vertical-align: top; padding-top: 8pt; border-top: 0.75pt solid #d5e3df; }
  }
  @page :first { @top-left { content: none; border: 0 } @top-right { content: none; border: 0 } }
  :root { --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, "Helvetica Neue", Arial, sans-serif;
    --ink: #1d2a28; --muted: #5d6b68; --deep: #143c37; --accent: #2b7a68; --chip: #e2f1ec; --line: #dfe7e5; --soft: #f4f6f5; }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font: 10pt/1.5 var(--font); color: var(--ink); }
  a { color: var(--accent); text-decoration: none; }
  .hero { background: var(--deep); color: #fff; border-radius: 9pt; padding: 22pt 24pt 20pt; }
  .hero .kicker { font-size: 7.5pt; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; color: #b7d3cb; }
  .hero h1 { font-size: 25pt; line-height: 1.12; margin: 6pt 0 10pt; letter-spacing: -.01em; }
  .hero .by { font-size: 8.5pt; color: #d7e6e2; } .hero .by a { color: #fff; text-decoration: underline; }
  .sep { margin: 0 6pt; opacity: .55; }
  .lede { font-size: 11.5pt; line-height: 1.5; margin: 16pt 0 12pt; }
  .stats { display: flex; gap: 8pt; margin-bottom: 4pt; }
  .stat { flex: 1; background: var(--soft); border: 0.75pt solid var(--line); border-radius: 6pt; padding: 10pt 11pt; break-inside: avoid; }
  .stat b { display: block; font-size: 16pt; color: var(--deep); line-height: 1.15; }
  .stat span { font-size: 8pt; color: var(--muted); line-height: 1.35; display: block; margin-top: 3pt; }
  h2 { font-size: 14pt; color: var(--deep); margin: 18pt 0 7pt; display: flex; justify-content: space-between; align-items: baseline; gap: 10pt; break-after: avoid; }
  h3 { font-size: 10.5pt; margin: 2pt 0 3pt; }
  p { margin: 0 0 7pt; }
  ul, ol { margin: 0 0 8pt; padding-left: 16pt; } li { margin-bottom: 4pt; }
  .ts { display: inline-block; background: var(--chip); color: var(--accent); font-size: 7.5pt; font-weight: 700; padding: 1pt 5pt; border-radius: 3pt; line-height: 1.4; vertical-align: 1pt; white-space: nowrap; }
  h2 .ts { font-size: 8pt; }
  .label { font-size: 7.5pt; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; color: var(--accent); margin-bottom: 4pt; }
  .cards { display: flex; gap: 9pt; margin: 4pt 0 10pt; }
  .card { flex: 1; border: 0.75pt solid var(--line); border-radius: 6pt; padding: 10pt 12pt; break-inside: avoid; }
  .card p { margin: 0; }
  .callout { border-radius: 4pt; padding: 10pt 13pt; margin: 6pt 0 10pt; break-inside: avoid; }
  .callout.warn { background: #fff5e8; border-left: 3pt solid #e59a2f; }
  .callout.note { background: #eef6f3; border-left: 3pt solid var(--accent); }
  table { width: 100%; border-collapse: collapse; margin: 4pt 0 10pt; font-size: 8.8pt; break-inside: avoid; }
  table.long { break-inside: auto; } tr { break-inside: avoid; } thead { display: table-header-group; }
  th { background: var(--deep); color: #fff; text-align: left; font-weight: 700; padding: 6pt 8pt; }
  td { padding: 6pt 8pt; border-bottom: 0.75pt solid var(--line); vertical-align: top; }
  tbody tr:nth-child(even) td { background: var(--soft); }
  td:first-child { font-weight: 600; }
  table.blank td { height: 24pt; border: 0.75pt solid var(--line); font-weight: 400; }
  .steps { list-style: none; padding: 0; counter-reset: step; }
  .steps li { position: relative; padding-left: 24pt; margin-bottom: 7pt; counter-increment: step; break-inside: avoid; }
  .steps li::before { content: counter(step); position: absolute; left: 0; top: 0; width: 15pt; height: 15pt; border-radius: 50%; background: var(--deep); color: #fff; font-size: 8pt; font-weight: 700; display: flex; align-items: center; justify-content: center; }
  .checklist { list-style: none; padding: 0; }
  .checklist li { position: relative; padding-left: 19pt; break-inside: avoid; }
  .checklist li::before { content: ""; position: absolute; left: 0; top: 2pt; width: 10pt; height: 10pt; border: 1pt solid #8aa39d; border-radius: 2.5pt; }
  .prompt { border: 0.75pt solid #cfe1dc; background: #eff6f3; border-radius: 6pt; padding: 11pt 13pt; margin: 6pt 0 10pt; break-inside: avoid; }
  .prompt .label { display: flex; justify-content: space-between; }
  .prompt .body { font-family: Georgia, "Times New Roman", serif; font-size: 10.5pt; line-height: 1.55; }
  .links { display: grid; grid-template-columns: 1fr 1fr; gap: 6pt 16pt; font-size: 8.8pt; margin-bottom: 8pt; }
  .links > div { break-inside: avoid; } .links .note { display: block; color: var(--muted); font-size: 8.2pt; }
  section { break-inside: auto; }
</style></head><body>
  <header class="hero">
    <div class="kicker">${esc(book.kicker)}</div>
    <h1>${inline(book.title)}</h1>
    <div class="by">${byline}</div>
  </header>
  <p class="lede"><strong>In short:</strong> ${inline(book.summary)}</p>
  ${book.stats.length ? `<div class="stats">${book.stats.map((s) => `<div class="stat"><b>${esc(s.value)}</b><span>${inline(s.label)}</span></div>`).join('')}</div>` : ''}
  ${book.takeaways.length ? `<h2>Key takeaways</h2><ul>${book.takeaways.map((t) => `<li>${inline(t)}</li>`).join('')}</ul>` : ''}
  ${book.sections.map((s) => `<section><h2><span>${inline(s.heading)}</span>${chip(s.timestamp, meta)}</h2>${s.blocks.map((b) => renderBlock(b, meta)).join('\n')}</section>`).join('\n')}
</body></html>`;
}
