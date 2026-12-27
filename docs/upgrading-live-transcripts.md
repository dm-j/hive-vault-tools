# Upgrading past v0.6.21: live transcripts and claimed digests

Do these in order. **An existing deployment that already digests will stop digesting until steps 1 and 4 are done.**

1. **Every machine with a copy of the vault:** add this line to the vault's `.stignore` (Syncthing does not sync that file), above any line
   starting with `!`. It is needed even on a machine that does not sync. If Syncthing shares a folder *above* the vault, add it to the
   `.stignore` at the top of the shared folder too: only that one counts to Syncthing, while the digester checks the one in the vault.

   ```
   (?d)DIGEST-ON-THIS-MACHINE.txt
   ```

2. **Check overrides**, if the deployment sets them: the vault map needs the `live` and `threads` roles if it moves folders from their
   defaults (`Journal/Live`, `Journal/Threads`); `QMD_IGNORE` must ignore both as well as the transcript archive; `QMD_COLLECTIONS` must
   include `live` (`vault,live`).
3. **Update the search service and the seeker together**, and give the transcript sidecar write access to `Journal/Live`. A harness that
   keeps per-conversation files needs `Journal/Threads` writable.
4. **On the one machine that should digest each writer:** claim the folders that already exist, with the same variables as `digest now`
   (or `MANAGER_DIGEST_WRITERS` passed as `DIGEST_WRITERS`):

   ```sh
   node src/cli.mjs digest claim
   ```

5. **Check:** `node src/cli.mjs digest due` should list the days you expect, and `unclaimedDays` should count only other machines' days.
6. Optional: `node src/cli.mjs digest full` backfills every digest level, one day at a time. Stop the manager first.
