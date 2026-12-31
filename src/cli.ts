#!/usr/bin/env node
import './quiet.js';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { styleText } from 'node:util';
import { Command } from 'commander';
import { HttpFetcher } from './fetch/http.js';
import { BrowserFetcher } from './fetch/browser.js';
import { ResilientFetcher } from './fetch/resilient.js';
import { openDb } from './store/db.js';
import { syncClassroom } from './sync.js';
import { formatSummary, type Paint } from './tui/summary.js';
import { revealOutputFolder } from './tui/reveal.js';
import { updateNotice } from './update.js';
import { OUTCOME_STYLE, displayPath, formatDuration } from './tui/theme.js';
import { login, profileDir, dbPath, defaultOutRoot, ensureRoot, isLoggedIn } from './auth/session.js';

// Color only for a human at a terminal; pipes and NO_COLOR get plain text.
const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint: Paint = (color, text) => (useColor ? styleText(color, text) : text);

const MAX_CONCURRENCY = 16;

/** Parse the --concurrency flag to a positive integer, or return null if invalid. */
function parseConcurrency(raw: string): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, MAX_CONCURRENCY);
}

const program = new Command();
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

program
  .name('skrape')
  .description('Read Skool course content instead of watching it')
  .version(version, '-v, --version')
  .addHelpText('after', '\nRun `skrape` with no arguments for the guided, interactive flow.');

program
  .command('login')
  .description('Sign in to Skool once; the session is reused by later runs')
  .action(async () => {
    console.log('A browser window is opening. Sign in to Skool there (Ctrl+C to cancel)…');
    try {
      await login();
    } catch (error) {
      if (!/has been closed/.test((error as Error).message)) throw error;
      console.error(`${paint('yellow', '⚠')} The sign-in window closed before you signed in. Run skrape login again.`);
      process.exitCode = 1;
      return;
    }
    console.log(`${paint('green', '✓')} Signed in. Future runs reuse this session.`);
  });

program
  .command('sync')
  .argument('<slug>', 'community slug, e.g. demo from skool.com/demo')
  .option('-o, --out <dir>', 'output directory', defaultOutRoot())
  .option('-c, --concurrency <n>', 'parallel requests', '4')
  .option('--videos', 'also download every lesson video (needs yt-dlp)')
  .option('--resources', 'also save files attached to lessons (PDFs, zips, ...)')
  .option('--no-external', 'skip auto-downloading linked Google Sheets/Docs/Slides/Drive & direct files')
  .option('--no-playbooks', 'transcripts only: skip the PDF playbook per lesson')
  .option('--model <name>', 'Claude model that writes the playbooks', 'opus')
  .description('Pull a community classroom to disk as playbooks, in the same course › module › lesson order as Skool')
  .action(async (slug: string, options: { out: string; concurrency: string; videos?: boolean; resources?: boolean; external: boolean; playbooks: boolean; model: string }) => {
    const concurrency = parseConcurrency(options.concurrency);
    if (concurrency === null) {
      console.error(
        `\nInvalid --concurrency value: "${options.concurrency}". ` +
        `Must be a positive integer (capped at ${MAX_CONCURRENCY}).`,
      );
      process.exitCode = 1;
      return;
    }

    await ensureRoot();
    const outDir = join(resolve(options.out), slug);
    const db = openDb(dbPath());
    const browser = new BrowserFetcher(profileDir());
    // The browser is the logged-in fallback. If Skool shows it signed out too, say so plainly
    // instead of failing later on a payload that's only missing because of the login.
    const signedIn = {
      async getPage(url: string) {
        const html = await browser.getPage(url);
        if (new URL(url).hostname.endsWith('skool.com') && !isLoggedIn(html)) throw new SignedOutError();
        return html;
      },
    };
    const fetcher = new ResilientFetcher(new HttpFetcher(), async () => signedIn, isLoggedIn);

    const startedAt = Date.now();
    console.log(`${paint('bold', '◆ skrape')} ${paint('dim', `syncing skool.com/${slug}${options.videos ? ' · with videos' : ''}${options.resources ? ' · with attachments' : ''}`)}\n`);
    try {
      const summary = await syncClassroom({
        slug,
        outDir,
        db,
        fetcher,
        concurrency,
        videos: options.videos,
        signFile: options.resources ? (fileId) => browser.signFile(fileId) : undefined,
        externalResources: options.external,
        playbooks: options.playbooks ? { model: options.model } : undefined,
        onResource: (name, error) => console.log(error
          ? `${paint('red', '✗')} attachment  ${name.slice(0, 60)}  ${paint('dim', error)}`
          : `${paint('green', '↓')} attachment  ${name.slice(0, 60)}`),
        onExternal: (event) => {
          if (event.status === 'saved') {
            console.log(`${paint('green', '↓')} ${event.kind.toLowerCase().padEnd(11)} ${event.name.slice(0, 60)}`);
          } else if (event.status === 'manual') {
            console.log(`${paint('yellow', '⚠')} manual dl   ${event.name.slice(0, 48)}  ${paint('dim', event.reason ?? '')}`);
          }
        },
        onProgress: (event) => {
          const style = OUTCOME_STYLE[event.outcome];
          const counter = `${event.done}/${event.total}`.padStart(String(event.total).length * 2 + 1);
          const tag = event.phase === 'playbooks' ? `${paint('dim', 'playbook')} ` : '';
          console.log(`${paint(style.color, style.icon)} ${paint('dim', counter)}  ${tag}${paint('dim', `${event.course.slice(0, 28)} ›`)} ${event.title.slice(0, 60)}`);
        },
      });

      console.log('');
      for (const line of formatSummary(summary, displayPath(outDir), paint)) console.log(line);
      // Scripts and agents read the exit code, not the colours: a partial copy is not a success.
      if (!summary.coverage.complete) process.exitCode = 2;
      console.log(paint('dim', `Finished in ${formatDuration(Date.now() - startedAt)}`));
      console.log(paint('dim', 'Browse it: skrape library'));
      if (fetcher.escalatedRoutes.size > 0) {
        console.log(paint('dim', `Escalated to browser: ${[...fetcher.escalatedRoutes].join(', ')}`));
      }
    } catch (error) {
      console.error(`\n${paint('red', '✗ Sync failed:')} ${(error as Error).message}`);
      if (error instanceof SignedOutError) {
        // The message already says what to do.
      } else if ((error as Error).message.includes('HTTP 404')) {
        console.error(`No classroom at skool.com/${slug}. Check the slug (the part after skool.com/).`);
      } else if (fetcher.escalatedRoutes.size > 0) {
        console.error(
          `\n  escalated to browser: ${[...fetcher.escalatedRoutes].join(', ')}`,
        );
        console.error(
          'If this mentions an unexpected payload, the authenticated browser path was already tried ' +
          "for the route(s) above, so Skool's page structure most likely changed rather than the " +
          'session being expired. A fresh `skrape login` is still worth trying, but treat it as a ' +
          'secondary guess.',
        );
      } else {
        console.error(
          'If this mentions an unexpected payload, your session may have expired. Run: skrape login. ' +
          "It is also possible Skool's page structure changed; if a retry after login fails the same " +
          'way, that is more likely.',
        );
      }
      process.exitCode = 1;
    } finally {
      try {
        await browser.close();
      } catch (closeError) {
        // Cosmetic only — do not overwrite a real sync error or change the exit code.
        console.error(`\nWarning: failed to close browser cleanly: ${(closeError as Error).message}`);
      } finally {
        db.close();
      }
    }
  });

