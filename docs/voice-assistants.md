# Fn+Fn app shortcut

Settings → General → **Open with Fn+Fn** lists installed apps from `/Applications`,
`~/Applications`, and `/System/Applications`, including subfolders such as
Utilities. The list refreshes when Settings opens or Memo regains focus. App
bundles' internal helpers and hidden update folders are excluded. Separate apps
with the same name show their paths so the user can distinguish them.

The picker uses each app's local icon and supports searching, arrow keys, Enter,
and Escape. **Glass (voice)** is always available at the top and is the default
for new settings. Existing app selections and explicit Off choices are preserved.
Choose Glass (voice) to use the background hold-to-speak flow, or choose the
ordinary **Glass** app entry to open its main window like any other app. Glass
voice can be selected while Glass is closed; open Glass and enable its Memo voice
connection before using the gesture.

Choose an app, then double-tap Fn to open it or bring it to the front. Memo saves
the path and uses macOS Launch Services to launch or activate that app. The
second Fn press triggers the action immediately; holding or releasing it does
not record or send speech. A single Fn hold continues ordinary dictation. The
existing custom shortcut control remains available under **Open app**.

Choose **Off** to disable the app action. An uninstalled target remains visible
as unavailable until another app is selected. Selecting an app never opens it
as a side effect of saving Settings. A target is revalidated before every launch.

This is a generic launcher. Each destination owns its behavior after activation.
Selecting ChatGPT, Claude, Cursor, or Glass opens the app; it does not configure
that app's voice settings or automatically start its voice mode. A dedicated
Glass activation URL or voice-on-activation setting is a separate Glass change.

## Existing voice connections

An existing voice connection appears as **Glass (voice)** (or its configured app
name), preserving the previous hold-to-speak behavior during upgrades. Glass voice
can be selected again at any time from the picker. Selecting a target first ends
any old session and waits for its microphone release before switching modes. A
failed change preserves the previous setting.

The original connection implementation remains available for existing sessions:
tap Fn, release, then hold the second press while speaking. Release sends the
first utterance and starts the app's voice session in the background. The app
handles follow-up listening and speech; ordinary Fn ends that session before
Memo takes the microphone back. This legacy protocol is documented below.

### Registering a legacy voice connection

A compatible app or its local adapter creates:

```text
~/Library/Application Support/Memo/Voice Assistants/<id>/bridge.json
~/Library/Application Support/Memo/Voice Assistants/<id>/bridge.sock
```

Use a stable lowercase id matching `[a-z0-9][a-z0-9.-]{0,99}`. `glass` is reserved.
The Voice Assistants directory and each app directory must be owned by the current
user, have mode 0700, and not be symbolic links. The descriptor and socket must
have mode 0600 and the same owner. The descriptor is at most 4096 bytes:

```json
{
  "protocol": "memo-voice-v1",
  "version": 1,
  "name": "My Assistant",
  "pid": 12345,
  "socket": "/Users/example/Library/Application Support/Memo/Voice Assistants/my-assistant/bridge.sock",
  "token": "<64 lowercase hexadecimal characters generated from 32 random bytes>"
}
```

The socket path must exactly match the file alongside the descriptor. The name
must contain 1–80 characters with no control characters. Generate a new token on
each process start and publish the descriptor atomically after the socket is
ready. Remove the descriptor when shutting down. Memo discovers connections when
Settings opens or its window regains focus. It keeps an offline selected id so
an interrupted session can still recover against the correct destination.

Glass continues using `~/Library/Application Support/Memo Glass Experiment` with
its original v1 descriptor. It does not need to register again.

### Wire protocol

Each connection carries one newline-terminated JSON request and response.
Requests include `version: 1`, the descriptor's `token`, and `op`. The app must
authenticate the token before acting. Requests and responses are limited to
65536 bytes. All responses include `ok: true` on success; rejected operations
must return `ok: false`. Memo's timeout is four seconds, or five for cancellation.

| Operation | Additional request fields | Successful response fields | App behavior |
| --- | --- | --- | --- |
| `probe` | None | `ready: true` | Confirm that background voice is available; do not start listening. |
| `prepare` | `sessionId`, `anchor: {x, y}` | `ready: true` | Prepare the session and floating control at the supplied screen position. Do not start microphone capture or activate the main window. |
| `submit` | `sessionId`, `eventId`, `text` | `accepted: true` | Accept the initial message once and begin the voice session in the background. Memo pauses its native audio stream before this request. |
| `status` | `sessionId` | `active: true` or `false` | Report whether the session remains active. |
| `cancel` | `sessionId` | `microphone: false` | End the session and stop microphone capture before acknowledging. Must also succeed for an already ended session. |

Session and event ids are UUIDs. Deduplicate submit events by event id and reject
messages for an unrelated session. The text contains the utterance followed by
bounded, labelled application metadata when available. Capture of that context
starts at the Fn gesture, before any overlay changes, so the foreground app
remains the source of context. The speech itself stays clean in Memo history.

Memo polls status while a session is active and cancels when it ends. A missing
descriptor or broken socket does not prove that an app released the microphone.
Memo resumes only after `cancel` confirms `microphone: false` or the recorded
owner process exits. Keep the endpoint available until existing sessions have
stopped. The adapter must be able to enforce these lifecycle guarantees in its
target app; simulating a shortcut alone is insufficient.

### Compatibility and verification

The native sidecar's `GLASS_*` messages, `MEMO_GLASS_*` environment variables,
`glassCaptureId`, stored `glassVoiceEnabled` and `glassHotkey`, and session record
filename remain compatible with existing installations. They now route through
the selected `VoiceAssistantService`. New history delivery states use
`assistant_pending`, `assistant_submitted`, and `assistant_cancelled`, with
`voiceAssistantId` identifying the destination.

`npm run check` covers installed app discovery, app selection and activation,
selection rollback, Glass regression tests, private socket discovery, delivery,
microphone release, and restart recovery. Rust shortcut tests cover one app
activation per double-tap, no second-press dictation, and preservation of ordinary
Fn holds. These automated checks do not verify a physical Fn gesture or acoustic
behavior in an installed app.
