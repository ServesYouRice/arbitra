# arbitra

@AGENTS.md

## Checks before push

- Dependencies and browsers for the full checks are installed by `.claude/hooks/session-start.sh` when a Claude web
  session starts. On your own computer install them once: `pnpm install --frozen-lockfile`, then
  `pnpm --filter @arbitra/web exec playwright install chromium firefox webkit`. The gate and its tests need Python 3.
- Run `.claude/hooks/check.sh` (in the background if slow) before every push and pull request.
- In every Claude session, on the web and on your own computers, `git push`, `gh pr create` and the GitHub pull-request
  tool are blocked until it has passed on the exact code being pushed. Deleting a branch and changes to documents only
  pass. A push typed in a terminal outside Claude is not checked.
- Never bypass, skip or weaken a check to get past the gate.
- If a check cannot run here, tell the user instead of working around it.
