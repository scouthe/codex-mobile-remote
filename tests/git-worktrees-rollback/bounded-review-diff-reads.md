### Bounded Git review reads

#### Prerequisites / Setup

- Use a disposable Git repository with an initial commit, a modified tracked file, and at least 24 untracked text files.
- Use the current development server. Do not restart the official Codex service.

#### Actions

1. Open the changed-files panel from several clients at the same time, pointing to the same repository and unstaged view.
2. Verify all 24 untracked files and their complete patches appear in the same order.
3. Repeat with two repositories simultaneously; inspect child processes or run `pnpm exec vitest run src/server/reviewGit.test.ts` for instrumented process counts.
4. Switch between staged, unstaged, base-branch and commit views; select different base branches and commits.
5. Stage the modified tracked file while an unstaged review read is still running, then refresh both views immediately.
6. Edit a file directly in the disposable repository and refresh the review summary.

#### Expected Results

- Identical concurrent requests share a single read; different repositories and view parameters remain separate.
- At most four untracked-file `git diff --no-index` children run at once across all review requests. Every patch is returned; no file cap or truncation is introduced.
- Stage/unstage/revert and repository initialization invalidate in-flight read sharing before and after the mutation. A later request cannot join an older read.
- Completed responses are not cached. Direct filesystem/Git edits appear on the next request without waiting for a TTL.
- The regression fixture issues ten simultaneous snapshots across two repositories with twelve untracked files each: it expects 24 diff children rather than 120, with peak concurrency no greater than four.

#### Rollback / Cleanup

- Remove only the disposable test repository. Automated fixtures clean up their own temporary directories.

### Inline AI review and selected fixes

- Setup: use a disposable Git thread with staged and unstaged edits, two known defects
  and a base branch. Use a test provider or intercepted responses to avoid real edits.
- Open the header Git menu (… on phones), Changes & AI review. Start AI review twice
  rapidly. Expect one inline review of all edits including untracked files. A busy
  Desktop thread must not be interrupted. Repeat from Base branch and a commit file;
  check the exact branch and commit targets on the wire.
- Return two findings, close and reopen, then reload. Expect the latest review
  from the last six turns, not a previous result attached to a pending review.
  Select a location and check the highlighted hunk or a missing-scope notice.
- Check only the first finding and send a fix request. Verify exactly one normal
  task with the first finding only; no Git write or extra WebSocket. Check light
  and dark at 375×812 and 768×1024. Interrupt a review and verify retry is possible.
- Cleanup: discard the disposable fixture and its test thread; remove interceptions.
