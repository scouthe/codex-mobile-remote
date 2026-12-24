### Feature: Per-thread model selection

#### Prerequisites
- App is running from this repository against a Codex app-server that supports thread-scoped model persistence.
- At least two selectable models are available in the composer model picker.
- At least one existing thread is available, or you can create one during the test.

#### Steps
1. On the new-thread screen, choose model `A` in the composer.
2. Send a message to create a new thread.
3. In that thread, switch the composer model to model `B`.
4. Send another message in the same thread so the thread persists model `B`.
5. Create or open a different thread and set its model to model `A`.
6. Switch back and forth between the two threads.
7. Refresh the browser while one of the threads is selected.
8. Re-open both threads again after the refresh.
9. While thread `A` is selected, use the sidebar thread menu to fork thread `B`.
10. Open the forked thread and confirm the composer model matches thread `B`, not the currently selected thread.
11. Restart the app-server or otherwise force a model-list refresh that does not include one thread’s persisted model, then switch back to that thread.
12. Delete one of the test threads you changed, refresh the thread list, and continue switching between the remaining thread and the new-thread screen.

#### Expected Results
- Each thread restores its own last selected model when you switch threads.
- The new-thread screen keeps its own draft model selection instead of inheriting the last opened thread.
- After browser refresh, reopening a thread restores the model persisted for that thread.
- Forked or newly created threads keep the resolved model returned by Codex, including fallback to the supported default model when needed.
- Forking a nonselected thread from the sidebar uses that source thread’s persisted model.
- A retired model from a thread or saved selection never reappears. The composer picks an available current model or explains that none is available. Reading a thread does not change it.
- Removing a thread prunes its saved per-thread model state, and model selection continues to update normally for the remaining threads without runtime errors.

#### Rollback/Cleanup
- Reset each tested thread back to its original model selection if you changed an existing conversation for the test.

### Current Astra/Sol models and Persistent

Use an isolated app-server with two threads, a provider advertising old models and
`gpt-6.3-astra` / `gpt-6.2-sol`, and a second client. Advertise Persistent only
on Astra via `model/list`. Use a local test upstream to avoid real usage.

1. Open each thread at 375×812 and 768×1024, in both themes. Only the newest
   stable Astra (6.3+) and Sol (6.2+) should appear. Old and vendor models must
   remain absent even after loading an older thread. Check the empty-list warning.
2. Select Ultra, then ∞ Persistent. Check the token warning and click again to
   restore Ultra. Switch to Sol while enabled: Persistent must disappear. A
   text-only model must require removal of image attachments before submission.
3. Toggle Fast on a model with a priority tier. Check `thread/settings/update`
   and the other client's notification. Reload and switch threads. No
   `config/batchWrite` or extra model-list fetch per selection is expected.
4. Queue a Plan message, change preferences, restart the test bridge, then
   drain the queue. Verify the original model, effort and tier, including
   `collaborationMode.settings.reasoning_effort`. Repeat with a writer conflict
   and retryable failure. Steer must use `turn/steer` with the active turn ID.
5. Replay a sleep item: the task stays active and displays Resting until the
   item completes. A terminal event, not sleep, ends the task.

Cleanup: stop the isolated bridge and discard its test data and browser profile.
Do not change the real provider, official model catalog or authentication files.
