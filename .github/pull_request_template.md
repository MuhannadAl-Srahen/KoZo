## Problem
<!-- What went wrong, or what was missing. A screenshot or the log line helps. -->

## Cause
<!-- Why it happened, if you found out. -->

## Fix
<!-- What you changed, and anything a reviewer should look at closely. -->

## Tested
<!-- Which tests you ran (see CONTRIBUTING.md), and what you tried by hand. -->
- [ ] `node scripts/test-parsers.js`
- [ ] `node scripts/test-backup-copy.js` (backups and restore points)
- [ ] `bunx vite build`, then `SMOKE_ONLY=<parts> bunx electron scripts/smoke-test.js` for the parts I touched
- [ ] A screenshot or clip, for anything you can see

## Checklist
- [ ] A test covers what I fixed (a new check, or an existing one that now passes)
- [ ] CLAUDE.md says what changed, when behaviour changed
- [ ] Words players see are plain, with no long dashes
- [ ] The version and the release notes are left as they were
