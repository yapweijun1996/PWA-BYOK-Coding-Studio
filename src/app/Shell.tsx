// Generated React shell for the Coding Studio workspace page.
// The existing TypeScript controllers attach to these DOM ids after the first synchronous render.
import { useSyncExternalStore } from 'react';
import { credentials } from '../llm/credentials';

// Only this status island re-renders. The one-shot shell leaves editor and form state to their controllers.
function CredentialStatus() {
  const status = useSyncExternalStore(credentials.subscribe, credentials.status);
  return <p id="credential-status" role="status">{status}</p>;
}

export function Shell() {
  return (
    <>
      <header className="studio-bar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
{">_"}
          </span>
          <h1>
{"Coding Studio"}
          </h1>
        </div>
        <button id="open-settings" className="compact" type="button" aria-haspopup="dialog">
{"Settings"}
        </button>
      </header>
      <main className="workbench">
        <nav className="panel-links" aria-label="Workspace panels">
          <button type="button" data-panel="files" aria-controls="files-pane" title="Files">
            <svg className="activity-icon activity-files" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
            <span className="activity-label">
{"Files"}
            </span>
          </button>
          <button type="button" data-panel="editor" aria-controls="editor-pane" aria-current="true" title="Editor">
            <svg className="activity-icon activity-editor" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 5l-4 14" />
            </svg>
            <span className="activity-label">
{"Editor"}
            </span>
          </button>
          <button type="button" data-panel="preview" aria-controls="preview-pane" title="Preview">
            <svg className="activity-icon activity-preview" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            <span className="activity-label">
{"Preview"}
            </span>
          </button>
          <button type="button" data-panel="agent" aria-controls="agent-pane" title="Agent">
            <svg className="activity-icon activity-agent" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M11 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2zM19 3v4M17 5h4" />
            </svg>
            <span className="activity-label">
{"Agent"}
            </span>
          </button>
        </nav>
        <aside id="files-pane" className="pane files-pane" aria-labelledby="files-heading">
          <div className="pane-heading">
            <h2 id="files-heading" tabIndex={-1}>
{"Explorer"}
            </h2>
            <div className="actions">
              <button id="open-checkpoints" className="compact" type="button" aria-haspopup="dialog" disabled>
{"Checkpoints"}
              </button>
              <button id="refresh-files" className="compact" type="button" aria-label="Refresh files" title="Refresh files">
{"↻"}
              </button>
            </div>
          </div>
          <div className="files-controls">
            <label htmlFor="file-workspace">
{"Workspace"}
            </label>
            <select id="file-workspace">
              <option value="">
{"My workspace"}
              </option>
            </select>
            <label className="sr-only" htmlFor="file-filter">
{"Filter by file name"}
            </label>
            <input id="file-filter" type="search" placeholder="Filter files" autoComplete="off" aria-controls="file-list" disabled />
          </div>
          <p id="file-filter-status" className="pane-note" role="status" hidden />
          <ul id="file-list" className="file-list" aria-label="Workspace files" />
          <p id="file-list-empty" className="pane-note">
{"Loading files…"}
          </p>
          <div className="actions file-tools">
            <button id="export-zip" className="compact" type="button" disabled>
{"Export ZIP"}
            </button>
            <button id="open-archive" className="compact" type="button" aria-haspopup="dialog">
{"Restore ZIP"}
            </button>
          </div>
        </aside>
        <section id="editor-pane" className="pane editor-pane" aria-label="File editor">
          <header className="editor-tabs" tabIndex={-1}>
            <div className="editor-tab">
              <span className="document-icon" aria-hidden="true" />
              <span id="editor-file-name">
{"No file open"}
              </span>
            </div>
            <div className="actions editor-actions">
              <button id="open-preview" className="compact" type="button" aria-controls="preview-pane">
{"Preview"}
              </button>
              <button id="unlock-file" className="compact" type="button" disabled>
{"Unlock to edit"}
              </button>
              <button id="preview-file-diff" className="compact" type="button" aria-expanded="false" aria-controls="file-diff-panel" hidden>
{"Preview Diff"}
              </button>
              <button id="save-file" className="primary compact" type="button" aria-keyshortcuts="Control+S Meta+S" title="Save (Ctrl+S or Command+S)" hidden disabled>
{"Save"}
              </button>
              <button id="cancel-file-edit" className="compact" type="button" hidden>
{"Cancel"}
              </button>
              <button id="copy-file-draft" className="compact" type="button" hidden>
{"Copy draft"}
              </button>
            </div>
          </header>
          <div id="file-empty" className="editor-empty">
            <p>
{"Open a file from the sidebar."}
            </p>
          </div>
          <div id="file-editor" hidden>
            <form id="file-line-form" hidden>
              <label htmlFor="file-line-input">
{"Line number"}
              </label>
              <input id="file-line-input" type="number" inputMode="numeric" min="1" step="1" required />
              <button className="compact" type="submit">
{"Go"}
              </button>
            </form>
            <div id="file-gutter" aria-hidden="true">
              <div id="file-line-numbers" />
            </div>
            <div className="editor-surface">
              <pre id="code-highlight" aria-hidden="true" hidden>
                <code />
              </pre>
              <textarea id="file-preview" aria-label="File contents" aria-describedby="file-status" readOnly wrap="off" spellCheck="false" autoComplete="off" />
            </div>
          </div>
          <div id="file-diff-panel" className="changes-panel" hidden>
            <p id="file-diff-status" role="status" />
            <pre id="file-diff" aria-label="Draft diff" tabIndex={0} hidden />
          </div>
          <section id="review" className="changes-panel" hidden aria-labelledby="review-heading">
            <div className="review-heading">
              <div>
                <h2 id="review-heading" tabIndex={-1}>
{"Review changes"}
                </h2>
                <p id="proposal" />
              </div>
              <div className="actions">
                <button id="reject" type="button">
{"Reject"}
                </button>
                <button id="approve" className="primary" type="button">
{"Approve and apply"}
                </button>
              </div>
            </div>
            <div id="diff" />
          </section>
          <div className="editor-status">
            <p id="file-status" role="status" />
            <button id="open-line-form" className="compact" type="button" aria-controls="file-line-form" aria-expanded="false" aria-keyshortcuts="Control+G" title="Go to line (Ctrl+G)">
{"Go to line"}
            </button>
          </div>
        </section>
        <section id="preview-pane" className="pane preview-pane" aria-labelledby="preview-heading" hidden>
          <div className="pane-heading">
            <h2 id="preview-heading" tabIndex={-1}>
{"Preview"}
            </h2>
            <p id="preview-summary" />
            <button id="close-preview" className="compact" type="button" aria-label="Close preview" title="Close preview">
{"×"}
            </button>
          </div>
          <div className="preview-controls">
            <label className="sr-only" htmlFor="preview-entry">
{"HTML entry"}
            </label>
            <select id="preview-entry" disabled>
              <option value="">
{"No HTML pages"}
              </option>
            </select>
            <div className="actions">
              <label className="sr-only" htmlFor="preview-width">
{"Preview width"}
              </label>
              <select id="preview-width" disabled>
                <option value="fit">
{"Fit"}
                </option>
                <option value="390">
{"390 px"}
                </option>
                <option value="768">
{"768 px"}
                </option>
                <option value="1440">
{"1440 px"}
                </option>
              </select>
              <button id="compare-preview" className="compact" type="button" disabled>
{"Compare"}
              </button>
              <button id="reload-preview" className="compact" type="button" disabled>
{"Reload"}
              </button>
              <button id="stop-preview" className="compact" type="button" disabled>
{"Stop"}
              </button>
            </div>
            <p className="preview-mode">
              <span id="preview-mode-text">
{"Static preview · Scripts off"}
              </span>
            </p>
            <label className="preview-scripts">
              <input id="preview-scripts" type="checkbox" />
{" Run scripts in the sandbox"}
            </label>
            <label className="preview-scripts">
              <input id="preview-pick" type="checkbox" />
{" Pick an element to find its source"}
            </label>
            <p id="preview-selection" role="status" />
            <div className="actions selection-actions">
              <label className="sr-only" htmlFor="selection-scope">
{"Change scope"}
              </label>
              <select id="selection-scope" hidden>
                <option value="one">
{"This element only"}
                </option>
                <option value="all">
{"All matching elements"}
                </option>
              </select>
              <button id="ask-selected" className="compact" type="button" hidden>
{"Ask AI to edit"}
              </button>
              <button id="open-source" className="compact" type="button" hidden>
{"Open source"}
              </button>
            </div>
            <p id="preview-script-state" role="status" />
          </div>
          <p id="preview-status" role="status" />
          <div className="preview-content">
            <div id="preview-stage" />
            <div className="preview-placeholder">
              <p id="preview-empty">
{"Select a workspace in Explorer."}
              </p>
              <button id="open-preview-sample" className="compact" type="button">
{"Open sample"}
              </button>
            </div>
          </div>
          <details id="preview-console" hidden>
            <summary>
{"Console"}
            </summary>
            <ul />
          </details>
          <details id="preview-issues" hidden>
            <summary>
{"Omissions and resource issues"}
            </summary>
            <ul />
          </details>
        </section>
        <aside id="agent-pane" className="pane agent-pane" aria-labelledby="agent-heading">
          <div className="pane-heading">
            <h2 id="agent-heading" tabIndex={-1}>
{"AI Agent"}
            </h2>
          </div>
          <p id="agent-access" className="agent-access" role="status">
{"Ask · Read access to the provider’s demo workspace"}
          </p>
          <section className="output-panel" aria-labelledby="result-heading" tabIndex={0}>
            <h2 id="result-heading" className="sr-only">
{"Agent output"}
            </h2>
            <p className="session-bar">
              <span id="session-info" role="status">
{"Opening session…"}
              </span>
              <span id="context-info" title="Estimated size of the conversation sent to the model" />
              <span className="session-actions">
                <button id="open-session-history" className="compact" type="button" disabled>
{"History"}
                </button>
                <button id="export-session-log" className="compact" type="button" disabled>
{"Export log"}
                </button>
                <button id="new-session" className="compact" type="button" disabled>
{"New session"}
                </button>
              </span>
            </p>
            <ul id="todo-list" className="todo-list" aria-label="Agent task list" hidden />
            <p id="sent-prompt" aria-label="Sent request" hidden />
            <pre id="result" aria-label="Agent response" />
            <p id="output-empty" className="output-empty">
{"Ask about the code or describe a change."}
            </p>
            <button id="retry-workspace" className="compact" type="button" hidden>
{"Retry opening workspace"}
            </button>
          </section>
          <section id="ask-panel" className="ask-panel" role="group" aria-label="The agent is waiting for you" hidden />
          <form id="run-form" aria-label="Agent composer">
            <p id="status" className="composer-status" role="status" aria-live="polite">
{"Opening workspace…"}
            </p>
            <p id="agent-hint" className="composer-hint">
{"Local mock uses scripted examples. Choose OpenAI in Settings for coding requests."}
            </p>
            <label className="sr-only" htmlFor="agent-prompt">
{"Request"}
            </label>
            <textarea id="agent-prompt" placeholder="Ask the agent…" rows={3} aria-describedby="agent-access agent-hint" required disabled />
            <div className="actions run-actions">
              <label className="mode-label" htmlFor="agent-mode">
{"Mode"}
              </label>
              <select id="agent-mode" aria-describedby="agent-access" disabled>
                <option value="ask">
{"Ask"}
                </option>
                <option value="plan">
{"Plan"}
                </option>
                <option value="code">
{"Code"}
                </option>
              </select>
              <span id="send-shortcut" className="shortcut" aria-hidden="true">
{"Enter to send · Shift+Enter for a new line"}
              </span>
              <button id="run" className="primary" aria-keyshortcuts="Enter Control+Enter Meta+Enter" title="Send (Enter; Shift+Enter for a new line)" disabled>
{"Send"}
              </button>
              <button id="stop" type="button" disabled>
{"Stop"}
              </button>
            </div>
            <details className="composer-examples">
              <summary>
{"Example requests"}
              </summary>
              <label className="sr-only" htmlFor="task">
{"Example request"}
              </label>
              <select id="task" disabled>
                <option value="">
{"Choose an example"}
                </option>
                <option value="read">
{"Read src/a.js"}
                </option>
                <option value="list">
{"List files"}
                </option>
                <option value="search">
{"Search for answer"}
                </option>
                <option value="create">
{"Create src/note.txt"}
                </option>
                <option value="edit">
{"Change the answer to 43"}
                </option>
                <option value="batch">
{"Change the answer and update the note"}
                </option>
                <option value="delete">
{"Delete src/a.js"}
                </option>
                <option value="move">
{"Move src/a.js to src/answer.js"}
                </option>
              </select>
            </details>
          </form>
        </aside>
        <div className="pane-resizer" data-side="files" role="separator" aria-orientation="vertical" aria-label="Resize Explorer" aria-controls="files-pane" tabIndex={0} />
        <div className="pane-resizer" data-side="agent" role="separator" aria-orientation="vertical" aria-label="Resize agent panel" aria-controls="agent-pane" tabIndex={0} />
      </main>
      <footer className="studio-status">
        <span id="revision" className="revision" role="status">
{"Opening local workspace…"}
        </span>
        <span id="storage-status" role="status" />
        <span id="connection" role="status" />
      </footer>
      <dialog id="settings-dialog" aria-labelledby="settings-heading">
        <div className="dialog-heading">
          <h2 id="settings-heading">
{"BYOK Settings"}
          </h2>
          <form method="dialog">
            <button className="compact">
{"Done"}
            </button>
          </form>
        </div>
        <div className="dialog-body settings-fields">
          <label htmlFor="provider">
{"Agent provider"}
          </label>
          <select id="provider" disabled autoFocus>
            <option value="mock">
{"Local mock"}
            </option>
            <option value="openai">
{"OpenAI"}
            </option>
            <option value="anthropic">
{"Anthropic"}
            </option>
            <option value="openrouter">
{"OpenRouter"}
            </option>
          </select>
          <div id="provider-fields" hidden>
            <label id="provider-key-label" htmlFor="provider-key">
{"API key"}
            </label>
            <input id="provider-key" type="password" autoComplete="off" spellCheck="false" disabled aria-describedby="provider-scope" />
            <div id="provider-model-field" hidden>
              <label htmlFor="provider-model">
{"Model"}
              </label>
              <div id="provider-model-box" />
              <div id="provider-routing-field" hidden>
                <label htmlFor="provider-routing">
{"Only use these providers"}
                </label>
                <div id="provider-routing-box" />
                <span id="routing-status" role="status">
{"Leave empty to let OpenRouter choose."}
                </span>
              </div>
              <div className="actions">
                <button id="load-models" className="compact" type="button" disabled>
{"Load models"}
                </button>
                <span id="models-status" role="status" />
              </div>
            </div>
            <p id="provider-scope">
{"The key stays in this tab."}
            </p>
            <CredentialStatus />
            <p id="provider-saved" />
            <button id="forget-keys" className="compact" type="button" hidden>
{"Remove saved keys"}
            </button>
          </div>
        </div>
      </dialog>
      <dialog id="checkpoints-dialog" aria-labelledby="checkpoints-heading">
        <div className="dialog-heading">
          <h2 id="checkpoints-heading">
{"Checkpoints"}
          </h2>
          <button id="close-checkpoints" className="compact" type="button">
{"Done"}
          </button>
        </div>
        <div className="dialog-body checkpoints-body">
          <p id="checkpoints-current" />
          <form id="create-checkpoint" className="actions">
            <label className="sr-only" htmlFor="checkpoint-label">
{"Checkpoint name"}
            </label>
            <input id="checkpoint-label" placeholder="Checkpoint name" maxLength={80} />
            <button id="save-checkpoint">
{"Save checkpoint"}
            </button>
          </form>
          <label htmlFor="checkpoint-revision">
{"Saved checkpoints"}
          </label>
          <select id="checkpoint-revision">
            <option value="">
{"Choose a checkpoint"}
            </option>
          </select>
          <div className="actions">
            <button id="restore-checkpoint" type="button" disabled>
{"Restore checkpoint"}
            </button>
            <button id="undo-workspace" type="button" disabled>
{"Undo last change"}
            </button>
          </div>
          <p id="checkpoints-status" role="status" />
        </div>
        <div id="confirm-checkpoint" className="dialog-footer checkpoint-confirm" hidden>
          <p id="checkpoint-confirm-text" />
          <div className="actions">
            <button id="cancel-checkpoint" type="button">
{"Cancel"}
            </button>
            <button id="apply-checkpoint" className="primary" type="button" aria-describedby="checkpoint-confirm-text">
{"Restore as new revision"}
            </button>
          </div>
        </div>
      </dialog>
      <dialog id="compare-dialog" aria-labelledby="compare-heading">
        <div className="dialog-heading">
          <h2 id="compare-heading">
{"Responsive comparison"}
          </h2>
          <button id="compare-close" className="compact" type="button">
{"Close"}
          </button>
        </div>
        <div className="dialog-body">
          <p id="compare-note" />
          <div id="compare-frames" className="compare-frames" />
          <div className="actions">
            <button id="save-layout-record" className="compact" type="button">
{"Save layout record"}
            </button>
            <span id="compare-status" role="status" />
          </div>
        </div>
      </dialog>
      <dialog id="recovery-dialog" aria-labelledby="recovery-heading">
        <div className="dialog-heading">
          <h2 id="recovery-heading">
{"Workspace recovery"}
          </h2>
          <button id="recovery-close" className="compact" type="button">
{"Continue"}
          </button>
        </div>
        <div className="dialog-body">
          <p id="recovery-note" />
          <ul id="recovery-list" className="recovery-list" />
        </div>
      </dialog>
      <dialog id="session-dialog" aria-labelledby="session-dialog-heading">
        <div className="dialog-heading">
          <h2 id="session-dialog-heading">
{"Session history"}
          </h2>
          <button id="close-session-dialog" className="compact" type="button">
{"Done"}
          </button>
        </div>
        <div className="dialog-body">
          <p id="session-history-note" className="pane-note" />
          <ol id="session-history" className="session-history" />
        </div>
      </dialog>
      <dialog id="conflict-dialog" aria-labelledby="conflict-heading">
        <div className="dialog-heading">
          <h2 id="conflict-heading">
{"Save conflict"}
          </h2>
          <button id="conflict-close" className="compact" type="button">
{"Close"}
          </button>
        </div>
        <div className="dialog-body">
          <p id="conflict-note" />
          <div className="conflict-grid">
            <section>
              <h3>
{"Base (opened revision)"}
              </h3>
              <pre id="conflict-base" tabIndex={0} />
            </section>
            <section>
              <h3>
{"Current (newest saved)"}
              </h3>
              <pre id="conflict-current" tabIndex={0} />
            </section>
            <section>
              <h3>
{"Your draft"}
              </h3>
              <pre id="conflict-draft" tabIndex={0} />
            </section>
          </div>
          <div className="actions">
            <button id="conflict-copy" className="compact" type="button">
{"Copy draft"}
            </button>
            <span id="conflict-copy-status" role="status" />
          </div>
        </div>
      </dialog>
      <dialog id="archive-dialog" aria-labelledby="archive-heading">
        <div className="dialog-heading">
          <h2 id="archive-heading">
{"Restore ZIP"}
          </h2>
          <button id="close-archive" className="compact" type="button" aria-label="Close restore ZIP" title="Close">
{"×"}
          </button>
        </div>
        <div className="dialog-body">
          <div className="actions">
            <label htmlFor="archive-file">
{"ZIP archive"}
            </label>
            <input id="archive-file" type="file" accept=".zip,application/zip" />
            <button id="verify-zip" type="button" disabled>
{"Verify ZIP"}
            </button>
          </div>
          <p id="archive-status" role="status" />
          <div id="archive-preview" hidden>
            <div className="actions">
              <label htmlFor="archive-filter">
{"Filter by path"}
              </label>
              <input id="archive-filter" type="search" autoComplete="off" aria-controls="archive-entries archive-exclusions" />
            </div>
            <p id="archive-filter-status" role="status" hidden />
            <div id="archive-entries" role="region" aria-label="Files to restore" tabIndex={0}>
              <table>
                <caption>
{"Files to restore"}
                </caption>
                <thead>
                  <tr>
                    <th id="archive-path-header" scope="col" aria-sort="ascending">
                      <button id="archive-sort-path" type="button">
{"Path"}
                      </button>
                    </th>
                    <th id="archive-size-header" scope="col">
                      <button id="archive-sort-size" type="button">
{"Bytes"}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody id="archive-files" />
              </table>
            </div>
            <p id="archive-exclusions-status" />
            <ul id="archive-exclusions" hidden aria-label="Declared exclusions" tabIndex={0} />
          </div>
        </div>
        <div className="dialog-footer">
          <button id="restore-zip" className="primary" type="button" disabled>
{"Restore as new workspace"}
          </button>
        </div>
      </dialog>
    </>
  );
}
