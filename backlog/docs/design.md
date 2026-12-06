# Backlog: a local ticket DAG for Claude Code agents

A lightweight, Linear-like backlog in one SQLite file. Many Claude Code sessions and background agents use it as their shared source of truth for long-horizon work. It has:
- projects with a lifecycle;
- tickets with states and a dependency DAG;
- atomic claims with leases;
- two kinds of executor: a session that runs a DAG, and a background daemon that drains queues;
- a board in chito.

## 1. Pieces

| Piece | Where | Role |
|---|---|---|
| `bl` | `backlog/bin/bl` (stdlib Python, symlinked into `~/.local/bin`) | The CLI, the orchestrator and the daemon. **The only writer** of the database |
| Database | `~/.backlog/backlog.db` (`BL_HOME`, `BL_DB`), SQLite in WAL mode | projects, tickets, deps, events, settings, runs |
| Skills | `backlog/skills/{backlog,backlog-run,backlog-worker}` | `/backlog` (master triage), `/backlog-run` (execute), `backlog-worker` (the per-ticket contract) |
| Hooks | `~/.claude/settings.json` → `bl hook session-start / stop / beat` | Inject the ticket into worker sessions, block a worker from stopping before it reports, renew leases and ownership |
| Daemon | LaunchAgent `com.chito.backlog-daemon` → `bl daemon run` | Drains executing daemon projects |
| Board | chito `/projects`, `/projects/<PROJ>`, `/projects/<PROJ>/<KEY>` (old `/backlog` URLs redirect) | Swim lanes, in-flight tickets, dependency graph, ticket table, drawer, and controls (which call `bl`) |
| Local overlay | `~/.backlog/LOCAL.md` (not in the repo) | Machine-specific conventions the skills read: doc store, review policy per repo, notifications |

## 2. Data model

