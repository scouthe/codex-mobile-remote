### Feature: MCP elicitation requests and thread status labels

#### Prerequisites
- App is running from this repository with a recent Codex CLI/app-server build.
- At least one configured MCP server can trigger `mcpServer/elicitation/request` or `item/permissions/requestApproval`.

#### Steps
1. Start a thread and trigger an MCP flow that asks for user input or permission approval.
2. Confirm the thread row status chip in the sidebar appears in English (`Awaiting approval` or `Awaiting response`).
3. Open the pending request panel for `mcpServer/elicitation/request`.
4. Confirm only the black pending-request panel is shown for the request; no duplicate yellow in-conversation request card should appear.
5. If the elicitation is `form` mode, verify the requested fields are rendered as inputs/selects/checkboxes based on the schema.
6. For a required form field that has no schema default, click `Continue` without answering it and verify the request stays open with a validation error instead of submitting a fabricated answer.
7. For an optional boolean or enum field that has no schema default, verify the control starts unselected rather than prefilled with `False` or the first enum option.
8. If the elicitation is `url` mode, verify an authorization link is shown only when the URL uses `http` or `https`.
9. Submit `Continue`, then repeat and verify `Decline` and `Cancel` are also available.
10. Trigger an `item/permissions/requestApproval` request and verify `Accept` and `Accept for Session` are shown instead of the generic fallback buttons.

#### Expected Results
- MCP elicitation requests no longer fall back to `Return Empty Result` / `Reject Request`.
- Pending requests are shown only once, in the dedicated black pending-request panel.
- Form-mode elicitation requests submit structured `{ action, content }` responses.
- Required MCP form fields without defaults must be answered explicitly before the request can be accepted.
- Optional MCP boolean/enum fields without defaults remain unset until the user chooses a value.
- URL-mode elicitation requests show an authorization link and submit a valid `{ action }` response.
- Non-HTTP(S) authorization URLs are not rendered as clickable links.
- Permissions approval requests submit proper permission grants with turn/session scope.
- Sidebar pending-request chips are displayed in English.

#### Rollback/Cleanup
- Decline or cancel the MCP request after verification, and close any opened authorization URL if it was only used for testing.

### Desktop and mobile user questions

#### Prerequisites
- Use a disposable shared Codex app-server, a second protocol client and an
  isolated test provider. Connect Codexapp through the official proxy. Open
  the same thread in two clients. Test 375×812 and 768×1024 in both themes.

#### Steps and expected results
1. Have the other client start a Plan turn that calls `request_user_input`.
   Verify the bridge sees `activeFlags: ["waitingOnUserInput"]` and rejoins
   with `excludeTurns: true` only when it has not already received the question.
   Opening an ordinary active thread must not acquire a writer.
2. Use a choice with a recommended label and descriptions, followed by a
   text-only question with `options: null, isOther: false`. Verify no option
   is pre-selected. Go back, override the choice with custom text, and
   return to the second question. Only one answer per question is submitted.
   Verify the footer remains reachable with a short visual viewport.
3. Reject the first submission at the transport. Verify the answers remain,
   retry once, and check the provider gets the original question IDs and
   answers, both cards disappear, and the original turn continues once.
4. Repeat with Desktop answering first and again after restarting only the
   test bridge. The other card closes on `serverRequest/resolved`; attempts
   to answer an expired request must not send another turn. Check numeric
   ID 0 and string ID "0" remain distinct.
5. Replay a nonblocking input request and a structured async agent message.
   The composer stays available. Check secret fields use password inputs.
   Duplicate frames must not duplicate the question. Replies to async messages
   must target the original active turn, never start a new task. Inspect the
   async steer: each answer has its original indexed questionItemId, question
   text and answer, and the closing tag is followed by a newline.
   Select without submitting: no receipt. Retry after a simulated failure,
   double-tap submit and verify one successful request and a short-lived
   “Answer sent to the current task” receipt. Change threads or reload:
   the receipt must not follow. Answer first in Desktop (trailing newline),
   then replay the same question. The mobile card stays closed and no local
   success receipt appears for the remote answer.
6. Keep a markdown link visible in the isolated TestChat transcript during
   the question. Verify its label, local browse URL and absolute-path title.
7. Leave a mobile tab open while restarting only the test bridge. After
   reconnecting with a lower event sequence number, send an optional question
   from the other client. The card must appear without reloading the page.
   Drop a question event, then load a fast or live snapshot: only this
   thread's pending questions should reappear, without blocking the composer.
   Resolve one while a snapshot is in flight and verify it stays dismissed.
8. Tap Skip with no choice and again in a new question after typing a draft.
   Verify no draft, default option or fake user message is submitted. A blocking
   request resolves with an empty answer map and the turn resumes. An optional
   message closes across web tabs without steering. Retry after a simulated
   network error; the previous choice or text must still be available.
9. In a two-question card, skip the first and answer the second. Check that
   only the original second ID is present. Repeat in reverse order: the final
   button reads Skip & send and submits just the first answer.

#### Cleanup
- Close temporary clients and stop only the test containers. Discard the
  disposable sessions. Do not submit answers to real user questions.
