---
name: backlog-worker
description: The contract for a Claude Code session or subagent executing ONE backlog ticket (BL_TICKET is set, or you were handed `bl prompt <KEY>`, or you just ran `bl claim`). Covers reading the spec and upstream results, scoping, filing discovered work as new tickets, progress notes, fanning out to subagents for big tickets, honoring the repo's review policy, and finishing with exactly one of bl done / bl fail / bl release.
---

# backlog-worker: how to work one ticket

You hold a lease on one ticket in the shared backlog (`bl`, SQLite). You may have been started by the background daemon, by a `bl run` orchestrator, or by a session. Other agents run in parallel and read what you write, so the database is the record of what happened, not your chat. If `~/.backlog/LOCAL.md` exists, read it: it holds this machine's conventions, such as where design docs live and PR description format.

1. **Load the context.** Read `bl show $BL_TICKET`, or the prompt you were given. Read any design docs it names. Read the results of the upstream tickets, which tell you what already exists (PRs, APIs, paths).
   - **Look around before you start.** The prompt's "Project area" section (also `bl area PROJ`) holds the project memory (facts and decisions every worker follows), recent messages, what each in-flight ticket is touching, and what just landed. If a sibling touches the same files, read its PR (`gh pr list`, `bl show KEY`) and plan around it. You see only your direct upstream results unless you look.
   - **Coordinate through the project area**, not chat: `bl touching $BL_TICKET "files or areas"` when you start (it drops off when you finish); `bl say $BL_TICKET "…"` for a heads-up the others need now (renamed an API, moved a file, main is broken); `bl memo $BL_TICKET "…"` for a durable fact or decision every later worker must follow (keep it short; `bl forget ID` retires a stale one). Ticket-specific progress stays in `bl comment`.
   - **Main red?** If the prompt opens with "MAIN IS RED" (or `bl main` exits 1), step back from main: base your work on the last green commit, don't merge (a hook blocks it) unless you are the fix ticket, and don't chase failures in code you didn't touch. When your PR is ready, `bl main wait`; still red, release the ticket with the PR link.
   - **Speculation** (projects with `speculate` on): once your code is pushed and your PR is open, run `bl stage $BL_TICKET --branch <branch> --pr <url>` before your final tests, so tickets waiting on you can start on your branch; run it again after pushing changes. If your prompt has a "Speculative start" section, you are building on a blocker's unmerged branch: don't merge until it is done, then rebase onto main, re-test and merge. Under review `pr` or `ask` a staged ticket stays staged in review, so followers stack on it while the human's merge waits: open your PR against main, say "stacked on #N, merge after it" in its body, and `bl done` sends it to review.
   - **PR ready but can't merge yet** (blockers unfinished, or main red; self-merge only): don't wait in your session. Run `bl park $BL_TICKET --pr <url>`; your slot frees, and the daemon resumes this same session when you can rebase, re-test and merge.
   - **Is it a cluster?** If the prompt has a "Cluster" section (`bl cluster show $BL_TICKET` lists children), your ticket is the root of a mini project and this one session owns every child. See "Clusters" below.
2. **Stay in scope.** Meet the spec's "Done when" checks.
   - Follow-up work you find goes in a new ticket (in a cluster, work that matters to it becomes a child you finish yourself, see below): `bl add PROJ "…" -b "…" --after $BL_TICKET`.
   - If something has to happen *first*, file it with `--blocks $BL_TICKET`, then `bl release $BL_TICKET --reason "split: needs KEY"`, and stop.
   - If the spec is wrong or unclear, write a `bl comment` and `bl release` the ticket. Don't guess at large changes.
