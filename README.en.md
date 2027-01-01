<p align="center">
  <img src="icon.svg" width="56" alt="">
</p>

<div align="center">

# dsh-session-manager

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

</div>

A session manager for DSH: one **Session management** page in the sidebar to move sessions to
another directory, export / import them as `.dshsess` bundles, archive and delete them, plus
**WebDAV sync** across machines. Migration, import, deletion and manual sync let you review a plan before
confirming. The window shows progress and results. You can send the operation to the background and
check it from the status bar.

[中文](README.md) | English

Why a plugin is needed: the directory a session works in comes from the working directory (`cwd`)
recorded in the session log. The host has no API to change that field, and it rejects a session
whose log directory disagrees with its `cwd`. Move the project folder by hand and the session still
points at the old one; move the log by hand and it fails to load with `corrupt session log`. This plugin
does all of it together — rewrite the `cwd`, move the log directory, make the host accept the new
grouping — so the sidebar shows the right grouping the moment it finishes.

## Install

Requires DSH `0.4.1-alpha.2` or newer.

```sh
npx @deepseek-ai/dsh@alpha plugin --profile web add @he0119/dsh-session-manager
```

`web` is the profile name; use yours, then restart it (`npx @deepseek-ai/dsh@alpha web`).

After the restart the sidebar gains a **Session management** icon that opens as a full main-column page.

## Where things are

| Entry point | What it is for |
|---|---|
| **Session management** in the sidebar | Select sessions to archive, retitle, migrate, export or delete. The page header offers sync, Import, Restore, Settings, Help and Refresh |
| The **Sync** section on the plugin page | Configure the WebDAV URL, machine ID, credentials, path mapping, workspaces left out of sync and automatic sync. **Settings** in the page header opens the plugin page |
| 6 model tools | Just say "move this project's sessions to `~/dev/xxx`" and let the model preview first, apply second |

Browse by project on the left, or search by name or ID and filter by category above the session
list. Use the leftmost button on the list toolbar to hide the project list while keeping the current
project filter. Use checkboxes to select sessions for batch actions.

Click a session row to see its details, including a preview of up to two opening turns, its
directory, log format and session ID. Choose **Open full content** at the bottom to read the complete
record. On narrow screens, details slide in from the right.

**Help** in the page header explains every session category (visible / subagent / blank /
archived / active / ungrouped) and the common questions; that one place covers it. The rest of this
README covers the tasks you will actually do.

## Move sessions to a new directory

1. On the **Session management** page, tick the sessions to move. They may come from different
   directories; a source folder you already deleted is no obstacle, since you tick rows in the list.
2. Click **Migrate** on the action row and pick the target directory. It must already exist; pick it
   from the candidates, type a path, or browse the file system.
3. Read the plan: which sessions move, which project directory they land in, how the workspace
   registry changes, where the backup goes.
4. Click **Confirm migration**. The plugin rewrites the `cwd` in each log, moves the session
   directories, updates the registry and hands it to the host, so the sidebar shows the new grouping
   right away. Usually no restart is needed.

Two limits worth knowing up front:

- **A session the host is using cannot move** (tagged `active` on its row). Restart DSH and migrate
  again to pick up the rest.
- **Sessions the sidebar cannot see do not move**: blank, archived and subagent sessions are left
  out, and the dialog tells you how many. Unarchive the archived ones first and delete the blank
  ones; subagent sessions travel with their parent and cannot be ticked on their own.

## Export and import

- **Export**: select sessions and click **Export**. Review the selection count, then click
  **Confirm export** to download a `.dshsess` bundle. The
  bundle holds the raw log bytes plus the images and file objects the logs refer to (without them
  the images are broken on another machine). Ticking a parent brings its subagent sessions along.
- **Import**: click **Import** in the header, pick a bundle and a target directory, read the
  read-only plan, then confirm. You can also drop a `.dshsess` onto the page. Import **never
  overwrites**: a session with the same id already in the library is skipped and reported.

## Archive, retitle, delete

Select sessions and use the actions below the list.

- **Archive / unarchive**: uses the host's own archiving, so the sidebar follows immediately, no
  restart.
- **Retitle**: recomputes titles from the whole conversation. Sessions you renamed by hand,
  subagent sessions, sessions with no user message yet and sessions with no model request at all are
  skipped; the result is reported as changed / unchanged / skipped / failed.
- **Delete**: backs up the whole session directory, then has DSH delete it, and the sidebar follows
  immediately. Its subagents and side conversations go with it, while forks stay. A session that is still
  open is stopped first, which interrupts any reply in progress. With sync configured, the
  dialog's **Delete from the remote too** box is ticked by default: the bundle in this machine's
  remote slot goes away as well and a deletion record is left behind, so the next sync will not
  pull it back; copies on other machines are deleted when those machines next sync (the remote
  copy has no backup). Changed your mind? Click
  **Undo** on the result page (it opens **Restore** focused on the backup that was just
  made), or go there yourself from the page header. **Scheduled tasks and bot bindings cannot be
  restored**; DSH may clean up a Git worktree the session created, but its branch is kept.

## Sync across machines

The remote holds only `.dshsess` bundles, and a pull rewrites the `cwd` to this machine's path, so
the same project living in different directories on two machines still syncs. Fill this in under the
**Sync** section of the plugin page (or write it straight into the plugin config):

