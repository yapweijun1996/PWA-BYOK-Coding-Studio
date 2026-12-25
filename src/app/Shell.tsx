// Generated React shell for the Coding Studio workspace page.
// The existing TypeScript controllers attach to these DOM ids after the first synchronous render.
import { useSyncExternalStore } from 'react';
import { t } from '../i18n';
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
        <div className="actions">
          <button id="update-app" className="compact primary" type="button" hidden />
          <button id="open-settings" className="compact" type="button" aria-haspopup="dialog">
{t('app.settings')}
          </button>
        </div>
        <p id="update-note" className="sr-only" role="status" />
      </header>
      <main className="workbench">
        <nav className="panel-links" aria-label={t('nav.label')}>
          <button type="button" data-panel="files" aria-controls="files-pane" title={t('nav.files')}>
            <svg className="activity-icon activity-files" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
            <span className="activity-label">
{t('nav.files')}
            </span>
          </button>
          <button type="button" data-panel="editor" aria-controls="editor-pane" aria-current="true" title={t('nav.editor')}>
            <svg className="activity-icon activity-editor" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 5l-4 14" />
            </svg>
            <span className="activity-label">
{t('nav.editor')}
            </span>
          </button>
          <button type="button" data-panel="preview" aria-controls="preview-pane" title={t('nav.preview')}>
            <svg className="activity-icon activity-preview" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            <span className="activity-label">
{t('nav.preview')}
            </span>
          </button>
          <button type="button" data-panel="agent" aria-controls="agent-pane" title={t('nav.agent')}>
            <svg className="activity-icon activity-agent" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M11 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2zM19 3v4M17 5h4" />
            </svg>
            <span className="activity-label">
{t('nav.agent')}
            </span>
          </button>
        </nav>
        <aside id="files-pane" className="pane files-pane" aria-labelledby="files-heading">
          <div className="pane-heading">
            <h2 id="files-heading" tabIndex={-1}>
{t('files.heading')}
            </h2>
            <div className="actions">
              <button id="open-checkpoints" className="compact" type="button" aria-haspopup="dialog" disabled>
{t('files.checkpoints')}
              </button>
              <button id="refresh-files" className="compact" type="button" aria-label={t('files.refresh')} title={t('files.refresh')}>
{"↻"}
              </button>
            </div>
          </div>
          <div className="files-controls">
            <label htmlFor="file-workspace">
{t('files.workspace')}
            </label>
            <select id="file-workspace">
              <option value="">
{t('files.myWorkspace')}
              </option>
            </select>
            <label className="sr-only" htmlFor="file-filter">
{t('files.filterLabel')}
            </label>
            <input id="file-filter" type="search" placeholder={t('files.filterPlaceholder')} autoComplete="off" aria-controls="file-list" disabled />
          </div>
          <p id="file-filter-status" className="pane-note" role="status" hidden />
          <ul id="file-list" className="file-list" aria-label={t('files.listLabel')} />
          <p id="file-list-empty" className="pane-note">
{t('files.loading')}
          </p>
          <div className="actions file-tools">
            <button id="export-zip" className="compact" type="button" disabled>
{t('files.exportZip')}
            </button>
            <button id="open-archive" className="compact" type="button" aria-haspopup="dialog">
{t('files.restoreZip')}
            </button>
          </div>
        </aside>
        <section id="editor-pane" className="pane editor-pane" aria-label={t('editor.label')}>
          <header className="editor-tabs" tabIndex={-1}>
            <div className="editor-tab">
              <span className="document-icon" aria-hidden="true" />
              <span id="editor-file-name">
{t('editor.noFile')}
              </span>
            </div>
            <div className="actions editor-actions">
              <button id="open-preview" className="compact" type="button" aria-controls="preview-pane">
{t('editor.openPreview')}
              </button>
              <button id="unlock-file" className="compact" type="button" disabled>
{t('editor.unlock')}
              </button>
              <button id="preview-file-diff" className="compact" type="button" aria-expanded="false" aria-controls="file-diff-panel" hidden>
{t('editor.previewDiff')}
              </button>
              <button id="save-file" className="primary compact" type="button" aria-keyshortcuts="Control+S Meta+S" title={t('editor.saveTitle')} hidden disabled>
{t('editor.save')}
              </button>
              <button id="cancel-file-edit" className="compact" type="button" hidden>
{t('editor.cancel')}
              </button>
              <button id="copy-file-draft" className="compact" type="button" hidden>
{t('editor.copyDraft')}
              </button>
            </div>
          </header>
          <div id="file-empty" className="editor-empty">
            <p>
{t('editor.openFromSidebar')}
            </p>
          </div>
          <div id="file-editor" hidden>
            <form id="file-line-form" hidden>
              <label htmlFor="file-line-input">
{t('editor.lineNumber')}
              </label>
              <input id="file-line-input" type="number" inputMode="numeric" min="1" step="1" required />
              <button className="compact" type="submit">
{t('editor.go')}
              </button>
            </form>
            <div id="file-gutter" aria-hidden="true">
              <div id="file-line-numbers" />
            </div>
            <div className="editor-surface">
              <pre id="code-highlight" aria-hidden="true" hidden>
                <code />
              </pre>
              <textarea id="file-preview" aria-label={t('editor.contents')} aria-describedby="file-status" readOnly wrap="off" spellCheck="false" autoComplete="off" />
            </div>
          </div>
          <div id="file-diff-panel" className="changes-panel" hidden>
            <div className="review-heading">
              <p id="file-diff-status" role="status" />
              <button id="restore-file" className="compact" type="button" hidden />
            </div>
            <pre id="file-diff" aria-label={t('editor.diffLabel')} tabIndex={0} hidden />
          </div>
          <section id="review" className="changes-panel" hidden aria-labelledby="review-heading">
            <div className="review-heading">
              <div>
                <h2 id="review-heading" tabIndex={-1}>
{t('review.heading')}
                </h2>
                <p id="proposal" />
              </div>
              <div className="actions">
                <button id="reject" type="button">
{t('review.reject')}
                </button>
                <button id="approve" className="primary" type="button">
{t('review.approve')}
                </button>
              </div>
            </div>
            <div id="diff" />
          </section>
          <div className="editor-status">
            <p id="file-status" role="status" />
            <button id="open-line-form" className="compact" type="button" aria-controls="file-line-form" aria-expanded="false" aria-keyshortcuts="Control+G" title={t('editor.goToLineTitle')}>
{t('editor.goToLine')}
            </button>
          </div>
        </section>
        <section id="preview-pane" className="pane preview-pane" aria-labelledby="preview-heading" hidden>
          <div className="pane-heading">
            <h2 id="preview-heading" tabIndex={-1}>
{t('preview.heading')}
            </h2>
            <p id="preview-summary" />
            <button id="close-preview" className="compact" type="button" aria-label={t('preview.close')} title={t('preview.close')}>
{"×"}
            </button>
          </div>
          <div className="preview-controls">
            <label className="sr-only" htmlFor="preview-entry">
{t('preview.entry')}
            </label>
            <select id="preview-entry" disabled>
              <option value="">
{t('preview.noPages')}
              </option>
            </select>
            <div className="actions">
              <label className="sr-only" htmlFor="preview-width">
{t('preview.width')}
              </label>
              <select id="preview-width" disabled>
                <option value="fit">
{t('preview.fit')}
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
{t('preview.compare')}
              </button>
              <button id="reload-preview" className="compact" type="button" disabled>
{t('preview.reload')}
              </button>
              <button id="stop-preview" className="compact" type="button" disabled>
{t('preview.stop')}
              </button>
            </div>
            <p className="preview-mode">
              <span id="preview-mode-text">
{t('preview.staticMode')}
              </span>
            </p>
            <label className="preview-scripts">
              <input id="preview-scripts" type="checkbox" />
{' '}{t('preview.runScripts')}
            </label>
            <label className="preview-scripts">
              <input id="preview-pick" type="checkbox" />
{' '}{t('preview.pickElement')}
            </label>
            <p id="preview-selection" role="status" />
            <div className="actions selection-actions">
              <label className="sr-only" htmlFor="selection-scope">
{t('preview.scope')}
              </label>
              <select id="selection-scope" hidden>
                <option value="one">
{t('preview.scopeOne')}
                </option>
                <option value="all">
{t('preview.scopeAll')}
                </option>
              </select>
              <button id="ask-selected" className="compact" type="button" hidden>
{t('preview.askAi')}
              </button>
              <button id="open-source" className="compact" type="button" hidden>
{t('preview.openSource')}
              </button>
            </div>
            <p id="preview-script-state" role="status" />
          </div>
          <p id="preview-status" role="status" />
          <div className="preview-content">
            <div id="preview-stage" />
            <div className="preview-placeholder">
              <p id="preview-empty">
{t('preview.selectWorkspace')}
              </p>
              <button id="open-preview-sample" className="compact" type="button">
{t('preview.openSample')}
              </button>
            </div>
          </div>
          <details id="preview-console" hidden>
            <summary>
{t('preview.console')}
            </summary>
            <ul />
          </details>
          <details id="preview-issues" hidden>
            <summary>
{t('preview.issuesHeading')}
            </summary>
            <ul />
          </details>
        </section>
        <aside id="agent-pane" className="pane agent-pane" aria-labelledby="agent-heading">
          <div className="pane-heading">
            <h2 id="agent-heading" tabIndex={-1}>
{t('agent.heading')}
            </h2>
          </div>
          <p id="agent-access" className="agent-access" role="status">
{t('access.ask')}
          </p>
          <section className="output-panel" aria-labelledby="result-heading" tabIndex={0}>
            <h2 id="result-heading" className="sr-only">
{t('agent.resultHeading')}
            </h2>
            <div className="session-bar">
              <p className="session-meta">
                <span id="session-info" role="status">
{t('session.opening')}
                </span>
                <span id="context-info" title={t('session.context')} />
              </p>
              <div className="session-actions">
                <button id="new-session" className="compact" type="button" disabled>
{t('session.new')}
                </button>
                <button id="session-menu-button" className="compact" type="button" aria-label={t('session.more')} title={t('session.more')} aria-haspopup="dialog" aria-expanded="false" disabled>
{"⋯"}
                </button>
              </div>
              <div id="session-menu" className="session-menu" role="dialog" aria-label={t('session.menu')}>
                <button id="open-conversations" className="compact" type="button" disabled>
{t('conversations.heading')}
                </button>
                <button id="open-session-history" className="compact" type="button" disabled>
{t('session.history')}
                </button>
                <button id="download-session" className="compact" type="button" disabled>
{t('session.download')}
                </button>
                <button id="export-session-log" className="compact" type="button" disabled>
{t('session.export')}
                </button>
              </div>
            </div>
            <div id="earlier-turns" role="group" aria-label={t('agent.earlierLabel')} />
            <ul id="todo-list" className="todo-list" aria-label={t('agent.todoLabel')} hidden />
            <p id="sent-prompt" className="sent-prompt" aria-label={t('agent.sentLabel')} hidden />
            <div id="result" className="turn-result" role="group" aria-label={t('agent.responseLabel')} />
            <div id="answer-actions" className="actions answer-actions" hidden>
              <button id="copy-answer" className="compact" type="button">
{t('copy.answer')}
              </button>
              <button id="download-answer" className="compact" type="button">
{t('download.answer')}
              </button>
            </div>
            <div id="output-empty" className="output-empty">
              <h3>
{t('agent.emptyHeading')}
              </h3>
              <p>
{t('agent.emptyHint')}
              </p>
              <ul id="examples" aria-label={t('agent.examplesLabel')} />
            </div>
            <button id="retry-workspace" className="compact" type="button" hidden>
{t('agent.retryWorkspace')}
            </button>
          </section>
          <section id="ask-panel" className="ask-panel" role="group" aria-label={t('agent.askPanelLabel')} hidden />
          <form id="run-form" aria-label={t('composer.label')}>
            <div className="composer-meta">
              <p id="status" className="composer-status" role="status" aria-live="polite">
{t('status.opening')}
              </p>
              <p id="agent-hint" className="composer-hint" />
            </div>
            <label className="sr-only" htmlFor="agent-prompt">
{t('composer.requestLabel')}
            </label>
            <textarea id="agent-prompt" placeholder={t('composer.placeholder')} rows={2} aria-describedby="agent-access agent-hint" required disabled />
            <div className="actions run-actions">
              <label className="mode-label" htmlFor="agent-mode">
{t('composer.modeLabel')}
              </label>
              <select id="agent-mode" aria-describedby="agent-access" disabled>
                <option value="ask">
{t('composer.modeAsk')}
                </option>
                <option value="plan">
{t('composer.modePlan')}
                </option>
                <option value="code">
{t('composer.modeCode')}
                </option>
              </select>
              <span id="send-shortcut" className="shortcut" aria-hidden="true">
{t('composer.shortcut')}
              </span>
              <button id="run" className="primary" aria-keyshortcuts="Enter Control+Enter Meta+Enter" title={t('composer.sendTitle')} disabled>
{t('composer.send')}
              </button>
              <button id="add-key" className="primary" type="button" hidden>
{t('composer.addKey')}
              </button>
              <button id="stop" type="button" hidden disabled>
{t('composer.stop')}
              </button>
            </div>
          </form>
        </aside>
        <div className="pane-resizer" data-side="files" role="separator" aria-orientation="vertical" aria-label={t('resize.files')} aria-controls="files-pane" tabIndex={0} />
        <div className="pane-resizer" data-side="agent" role="separator" aria-orientation="vertical" aria-label={t('resize.agent')} aria-controls="agent-pane" tabIndex={0} />
      </main>
      <footer className="studio-status">
        <span id="revision" className="revision" role="status">
{t('bar.revisionOpening')}
        </span>
        <span id="storage-status" role="status" />
        <span id="connection" role="status" />
      </footer>
      <dialog id="settings-dialog" aria-labelledby="settings-heading">
        <div className="dialog-heading">
          <h2 id="settings-heading">
{t('settings.heading')}
          </h2>
          <form method="dialog">
            <button className="compact">
{t('settings.done')}
            </button>
          </form>
        </div>
        <div className="dialog-body settings-fields">
          <label htmlFor="provider">
{t('settings.provider')}
          </label>
          <select id="provider" disabled autoFocus>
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
{t('settings.apiKey')}
            </label>
            <input id="provider-key" type="password" autoComplete="off" spellCheck="false" disabled aria-describedby="provider-scope" />
            <div id="provider-model-field" hidden>
              <label htmlFor="provider-model">
{t('settings.model')}
              </label>
              <div id="provider-model-box" />
              <div id="provider-routing-field" hidden>
                <label htmlFor="provider-routing">
{t('settings.routing')}
                </label>
                <div id="provider-routing-box" />
                <span id="routing-status" role="status">
{t('settings.routingAny')}
                </span>
              </div>
              <div className="actions">
                <button id="load-models" className="compact" type="button" disabled>
{t('settings.loadModels')}
                </button>
                <span id="models-status" role="status" />
              </div>
            </div>
            <p id="provider-scope">
{t('settings.keyStays')}
            </p>
            <CredentialStatus />
            <p id="provider-saved" />
            <button id="forget-keys" className="compact" type="button" hidden>
{t('settings.removeKeys')}
            </button>
          </div>
          <div id="appearance-fields" className="settings-fields">
            <label htmlFor="theme">
{t('theme.label')}
            </label>
            <select id="theme">
              <option value="system">
{t('theme.system')}
              </option>
              <option value="light">
{t('theme.light')}
              </option>
              <option value="dark">
{t('theme.dark')}
              </option>
            </select>
          </div>
          <div id="language-field" className="settings-fields">
            <label htmlFor="language">
{t('language.label')}
            </label>
            <select id="language">
              <option value="system">
{t('language.system')}
              </option>
              <option value="en" lang="en">
{"English"}
              </option>
              <option value="zh-CN" lang="zh-CN">
{"简体中文"}
              </option>
            </select>
            <p id="language-note" role="status" />
          </div>
          <section className="settings-about" aria-labelledby="about-heading">
            <h3 id="about-heading" />
            <p id="app-version" />
            <p id="update-versions" hidden />
            <p id="update-mode" />
            <div className="actions">
              <button id="check-updates" className="compact" type="button" />
              <button id="about-update" className="compact primary" type="button" hidden />
            </div>
            <p id="update-status" role="status" />
          </section>
        </div>
      </dialog>
      <dialog id="checkpoints-dialog" aria-labelledby="checkpoints-heading">
        <div className="dialog-heading">
          <h2 id="checkpoints-heading">
{t('checkpoints.heading')}
          </h2>
          <button id="close-checkpoints" className="compact" type="button">
{t('checkpoints.done')}
          </button>
        </div>
        <div className="dialog-body checkpoints-body">
          <p id="checkpoints-current" />
          <form id="create-checkpoint" className="actions">
            <label className="sr-only" htmlFor="checkpoint-label">
{t('checkpoints.name')}
            </label>
            <input id="checkpoint-label" placeholder={t('checkpoints.name')} maxLength={80} />
            <button id="save-checkpoint">
{t('checkpoints.save')}
            </button>
          </form>
          <label htmlFor="checkpoint-revision">
{t('checkpoints.saved')}
          </label>
          <select id="checkpoint-revision">
            <option value="">
{t('checkpoints.choose')}
            </option>
          </select>
          <div className="actions">
            <button id="restore-checkpoint" type="button" disabled>
{t('checkpoints.restore')}
            </button>
            <button id="undo-workspace" type="button" disabled>
{t('checkpoints.undo')}
            </button>
          </div>
          <p id="checkpoints-status" role="status" />
        </div>
        <div id="confirm-checkpoint" className="dialog-footer checkpoint-confirm" hidden>
          <p id="checkpoint-confirm-text" />
          <div className="actions">
            <button id="cancel-checkpoint" type="button">
{t('checkpoints.cancel')}
            </button>
            <button id="apply-checkpoint" className="primary" type="button" aria-describedby="checkpoint-confirm-text">
{t('checkpoints.apply')}
            </button>
          </div>
        </div>
      </dialog>
      <dialog id="compare-dialog" aria-labelledby="compare-heading">
        <div className="dialog-heading">
          <h2 id="compare-heading">
{t('compare.heading')}
          </h2>
          <button id="compare-close" className="compact" type="button">
{t('compare.close')}
          </button>
        </div>
        <div className="dialog-body">
          <p id="compare-note" />
          <div id="compare-frames" className="compare-frames" />
          <div className="actions">
            <button id="save-layout-record" className="compact" type="button">
{t('compare.save')}
            </button>
            <span id="compare-status" role="status" />
          </div>
        </div>
      </dialog>
      <dialog id="recovery-dialog" aria-labelledby="recovery-heading">
        <div className="dialog-heading">
          <h2 id="recovery-heading">
{t('recovery.heading')}
          </h2>
          <button id="recovery-close" className="compact" type="button">
{t('recovery.continue')}
          </button>
        </div>
        <div className="dialog-body">
          <p id="recovery-note" />
          <ul id="recovery-list" className="recovery-list" />
        </div>
      </dialog>
      <dialog id="conversations-dialog" aria-labelledby="conversations-heading">
        <div className="dialog-heading">
          <h2 id="conversations-heading">
{t('conversations.heading')}
          </h2>
          <button id="close-conversations" className="compact" type="button">
{t('session.done')}
          </button>
        </div>
        <div className="dialog-body">
          <input id="conversation-filter" type="search" placeholder={t('conversations.search')} aria-label={t('conversations.search')} autoComplete="off" aria-controls="conversation-list" hidden />
          <p id="conversations-note" className="pane-note" role="status" />
          <ul id="conversation-list" className="conversation-list" />
          <button id="delete-all-conversations" className="compact" type="button" hidden>
{t('conversations.deleteAll')}
          </button>
        </div>
        <div id="confirm-delete-conversation" className="dialog-footer checkpoint-confirm" hidden>
          <p id="delete-conversation-text" />
          <div className="actions">
            <button id="cancel-delete-conversation" type="button">
{t('checkpoints.cancel')}
            </button>
            <button id="delete-conversation" className="primary" type="button" aria-describedby="delete-conversation-text">
{t('conversations.delete')}
            </button>
          </div>
        </div>
      </dialog>
      <dialog id="session-dialog" aria-labelledby="session-dialog-heading">
        <div className="dialog-heading">
          <h2 id="session-dialog-heading">
{t('session.historyTitle')}
          </h2>
          <button id="close-session-dialog" className="compact" type="button">
{t('session.done')}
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
{t('conflict.heading')}
          </h2>
          <button id="conflict-close" className="compact" type="button">
{t('conflict.close')}
          </button>
        </div>
        <div className="dialog-body">
          <p id="conflict-note" />
          <div className="conflict-grid">
            <section>
              <h3>
{t('conflict.base')}
              </h3>
              <pre id="conflict-base" tabIndex={0} />
            </section>
            <section>
              <h3>
{t('conflict.current')}
              </h3>
              <pre id="conflict-current" tabIndex={0} />
            </section>
            <section>
              <h3>
{t('conflict.draft')}
              </h3>
              <pre id="conflict-draft" tabIndex={0} />
            </section>
          </div>
          <div className="actions">
            <button id="conflict-copy" className="compact" type="button">
{t('conflict.copy')}
            </button>
            <span id="conflict-copy-status" role="status" />
          </div>
        </div>
      </dialog>
      <dialog id="archive-dialog" aria-labelledby="archive-heading">
        <div className="dialog-heading">
          <h2 id="archive-heading">
{t('archive.heading')}
          </h2>
          <button id="close-archive" className="compact" type="button" aria-label={t('archive.closeLabel')} title={t('archive.close')}>
{"×"}
          </button>
        </div>
        <div className="dialog-body">
          <div className="actions">
            <label htmlFor="archive-file">
{t('archive.file')}
            </label>
            <input id="archive-file" type="file" accept=".zip,application/zip" />
            <button id="verify-zip" type="button" disabled>
{t('archive.verify')}
            </button>
          </div>
          <p id="archive-status" role="status" />
          <div id="archive-preview" hidden>
            <div className="actions">
              <label htmlFor="archive-filter">
{t('archive.filter')}
              </label>
              <input id="archive-filter" type="search" autoComplete="off" aria-controls="archive-entries archive-exclusions" />
            </div>
            <p id="archive-filter-status" role="status" hidden />
            <div id="archive-entries" role="region" aria-label={t('archive.region')} tabIndex={0}>
              <table>
                <caption>
{t('archive.region')}
                </caption>
                <thead>
                  <tr>
                    <th id="archive-path-header" scope="col" aria-sort="ascending">
                      <button id="archive-sort-path" type="button">
{t('archive.path')}
                      </button>
                    </th>
                    <th id="archive-size-header" scope="col">
                      <button id="archive-sort-size" type="button">
{t('archive.bytes')}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody id="archive-files" />
              </table>
            </div>
            <p id="archive-exclusions-status" />
            <ul id="archive-exclusions" hidden aria-label={t('archive.exclusionsLabel')} tabIndex={0} />
          </div>
        </div>
        <div className="dialog-footer">
          <button id="restore-zip" className="primary" type="button" disabled>
{t('archive.restore')}
          </button>
        </div>
      </dialog>
    </>
  );
}
