# Inspect and back up an OPFS workspace

Open `agent-workspace.html` from the browser profile and address you normally use. In **Settings**, choose **OpenAI**, **Anthropic** or **OpenRouter** and enter your key; the composer then shows **Ready**. Without a key it shows **Add an API key to start**, and everything except agent requests still works. **Settings** also holds **Appearance** (system, light or dark), **Language** (English or Simplified Chinese) and the app version with **Check for updates**. New versions install by themselves while the studio is idle; unsaved edits, typed requests and running tasks are never interrupted. On wide screens, drag the line between panels to resize them and double-click it to reset. On narrow screens, use **Files**, **Editor**, **Preview** and **Agent** to switch panels. The status bar shows the revision of the workspace open in Explorer and the browser's connection state.

Type a request in the **Agent** composer and select **Send**, or press **Enter** (**Shift+Enter** starts a new line; **Ctrl+Enter** and **Command+Enter** also send; on a touch screen Enter always starts a new line). **Ask** answers questions and **Plan** drafts implementation and verification steps. Both modes can read files from **My workspace** and change nothing. Select **Code** to propose changes. Save or cancel any open edit first, then review the diff and approve it in the editor to apply the proposal. A new session offers example requests that fill the composer without sending. The line above the prompt names the provider and model, shows any provider limit or custom model, and opens **Settings** when selected. Progress and errors appear just above the prompt. **Stop** replaces **Send** during a run and cancels it. **Earlier conversations** in the **⋯** menu next to **New session** lists the conversations of this browser, last used first; pick one to go on with it. The whole conversation is shown again, with the latest request in view, and the model gets it too, while your files stay as they are now; if they changed since, the model is asked to read them again. One that is open in another tab cannot be picked. The search box above the list finds conversations by title, date and what was said in them, including the names of changed files. **Delete** next to a conversation removes it for good after you confirm; your files stay as they are. Deleting the one that is open starts a new session. **Delete all** removes every one in the list; it is not offered while you search. One that is open in another tab cannot be deleted and stays. **History** and **Export log** are in the same menu. A provider failure retains the request for **Retry** until you go to another conversation.

File inspection, editing, and ZIP operations run locally. When the browser reports that it is offline, the composer retains typed requests until the connection returns. A production build precaches the workspace on an online visit, so the studio can reopen offline after its service worker takes control. To inspect the workspace, use `byok-agent-demo-openai` in the Console example below. Browsers that used the removed Local mock may still hold a separate workspace under `byok-agent-demo`; the app leaves it untouched and no longer opens it.

## A. Read or edit a file

Choose a workspace in **Explorer**. The first eligible file opens automatically and its parent folders expand. Select a folder name to expand or collapse it. Use **Filter files** to find files by name, ignoring case. Matching files appear in their expanded folders. Clear the filter to restore the previous folder layout. **Refresh** retains the workspace's expanded folders in the current tab.

UTF-8 files up to 256,000 bytes open in read-only mode with line numbers that follow vertical scrolling. The editor highlights JavaScript, TypeScript, HTML, XML, SVG, CSS, JSON, Markdown, and YAML by extension for files with up to 64,000 UTF-16 code units. Other files use plain text. Select **Go to line** below the editor, or press **Ctrl+G** in it, enter a line number and press **Enter** to move the caret there in either view or edit mode. **Escape** closes the field.

Click **Unlock to edit** to change the selected text file. **Preview Diff** compares the draft with the revision opened in the editor. It updates as you type and leaves the workspace revision unchanged. Draft and agent diffs color added lines green and removed lines red, with the `+` and `-` markers visible. Click **Save**, or press **Ctrl+S** (**Command+S** on macOS) while the unlocked editor has focus, to write a new local revision and lock the editor again. If a save fails, **Copy draft** keeps the text available for recovery. **Cancel** discards the draft and reloads the latest saved file.

In Chrome DevTools Console, the following reads the OPFS manifest and follows the hash for `src/a.js` to its stored bytes.

```js
var readDemoManifest = async () => {
  const root = await navigator.storage.getDirectory();
  const workspace = await root.getDirectoryHandle('byok-agent-demo-openai');
  const file = await (await workspace.getFileHandle('manifest')).getFile();
  return { workspace, manifest: JSON.parse(await file.text()) };
};

{
  const { workspace, manifest } = await readDemoManifest();
  const entry = manifest.files['src/a.js'];
  if (!entry) throw new Error('src/a.js is missing in this revision');
  const blobs = await workspace.getDirectoryHandle('blob');
  const shard = await blobs.getDirectoryHandle(entry.hash.slice(0, 2));
  const file = await (await shard.getFileHandle(entry.hash)).getFile();
  console.log(await file.text());
}
```