program
  .command('playbooks')
  .argument('<slug>', 'a community you have already synced')
  .option('-o, --out <dir>', 'output directory', defaultOutRoot())
  .option('--model <name>', 'Claude model that writes the playbooks', 'opus')
  .option('-c, --concurrency <n>', 'playbooks written at once', '3')
  .description('Write the missing playbook PDFs from transcripts already on disk (no Skool sign-in needed)')
  .action(async (slug: string, options: { out: string; model: string; concurrency: string }) => {
    const { buildPlaybooks } = await import('./playbook/index.js');
    const { hasClaude, CLAUDE_MISSING } = await import('./playbook/generate.js');
    if (!(await hasClaude())) {
      console.error(CLAUDE_MISSING);
      process.exitCode = 1;
      return;
    }
    const outDir = join(resolve(options.out), slug);
    const counts = await buildPlaybooks(outDir, {
      model: options.model,
      concurrency: parseConcurrency(options.concurrency) ?? 3,
      onLesson: ({ course, title, outcome, done, total, reason }) => {
        const style = OUTCOME_STYLE[outcome === 'made' ? 'ok' : outcome === 'existing' ? 'skipped' : 'failed'];
        console.log(`${paint(style.color, style.icon)} ${paint('dim', `${done}/${total}`)}  ${paint('dim', `${course.slice(0, 28)} ›`)} ${title.slice(0, 60)}${reason ? `  ${paint('dim', reason)}` : ''}`);
      },
    });
    console.log(`
${counts.made} written · ${counts.existing} already on disk · ${counts.failed.length} failed`);
    console.log(`${paint('dim', 'Saved to')} ${displayPath(join(outDir, 'playbooks'))}`);
    if (counts.failed.length) process.exitCode = 2;
  });

program
  .command('library')
  .alias('ui')
  .option('-o, --out <dir>', 'where your synced communities live', defaultOutRoot())
  .option('-p, --port <n>', 'local port', '4777')
  .option('--no-open', "don't open the browser")
  .description('Browse everything you have skraped in a local web library')
  .action(async (options: { out: string; port: string; open: boolean }) => {
    const { startLibrary } = await import('./library/server.js');
    const opts = { dbFile: dbPath(), outRoot: resolve(options.out), port: Number(options.port) || 4777 };
    // Port taken (often a library already running): fall back to any free one.
    const { url } = await startLibrary(opts).catch((error: NodeJS.ErrnoException) =>
      error.code === 'EADDRINUSE' ? startLibrary({ ...opts, port: 0 }) : Promise.reject(error));
    console.log(`${paint('bold', '◆ skrape library')} ${paint('dim', 'running at')} ${url}\n${paint('dim', 'Ctrl+C to stop')}`);
    if (options.open) await revealOutputFolder(url);
  });

/**
 * With no subcommand, launch the guided Ink flow instead of requiring the user
 * to already know a subcommand and a community slug. `skrape login` and
 * `skrape sync <slug>` keep working unchanged as scriptable escape hatches.
 * The TUI module is dynamically imported so plain subcommand invocations
 * never pay for loading ink/react.
 */
class SignedOutError extends Error {
  constructor() {
    super('Skool says you are signed out. Run: skrape login');
  }
}

async function main(): Promise<void> {
  if (!process.env.SKRAPE_NO_UPDATE_CHECK) {
    await ensureRoot();
    const notice = await updateNotice(version, join(dirname(dbPath()), 'update-check.json'));
    if (notice) console.error(paint('yellow', `↑ ${notice}\n`));
  }
  if (process.argv.length <= 2) {
    const { runGuidedFlow } = await import('./tui/run.js');
    await runGuidedFlow();
    return;
  }
  program.parse();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