| Table | Holds |
|---|---|
| `projects` | `key`, name, repo, `doc_slug`, **`status`** (planning, executing, paused, done, archived), **`executor`** (session or daemon), **`owner`** and `owner_heartbeat`, **`evergreen`**, **`team`** (null = unowned), **`desk`** (1 = the team's desk), `next_seq`, `meta` |
| `teams` | `key`, name, charter, `numbers` (the team's numbers in words), `desk` (its home project), repo, `meta`. See §5c4 |
| `bots`, `bot_sessions` | A bot (name, role `cos`/`head`, team, model, home `cwd`, `current_session`, status, roll thresholds) and its chain of sessions (session id, started, ended, `handoff` note, tokens). See §5c6 |
| `tickets` | `key` (PROJ-12), title, body (the spec), state, priority 0–4, estimate, labels, assignee (null or `human`), `doc_slug`, parent, `locks`, attempts / max_attempts, `claimed_by`, `lease_until`, `result` (the summary for downstream tickets), `meta` (review, size, model, executor, …), timestamps |
| `ticket_aliases` | `(old_key, new_key)`: keys of tickets moved to another project (`bl move-project`), kept one hop deep. See §5c5 |
| `deps` | `(ticket, blocker)` edges, checked for cycles on insert with a recursive CTE; edges may cross projects |
| `events` | Append-only log: created, state, comment, claim, spawn, dep, edit, project, run, daemon. Each records an actor and **the Claude Code session id that wrote it**, which chito uses to link tickets to sessions |
| `settings` | `(scope, key, JSON value)`; resolved `label:x`, then `project:X`, then `global` |
| `runs` | Orchestrator and daemon processes (`kind`), with pid and heartbeat |
| `notes` | The **project area**: `kind` memory (durable facts and decisions, `bl memo`), msg (heads-ups, `bl say`, shown for 7 days) or touching (what an in-flight ticket is changing, `bl touching`; one current row per ticket, hidden once it leaves in_progress), with ticket, actor, `archived` (`bl forget`). `bl area PROJ` prints it; every worker prompt includes it with the in-flight and recently done tickets, so parallel workers coordinate without an orchestrator |

## 3. Lifecycles

**Project**
```
planning ──start──► executing ──(all tickets final, not evergreen)──► done
   ▲  ◄────plan─────  │  ▲                                             │ new ticket
   │               pause resume                                       ▼
   │                  ▼  │                                        executing
   │                 paused
   └──────── archive (from any state) ──► archived
```
Only `executing` projects are claimable, so `planning` is a safe place to build and regroom the graph.

**Ticket**: `backlog → todo → in_progress → in_review → done`, plus `failed` (out of attempts; blocks its dependents) and `canceled` (unblocks them). "Blocked" is derived from the graph, never stored.

**Ready** = in `todo`, every blocker done or canceled, assignee not `human`, no needed lock held by a running ticket, the project `executing`, and the executor matching the claimer.

## 4. Claims, leases, ownership
- A claim is one `BEGIN IMMEDIATE` transaction:
  1. reap expired leases;
  2. check the caps: `global_max_parallel` (6, all executors), `daemon_max_parallel` and `daemon_max_runs_per_day` for the daemon, and `max_parallel` per project;
  3. take the first ready ticket by (priority, id);
  4. set `in_progress`, increment attempts, set the lease.

  In testing, 20 concurrent claimers got 20 different tickets.
- Leases are kept alive by the orchestrator or daemon for their children, by the PostToolUse hook for sessions, or by hand with `bl beat`. An expired lease sends the ticket back to `todo`, or to `failed` once it's out of attempts. Every `bl` call reaps, so no daemon is needed for correctness.
- A session-mode claim makes the claimer the project's `owner`. A session project with a stale owner heartbeat and no live run is **orphaned**: with `orphan_policy=wait` (the default) it waits for a person; with `daemon`, the daemon adopts it.

## 5. Execution modes

Each project runs in one of three modes. Its `executor` field holds the mode, and a ticket can override it.

| Mode | `executor` | Board marking | What happens |
|---|---|---|---|
| **SO**: session orchestrator | `session` | Orchestrated · SO | You start `/backlog-run PROJ` in a session; it orchestrates (inline, subagents or `bl run`) until done. **If that session goes away**, the project has ready tickets, no live owner, and no activity for `adopt_after_minutes` (10), the daemon **adopts** it with a DSO session (`orphan_policy=adopt`). |
| **DSO**: daemon session orchestrator | `auto` | Orchestrated · DSO | The daemon watches the project. Whenever tickets are ready and no orchestrator is alive, it starts an orchestrator session: `claude -p` with `bl orchestrate-prompt PROJ`, which claims tickets, runs one subagent per ticket in parallel, records results, adjusts downstream specs and keeps going until nothing is ready. When more tickets become ready later, it starts another. |
| **DQ**: daemon queue | `daemon` | Queue · DQ | The daemon starts one worker per ready ticket. No coordinating session. |

Worker harness is a project setting (`claude`, `codex`, or `pi`) with an optional ticket `meta.harness` override. The model follows the same precedence; Pi requires a `provider/model` identifier. Built-in workers use argument arrays, while an explicitly configured `worker_cmd` still runs as a shell command. Auto projects run Claude orchestrator sessions when their ready tickets use Claude; otherwise the daemon starts `bl run` as a coordinator, which claims tickets in DAG order and launches workers using their effective harness/model. Below `orchestrate_min_ready`, Auto runs a queue worker. Human briefing sessions remain Claude sessions.

The goal: once a project is executing, it moves as far as it can without you. You add tasks and step in only for human touchpoints: tickets assigned to `human` (answers, decisions, deploys), PRs in review (`review=pr|ask`), failed tickets, and milestone showcases to view and accept.

### Usage limits
When a worker or orchestrator exits on a usage or rate limit (detected in its log: "usage limit reached|<epoch>", "resets 3pm", 429, …):
- its tickets go back to `todo` **without** using an attempt;
- `quota_until` is set on the affected project to the reset time, or `quota_backoff_minutes` (30) when no reset time is given; an explicit global pause still affects all projects;
- claims for the affected project wait until then while other projects remain eligible;
- `bl status`, `bl daemon status` and the board show the pause;
- once the time passes, the daemon resumes **by itself**. For an explicit global pause, it starts one probe worker first, then returns to full capacity once that worker has run for 90 seconds or reported back. A project-scoped pause resumes that project directly while other projects continue running.

A lapsed lease (a session that closed, slept, or died on a limit) puts the ticket back without using an attempt. Attempts are used up only when a worker process exits without reporting, or when it reports `bl fail`.

`bl quota` shows the pause, `bl quota clear` (or **Retry now** on the board) retries immediately, and `bl quota set MIN` pauses by hand.

## 5b. Executors (details)
| | Daemon | Session |
|---|---|---|
| Fits | Queues of independent tickets; evergreen projects anyone adds to | DAGs that need judgment between steps |
| Started by | Nobody: `bl daemon` is always on (launchd) | `/backlog-run`: inline, subagents, or `bl run` |
| Claims | `executing` projects with executor `daemon` (plus tickets whose own executor is `daemon`, plus orphans if adopted) | `executing` session projects |
| Workers | `claude -p "$(bl prompt KEY)"` per ticket, in a git worktree (or `~/.backlog/work/<KEY>` when there's no repo) | Same `worker_cmd` (orchestrator), or the session itself or its subagents |

**Daemon loop** (`bl daemon run`, single instance through `flock`), every `poll_seconds`:
1. Reap leases and finalize projects that are finished.
2. Collect finished or timed-out workers. One that exited without reporting gets its ticket retried or failed.
3. Fill free slots round-robin across projects: the project with the fewest of the daemon's workers goes first, so one queue can't starve another.
4. Renew leases and heartbeat.

Switches: `bl daemon pause|resume` (or the button in chito), `bl daemon status`, `bl daemon install|uninstall`.

**Worker model**: `opus` by default; a ticket sets `model` (for example `sonnet` for simple, mechanical work).

**Worker prompt** (`bl prompt KEY`): the spec, the design docs to read, each upstream ticket's `result`, recent comments, the review policy, the size hint, and the worker protocol.

**Pause stops now** (2026-11-16): `bl project pause` (also `plan` and `archive`) kills the project's orchestrator sessions, its workers and whatever they started (found by the prompt's first line and by `BL_ORCH_PROJECT` / `BL_TICKET` in a process's environment), then releases their tickets to todo without using an attempt. Tickets held by an interactive session are left to it. `--soft` keeps the old behavior (running work finishes). Switching a project to Simple (`executor=daemon`) stops only its orchestrators and releases their tickets, which the daemon then runs as plain workers.

**Daemon self-reload**: the daemon notices when `bl` changes on disk (a merge into the chito checkout) and re-executes itself in place (same pid, same launchd job) as soon as no orchestrator, briefing or TL;DR job of its own is running; it keeps starting workers meanwhile. At start it **adopts** live workers: its own (after the exec) and those of a daemon that died (`kill -9`), polling them by pid. So a reload or a crash never stops or drains workers. A plain `launchctl kickstart -k` (SIGTERM) still terminates its children and releases their tickets.

**Resume, don't restart**: when the daemon re-claims a ticket whose previous attempt was interrupted (paused, lease lapsed, daemon stopped, worker killed or exited without reporting), it runs `claude --resume <that session> -p "<resume prompt>"` in the same worktree when the transcript still exists, so the worker keeps everything it knew; the resume prompt tells it to check git status, new notes, the project area and main health first. Otherwise it starts a fresh session with the full prompt. The spawn event records `resumed`.

**Speculation (stacked branches)**, opt-in per project (`bl config project:P speculate true`): when a worker's code is written, pushed and its PR is open, it runs `bl stage KEY --branch B --pr URL` before its final tests. A ticket whose unfinished blockers are all staged then counts as ready; its worktree starts from `origin/B` and its prompt says so. It may not merge (the PreToolUse hook and `bl done` refuse) until every blocker is done; then it rebases onto main, re-runs its scoped tests and merges. Re-staging tells running followers to rebase; a staged ticket that goes back to todo or fails is unstaged and its followers are warned. This overlaps each ticket's test-and-merge tail with the next ticket's work on serial chains. Showcase tickets, tickets titled "Deploy…", and tickets with `meta.speculate=false` (`bl set KEY meta.speculate=false`) never start speculatively.

**Parking (a merge queue)**, for self-merge: a worker whose PR is ready but may not merge yet (blockers unfinished, or main red) runs `bl park KEY --pr URL`. The ticket goes back to todo without using an attempt (a staged branch stays staged), its slot frees, and `ready()` skips it until what it waits for has happened (`meta.parked.until`: blockers, main or both); speculation doesn't wake it. The daemon then resumes the same session with a prompt to rebase onto main, re-test and merge. Claiming clears the flag.

All the mechanisms on one page: [mechanisms.md](mechanisms.md).

**Main health** (`bl main`): a job outside bl tests the repo's main and records `bl main red --sha … --green-sha … --suites … --ticket FIX` or `bl main green --sha …` (settings `repo:<path>` / `main_health`). While main is red, every worker prompt in that repo opens with a "MAIN IS RED" banner (work on the last green commit, don't chase others' failures, `bl main wait`, release a ready PR), and the PreToolUse hook (`bl hook pre-tool`) denies `gh pr merge` and rebases or pulls onto main for every ticket but the fix ticket. `bl main` exits 1 when red.

## 5b2. Human tickets get a briefing session
A ticket assigned to `human` (a review, a test, a go/no-go, an answer) never runs by itself. Once it's unblocked, the daemon starts a **briefing session**: a `claude -p` that gathers the context (the spec, what each upstream ticket delivered and its PR, the design doc), works out how you can see the work (it starts a local preview when the spec asks for one and that's safe), and writes a short briefing that ends with 1 to 3 questions. The board links that session as the place to answer.

The briefing must record a **handoff packet** (`bl handoff KEY --packet -`). Every field is required, otherwise the command refuses it: a summary, how to see it (the preview URL and the command), links, **everything done and new** (each item with its PR), **what to test** (each step with what good and bad look like), known gaps, and 1 to 3 questions ending with the decision. Recording it moves the handoff through its phases:
- **preparing**: AI-owned, while the packet is compiled;
- **awaiting**: you're notified (a macOS notification, or `notify_human_cmd`, plus `notify_cmd`);
- **discussing**: once you reply;
- **done**: on `bl resolve`.

chito shows the packet at the top of the ticket's panel: a preview button, the done list, a checklist of tests, gaps, the questions, and a reply box that sends your feedback into the handoff session.

You can also resume the session (**Answer in terminal** on the board, or `o` in chito) and reply there. The session interviews you if your answer is unclear. It turns problems you report into new tickets (`--blocks` the decision, so it comes back to you once they land), records your words with `bl comment`, and closes the ticket with `bl resolve KEY -m "<decision>"`. No briefing yet? The board falls back to the worker or orchestrator session. Turn this off with `bl config global brief_humans false`.

## 5c. Milestones and showcases
A project's roadmap is an ordered list of milestones (`bl milestone add PROJ "Title" [--trigger all|deploy|manual] [--gate KEY] [--showcase screenshot|demo|localhost|link|none] [--due DATE]`). Tickets join one with `--milestone PROJ-M1`.
- **Triggers:**
  - `all`: the milestone is reached when its tickets are final;
  - `deploy`: it's reached when the gate ticket (the deploy) is done;
  - `manual`: you reach it with `bl milestone reach`.
- **Showcase:** each milestone gets a showcase ticket that waits on the milestone's work, or on the deploy gate. Its worker produces the portfolio piece (screenshots, a demo, a localhost URL, a link) and records it with `bl milestone showcase M --file|--url|--note`. Files are copied to `~/.backlog/showcase/<M>/`.
- **Status:** planned → active → reached → showcased → **accepted**. You view the showcase and run `bl milestone accept M`, or `bl milestone reopen M --note "..."`. A showcased milestone counts as waiting on you.

## 5c2. Wrap-up report (when a project finishes)
A project counts as **finished** when it is `done`, or when it is executing/paused, not evergreen, has a done ticket and nothing runnable left (every ticket final, or only parked `backlog` tickets and human `todo` tickets remain). Each finish has a signature (ticket count + the last time a ticket went final), so adding tickets and finishing again counts as a new finish.
- **Trigger:** the daemon (`wrapup_reports`, once per loop) starts ONE detached `bl project report KEY --generate` for a finished project whose current finish has no report, at most one at a time, only for finishes in the last `wrapup_window_days` (7). A failed attempt is retried once per finish; `wrapup_reports=false` turns it off.
- **Inputs** (collected by bl, bounded to ~24k chars, each result clipped): name, design doc, standing instructions, project memory, milestones and showcases, every ticket with state, result and PRs (title and merge state from `gh`, at most 40), canceled/failed reasons, parked tickets and what they wait on, arti links, and deploy state (the earliest `prod/*` tag containing the last merge, if the repo has such tags). `bl project report KEY --prompt` prints it all.
- **Session:** `claude -p --model $wrapup_model` (sonnet) writes a one-screen Markdown report: TL;DR, Before → After, What shipped, Key artifacts, Decisions and dropped work, Left over, Live?.
- **Storage:** `projects.meta.report = {md, tldr, at, by, model, sig, finished_at}`; `projects.meta.wrapup` tracks a running or failed attempt (`pid`, `tries`, `error`) or a `requested` regeneration.
- **CLI:** `bl project report KEY` shows it; `--generate` runs it now (blocking); `--request` asks the daemon (chito's Regenerate); `--set FILE|-` stores a hand-written one; `--hide` / `--unhide` (chito's × and Show wrap-up report) set `meta.wrapup.hidden`, which storing a new report drops, so a new report shows again; `--json`.
- **chito:** the report heads the project page (`/projects/KEY#report`); Overview and the Projects tab show a **Recently finished** group for 7 days (TL;DR, Open report, Regenerate); a finished project's roadmap ends with a **Finished** card (the report) unless its last milestone has an accepted showcase.

## 5c2b. Goal checker (after a ticket or milestone finishes)
`goalcheck.py` (CHITO-18). When a worker itself says a ticket is done (`in_progress → done`, not a human approve), and when a milestone is reached, ONE small Sonnet pass compares the goal and its Done-when with what the worker reported and did. If the goal looks unfinished, the daemon resumes the worker's own session once with a short push naming the unmet items.
- **Inputs:** the spec, the result and TL;DR, the last 12 progress notes, PRs named (state, title, +/- lines from `gh`), and the end of the worker's log (its final message). A milestone: its body and every ticket's result. The reply is JSON: `p_unfinished`, up to 4 `unmet` items, one-line `reason`.
- **Modes** (`goal_check`, per project or global): `off`, `shadow` (check and comment, never nudge), `on`. Every live check leaves a `comment` on the ticket (milestones: a project `milestone` event, plus a comment on its last ticket when flagged) with the verdict, p, threshold, items and the action.
- **Nudge rules:** p ≥ threshold (`goal_nudge_threshold` 0.6, adaptive); at most `goal_nudge_max` (1, capped at 2) per ticket, so it never loops; evergreen, schedule and ops tickets only when p ≥ 0.95; a **budget** across all projects: nudges in the last `goal_nudge_window_hours` (48) ≤ `goal_nudge_rate` (0.2) × tickets finished in that window, first come first served. Over budget the comment says `skipped: budget`. `bl goal status` and the chito Overview show `Goal nudges (48h): n / allowed (rate per ticket, N finished)`.
- **The nudge:** the ticket goes `done → in_progress` claimed by a daemon agent, and `claude --resume <the session that ran bl done> -p <push>` runs in its worktree (a daemon child like any worker). The push asks it to recheck only those items and end with `bl done -m "RECHECK: fixed: …"` or `"RECHECK: nothing missing: …"` (or `bl fail`). If it ends without either (or is stopped), `release_ticket` puts the ticket back to done with its old finish time (`goalcheck.restore`). No session transcript or worktree → `skipped: no session`.
- **Prior and threshold:** the re-finish is checked again; that check records the previous nudge's outcome (`right` / `wrong` / `unclear` / `no answer`). Per (project, kind), precision = (right + prior right) / (all + prior), prior `goal_prior` [2, 2]: below 0.4 raises the threshold by 0.1, above 0.75 lowers it by 0.05, kept in 0.55–0.95.
- **Baseline** (`bl goal baseline -n N`, shadow, no comments): 2026-12-06 over 60 recent worker-finished tickets in 10 projects: 0 flagged at 0.75 (0%), 1 with p ≥ 0.5 (1.7%), mean p 0.10; 4 of 60 later had a follow-up ticket naming them, one of which (MC-PRODUCT-19, p 0.35) matched the checker's own doubt (missing screenshots). So the base threshold went to 0.6; the budget does not bind at this rate.
- **Daemon:** one detached `bl goal check KEY` (or `goal milestone MKEY`) at a time for finishes since `goal_check_since` (set on its first pass) within `goal_check_window_hours` (24); pending nudges start when a worker slot is free. Storage: table `goal_checks`. CLI: `bl goal status|check KEY|milestone MKEY|baseline|ls [KEY]`.

## 5c3. Schedules (recurring jobs)
A **schedule** (`bl schedule add KEY "Name" --cron "0 8,20 * * *" --tz America/Los_Angeles -f spec.md`) is a cron line plus a spec (the body every run gets). It reuses the queue machinery instead of adding a new executor:
- **Storage:** table `schedules` (key, name, cron, tz, body, enabled, overlap, next_at, last_at, last_ticket, meta). The schedule owns a project with the same key: evergreen, executor `daemon` (DQ), review `self`, `meta.schedule = true`. chito hides these projects from the Projects lanes.
- **Firing:** each daemon loop calls `schedule_tick`: every enabled schedule whose `next_at` has passed adds one **run ticket** (`KEY-n`, label `schedule`, `meta.schedule/run_at/trigger`), then `next_at` moves to the next cron time after now. Missed slots (laptop asleep, daemon off) collapse into one late run, or are skipped if older than `schedule_catchup_hours` (6). With `overlap skip` (the default) a firing is skipped while the previous run is still open; `queue` adds it anyway. A schedule that throws (a bad cron or time zone) is switched off with `meta.error`. Nothing fires while the daemon is paused or the run project isn't executing (a skip event says why); a firing never changes the project's status. Missed slots: the newest passed slot is the one that runs (`schedule_catchup_hours` 0 = never skip). DST: a clock time the spring change skips runs at the end of the gap; in the repeated autumn hour it runs once. Only tickets with `meta.schedule` count as runs; tickets a run files into the project don't block or show as runs. `bl schedule run KEY` fires one by hand; `bl schedule tick` fires what's due without the daemon.
- **Running:** the run ticket is an ordinary daemon ticket: claims, caps, leases, retries, usage limits, resume and cost all apply. Without a repo it runs in `~/.backlog/work/<KEY-n>`; with one, in a fresh worktree.
- **Prompt:** a *Scheduled run* section says which run this is, gives the previous run's result, link and report (to compare with), and asks for output.
- **Output:** `bl output RUN --md report.md [--url URL] [--file PATH --caption "…"]` stores `tickets.meta.output = {md, url, files, note, at, by}`; files are copied under `~/.backlog/showcase/output/<RUN>/` and served like showcases. `/api/backlog` carries only the first 600 characters of the report; the full text comes with `/api/backlog/ticket/KEY`.
- **chito:** the **Schedules** tab (`/schedules/KEY`, `?run=RUN`, `g s`): the schedules with their cron in words, next run and last state; the chosen schedule's Run now / Pause / Edit, a strip of its last 40 runs, the chosen run's output (report, link, pictures) and a runs table. A run's ticket panel opens over the page. Create and edit go through `/api/schedules/save` (`bl schedule add|set`).

## 5c4. Teams (the level above projects)
A **team** (`bl team add GROWTH "Growth" --desk MC-GROWTH [--repo R] [--charter -] [--numbers "sign-ups per week"]`) owns projects; design doc `chito-teams-and-bots-design` §1, §2, §8. Code: `bin/teams.py`, imported by `bl` (which calls `teams.bind(globals())`).
- **Ownership:** `projects.team` (`bl project add P --team KEY`, `bl project set P team=KEY`, `team=` clears; unknown keys are refused). `bl team ls` lists teams and the unowned projects.
- **Desk:** every team has one: its evergreen home project for loose tickets (`projects.desk=1`, `evergreen=1`). `--desk PROJ` creates it (executing, executor daemon) or adopts an existing project. A desk can't be marked done or archived, made non-evergreen, or moved out of its team (`bl project done|archive`, `set status=`, `set evergreen=0`, `set team=` are refused). `bl team set KEY desk=OTHER` moves the desk; the old one stays in the team and evergreen, and can then be archived.
- **Team memo** = the `bl memo` notes on the desk. `bl prompt` of every project in the team adds a `## Team KEY` block (charter + memo) right after the project area; the desk's own prompt shows the charter only, since its memo is already its project area.
- **`bl team status KEY [--json]`:** the live snapshot bots and people read: numbers, every project with status and ticket counts (desk first), open milestones, in-flight (in_progress/in_review) and failed tickets, unblocked human tickets, and tickets done in the last 24 h. Live state is always queried, never stored.
- **`bl team show|set`:** charter, numbers, projects and memo; `set` takes name, charter (`-` = stdin), numbers, repo, desk.
- **`bl status`** groups projects by team (`== Team KEY: Name ==`, desk first; unowned last under `== No team ==`); with no teams it prints as before. `--json` adds `teams` and each project's `team`/`desk`.

## 5c5. Moving a ticket to another project
`bl move-project KEY PROJ [--milestone M]` (code: `bin/moves.py`, CHITO-BOTS-6) moves a ticket without re-filing it. It gets the target's next key and keeps its id, body, state, attempts, result, events and comments; every row naming the old key is rewritten (deps both ways, `parent`, `events` (moved to the new project too), notes, messages, milestone gate, `schedules.last_ticket`, the red-main fix ticket in `main_health`). It leaves its old milestone (the old showcase stops waiting on it); `--milestone` puts it in one of the target's.
- **The old key keeps working:** `ticket_aliases(old_key, new_key)`. bl resolves aliases in every argument that names a ticket (`show`, `set`, `comment`, `done`, `dep`, `--after`, …, and `BL_TICKET`), printing `bl: OLD moved to NEW` on stderr. chito answers `/api/backlog/ticket/OLD` with the moved ticket, redirects `/projects/P/OLD` and `?ticket=OLD` to the new key, and links worker sessions whose prompt names the old key to the new one. Moving again repoints older aliases, so a lookup is one hop; a key is never reused, since each project's sequence only grows.
- **Refused** while the ticket is in progress or claimed (`bl release` it first), parked or staged (its worktree, `bl/<key>` branch and resumed session are named by the key), or being briefed, into an archived project, into its own project, and for a milestone's showcase ticket. A ticket moved into a done project reopens it, as `bl add` does. The old project's log gets an `OLD moved to NEW` event.
- To move a whole project to another team, use `bl project set P team=KEY` (§5c4).

## 5c6. Bots (the CoS and team heads)
A **bot** is an identity with a current session, not a process (design doc `chito-teams-and-bots-design` §3, §8, §11; code `bin/bots.py`, CHITO-BOTS-9). `bot X …` (`bin/bot`, installed in `~/.local/bin`) is `bl bot X …`.
- **`bot add NAME --role cos|head [--team KEY]`:** one CoS; a head needs a team, one head per team. Model `sonnet` (`--model`). Home `~/.backlog/bots/NAME/` (`$BL_HOME/bots`), whose `CLAUDE.md` holds the standing rules (role and duties; plan and file tickets, never build; never deploy, spend or post outside chito and the asked-in Slack thread; answer briefly; read `bl team status` before asking; memo on the desk; `bot handoff`). It is rewritten on add, set, start and open. `bot ls`, `bot show NAME` (session chain with handoffs), `bot set NAME team=|model=|roll_tokens=|roll_days=` (one head per team; model not empty).
- **`bot seed NAME`:** the first prompt of a fresh session: the rules, then the team block (charter, numbers, team memo, live `bl team status`; the CoS gets a shorter block for every team and the list of heads), the last 2 handoff notes (newest first), and "reply in at most 5 lines, then wait".
- **`bot start NAME`:** `claude --session-id <new uuid> --model M --allowedTools <listed bl read/file subcommands, bot handoff/ls/show/seed, git status, read-only gh> --disallowedTools Write,Edit,NotebookEdit,<bl run|daemon, bot start|open|roll|set, git push|fetch|commit|branch, gh pr create|merge, gh api|workflow> --output-format json -p <seed>` in the home dir with `BL_BOT=NAME`, `BL_AGENT=bot:NAME` (BL_TICKET dropped). Not allowed: `bl run`/daemon (paid workers), `bot start|open|roll|set`, any other git (`--output` writes files, `fetch --upload-pack` runs commands). The start claims the bot atomically (`status='thinking'`; one headless run per bot, a claim older than the timeout expires). On success every open session row gets `ended` and a new `bot_sessions` row becomes `current_session` (`tokens` is left for rolling to fill from the transcript); a failed, interrupted or killed run leaves the bot as it was. `BL_CLAUDE_BIN` overrides the binary (tests).
- **`bot open NAME`:** exec `claude --resume <current> --model M <same tool flags>` in the home dir (starts one headless first if there is none). `--dry-run` prints the command.
- **`bot handoff [NAME] -m TEXT | - (stdin)`:** stores the note on the asking session's row (from `CLAUDE_CODE_SESSION_ID`, so an older session still open hands off its own), else the current one; it overwrites. Without NAME the bot is found from `BL_BOT`, then `CLAUDE_CODE_SESSION_ID` (a chito background resume), then the cwd under `bots/`.
- **Rolling (CHITO-BOTS-10):** a session never grows without bound. `bot roll --check [--json]` shows each bot's current transcript size, age and whether it is due. Size = the last assistant turn's usage in `~/.claude/projects/*/<sid>.jsonl` (input + cache read + cache creation + output tokens: the context the next turn carries, so it drops after an auto-compaction), else bytes/4; `BL_CLAUDE_PROJECTS` overrides the dir (tests). **Due** = over `roll_tokens` (default 120000) or `roll_days` (default 7, from the session row's `started`) **and idle**: status not `thinking`/`terminal`, no process whose command line holds the session id (`ps`: a terminal `claude --resume`, a chito background send, `bot open`), transcript not written in the last 15 min, and no failed roll in the last 60 min (`meta.roll_failed`). **Roll** = claim the bot (`thinking`), headless `claude --resume <sid> <bot tool flags> --output-format json -p <ask for bot handoff>` in the home dir; if the bot wrote no note, its reply is stored as the handoff ("(from the handoff turn's reply) …"); the old row gets `tokens`; then `start()` (same claim) seeds a fresh session, whose seed carries the note; the old session stays in the chain, ended. A failure leaves the bot as it was (asleep, same session) with `meta.roll_failed`. `bot roll NAME` forces it (no threshold, ignores the back-off; `--force` also ignores a recently written transcript, never a live process or a run in flight). A `thinking` claim older than the run timeout (a killed roll) no longer counts as busy; the roll refreshes its claim before the fresh start and gives up (session stays current) if a process opened the session during the handoff turn; `bot open` refuses while a live claim is held. `bot roll --due` rolls every due bot, one by one. **Daemon:** every `bot_roll_check_minutes` (5) while `bot_rolls` (true), enabled, not reloading and not quota-paused, it starts one detached `bl bot roll --due` (log `~/.backlog/logs/bot-roll.log`) when any bot has a session; the bot claim keeps two rolls (or a roll and a chat) apart.
- **`bot chat NAME -m TEXT | -`** (CHITO-BOTS-11; chito's chat pane runs it as its background send): one headless turn in the current session. Refused while a live `thinking` claim holds the bot or a process holds the session (`ps`); otherwise it claims the bot, starts a seeded session first when there is none (the claim carries over: `start(..., keep=True)` leaves it thinking), runs `claude --resume <sid> <bot flags> --output-format json -p TEXT` in the home dir with the bot env, prints the reply and unclaims. Bots may not run it themselves (`Bash(bot chat:*)` is disallowed; bot-to-bot is `bot ask`, M3).
- **Inbox (CHITO-BOTS-12, `bin/inbox.py`):** table `inbox` (design §11 columns, plus `reply_to`, `reply`, `answered_at`, `via` resume|terminal, `msg`). `bot ask NAME "…" [--from human|bot:<n>|channel:<id>|worker:<KEY>|event] [--thread ID] [--ticket KEY] [--wait S] [--no-wake]` inserts a row (`thread` = its own id, or ID's thread) and wakes NAME; inside a bot session (`BL_BOT`, or a `CLAUDE_CODE_SESSION_ID` in `bot_sessions`) the sender is always that bot (`--from` other than itself, `--wait`, and asking itself are refused). `--wait` polls until the row is answered and prints the reply (exit 2 on timeout): for channels. `bot reply ID "…"` stores the answer on the row (`reply`, `answered_at`); for a `bot:` sender it also inserts a row in the sender's inbox (`hops+1`, `reply_to=ID`, `answered_by` = that row) and wakes it; a second reply to an owner/channel row appends (a bot that asked another bot answers later); only the addressed bot may reply from a bot session. `bot inbox [NAME] [--unread] [--json]` lists rows (no NAME: yours in a bot session, else all).
  - **Wake** (`bot wake NAME`, detached from ask/reply, log `logs/bot-wake.log`): if a process holds the current session (`live_pids`) and no claim is live, every unread row becomes a `messages` row (actor `inbox:ID`, body already framed `[bot inbox #ID from …, thread T, hop H]` + "answer with bot reply ID"); bl's hook delivers it as is (`msg_frame` passes `inbox:` rows through, never with the owner's key) and `deliver_msgs` marks the inbox row read. Otherwise it takes the bot's claim (one headless run per bot; if taken the rows wait), starts a seeded session if there is none, and runs `claude --resume <sid> <bot flags> -p <all unread rows>` with `BL_INBOX=<ids>`; it loops until no row is pending and re-checks after releasing the claim (an ask that came in meanwhile). If the turn answered exactly one question only in words and asked no bot, its text becomes the reply. `bot chat` kicks a wake when rows came in during its turn; the daemon (same gate as rolls: `bot_rolls`) starts a detached `bot wake --due` at most every minute when unread rows exist; `--due` also re-queues terminal deliveries a closed terminal never took (10 min).
  - **Loop guard:** `hops` counts bot-to-bot messages in a thread; at most 2, and an ask must leave room for its answer. Owner/channel rows: 0. A bot's ask goes at 1 + the highest of: the rows its run was woken for (`BL_INBOX`, each at its own hops, so one owner question can fan out to several bots), the rows a hook-fed session (terminal or chito run, no `BL_INBOX`) was handed in the last 15 min, and `--thread`'s newest row (can't lower it); over 1 is refused. A reply to a bot is the row's hops + 1. So: A asks B (1), B answers (2); B can't ask C on A's behalf, and A can't ask again in that thread until the owner writes in it (resets to 0). Bots may run `bot ask|reply|inbox`, not `bot wake`. Bodies are quoted (`> `) in frames so they can't pose as a header. A failed inbox turn puts its rows back to unread and sets `meta.inbox_failed` (the daemon's `--due` waits 10 min; an explicit wake or a new ask retries now). `inbox.ticket` is in `moves.move()`'s rewrite list.
  - **Wrap-ups to the owning head (CHITO-BOTS-13):** when a ticket reaches `done` (`bl done`, `bl resolve`, `bl move`) or `failed` for good (`release_ticket` past max attempts: `bl fail`, the daemon), or a project's wrap-up report is stored (`store_report`), `inbox.ticket_finished` / `inbox.report_stored` insert, in the same transaction, a row in the inbox of the head of the team that owns the project (`bots.role='head' AND team=projects.team`; unowned projects and headless teams get none): `from_actor` `worker:<KEY>` (`worker:<PROJ>` for a report), `ticket`, body = state, title, clipped result or report TL;DR, and **`quiet=1`**. A quiet row never wakes the bot (`bot wake --due` and the daemon's check skip bots whose unread rows are all quiet); it rides along with the bot's next wake (framed `[bot inbox #N from worker:KEY, ticket KEY, FYI]`, no reply expected) and never counts as the turn's one question for the auto-reply. Batched event wakes are M4. A failure in the hook is printed and skipped, never failing the transition. Heads' CLAUDE.md gains the wrap-up triage rule and "prepare human tickets" (`--assignee human`, what to do first, ≤3 sentences).

## 5d. Cost and usage
chito computes per-ticket turns, tokens and nominal cost from the worker transcripts, including subagent transcripts. Only sessions dedicated to one ticket count toward that ticket. Shared sessions (planners, DSO orchestrators) count toward the project's "orchestration and shared" total. Prices are list prices per model (`lib/pricing.js`, which `prices` in `~/.config/chito/config.json` can override); on a subscription nothing is billed per token.

## 6. Review policy
Each ticket is roughly one PR. `review` is set per repo or project, and a ticket can override it:
- `self`: the worker tests its own change and merges it, then the ticket goes to done.
- `pr`: the ticket stops at `in_review` until `bl approve`.
- `ask` (the default): like `pr`, flagged as needing the user.

## 7. chito board
- `/backlog`:
  - an auto-refresh setting (off, or 1m to 1h) and Refresh;
  - a daemon bar (status, workers, runs today, in flight against the cap, pause and resume, plus a usage-limit banner with Retry now);
  - **In flight**: every running ticket with its executor (daemon, orchestrator or session), model, elapsed time, and a link to the worker's session;
  - swim lanes per project, with lifecycle and mode badges, who is executing (orchestrator pid and session, DSO session, or queue), the next milestone, progress, and Start / Pause / Resume. Lanes collapse to a compact row (counts and up to 3 running tickets); Collapse all / Expand all.
- `/backlog/<PROJ>`: project controls (lifecycle, mode SO / DSO / DQ, evergreen, archive), total nominal cost, the roadmap (milestone cards with showcases; clicking one filters the table), the dependency graph (columns ordered to reduce crossings), and a sortable ticket table. In dependency order it's a tree: each ticket hangs under its deepest blocker, with connector lines, and the other blockers show as chips. Columns: state, waits on / blocks, priority, tries, who ran it, milestone, PRs (live state), turns, tokens, cost, session.
- **Teams** (`lib/teams.js`, `public/teams.js`, CHITO-BOTS-7; data from `bl team ls|status|show --json` and `bl project ls --json`, behind `/api/teams` and `/api/teams/<KEY>`):
  - With teams, the Overview's open projects and the Projects lanes are grouped by team: a header per team (name, small number tiles, how many unblocked human tickets wait on you, a link to the team page), its desk first, then its projects; projects in no team follow under **No team**, and **Unowned** comes last. A project is unowned only if it has no team but its repo is some team's repo, so projects in repos no team claims (chito) don't warn. With no teams the board is unchanged.
  - `/teams` (nav **Teams**): a card per team with its tiles, waiting count, project count and desk, and a link to the Org page.
  - `/teams/<KEY>`: header (name, charter folded to its first line, desk link, `Head: NAME` linking to `/org/NAME`), number tiles, Waiting on you (every unblocked human ticket in the team's projects with its TL;DR and the board's Open handoff / session buttons), Projects (desk first; progress, running, failed, next milestone; finished and archived under Show finished), Roadmap (every team project's milestones in order; a showcased one has Accept / Reopen), This week (tickets shipped with their PR or arti link, and failures, in the last 7 days) and Team memo (the desk's `bl memo` notes, with Forget and an add box), then **Head**: the head bot's chat pane and session chain (below), or how to add one.
- **Org** (`/org`, nav **Org**, key `g o`; `lib/bots.js`, `public/org.js` + `org.css`, CHITO-BOTS-11; data from `bl bot ls|show --json` behind `/api/bots` and `/api/bots/<NAME>`):
  - Cards, top down: **You** (unblocked human tickets across the teams, to Projects), the **Chief of Staff**, then a head per team (a dashed card for a team with no head, with the `bot add` line). Each bot card: role and team, status (**asleep**; **thinking** = a fresh `thinking` claim, chito's own run, or a live process with no terminal; **in a terminal** = a live Claude process on its current session that has a tty), the team's numbers (pulse tiles when they have values, else the numbers in words), waiting on you (the CoS: every team's), unread inbox (once the `inbox` table exists), spend today (assistant usage since local midnight in every session of its chain, priced like Stats), **Chat** and **Open in terminal**. The cards redraw in place every 10 s and after a send.
  - **Chat pane** (`/org/NAME`; the same pane on the team page): the current session's last 200 transcript items rendered by the session viewer's `renderItem` (tool counts, work folded), messages queued to a terminal with their `bl msg reply` answers, the last background error, a send box (Enter sends) and the session chain with each session's dates, size and handoff note. It polls `/api/bots/NAME` every 3 s while the bot is thinking or in a terminal (or for 15 min after a send), else every 10 s; its draft and scroll survive board re-renders.
  - **Send** (`POST /api/bots/NAME/send {text}`): a live terminal that is idle gets the text typed in (iTerm, like the session viewer); a live terminal mid-turn gets it queued with `bl msg send` (the hook delivers it on the next tool call or at Stop; the bot answers with `bl msg reply`); thinking = 409; otherwise chito's background send runs `bl bot chat NAME -m -` with the text on stdin (cwd the bot home; one run slot per bot, taken before the first await so two quick sends can't both start; `BL_HOME`/`BL_DB`/`BL_CLAUDE_BIN` pass through). A message starting with `!` or `/` is never typed into a terminal (Claude Code would run it as a shell or slash command), it is queued. The session viewer's send and Open on a bot's session go the same way (`sendToBot` / `openBot`; an older session of a bot is refused), so a bot session never runs with chito's generic resume flags. A failed run's log tail shows on the card and pane.
  - **Ask from outside** (`POST /api/bots/NAME/ask {text, from, thread}` → `{id, thread, how}`, `GET /api/bots/inbox/ID` → `{answer|null, …}`; CHITO-BOTS-14): `lib/bots.js askBot` runs `bl bot ask NAME - --from FROM [--thread ID] --json` (text on stdin; `from` only `human` or `channel:<id>`, never a bot); the answer is read from the inbox row (`lib/backlog.js inboxAnswer`). Slack work orders use the same calls (below).
  - **Slack → bots** (`lib/work-orders-bots.js`, CHITO-BOTS-14): in the work-orders channel a post or thread reply starting with a bot name or team key (`to growth:`, `growth:`, `@growth`, `cos:`, any case; a team with no head → the CoS) skips the triage and goes to that bot's inbox with `from channel:slack:<order ts>`. Without one, the triage prompt lists the CoS and heads and may answer `"route": {"bot", "why"}` for a question or discussion (an unknown bot → the CoS); the thread gets "A question, so I asked X: why". The order remembers `bot` and `inbox` (the first inbox id); later replies go to the same bot with `--thread`, a reply naming another bot switches. Each tick polls `state.botAsks` and posts new answer text (`*growth:*`, then `*growth (more):*` for an appended second answer, watched for 30 min), ✅ on the message; no answer in 24 h → a give-up line. Unanswered asks keep the warm check at ≤ 2 min.
  - **Open in terminal** (`POST /api/bots/NAME/open`): focuses the iTerm pane already holding the session, else opens `cd <home> && bl bot open NAME` in a new window (its flags and env; it starts a session when there is none); thinking = 409.
  - **Number tiles** are read live from `~/.backlog/scheduled/mapcouch-pulse/latest-teams.json` (`CHITO_PULSE_TEAMS` overrides), which the pulse writes: `{"at", "pulse_url", "teams": {"GROWTH": [{"name", "value", "delta", "good": "up"|"down"}]}}`. A tile shows the last value and the change vs 7 days ago, green when it moved the `good` way. A number the team names (`bl team set KEY numbers="A; B"`) that the pulse lacks, or every number when the file is missing, shows `n/a`. The page links `from pulse <time> ↗`.
- **Ticket drawer**: spec, result, metadata, usage, PRs, sessions and activity, plus Reopen / Approve / Cancel, priority, model, assignee and milestone. Clicking outside it closes it.

Every control posts to `/api/backlog/action`, which maps a fixed allowlist of actions to `bl` commands.

## 8. Safety
- Workers never deploy, spend money or push to main unless the ticket says so and isn't assigned to `human`.
- The daemon only touches `executing` daemon projects, respects the caps and the daily limit, and can be paused globally.
- Projects start in `planning`.
- chito binds to localhost, refuses non-local Host headers, and requires a custom header on POSTs.
