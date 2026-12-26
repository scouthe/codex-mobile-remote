# Android Remote Shell

Android-specific checks for the WebView shell, the optional `window.CodexAndroid`
bridge, and the shared-observer state contract.

Return to the [manual test index](../../tests.md).

## Test Sections

| Section |
| --- |
| [Android photo, file and folder selection](file-and-folder-picker.md) |
| [Bridge contract, task notifications, and share intake](bridge-contract-task-notifications-and-share-intake.md) |
| [Android conversation startup snapshot cache](android-conversation-startup-snapshot-cache.md) |

## Automated contract tests

The JSON parsing and task-state normalization used by the web-side adapter are
covered by a pure TypeScript test (no Android device or WebView required):

```bash
pnpm exec vitest run src/native/codexAndroid.test.ts
```

These tests intentionally do not read shared files. File bytes are read only
when the caller explicitly invokes the native `readSharedContent(uri)` method,
so a large Android share cannot be pulled into JavaScript accidentally.

## Multi-host Windows Hub V1 (Web and Android)

Prerequisites: an isolated password-protected Ubuntu Hub, two V1 test devices with separate host IDs, and disposable Windows test threads. Real pairing and Desktop actions require the owner's approval. Without the Windows build, run `pnpm exec vitest run src/server/multiHost` for the isolated transport and contract checks only.

1. Open **我的电脑** from the Codex sidebar. Verify light/dark modes on desktop and 375×812 / 768×1024. Submit a non-Hub link and an incorrect certificate fingerprint: no ordinary pairing fallback; no secrets in browser storage or responses.
2. Pair the authorized test devices with their dedicated LAN links. Rename one, refresh and select it. Open an existing thread, load older history, then switch devices. Even for equal thread IDs, messages, drafts and pending approvals must not cross devices.
3. Open a test project and create an empty thread. Send text in idle and busy states. Verify the Windows queue alone receives the busy action. Explicitly steer/stop turn A, then race the request with turn B. B must remain unchanged. Stop acceptance must not report task completion.
4. Revoke or downgrade a test device with a pending request. Verify stale approval cannot succeed. Disable strict mode, reconnect and verify old events and the old epoch are ignored. Disconnect Windows during a write: no automatic replay; reconcile the result on Windows. Check local Codex still works independently.
5. Remove test computers in the Hub and revoke the test devices on Windows. Restore test roles and strict settings. Existing Desktop history must remain intact.

## Ordinary Windows view-only identity check

Use isolated HTTPS, a disposable ordinary test device and a locally trusted certificate. Run `pnpm exec vitest run src/server/multiHost` first. With no real device authorization, intercept `/hub-api/ordinary` in a browser test using synthetic responses.

1. At 375×812 light and 768×1024 dark open `/#/windows-view`. Verify only the local list is loaded. Submit an ordinary view link. Only pair and me may reach the peer, in this order; never record secrets.
2. Refresh. Verify there are no remote calls. Click “重新核验”: only me is sent. Reject a changed role, mismatched ID/channel, invalid certificate and Hub V1 link. Verify no credentials survive failed pairing.
3. Check the standalone listener rejects V1, has no local Codex RPC and uses its own secure cookie. Remove the test record on Ubuntu and revoke the corresponding device in Windows. Stop the isolated listener after the trial.

## Combined 5900 sidebar (ordinary Codex++ 2.9.19)

Prerequisites: password-protected Hub, paired test Windows device. Ordinary mode may start its own backend. Real writes require explicit approval and a disposable thread; otherwise use the simulated transport.

1. Open 5900 on desktop and Android. Verify the computer filter, Ubuntu projects and Windows directory groups. Select a Windows thread, load older messages, then switch back. Verify that only the selected host's conversation opens, without file, terminal or write actions in view mode.
2. In a test environment, change the remote role and refresh the host. Verify idle send, busy queue, steer and interrupt route to the original ID. Check a newly selected turn blocks stale actions. Simulate a lost receipt: do not retry. Confirm only full may respond to approvals. Ordinary mode cannot prevent a Desktop race after the last check.
3. Reopen the same thread in Android. Verify the cached preview is superseded by live text. Remove or revoke the test binding and verify only that device's cache is cleared. Restore roles, revoke disposable test credentials and leave production credentials untouched.

