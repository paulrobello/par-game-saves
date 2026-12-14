# @paulrobello/game-saves

Optional Google login and cross-device saves for browser games using [par-rt-db](https://github.com/paulrobello/par-rt-db). Works with TypeScript bundlers and has no runtime package dependencies. [Department of Death](https://github.com/paulrobello/department-of-death) is the first consumer.

## Install

Use a reviewed Git commit from this repository until an npm release is available.

```sh
bun add "github:paulrobello/par-game-saves#<commit>"
```

## Connect a game

Keep the game’s local save and its tab ownership rules. Return JSON-compatible state from `local` and omit transient timestamps. The adapter stores a separate last-synced baseline in browser storage. Choose a unique key per game, environment and slot.

```ts
import { GameSaves, GoogleAuth, ParTransport } from "@paulrobello/game-saves";

const saves = new GameSaves<GameState>({
  auth: new GoogleAuth(origin),
  transport: new ParTransport(origin, database, "my-game"),
  storage: localStorage,
  key: "my-game.cloud.v1",
  version: 1,
  local: readLocalGame,
  validate: isGameState,
  apply: replaceLocalGame,
  active: ownsFocusedTab,
  changed: renderSaveControls,
});
```

- Call `signIn()` directly from a button so the browser can open Google. Guests make no requests. Use `new GoogleAuth(origin, { selectAccount: true })` to request Google’s account chooser. After `current()`, the adapter exposes the session email in memory via `accountEmail`. Render it as text and keep using the stable user ID for ownership. On first connection, show `resolve("local")` for an upload and offer `resolve("cloud")` only if `other` exists. Explain which save will be replaced.
- Call `flush()` before releasing the active tab on blur for a best-effort upload. Call `sync()` when the game resumes, reconnects and periodically while active. Save locally first. A newer server copy replaces unchanged local progress. If both changed, `status` becomes `conflict`. A concurrent write during a choice produces `changed`. Sync again before resolving it.
- Call `preview()` to fetch the latest cloud copy without uploading or applying progress. When the status is `preview`, show `other` and `cloudUpdatedAt`. Pause periodic sync while comparing. Call `cancelPreview()` to dismiss or `resolve("cloud")` to recheck the revision and load the selected copy.
- Use `sync(true)` after a reset to preserve the prior cloud copy. The file retains up to three snapshots with periodic and explicit checkpoints. Show `history` when ready. After confirmation, `resolve(index)` restores a snapshot.
- Keep local play available when offline. `signOut()` removes the sync link and ends the shared server session. It leaves both the local game and remote record intact. After explicit confirmation, `signOut({ deleteCloud: true })` removes the current game and its history before signing out. The local save stays intact. A stale revision, changed account or failed deletion leaves the link in place for review. Custom transports must provide `remove` to support deletion.
- Validate every incoming save, including nested values used in rendering. The version must match and the entire serialized file must fit in 512 KiB. Never rely on client-side saves for competitive rankings or paid entitlements.

## Deployment

See [storage and access](STORAGE.md). Use an HTTPS game and server on the same site for the HttpOnly session cookie. Configure the exact game origin on the server and enable Google OAuth with the server’s callback URL. Keep credentials exclusively on the server. Sign-in can change the cookie used by other apps on that server.

## Development

Use Bun 1.4.5, Git, Make and pre-commit. Run `bun install --frozen-lockfile`, `pre-commit install` and `make checkall-ci`. Unit tests use simulated HTTP responses and independent local saves. The browser build checks bundling. Git installation consumes the TypeScript sources directly.