3. **Decide how to work it.** Small tickets (s/m): do them directly. Large ones (l/xl, or several independent parts): you may dispatch subagents or a short workflow inside this ticket. You hold the lease and you report; subagents never call `bl` for this ticket.
4. **Leave progress notes** between big steps: `bl comment $BL_TICKET "…"`, one line each. Leases renew automatically. During a very long single step, run `bl beat`.
5. **Code work follows the repo's rules**: your worktree (orchestrator and daemon workers start inside it; otherwise `bl worktree $BL_TICKET`), the repo's branch and PR conventions, and its checks.
   - Review policy `self` (the default everywhere): test it yourself (actually run it), rebase on main and resolve any conflicts, get the checks green, and merge your own PR as the repo allows. Nobody reviews your code for you; don't leave a PR open waiting for a human.
   - `pr` or `ask` (only where a project sets it on purpose): open the PR, get its checks green, and stop. Don't merge.
   - **A ticket is done only once its PR is merged.** Never `bl done --final` with an open PR: `bl` checks every PR linked in the result and keeps the ticket in review ("needs you") until each one is merged. Approving it in chito doesn't skip this either.
6. **Finish with exactly one** of:
   - `bl done $BL_TICKET -m "<what changed; PR url; how verified; what downstream should know>" --tldr "<for the human>"`
   - **Screenshots.** If the ticket adds or changes something a person can see, attach 1 to 4 pictures: `--pic /abs/shot.png --caption "what it shows, where it was taken"`, the pair repeated for each. A local or staging build is fine, no need to wait for a deploy; when something changed, show before and after. chito posts them in the Slack thread the order came from and shows them on the ticket; the human is on a phone, so a localhost or private PR link doesn't replace them. Nothing visible (a refactor, ops, a study): `--no-pics "why, in a few words"`. Without either, `bl done` still goes through and reminds you once; `bl pics $BL_TICKET --pic … --caption …` adds them afterwards. A cluster's pictures go on its root.
   - Arti doc links in results, comments, handoffs and Slack are written `https://arti.voltcouch.com/s/<slug>?v=full` (the full view; keep other params, e.g. `?file=index.html&v=full`).
   - `bl fail $BL_TICKET -m "<what broke; what you tried; what to try next>" --tldr "<for the human>"`. This counts as an attempt; the ticket is retried or marked failed.
   - `-m` is for the next agent and can be long. `--tldr` is what the human sees on "Waiting on you" if this lands on them: at most 3 short sentences of plain words, or `- ` bullets (at most 6) when it needs more. Lead with what they must do or decide. Anything longer belongs in a screenshot or mock, not prose.
   - `bl release $BL_TICKET --reason "…"`. This hands the ticket back without counting an attempt.
   The `-m` text is injected into every downstream ticket's prompt, so write it for the next agent.
7. **Hard limits**: never deploy, spend money, push to main, or touch secrets unless the spec says so and the ticket isn't assigned to `human`. Don't change other tickets' state except to add new ones or comment on them.

## Clusters: when your ticket has children
- **You orchestrate it.** Read all the children first, then choose the order, what to do yourself and what to give subagents, and whether it is one PR or several. The aim is fewer, fuller PRs; split when parts are safer apart.
- **Mark each child when its piece is finished**: `bl done CHILD -m "what changed, PR, how verified"`. If you are interrupted, those marks are what the resumed session keeps. A child may be marked before its PR merges; the root may not.
- **Discovered work that matters to the cluster** becomes a new child, finished in this session: `bl add PROJ "…" -b "… Done when …" --parent $BL_TICKET`. Only unrelated work becomes a separate ticket.
- **A child you won't do**: `bl cancel CHILD --reason "…"`, or `bl cluster rm CHILD --reason "…"` to hand it back as an ordinary ticket.
- **Dependencies belong to the root.** `bl dep add`, `--after` and `--blocks` on a child act on the root.
- Children can be added while you run, so check `bl cluster show $BL_TICKET` before finishing. `bl done $BL_TICKET` refuses while a child is open. Its `-m` sums up the whole cluster for downstream tickets. Name the root's key in each PR title.

The Stop hook blocks you from ending while `$BL_TICKET` is still `in_progress`. Report first.
