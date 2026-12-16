# Backlog

A local ticket DAG that Claude Code sessions and background agents share as their source of truth. `bl` is the CLI, orchestrator and daemon; chito's `/projects` page is the board. See [docs/design.md](docs/design.md).

Install everything (chito + backlog) with `scripts/install.sh` at the repo root, or only the backlog with:

```bash
backlog/install.sh            # bl wrapper in ~/.local/bin, skill symlinks, hooks, daemon (macOS launchd); --no-daemon / --no-hooks
bl project add Q "Chores" --executor daemon --evergreen --review self   # modes: session (SO), auto (DSO), daemon (DQ)
bl add Q "Rename the old screenshots" --model sonnet
bl project start Q            # the daemon picks it up
bl status                     # or open http://localhost:8791/projects
bl team add OPS "Ops" --desk Q --numbers "5xx rate"   # teams own projects; Q becomes the evergreen desk
bl project set OTHER team=OPS; bl team status OPS     # live snapshot: projects, milestones, in flight, failed, human, done 24 h
bl move-project Q-7 OTHER     # new key OTHER-n, same history and deps; Q-7 still resolves (refused while claimed)
bot add ops --role head --team OPS; bot seed ops    # a bot: identity + rolling session; home ~/.backlog/bots/ops
bot open ops                  # claude --resume <its current session> in its home (starts one first); bot start = fresh session
bot roll --check              # each bot's session size/age and whether it is due to roll; bot roll ops = hand off + fresh session now
bot ask ops "Is main green?" --wait 300   # inbox row + wake; prints the answer (bot reply ID "…"); bot inbox ops lists them
bot post "Milestone M2 showcased: <link>"   # (inside a bot session) a short update in #mapcouch-teams; ≤4/day, ≤8 lines; replies in its thread reach the bot
bot brief --check                         # when the CoS morning brief is due (after the 8 AM pulse); bot brief show = the latest; --now wakes the CoS for it
```

| Path | What |
|---|---|
| `bin/bl` | CLI, `bl run` orchestrator, `bl daemon` (stdlib Python 3.11+, SQLite 3.35+) |
| `bin/teams.py` | Teams: `bl team …`, project team/desk, team memo in worker prompts |
| `bin/bots.py`, `bin/bot` | Bots: `bot add/ls/show/set/seed/start/open/chat/handoff/roll` (rolling: daemon runs `bot roll --due`) (= `bl bot …`), tables `bots`, `bot_sessions` |
| `bin/inbox.py` | Bot inbox: `bot ask/reply/inbox/wake`, table `inbox`, wake (terminal hook or headless resume, one run per bot), 2-hop loop guard; daemon runs `bot wake --due`; wrap-ups (finished tickets, project reports) and team events (failed twice, human ticket unblocked, milestone showcased) as quiet FYI rows to the owning team's head, delivered as one digest turn at most every `bot_wake_minutes` (`bot_wakes` off switch) |
| `bin/posts.py` | Bot posts: `bot post "…" [--thread TS]` (table `bot_posts`, `bot_posts_per_day` 4, ≤8 lines) queued for chito, which posts them to the teams Slack channel and records the ts (`bot outbox ID --ts`); `bot outbox [NAME] [--pending]` lists them |
| `bin/brief.py` | The CoS morning brief: due after the 8 AM MC-PULSE run (8:30 without one; `brief_*` settings), the daemon puts one request in the CoS's inbox a day; `bot brief -` (CoS only) stores it in `briefs` (one per PT day; chito's Overview and Org page show it) and posts it once to the teams channel |
| `bin/longruns.py` | Runs past `long_run_minutes` (120): one quiet FYI row per run to the owning team's head; the worker is left alone |
| `bin/moves.py` | `bl move-project`: move a ticket to another project; `ticket_aliases` keep old keys working |
| `skills/backlog` | `/backlog`: master triage for anything backlog |
| `skills/backlog-run` | `/backlog-run`: execute a session project (inline, subagents, or orchestrator) |
| `skills/backlog-worker` | The contract for one worker on one ticket |
| `docs/design.md` | Data model, lifecycles, executors, daemon, board |
| `install.sh` | Idempotent installer |

Data lives in `~/.backlog` (`BL_HOME`): `backlog.db`, `logs/`, `work/`. Put machine-specific conventions (where design docs go, per-repo review policy, how to notify) in `~/.backlog/LOCAL.md`; the skills read it first.

Workers default to Claude. In Chito, choose a harness and model together from one dropdown. The CLI accepts both settings in one command, for example `bl config PROJ harness codex model gpt-6.1-sol`. Pi needs a `provider/model` name, such as `together/moonshotai/Kimi-K3.1-Pro`; Codex can use its CLI default with an empty project model. A ticket can override both via `bl set KEY harness=pi model=together/moonshotai/Kimi-K3.1-Pro`. Changes affect new workers. Auto projects using Pi or Codex use a daemon-started `bl run` coordinator; Claude keeps its orchestrator sessions. Saved Pi credentials work for the daemon; environment keys can be stored in `~/.backlog/credentials.env` (`chmod 600`).

Testing: point `BL_HOME` and `BL_DB` at a scratch directory, and set `worker_cmd` to a fake worker script.
