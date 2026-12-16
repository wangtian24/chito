# Backlog mechanisms: one page

Everything that decides when work runs, how agents coordinate, and how merges stay safe. Each entry says what it
does, how to drive it, and when it applies. **Repo** means it ships in `bl`. **Local** means a helper script on one
machine (`~/.backlog/bin`), recorded here so it isn't forgotten. The detail is in [design.md](design.md).

## Running work

| Mechanism | What it does | Drive it | Applies |
|---|---|---|---|
| **Simple mode** (repo) | The daemon runs one `claude -p` worker per ready ticket, with no orchestrator session. This is the recommended mode. | `bl project set P executor=daemon`. Switching to Simple stops any running orchestrator. | All projects |
| **Caps** (repo) | At most `global_max_parallel` tickets in flight, `daemon_max_parallel` of them from the daemon, plus an optional per-project `max_parallel`. | `bl config global …` | Always |
| **Pause stops now** (repo) | Pausing (or `plan`, `archive`) kills the project's orchestrators, workers and their dev servers, and puts their tickets back to todo without using an attempt. chito asks first. | `bl project pause P` (`--soft` lets running work finish) | All projects |
| **Resume, don't restart** (repo) | A re-claimed ticket resumes its previous Claude session (`claude --resume`) in the same worktree, so it keeps everything it knew. | Automatic | Claude harness |
| **Daemon self-reload** (repo) | When `bl` changes on disk, the daemon re-executes in place and adopts its running workers. Nothing is stopped or drained. | Automatic on merge | Always |
| **Usage-limit pause** (repo) | A worker that hits a quota hands its ticket back without using an attempt. Claims pause until the reset, then resume with one probe worker. | `bl quota`, `bl quota clear` | Always |

## Coordination

