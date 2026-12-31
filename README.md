# opencode-skill-curator

An [OpenCode](https://opencode.ai) plugin that keeps your skill library
tidy. Agent-written skills accumulate; this plugin notices when the library
gets messy and reports it, and archives stale skills only after you approve.

## What it does

- **Tracks usage.** Every `skill` tool invocation records a last-used
  timestamp in plugin storage.
- **Reports duplicates.** Pairs of skills whose name, description, and body
  are highly similar are listed with a similarity score.
- **Reports stale skills.** Skills not invoked for `staleDays` (default 30)
  are listed. Skills never invoked since tracking began fall back to their
  `SKILL.md` modification time, with the same grace period.
- **Archives on approval only.** `/skill-curator archive` shows a form where
  you pick which stale skills to move into a hidden `.archive/` folder next
  to them. Hidden folders are skipped by skill discovery, so archived
  skills stop being offered. Nothing is ever deleted; move a folder back
  out of `.archive/` to restore the skill.

The plugin never merges, rewrites, or deletes skills, and the optional
periodic scan is report-only.

## Install

Add the package to `plugins` in your `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-skill-curator"]
}
```

With options:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-skill-curator",
      "options": {
        "staleDays": 30,
        "similarityThreshold": 0.5,
        "intervalHours": 0
      }
    }
  ]
}
```

## Usage

- `/skill-curator` — print the duplicate/stale report in the session.
- `/skill-curator archive` — print the report, then choose stale skills to
  archive in an approval form.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `staleDays` | `30` | Days without invocation before a skill is reported stale |
| `similarityThreshold` | `0.5` | Similarity (0–1) at or above which a pair is reported as a likely duplicate |
| `intervalHours` | `0` (off) | Periodic report-only scan interval in hours |
| `archiveDirName` | `".archive"` | Hidden archive folder name (must start with `.`) |

## Safety

- Archiving requires explicit approval in a form, every time.
- Archiving is a folder move, never a deletion. Restore by moving the
  folder back.
- The periodic scan only refreshes the stored report; it moves nothing.
- Skills whose `SKILL.md` is not on disk (embedded or remote) are reported
  for duplicates but never archived.

## Development

```sh
npm install
npm test        # node --test, no build step; OpenCode loads the TypeScript source
npx tsc --noEmit
```

## License

MIT
