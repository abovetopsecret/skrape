import { spawn } from 'node:child_process';
import { PLAYBOOK_SCHEMA, type Playbook } from './schema.js';

const SYSTEM = `You turn one lesson from an online course into a playbook: a short, skimmable document someone reads instead of watching the video, and then acts on.

You get the lesson file: title, course, module, length, the creator's description and attachments, then the transcript with [m:ss] markers.

Write for a busy operator:
- Lead with the point. Plain words, short sentences, no filler, no hype, no "in this lesson".
- Be faithful. Every claim, number and example comes from the lesson. Attribute opinions to the speaker ("He says…") when they are a judgement, not a fact. Never invent numbers, names, tools or results.
- Keep the lesson's own specifics: exact figures, named tools, examples, case studies, the prompts or scripts shown on screen (verbatim in a prompt block).
- Pick the structure the content supports: steps for a process, a table for comparisons or case studies, cards for two or three parallel ideas, a callout for the key warning or insight, a checklist for things to verify. Don't force a block type the lesson doesn't support.
- Add timestamps from the transcript markers to sections, steps and cards where the point is made, so readers can jump to it.
- If you add something reusable that the lesson didn't show as-is (a generalised prompt, a checklist, a blank worksheet), label it as adapted for this guide.
- Length follows substance: a 3-minute admin lesson may be one section; a 40-minute training may be six. Typically 2-5 sections.
- If the transcript is missing or nearly empty, build the playbook from the description and attachments only, and say in the summary that the lesson has no spoken content.`;

/** Checked before a sync starts, so a missing CLI is one clear message, not a failure per lesson. */
export function hasClaude(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('claude', ['--version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

export const CLAUDE_MISSING = 'Playbooks need Claude Code. Install it (https://claude.com/claude-code), run `claude` once to sign in, then try again.';

export interface GenerateOptions {
  model?: string;
  timeoutMs?: number;
}

/**
 * Ask the local Claude Code CLI for a playbook. Uses the person's own Claude login, so there is
 * no API key to manage. Bare system prompt, no tools, no MCP, no settings: one lesson in, JSON out.
 */
export function generatePlaybook(lessonFile: string, { model = 'opus', timeoutMs = 10 * 60_000 }: GenerateOptions = {}): Promise<Playbook> {
  const args = [
    '-p', '--model', model, '--output-format', 'json', '--tools', '',
    '--system-prompt', SYSTEM, '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence',
    '--json-schema', JSON.stringify(PLAYBOOK_SCHEMA),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Claude took longer than ${Math.round(timeoutMs / 60_000)} min`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT'
        ? new Error(CLAUDE_MISSING)
        : error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(out) as { is_error?: boolean; result?: string; structured_output?: Playbook };
        if (reply.is_error || !reply.structured_output) throw new Error(reply.result || 'no playbook in the reply');
        resolve(reply.structured_output);
      } catch (error) {
        reject(new Error(`Claude failed${code ? ` (exit ${code})` : ''}: ${(error as Error).message}${err ? ` ${err.trim().slice(0, 300)}` : ''}`));
      }
    });
    child.stdin.end(`Write the playbook for this lesson.\n\n${lessonFile}`);
  });
}