| Mechanism | What it does | Drive it | Applies |
|---|---|---|---|
| **Worker system prompt** (repo) | Teaches every worker the `bl` commands for seeing the project and coordinating. | Automatic | All workers |
| **Project area** (repo) | Memory (facts and decisions), messages (shown for 7 days) and what each running ticket is touching. It is in every worker prompt, and in chito on the project page. | `bl area`, `bl memo`, `bl say`, `bl touching`, `bl forget` | All projects |
| **Teams and team memo** (repo) | Projects belong to a team; the team's desk is an evergreen home project whose memory notes are the team memo, shown in every worker prompt of the team's projects. `bl team status` is the live snapshot. | `bl team add/ls/show/set/status`, `bl project set P team=KEY`, `bl memo DESK`; in chito the board groups by team, `/teams` and `/teams/KEY` (number tiles from the pulse's `latest-teams.json` or the team's own `~/.backlog/team-tiles/KEY.json`) | Per team |
| **Bots** (repo) | The CoS and team heads: identities with a rolling Claude session (Sonnet) in `~/.backlog/bots/NAME`, seeded with rules, charter, numbers, team memo, last handoffs and live team status. Past 120k tokens or 7 days, once idle, the daemon rolls the session: the bot writes a handoff, a fresh seeded session continues, the old one stays in the chain. They plan and file tickets, never build, deploy, spend or post; on an existing ticket they may only change title, body, priority and assign it to you (`bl set KEY assignee=human body=…`), never its state. You talk to one from chito's chat pane: a message is typed into or queued to the terminal holding it, else sent as a background `bot chat` turn. Bots (and channels) ask each other with `bot ask NAME "…"`: an inbox row that wakes the recipient (into its open terminal through the hook, else a headless turn, one at a time); `bot reply ID` answers, back into a bot sender's inbox; a bot-to-bot thread stops after 2 hops until the owner writes in it. From Slack (#work-orders) `to growth: …` / `cos: …` (or a question the triage routes) goes into a bot's inbox and the answer comes back in the thread; other channels use `POST /api/bots/NAME/ask` + `GET /api/bots/inbox/ID`. Bots post briefs and updates (the CoS morning brief, a head's milestone, decision needed or weekly summary) to #mapcouch-teams with `bot post "…"` (at most 4 a day per bot, 8 lines, as "*Growth head:* …"); a reply in that thread, or `to growth: …` at the top level there, goes to the bot and its answer comes back in the thread. Each morning after the 8 AM pulse run (8:30 with none, 10:00 if it is still going) the daemon wakes the CoS once for **the morning brief**: it reads every team's status, asks a head only if it must, and sends `bot brief`: TL;DR in 3 lines, one line per team, decisions waiting on you; it shows at the top of Overview and on the Org page and is posted once to #mapcouch-teams (`bot brief --check` says when; `bot_brief false` turns it off). A ticket that finishes (done, or failed for good) or a stored project wrap-up report drops an FYI row (`worker:KEY`) in the owning team's head's inbox; so do team events (a ticket failed twice, a human ticket unblocked, a milestone showcased). They don't wake the head one by one: they come with its next wake, or as one digest turn at most once an hour (`bl config global bot_wake_minutes 60`; `bot_wakes false` turns it off). | `bot add/ls/show/seed/start/open/chat/handoff/roll/ask/reply/inbox/post/outbox/brief` (= `bl bot …`); in chito the Org page (`/org`, `g o`): cards with status, numbers, waiting, spend today, and a chat pane per bot (also on the team page) | CoS + one per team |
| **Express lane** (repo, CHITO-36) | An owner order about chito, bl, the daemon or triage, or about how tickets are filed/run/reported (or one the owner calls urgent) starts at once: the work-orders triage sets `express` and chito runs `bl go --now` on its tickets; the daemon starts them in an express slot that counts against neither `daemon_max_parallel` nor `global_max_parallel` and skips the quota pause, on any Claude account with quota left. The Slack reply says *Started now (express)*; other orders say *Queued*. Normal slots also take `bl go` tickets before other work. | `bl go KEY --now` (`--off` clears it); `bl config global daemon_express_max N` (default 2, 0 = off); `bl daemon status` marks EXPRESS runs | Owner work orders only |
| **Goal checker** (repo) | After a worker says a ticket is done (and when a milestone is reached), a Sonnet pass compares the goal and Done-when with the report; the verdict is a comment on the ticket. When it looks unfinished (p ≥ 0.6, adaptive) the daemon resumes the worker's session once to recheck the named items. At most 1 nudge per ticket, and nudges ≤ 0.2 × tickets finished in the last 48h across all projects. | `bl goal status/check/milestone/baseline/ls`; `bl config P goal_check off\|shadow\|on`; chito Overview shows the budget line | Every worker-finished ticket |
| **Moving tickets between projects** (repo) | A ticket moves with its history and deps; its old key stays an alias in bl and chito URLs. Refused while it is claimed. | `bl move-project KEY PROJ [--milestone M]` | Any ticket |
| **Standing instructions** (repo) | Rules for how to work in one project. Every prompt includes them. | `bl instructions P --set …` | Per project |
| **Human tickets and handoffs** (repo) | A briefing session prepares a handoff packet (TL;DR, pictures, asks); the human answers by resuming it. | `--assignee human`, `bl handoff`, `bl resolve` | Human steps |
| **Milestones and showcases** (repo) | A showcase ticket produces screenshots, a demo or a link; the human accepts or reopens it. | `bl milestone …` | Per project |

## Merging safely (self-merge only)

These apply where agents merge their own PRs (review `self`). Where a human merges (`pr` or `ask`), the worker stops
at `in_review` and none of this is involved.

| Mechanism | What it does | Drive it | Applies |
|---|---|---|---|
| **Merge order guard** (repo) | The PreToolUse hook denies `gh pr merge`, and `bl done` refuses, while any of the ticket's blockers is unfinished. | Automatic (`bl hook pre-tool`) | Self-merge |
| **Speculation, stacked branches** (repo) | A worker runs `bl stage` once its PR is open and before its final tests. Tickets waiting on it then start on its branch instead of on main. They merge in order after it lands. Never for deploys, showcases or tickets with `meta.speculate=false`. | `bl config project:P speculate true`, `bl stage KEY --branch B --pr URL` | Serial chains, opt-in |
| **Parking, a merge queue** (repo) | A worker whose PR is ready but can't merge yet (blockers unfinished, or main red) parks the ticket. Its slot frees and it stays out of the queue. Once what it waits for has happened, the daemon resumes the same session to rebase, re-test and merge. A staged branch stays staged while parked. | `bl park KEY --pr URL [--until blockers\|main\|both]` | Self-merge |
| **Main health** (repo + local) | A job tests main after merges. A regression (a suite that passed before, failing twice) sets `bl main red` and files an MC-OPS fix ticket. Workers then see a "MAIN IS RED" banner, and the hook plus a `pre-rebase` git hook block merging into and rebasing onto main, except for the fix ticket. | `bl main [status\|wait\|red\|green]`; local `~/.backlog/bin/main-health.sh` (launchd `com.backlog.main-health`) | Self-merge repos |
| **Scoped tests** (instructions) | Before merging, workers run health, lint, their touched unit files, their e2e suites and smoke. The full suite runs on main (main health) and at deploy. | Standing instructions and the repo's CLAUDE.md | mapcouch |

## Machine capacity (local)

| Mechanism | What it does | Where |
|---|---|---|
| **Test gate** | A `node` wrapper that, inside a backlog worker, limits concurrent unit runs (`unit.max`, `unit.conc` processes each) and e2e suites (`e2e.max`, each with its own port range) across the machine. Plain node everywhere else. | `~/.local/bin/node` → `~/.backlog/bin/node-gate`; limits in `~/.backlog/slots/` |
| **Capacity watchdog** | Adjusts the worker cap (4–20) and e2e slots from CPU, memory and swap. Under pressure it soft-pauses lower-priority projects first and resumes them after 10 calm minutes. Reopens failed tickets once, and returns stale `in_review` tickets to todo. It never kills a running worker. | `~/.backlog/bin/watchdog.sh`, log `~/.backlog/logs/watchdog.log` |
| **Speculation monitor** | Stages a running ticket when its branch is pushed, if its worker didn't. Logs the overlap report. Uses git only, never the GitHub API. | `~/.backlog/bin/spec-monitor.sh`, `spec-report.py` |

## Watching it

- **chito**: Projects (Overview, Projects, Tickets, Factory), a ticket's side panel, and the project page (project
  area, roadmap, graph, tickets).
- `bl status`, `bl daemon status`, `bl main`, `bl area P`, `bl log P`.
- **Wrap-up report**: when a project finishes, the daemon has Sonnet write a one-screen report (`bl project report P`); chito shows it on the project page and under Recently finished for 7 days.
