# Cloud save storage

`ParTransport` uses the browser's authenticated par-rt-db session cookie (`credentials: "include"`). It never sends a bearer token or accepts a user id as an authorization credential. The server-side `ownerField` filters every read and write to the authenticated user.

The schema stores one `saves` row per authenticated user and game. The unique `by_user_game` index supports owner-filtered reads and guards concurrent inserts. A first write is an atomic insert. Later writes atomically assert the current logical `revision` and replace the row, so stale writers receive `Conflict` and cannot overwrite newer data.

The payload is an opaque JSON string produced by the game save layer. Keep it at or below the par-rt-db document/request limits configured by the deployment. The transport does not compress, encrypt, or retry payloads. Configure the database's request and document-size limits to cover the game's bounded save size, and reject oversized payloads in the caller before writing.

Push `schema.json` to the target database before use. Tests should use a disposable local par-rt-db server and database. Do not point tests at a live database or commit credentials.

Use a dedicated database. Disable anonymous database access and allowlist only intended player emails. The game identifier selects a slot within a user account and provides no cross-game security boundary. All games sharing a database must be mutually trusted. The adapter uses cookie-mode Google OAuth, query and mutation contracts from par-rt-db revision `b0a8abca2539184deb70cec039a3f4918f62ac75`. It needs no machine or admin token in the browser.