```yaml
sync:
  url: https://dav.example.com/dsh        # WebDAV URL (the server root works too); the plugin creates its own directory under it
  machineId: robot-a                      # optional, defaults to the hostname; never reuse one across machines
  username: alice                         # optional (Basic auth)
  passwordRef: DSH_DAV_PASSWORD           # optional: credential reference name (env var name)
  mapping:                                # optional: directory recorded remotely → directory on this machine
    /home/alice/dev/proj: /opt/work/proj
  timeoutMs: 30000                        # optional
  autoPush: true                          # optional: the "push only" mode of auto sync
# autoSync: true                          # the two-way mode; pick one of the two, this one wins if both are set
```

- **Type the password in the form**: it goes into DSH's credential store, the config file only keeps
  the reference name, and the page reports configured / not configured.
- **Click Test connection first**: it makes one read-only request to the remote (it writes nothing)
  and tells you whether it connected, authenticated, and whether the URL is right.
- **Manual sync**: click the sync state in the page header to get a read-only plan (how many to
  pull, how many to push, which ones both sides have), then confirm. When the remote copy is newer,
  this machine's copy is backed up first and then replaced; the old one can be restored from
  **Restore**. When the run finishes, the same window becomes the result page (one line,
  the items left undone, **Undo**) and closes on **Done**. For a long run, **Run in background**
  moves progress and the result to the status bar; click that chip to come back to the same window.
- **See which item was left undone**: when the header chip turns amber, hovering it only reports how
  many items are left; the "Last sync" block at the top of the dialog groups them by reason (missing
  attachments / written on both sides / session is open / directory or mapping mismatch / other
  problems). Each item shows its title, id and reason on three lines, and items tied to a session
  carry a "Show only this one" button that filters the list down to it. Each group shows the first
  three rows and offers "Show the other N". The record lives in the host's
  storage (`<storages>/session_manager.json`, the `sync_runs.last` record), so it survives a restart.
  The background run refreshes it after every round that moved something, so "Last sync" follows the
  background runs instead of freezing at your last manual sync.
- **Auto sync** has three modes, one row in the form: off / push only / two-way. The background run
  waits until this machine has been idle for 5 minutes, so it never interrupts you while you write;
  "push only" pulls nothing — use manual sync or the two-way mode to pick up other machines'
  changes.
- **No need to copy paths**: a project with a git remote is matched by repository identity, so both
  machines can share one config. `mapping` covers non-git directories or forcing a landing spot, and
  wins when present.

## Configuration

| Key | Meaning |
|---|---|
| `sessionsRoot` / `registryPath` / `backupRoot` | Override the default session library, workspace registry and backup directory |
| `sync.*` | WebDAV sync, see the previous section |
| `tools.*` | Turn model tools off one by one: `plan` / `migrate` / `rollback` / `verify` / `sync` / `repair`; only an explicit `false` turns one off |

`sync` takes effect without a restart; `tools` needs a DSH restart, because tools are registered
when the plugin loads.

## Model tools

| Tool | Writes | What it does |
|---|---|---|
| `plan_session_migration` | no | Read-only plan: session and file counts, target directory, registry changes, blockers |
| `migrate_sessions` | needs `apply:true` | Dry run by default; backs up before writing and verifies afterwards |
| `rollback_session_migration` | yes | Byte-for-byte rollback from a backup directory |
| `verify_workspace_sessions` | no | Check that logs and headers inside one project directory agree |
| `repair_session_paths` | needs `apply:true` | Fix work-directory paths another machine left in a log (dry run by default) |
| `sync_sessions` | needs `apply:true` | Sync with the remote, dry run by default |

## Good to know

- The plugin backs up the original data before migrating, deleting or replacing a local session
  during sync. Open **Restore** in the page header to see the backups. **Roll back** on a migration
  backup can also restore the workspace registry. Use **Restore** on delete and sync replacement
  backups and check the preview for the affected files and registry changes. Restoring deleted
  sessions also puts back their workspace, archived and pinned state. If they are missing from the
  sidebar afterwards, reload the page.
- Migration rewrites only the header frame of each log and keeps every other byte as is. Session ids
  never change, and the sidebar's title and blank checks are filled in right after the move.
- **A session imported from another machine (especially another OS)** also gets the paths in its
  `working-directory/change` events moved onto the local root at landing time. Without that the host
  cannot read it and the chat page reports a failed history load. Sessions already on disk are fixed
  with the `repair_session_paths` tool (dry run by default, byte-level backup before it writes).
- On a host without a UI (tools-only front end) the page does not appear; the tools still work.
- The page's bottom right corner names the build: a release shows only the version, a local build
  adds a short commit.

## Docs

- [docs/flows.md](docs/flows.md) — what each action does from the UI down to the disk
- [docs/internals.md](docs/internals.md) — why it works that way, and an index of the decisions
- [docs/development.md](docs/development.md) — local development, build and tests
- [docs/design.md](docs/design.md) — layout, controls and feedback
- [docs/formats.md](docs/formats.md) — session logs, bundles and the remote sync layout
- [.agents/notes/](.agents/notes/AGENTS.md) — the reasoning and rejected alternatives per decision
  (in Chinese)

## License

MIT
