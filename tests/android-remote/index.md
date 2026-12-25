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