### Windows sidebar fold state

Use a simulated Windows host with conversations in two directories. Check 375×812 light and 768×1024 dark.

1. Open a conversation in the first directory. Collapse that directory, expand the second, then collapse the whole Windows host. Tap the chat outside the drawer (on desktop, hide the sidebar). Reopen it: the host stays collapsed. Expand it: only the second directory is open. These actions must not reconnect or reload the thread list.
2. Search for the first conversation. It should appear temporarily. Clear the search: only the second directory should be open again.
3. Select a conversation in the second directory. Reopen the sidebar, collapse that directory too, and hide/reopen the sidebar. Both directories must stay closed, including the active one. Reload the page to reset the in-memory choices; discard the simulated session.

### Windows new conversations

Use a simulated ordinary 2.9.19 peer, a paired device, and two local drive directories. Check mobile light and tablet dark.

1. With view access, check that no create controls are present. With message access, click ＋ beside a directory. Expect one empty thread in that Windows path, no Ubuntu thread, no settings writes, and immediate navigation to the returned ID.
2. With full access, open 选择文件夹新建, browse from home, go up a level and enter another drive path. Confirm the displayed directory. The thread should appear immediately and default to standard. Toggle Fast manually; only that thread may change.
3. Simulate a lost create receipt, check that no retry occurs, and acknowledge only after checking Windows. Simulate a successful create with failed settings: keep the thread and show an unconfirmed speed. Discard mock state after testing.
4. Drop the downstream response *after* Windows confirmed creation. Both entry points must stay locked, even after reload. “打开已创建的对话” opens the original ID without another POST to Windows. Discard the simulated store.
5. On a new empty Windows thread, fail the speed update and return Fast or an absent tier. Neither Send nor Ctrl+Enter may send before standard is confirmed, including after refresh. Check both null and "standard" receipts. Explicit Fast must work after confirmation; older threads should remain unchanged.

### Windows conversation model selection

Use a simulated ordinary device with two conversations, different model IDs, and at least nine options. Check 375×812 light and 768×1024 dark.

1. In a full-control idle chat the left composer button shows the current Windows model. Opening a chat should not load the catalog. Tap the button, search and select a different remote model. Only that thread's settings should receive a single model ID, without changing speed, effort or local config.
2. Refresh, then switch conversations. Verify the selected model persists for the first and does not leak into the second. Check running, downgraded, missing model and lost result cases; no silent switch or retry. Discard simulated devices and browser data.

### Windows reasoning effort and Persistent

Use a simulated full-control Windows test conversation on 375×812 light and 768×1024 dark. Advertise seven effort levels (low through persistent) on one model and only three on another.

1. Check the current xhigh label from the initial snapshot, select Ultra, then ∞ Persistent. The menu should warn about usage. Only effort may be written; model, Fast and local settings must not change. Select Persistent again to restore Ultra.
2. Reload while Persistent is active. The active label must survive. Without a previous selection, toggling off restores the model default. Switch to the three-level model and confirm there is no Persistent option. Check a second thread retains its own effort.
3. Simulate an active turn, a model change on Desktop, a lost response or a downgrade of device privileges. No stale effort write or automatic retry is allowed. Discard test fixtures.

### Windows Codex window mirror

Use a simulated full device with a JPEG fixture, phone light and tablet dark. No real keyboard or mouse input.

1. Open 桌面镜像. Verify one WSS subscription only after opening, JPEG render and frameAck. Tap and zoom: no remote input. No entry for message/view.
2. Enable control. Check remote coordinates before and after rotating and zooming, wheel, text and separate Enter. Exit full screen, disable control, close and verify disconnect. Reopen: view only.
3. Check cross-origin, old epoch, logout, role downgrade and backgrounding. Expect rejection or close; no replay or disk capture. Stop the fixture and discard its test profile.
4. While controlling a simulated device send visibility=false just before input is forwarded. Expect a cleared picture, a closed connection and no additional remote input. Reconnect: wait for a new frame and explicitly enable control again. Downgrade on Windows without refreshing 5900 and verify the next input batch is rejected.
