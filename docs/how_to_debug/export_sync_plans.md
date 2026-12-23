# Export Sync Plans

Before a sync changes anything, it makes a plan: one decision for every file. The plans of the last syncs are kept on the device. If a sync did something you did not expect, look at its plan first.

## Export

1. Sync at least once. To see what a sync would do, without changing anything, use the command "start sync (dry run only)".
2. Go to the plugin settings and open "Debug tools" in the section "Advanced".
3. At "Export sync plans", click one of the buttons. The one with "change part" leaves out the files that needed no action.

The commands "export sync plans" do the same. A notice shows where the file was written. It is inside the plugin's own folder, which is hidden and never synced.

**The file contains the names of your notes.** Remove what is private before you show it to anyone.

## Read

Every block in the file is one sync, with its `result` and its `plan`. In `plan.items`:

- `key` is the path of the file.
- `row` is the row of the decision table that applied. The tables are in the [design](../engine/DESIGN.md).
- `action` is what the sync does with the file. `noop` means nothing.
- `skipReason` says why a file was left for later or not touched.
- `conflict` says which side won, and by which rule, when both sides had changed.

`plan.skipped` lists the files that are not part of the sync, each with its `reason`, for example `ignore_paths`, `hidden` or `too_large`.
