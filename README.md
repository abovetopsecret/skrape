# skrape

Read Skool course content instead of watching it.

`skrape` pulls the classroom of a Skool community **you already pay for and
belong to**, and writes clean, readable, timestamped transcripts to disk,
so you can read a lesson in two minutes instead of watching a 20-minute video.

It works because Skool ships the whole course tree as structured data inside
each page, and course videos are almost always hosted on Loom, which publishes
caption tracks. No audio download, no speech-to-text, no scraping of anything
that isn't already sitting on the page you're allowed to see.

## Before you use this

**This is a personal tool for your own communities.** It signs in as *you*,
using *your* real browser session, and only ever touches courses your account
already has access to. It can't and won't bypass Skool's own paywall or
membership checks.

Automating access to a platform like this generally sits outside most
platforms' terms of service, even when you're a legitimate paying member and
even when nothing is being redistributed. Running this is a decision about
your own account, and it's yours to make. This tool doesn't make it for you,
and it doesn't hide what it's doing (see [How it works](#how-it-works)).
Don't use it on communities you don't belong to, don't share or republish
what it produces, and don't run it in a way designed to look like normal
browsing if you wouldn't be comfortable explaining what it does.

If a course creator you follow would rather you didn't do this, respect that.

## Install

    curl -fsSL https://skrape.abovetopsecret.ai/install | bash
    skrape

That's the whole setup. First run installs the browser skrape needs (a
one-time, ~150MB download) if it isn't already on your machine, then walks
you through everything:

1. Checks whether you're signed in, and if not, opens a real Chrome window for
   you to sign in yourself. Nothing is typed on your behalf, and your
   password never passes through this tool.
2. Looks up the communities your account belongs to and lets you pick one
   with the arrow keys (an "enter a slug manually" option is always there
   too, in case discovery doesn't find one).
3. Scans every course and lists it as it loads: its modules, lessons, videos
   and length, plus any course your account can't open. Everything starts on;
   press space to switch off a course or module you don't need, then enter.
4. Shows you what's about to happen (the community, the courses you kept,
   where files will land) and waits for you to confirm before any work
   starts. Pick **Playbooks**, **Playbooks + videos**, or **Transcripts only**.
5. Runs the sync with a live progress bar. You can Ctrl+C at any point; it
   cleans up after itself.
6. Prints a summary: outcome counts, total words, the output path, and a
   readable list of anything that wasn't transcribed and why. Nothing is
   silently dropped from the count.

From there you can sync another community, re-sync the same one (it's
incremental: already-fetched lessons are skipped), open the output folder,
or quit.

Everything is laid out the way the classroom is: numbered course, module and
lesson folders, in Skool's order.

    ~/skrape/<slug>/playbooks/01-course/02-module/03-lesson.pdf     # read this
    ~/skrape/<slug>/transcripts/01-course/02-module/03-lesson.md    # the raw transcript it came from
    ~/skrape/<slug>/videos/01-course/02-module/03-lesson.mp4        # if you asked for videos

A **playbook** is a short, designed PDF per lesson: the point in two lines, the
key numbers, takeaways, the steps, tables and checklists the lesson teaches,
and timestamps that open the video at that moment. Claude writes it from the
transcript through your own [Claude Code](https://claude.com/claude-code) login
(no API key), so install Claude Code and run `claude` once first. Transcripts-only
syncs don't need it. Folders from skrape 0.4 and earlier are moved into the new
layout on the next sync, not downloaded again.

### Browsing your library

On a Mac, download the **skrape library** app from
[skrape.abovetopsecret.ai](https://skrape.abovetopsecret.ai). It reads what
skrape saved, in its own window, with nothing running in a terminal. It isn't
signed with an Apple developer certificate yet, so the first time, open it,
click Done, then go to System Settings → Privacy & Security and click
**Open Anyway**. The app's source is in `desktop/`.

From the terminal instead:

    skrape library

Opens a local web library of everything you've synced, in your browser:
read each lesson's playbook (or switch to its transcript), search every
playbook and transcript at once, see each lesson's files (open the saved
ones, or the link and what to do for the ones to grab by hand), and play
downloaded videos with the transcript alongside. Click a timestamp to jump the video
there. It runs on `127.0.0.1` only and never uploads anything. Ctrl+C stops it.

### Downloading videos

Video downloads are opt-in and use [yt-dlp](https://github.com/yt-dlp/yt-dlp),
which you install once yourself:

    brew install yt-dlp ffmpeg      # macOS; see yt-dlp's docs for other platforms

skrape hands each lesson's video link to yt-dlp, which covers Loom, YouTube,
Vimeo, Wistia and most other hosts. A video that's already on disk is skipped,
so re-running a sync only fetches what's missing. Videos are big (a 20-minute
Loom lesson is ~150MB), so check your free disk space before pulling a whole
community.

### Scripting / advanced use

The underlying subcommands work directly too, without the guided flow:

    skrape login                     # once: sign in by hand, session persists
    skrape sync <slug>                # slug is the part after skool.com/
    skrape sync <slug> -o ~/notes -c 4  # custom output dir / concurrency
    skrape sync <slug> --videos       # transcripts + every lesson video
    skrape sync <slug> --resources    # transcripts + files attached to lessons (PDFs, zips…)
    skrape sync <slug> --no-playbooks # transcripts only, no Claude
    skrape playbooks <slug>           # write missing playbooks from transcripts on disk
    skrape library                    # browse it all in a local web UI

### Building from source

    git clone <this repo>
    cd skrape
    npm install
    npm run build
    npm link                        # or: npm install -g .

(Then `node dist/cli.js <command>` also works if you haven't `npm link`ed it.)

## How it works

Skool ships the full course tree as JSON inside each classroom page, with no
clicking through lesson by lesson. `skrape` reads that structure the way any
browser or crawler would: an authenticated request to a page your account
can already open.

Course videos are checked against known caption-providing hosts (Loom, at the
moment). Where a caption track exists, it's downloaded and cleaned into
readable prose with timestamp anchors. Where one doesn't, the lesson is
reported as not transcribed rather than silently skipped.

When a page doesn't come back with the data the tool expects (an expired
session, or Skool changing how a page is built), it falls back to driving an
actual browser window using your already-authenticated profile, rather than
guessing or failing silently.

Nothing about this hides its footprint: requests carry a normal browser user
agent, run at a modest, bounded concurrency, and only ever happen when you
run the command.

## What this doesn't do

- Doesn't work on communities you're not a member of. There's no bypass for
  Skool's own access checks, because none of the data is reachable without
  them.
- Doesn't redistribute or publish anything. Output is written to your local
  disk for you to read.
- Doesn't store your password. Sign-in happens in a real Chrome window that
  only you interact with.
- Doesn't download videos unless you ask it to (`--videos`, or **Transcripts + videos**
  in the guided flow).
- Lesson files: templates linked in a lesson (public Google Sheets, Docs, Slides,
  Drive and direct file links) download to `resources/<course>/` on every sync (turn off
  with `--no-external`). Files uploaded to Skool (PDFs, zips…) download too in the guided
  flow; from the command line, add `--resources`. Downloads are spaced out because Skool
  starts refusing after a couple hundred quick ones. Anything skrape can't fetch (private
  docs, Notion, Canva, Drive folders) is listed in `MANUAL_DOWNLOADS.md` with its lesson,
  link and what to do, and shown on the lesson in the library.
- Doesn't transcribe video hosts it doesn't recognize. Those lessons show up
  in the summary as not transcribed, with a reason.

## License

MIT. See [LICENSE](LICENSE). In short: do what you like with the code, no
warranty, use it at your own risk and your own judgment about the platforms
you point it at.
