# Official thread goal control

## Feature: Goal button uses the Codex app-server Goal API

#### Prerequisites

- Start codexapp against the official Codex app-server.
- Confirm the server exposes `thread/goal/get`, `thread/goal/set`, and `thread/goal/clear` in `/codex-api/meta/methods`.
- Open the same existing thread in two browser clients (or in the web client and Codex Desktop).

#### Steps

1. In the web client, open an existing thread and open the `+` composer menu.
2. Select `Goal`, enter a short objective, and choose `Save goal`.
3. In the second client, remain on the same thread and wait for the shared event stream to deliver the update.
4. Edit the objective from either client and confirm the other client updates without a page refresh.
5. Open the Goal dialog again and confirm the official status and usage/time values are displayed when present.
6. Choose `Clear goal` and confirm the goal is removed in both clients.

#### Expected Results

- The Goal entry appears only for an existing thread, alongside Plan mode in the composer menu.
- When a goal exists, a status card appears above the composer with the same target icon, objective, elapsed usage time, pause/resume, clear, and edit actions as Codex Desktop.
- Saving and clearing call the official `thread/goal/*` RPCs; they do not start a turn, enqueue a message, or change the writer/observer state.
- Goal updates and clears converge in both clients through the existing notification stream.
- If the connected Codex version does not expose Goal RPCs, the entry is disabled with a clear unsupported-version message.
- The dialog remains usable at 375×812 and 768×1024 in both light and dark themes.

#### Rollback/Cleanup

- Clear the test goal after verification. No thread history or task output is created by this feature.

### Persistent task board and goal budget

- Setup: load two Persistent chats and one normal chat. Use a test provider with
  plan and sleep events, and a paused goal on the selected chat. Record the old budget.
- In the sidebar open Long tasks. Only the two Persistent chats should be listed.
  Set one to wait for input and the other to sleep. Check current/next stage, wake
  estimate, elapsed turn and cumulative goal time. Complete sleep, start a second
  turn and check the old estimate and stages disappear. An unknown time stays hidden.
- Try an invalid fractional budget, then save 25000 and refresh. Simulate one failed
  save and retry. Verify the change in a second client. Remove the limit explicitly;
  the request must send null and preserve the paused status and objective.
- On light and dark 375×812 and 768×1024 layouts, check overflow, select the
  second row to navigate and verify no new polling or history fan-out while open.
  An ordinary Persistent session without a goal must not create one automatically.
- Cleanup: restore the original budget on the test goal or clear that goal. Close
  the test board and remove any request interception.