## B. Compare revisions and hashes

While the proposed diff is open, run `var before = (await readDemoManifest()).manifest;` in the Console from step A. Approve the change and wait for **Changes applied**. In the same Console, run the comparison.

```js
{
  const after = (await readDemoManifest()).manifest;
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  console.log(`Revision ${before.revision} → ${after.revision}`);
  console.table([...paths].map(path => ({
    path,
    before: before.files[path]?.hash ?? '(absent)',
    after: after.files[path]?.hash ?? '(absent)',
  })).filter(row => row.before !== row.after));
}
```

## C. Check the browser origin

Run `location.origin` in each tab. OPFS is scoped to the origin and browser profile. For example, `http://127.0.0.1:4178`, `http://127.0.0.1:4185` and `http://localhost:4178` each use separate storage. To reopen the same workspace, return to the original origin in the same browser profile. Click **Refresh** to reload file paths or discover a restore created in another tab.

## D. Export, verify and restore a ZIP

1. Choose the source in **Explorer** and select **Export ZIP** at the bottom of that panel. The download name includes the workspace ID and revision. The app excludes protected paths such as `.env` and `secrets/`.
2. Open **Restore ZIP**, choose that download, and click **Verify ZIP**. Review the paths, byte sizes, total uncompressed size, and exclusions declared in the workspace manifest. Use **Filter by path** to find an included or excluded path. The match ignores case. Click **Path** or **Bytes** to sort the file rows. Path starts ascending and Bytes starts largest first. Click the active header again to reverse the order. An app export shows **Workspace manifest and SHA-256 verified**. Plain ZIP files can pass structural and CRC checks and display **Workspace manifest absent**.
3. Click **Restore as new workspace**. The dialog closes and Files selects the new local workspace. Its first revision contains the archive's file contents. Open a file from the list to check the restored content, then select **My workspace** to return to the original.
4. To reopen the restored copy later, use the same origin and browser profile and choose its ID under **Workspace**.

Verification checks the file bytes against SHA-256 values listed in the archive. A successful check establishes internal consistency. Treat the ZIP origin and file contents according to their source. Choosing a different ZIP clears the preview and disables **Restore as new workspace** until verification succeeds. Export includes the eligible workspace files, and restore imports the full verified archive, regardless of the on-screen filters. A successful restore is local and leaves the source workspace and its revision intact.

Keep a ZIP download outside browser storage for backup. ZIP restore supports archives up to 64 MiB within the workspace file and expansion limits. Restore starts a new history for the exported files.

## E. Save a checkpoint or undo a change

Open **Checkpoints** in Explorer for the workspace you are viewing. Enter a name and click **Save checkpoint** to keep a copy of the current saved revision. Checkpoints stay in local workspace storage across reloads. A ZIP contains the exported file revision.

Editor saves and approved Code changes keep one automatic undo point. Select **Undo last change**, or select a saved checkpoint and click **Restore checkpoint**. Confirm with **Restore as new revision**. Restoration keeps the state immediately before it available through **Undo last change**. If another tab saves after confirmation begins, the operation stops and shows the newer revision. Review it before starting a new restore.

## F. Preview a local website

Restore a ZIP containing your site, then open **Preview**. The panel prefers `index.html` and lists other HTML pages in the selected workspace. **Open sample** creates a separate local sample workspace. If that workspace already exists, it reopens the saved copy.

The panel shows the saved revision and available viewport width. **Fit** uses the panel width. The 390, 768, and 1440 px presets set a fixed viewport. Pan inside the panel when a preset exceeds the space available. **Reload** reads disk again. **Stop** removes the preview until you choose **Reload** or close and reopen the panel.

The preview updates after a save, approved change, or checkpoint restoration in the selected workspace. It renders a subset of HTML and CSS, including local stylesheet links and PNG, JPEG, GIF, and WebP images. The omissions list shows blocked and missing resources. Scripts, external resources, CSS imports, form submission, and link navigation are disabled. Visit the production studio online once to cache the preview code, then reopen a saved workspace from Explorer while offline.
