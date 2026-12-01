# Production storage cleanup

Packaged macOS releases run cleanup automatically. Development runs do not run
the update/model cleanup described here. Saved recordings, the memo database,
settings, device archives, and user-supplied models are outside its scope.

At startup, the updater removes preparations whose recorded owner has exited.
It also recognizes the older released installer layout without `owner.json` and
removes it after 24 hours, provided no process references the work directory.
Recent legacy preparations, malformed ownership records, unrecognized folders,
symlinks, and any work directory containing the running app are retained.
New helpers take ownership of their work directory before waiting for Memo to
exit, so the parent's exit cannot make an active helper look abandoned.

After both current model workers pass verification, the existing 60-second
startup grace period runs a second cleanup pass. Rollback copies are eligible
only after 24 hours, with no live owner/helper, and after verifying the current
installed app's signature. Launching from a disk image or translocated path
does not authorize rollback deletion. Remaining rollback copies protect legacy
model packs.

When no rollback needs them, the retired `model-packs/cleanup` directory
(including interrupted installations) and duplicate Conomo/punctuation packs
are removed. Versioned `model-assets` are retained whenever referenced by the
running app, a staged update, or a rollback app. Unreferenced versions and
interrupted downloads become eligible after 24 hours. Unrecognized names and
symlinks are left alone. Asset preparation and cleanup are serialized; an
invalid pending model contract stops asset cleanup before any asset is deleted.

Cleanup runs on launches, so a recently abandoned item may remain until a later
launch after the grace period. Tests use only generated temporary directories
and mocked packaged app identities; no installed app or real Memo data is used.

Validation:

```sh
npm run typecheck
node --test scripts/app-update.test.cjs scripts/mac-update-installer.test.cjs scripts/mac-update-preparation.test.cjs scripts/model-assets.test.cjs scripts/model-services.test.cjs scripts/updater-cache.test.cjs
```

Release verification should include upgrading an older installation with stale
ownerless update folders and the retired cleanup model, confirming that the
updated packaged app starts and reclaims them without affecting recordings.
