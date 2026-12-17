# Inspect and back up an OPFS workspace

Open `agent-workspace.html` from the browser profile and address you normally use. Choose **OpenAI** or **Local mock**, then wait for **Ready**. To inspect the OpenAI workspace, use `byok-agent-demo-openai` in the Console example below. For Local mock, use `byok-agent-demo`. File inspection and ZIP operations run locally.

## A. Read a file

In **Workspace files**, select **Current demo workspace**, then choose a file under **Read-only file**. Use **Filter by file name** to narrow the picker by the last part of each path. The match ignores case. Clear the field to show every file. The viewer shows the latest available revision and file size. UTF-8 files up to 256,000 bytes get a text preview.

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

1. Choose the source in **Workspace files** and select **Export ZIP**. The download name includes the workspace ID and revision. The app excludes protected paths such as `.env` and `secrets/`.
2. In **Restore ZIP**, choose that download and click **Verify ZIP**. Review the paths, byte sizes, total uncompressed size, and exclusions declared in the workspace manifest. Use **Filter by path** to find an included or excluded path. The match ignores case. Click **Path** or **Bytes** to sort the file rows. Path starts ascending and Bytes starts largest first. Click the active header again to reverse the order. An app export shows **Workspace manifest and SHA-256 verified**. Plain ZIP files can pass structural and CRC checks and display **Workspace manifest absent**.
3. Click **Restore as new workspace**. The Files panel selects the new local workspace. Its first revision contains the archive's file contents. Use **Read-only file** to check the restored content, then select **Current demo workspace** to return to the original.
4. To reopen the restored copy later, use the same origin and browser profile and choose its ID under **Workspace**.

Verification checks the file bytes against SHA-256 values listed in the archive. A successful check establishes internal consistency. Treat the ZIP origin and file contents according to their source. Choosing a different ZIP clears the preview and disables **Restore as new workspace** until verification succeeds. Export includes the eligible workspace files, and restore imports the full verified archive, regardless of the on-screen filters. A successful restore is local and leaves the source workspace and its revision intact.

Keep a ZIP download outside browser storage for backup. ZIP restore supports archives up to 64 MiB within the workspace file and expansion limits. Restore starts a new history for the exported files.
