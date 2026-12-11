# Ink2Task + Remember The Milk (fork)

This fork adds Remember The Milk as a sync option, next to Apple Reminders,
Google Tasks, Todoist and TickTick. Like direct Todoist, it needs no server:
the plugin talks to RTM's API from the Supernote.

## Setup

1. **Get an RTM API key** at https://www.rememberthemilk.com/services/api/keys.rtm
   (non-commercial use). You get an *API key* and a *shared secret*.
2. **Create `rtm-keys.json`** with:
   ```json
   {"apiKey": "your api key", "sharedSecret": "your shared secret"}
   ```
   Copy it to the Supernote folder `MyStyle/Ink2Task/` (USB or Browse & Access).
3. **Install** `Ink2Task-RTM-1.5.9.1.snplg`: copy it to `MyStyle/`, then on the
   device: Settings > Apps > Plugins > Install.
4. **Connect:** open a note, tap Ink2Task > Settings > Remember The Milk >
   CONNECT REMEMBER THE MILK. Scan the QR code with your phone, log in, tap
   "OK, I'll allow it", then tap I'VE ALLOWED IT on the Supernote.
5. **Choose the list** and tap Sync tasks.

## How it behaves

- Handwritten tasks are added with **Smart Add**: `Call Peyo ^tomorrow !1 #work`
  gets its date, priority and tag from RTM. A `#OtherList` in the text moves
  the task to that list, so it won't stay on this page.
- A date in the DUE box wins over a date in the text.
- Subtasks (`>` prefix) need RTM Pro; without Pro they become normal tasks.
- Tasks are ordered like RTM's default view (priority, due date, name); RTM
  has no manual order.
- **Undo last sync** (in Settings) reverts what the most recent sync changed
  in RTM: completed and newly added tasks, and due dates set. Tap Sync tasks
  afterwards to redraw the page.
- The RTM login token is stored in the plugin's private folder, not in
  `MyStyle/` (which syncs to Supernote Cloud). The API key file is in
  `MyStyle/Ink2Task/`, so it does sync.
- Requests are paced to RTM's limit (1 per second, bursts of 3), so a sync
  with many changes takes a few seconds.

## Building

The changes are JavaScript only. `plugin/packWithReleaseNative.sh` builds the
JS bundle and packs it with the compiled native part (`app.npk`) of the
official Ink2Task 1.5.9 release, so no JDK or Android SDK is needed:

```bash
cd plugin && npm install
bash packWithReleaseNative.sh path/to/Ink2Task-1.5.9.snplg
```

The normal `buildPlugin.sh` (JDK 21 + Android SDK) works too.

Code: `plugin/src/api/rtm.ts` (network, login, undo), `rtmCore.ts` (signing,
parsing; unit-tested), `rtmKeys.ts`, `plugin/src/screens/RtmConnect.tsx`
(QR login UI). Tests: `plugin/src/api/__tests__/rtm*.test.ts`.
