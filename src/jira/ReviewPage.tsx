import { useMemo, useState } from 'react'
import type { ChangeEvent } from 'react'
import type { SyncResult } from './jiraSync.ts'
import { TicketWorkflow } from './TicketWorkflow.tsx'
import { parseReviewReport } from './review.ts'
import type {
  ReviewAction,
  ReviewApprovalFile,
  ReviewChoice,
  ReviewedAction,
  SyncReviewReport,
} from './review.ts'

function downloadApprovalFile(approval: ReviewApprovalFile) {
  const blob = new Blob([JSON.stringify(approval, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'ib1-jira-approvals.json'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function actionLabel(action: ReviewAction) {
  switch (action.type) {
    case 'create':
    case 'create-ecu':
      return '+ Added'
    case 'update':
    case 'update-ecu':
      return '~ Changed'
    case 'remove':
      return '- Removed'
    case 'refresh':
      return 'Version refresh'
    case 'adopt':
      return 'Link existing'
    default:
      return 'Unchanged'
  }
}

type ChangeFilter = 'all' | 'added' | 'changed' | 'removed'

function changeCategory(action: ReviewAction): Exclude<ChangeFilter, 'all'> {
  if (action.type === 'create' || action.type === 'create-ecu') return 'added'
  if (action.type === 'remove') return 'removed'
  return 'changed'
}

function choicesFor(action: ReviewAction): Array<{ value: ReviewChoice; label: string; description: string }> {
  const keep = {
    value: 'keep' as const,
    label: action.type === 'create' || action.type === 'create-ecu' ? 'Skip new ticket' : 'Keep original data',
    description: action.type === 'create' || action.type === 'create-ecu'
      ? 'Do not create this proposed ticket.'
      : 'Leave the existing Jira ticket unchanged.',
  }
  if (action.held && action.type !== 'remove') {
    return [keep]
  }

  if (action.type === 'remove') {
    return [
      { value: 'accept', label: 'Mark as Not Relevant', description: 'Propose a status change, not deletion.' },
      keep,
    ]
  }

  if (action.type === 'adopt') {
    return [
      { value: 'accept', label: 'Link existing ticket', description: 'Preserve its summary, description and status; track its IB1 identity for future comparisons.' },
      keep,
      { value: 'merge', label: 'Link, merge and edit', description: 'Link this ticket and explicitly save your merged summary and description.' },
    ]
  }

  if (action.type === 'update' || action.type === 'update-ecu' || action.type === 'create' || action.type === 'create-ecu') {
    return [
      { value: 'accept', label: 'Use incoming data', description: 'Use the summary and description proposed from IB1.' },
      keep,
      { value: 'merge', label: 'Merge and edit', description: 'Write the final summary and description yourself.' },
    ]
  }

  return [
    { value: 'accept', label: 'Accept this change', description: 'Use the proposed sync action.' },
    keep,
  ]
}

function reviewed(decision: ReviewedAction | undefined) {
  return Boolean(decision?.checked && decision.choice && (decision.choice !== 'merge' || (decision.summary?.trim() && decision.description?.trim())))
}

function actionDescription(action: ReviewAction) {
  if (action.reason) return action.reason
  switch (action.type) {
    case 'create':
      return action.parentIbKey ? 'New step sub-task proposed from the IB1 document' : 'New ticket proposed from the IB1 document'
    case 'create-ecu':
      return 'New ECU ticket proposed from the IB1 document'
    case 'refresh':
      return 'Content is unchanged; only the IB1 version changed'
    case 'update-ecu':
      return 'ECU description changed in the IB1 document'
    default:
      return ''
  }
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function applySummary(file: SyncReviewReport['files'][number], decisions: Record<string, ReviewedAction> | undefined) {
  const counts = { create: 0, update: 0, link: 0, remove: 0, keep: 0 }
  for (const action of file.actions) {
    if (action.type === 'unchanged') continue
    const choice = decisions?.[action.id]?.choice
    if (choice === 'keep') counts.keep += 1
    else if (action.type === 'create' || action.type === 'create-ecu') counts.create += 1
    else if (action.type === 'remove') counts.remove += 1
    else if (action.type === 'adopt') counts.link += 1
    else counts.update += 1
  }
  return [
    counts.create && `${plural(counts.create, 'ticket')} to create`,
    counts.update && `${plural(counts.update, 'ticket')} to update`,
    counts.link && `${plural(counts.link, 'existing ticket')} to link`,
    counts.remove && `${plural(counts.remove, 'ticket')} to mark Not Relevant`,
    counts.keep && `${counts.keep} kept or skipped (no change)`,
  ].filter(Boolean).join(' · ')
}

// Display only: hints for steps that are already checked off, so an untouched review does not open with errors.
function dependencyErrors(
  file: SyncReviewReport['files'][number],
  decisions: Record<string, ReviewedAction> | undefined,
  onlyReviewed = false,
) {
  return file.actions.flatMap((action) => {
    if (!action.parentIbKey || decisions?.[action.id]?.choice === 'keep') return []
    if (onlyReviewed && !reviewed(decisions?.[action.id])) return []

    const parent = file.actions.find((candidate) => candidate.ibKey === action.parentIbKey)
    if (!parent || parent.type !== 'create') return []

    const parentDecision = decisions?.[parent.id]
    return reviewed(parentDecision) && parentDecision?.choice !== 'keep'
      ? []
      : [`${action.summary} needs its new block "${parent.summary}" accepted first.`]
  })
}

export function ReviewPage({ hidden, liveReport, onApply, onCompareAgain }: {
  hidden?: boolean
  liveReport?: SyncReviewReport
  onApply?: (approval: ReviewApprovalFile['files'][number]) => Promise<SyncResult>
  onCompareAgain?: () => void
}) {
  const [uploadedReport, setReport] = useState<SyncReviewReport | null>(null)
  const report = liveReport ?? uploadedReport
  const live = Boolean(liveReport)
  const writable = Boolean(live && onApply)
  const [confirmed, setConfirmed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState<SyncResult | null>(null)
  const [fileIndex, setFileIndex] = useState(0)
  const [actionId, setActionId] = useState('')
  const [decisions, setDecisions] = useState<Record<string, Record<string, ReviewedAction>>>({})
  const [error, setError] = useState('')
  const [fileName, setFileName] = useState('')
  const [changeFilter, setChangeFilter] = useState<ChangeFilter>('all')

  const currentFile = report?.files[fileIndex] ?? null
  const changeActions = useMemo(
    () => currentFile?.actions.filter((action) => action.type !== 'unchanged') ?? [],
    [currentFile],
  )
  const visibleActions = changeActions.filter((action) => changeFilter === 'all' || changeCategory(action) === changeFilter)
  const selectedAction =
    visibleActions.find((action) => action.id === actionId) ?? visibleActions[0] ?? null
  const totalActions = report?.files.reduce((sum, file) => sum + file.actions.filter((action) => action.type !== 'unchanged').length, 0) ?? 0
  const checkedActions = report?.files.reduce(
    (sum, file) =>
      sum + file.actions.filter((action) => action.type !== 'unchanged' && reviewed(decisions[file.reviewId]?.[action.id])).length,
    0,
  ) ?? 0
  const hasBlockers = Boolean(report?.files.some((file) => file.blockers.length))
  const dependencies = report?.files.flatMap((file) => dependencyErrors(file, decisions[file.reviewId])) ?? []
  const currentDependencies = currentFile ? dependencyErrors(currentFile, decisions[currentFile.reviewId], true) : []
  const canExport = Boolean(report && checkedActions === totalActions && !hasBlockers && !dependencies.length)
  const currentDecision = currentFile && selectedAction ? decisions[currentFile.reviewId]?.[selectedAction.id] : undefined
  const nextUnreviewed = changeActions.find(action => action.id !== selectedAction?.id && !reviewed(decisions[currentFile!.reviewId]?.[action.id]))
  const mergeIncomplete = currentDecision?.choice === 'merge'
    && (!currentDecision.summary?.trim() || !currentDecision.description?.trim())
  const reviewComplete = Boolean(report && checkedActions === totalActions && !hasBlockers && !dependencies.length)
  const remainingActions = totalActions - checkedActions
  const applyHint = hasBlockers
    ? 'Apply is unavailable until the blockers listed below are resolved in the source document or Jira.'
    : remainingActions
      ? `Check off ${plural(remainingActions, 'more decision')} to enable Apply (${checkedActions} of ${totalActions} done).`
      : dependencies.length
        ? 'Some steps belong to new blocks you chose to skip. Accept those blocks or skip their steps too.'
        : totalActions === 0
          ? 'Jira already matches this document. There is nothing to apply.'
          : ''

  async function loadFile(file: File | undefined) {
    if (!file) return

    try {
      const loaded = parseReviewReport(await file.text())
      setReport(loaded)
      setFileName(file.name)
      setFileIndex(0)
      setActionId('')
      setDecisions({})
      setChangeFilter('all')
      setError('')
    } catch (reason) {
      setReport(null)
      setError(reason instanceof Error ? reason.message : 'Unable to read review report.')
    }
  }

  function updateDecision(action: ReviewAction, update: Partial<ReviewedAction>) {
    if (!currentFile || submitting || result) return
    setConfirmed(false)

    setDecisions((current) => {
      const fileDecisions = current[currentFile.reviewId] ?? {}
      const previous = fileDecisions[action.id] ?? { choice: 'keep' as const, checked: false }

      return {
        ...current,
        [currentFile.reviewId]: {
          ...fileDecisions,
          [action.id]: { ...previous, ...update },
        },
      }
    })
  }

  function exportApprovals() {
    if (!report || !canExport) return

    downloadApprovalFile({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      files: report.files.map((file) => ({
        reviewId: file.reviewId,
        actions: decisions[file.reviewId] ?? {},
      })),
    })
  }

  async function applyDecisions() {
    if (!onApply || !currentFile || !reviewComplete || !confirmed || submitting || result) return
    setSubmitting(true)
    setError('')
    try {
      setResult(await onApply({ reviewId: currentFile.reviewId, actions: decisions[currentFile.reviewId] ?? {} }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to apply Jira changes. Compare Jira again before retrying.')
      setConfirmed(false)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="review-page" hidden={hidden} aria-label="Review Jira changes">
      <fieldset className="review-controls" disabled={submitting || Boolean(result)}>
      {!live && <TicketWorkflow stage="review" />}
      <header className="review-intro">
        <div>
          <p className="eyebrow">{live ? `Live Jira / ${writable ? 'review and apply' : 'draft review'}` : 'Your decision, every change'}</p>
          <h2>{live ? 'Review live Jira changes' : 'Review before anything changes'}</h2>
          <p>{writable
            ? 'Choose which tickets to create, keep, or merge. Check off every decision, then explicitly confirm Apply. Jira is re-read before writing.'
            : live
            ? 'Compare the data, choose what to keep, and check off each decision. These are local draft decisions only; nothing is sent to Jira.'
            : 'Load a Jira dry-run report. For every proposed change, accept it, keep the current ticket, or edit a merge. Confirm each decision before downloading approvals.'}</p>
        </div>
        {!live && <label className="review-upload">
          <span>{fileName || 'Load review report'}</span>
          <input
            type="file"
            accept=".json,application/json"
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              void loadFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
        </label>}
      </header>

      {error ? <p className="review-error" role="alert">{error}</p> : null}
      {!report ? (
        <section className="empty-state" aria-label="Waiting for a review report">
          <div>
            <span className="empty-state__mark">REVIEW</span>
            <h2>Start with a Jira review report</h2>
            <p>The XML preview alone is not a Jira comparison. Generate a report, then load it here.</p>
            <details className="review-instructions">
              <summary>How to generate a report</summary>
              <code>npm run jira:sync -- path/to/IB1.xml --parent PRDFSI-150 --report review.json</code>
            </details>
          </div>
        </section>
      ) : (
        <>
          <section className="review-summary">
            <label>
              <span>IB1 file</span>
              <select value={fileIndex} onChange={(event) => { setFileIndex(Number(event.target.value)); setActionId(''); setChangeFilter('all') }}>
                {report.files.map((file, index) => (
                  <option key={file.reviewId} value={index}>{file.ibName} v{file.version} · ECU {file.ecuId}</option>
                ))}
              </select>
            </label>
            <div><span>Checked off</span><strong>{checkedActions} / {totalActions}</strong></div>
            <progress aria-label="Review completion" value={checkedActions} max={Math.max(totalActions, 1)} />
            {live && (
              <>
                <div><span>Proposed changes</span><strong>{totalActions}</strong></div>
                <div><span>Unchanged</span><strong>{currentFile?.actions.filter(action => action.type === 'unchanged').length ?? 0}</strong></div>
                <div><span>Fetched</span><time dateTime={report.generatedAt}>{new Date(report.generatedAt).toLocaleString()}</time></div>
              </>
            )}
            <div><span>ECU in Jira</span><strong>{currentFile?.ecuKey ?? 'No match'}</strong></div>
            <details className="review-summary__id"><summary>Snapshot details</summary><code>{currentFile?.reviewId}</code></details>
            {!live && <button type="button" className="export-button" disabled={!canExport} onClick={exportApprovals}>Export approvals</button>}
          </section>

          {writable ? (
            <section className={`review-apply ${reviewComplete && totalActions ? 'is-ready' : ''}`} aria-label="Apply reviewed changes">
              <div className="review-apply__heading">
                <p className="eyebrow">Final step</p>
                <h3>Apply to Jira</h3>
                <p>Destination: <strong>PRDFSI-35 → {currentFile?.ecuKey} → Commissioning Step blocks{currentFile?.actions.some(action => action.parentIbKey) ? ' → Workaround steps' : ''}</strong></p>
              </div>
              {reviewComplete && totalActions > 0 && currentFile
                ? <p className="review-apply__summary"><strong>Ready:</strong> {applySummary(currentFile, decisions[currentFile.reviewId])}</p>
                : applyHint && <p className="review-apply__hint">{applyHint}</p>}
              <label className="review-apply__confirm">
                <input type="checkbox" checked={confirmed} disabled={!reviewComplete || totalActions === 0}
                  onChange={event => setConfirmed(event.target.checked)} />
                <span>I confirm this is the correct ECU and authorize only my checked decisions to be applied to Jira.</span>
              </label>
              <button type="button" className="export-button primary-button review-apply__button"
                disabled={!reviewComplete || !confirmed || totalActions === 0}
                onClick={() => void applyDecisions()}>
                {submitting ? 'Applying — do not close this page…' : 'Apply reviewed changes to Jira'}
              </button>
              <p className="review-apply__note">Keep/skip decisions write nothing. Removals mark tickets Not Relevant; nothing is deleted. Reviews expire after one hour.</p>
            </section>
          ) : live && <p className="review-draft-notice" role="status">
            <strong>{reviewComplete ? 'Draft review complete.' : 'Draft review only — Jira writes are disabled.'}</strong>{' '}
            {reviewComplete ? 'All decisions are checked off; nothing has been applied. ' : ''}
            Decisions and edits stay in this page session. Refreshing the comparison, changing the XML or settings,
            disconnecting, or reloading the page clears them. There is no Apply or approval export for live reviews.
          </p>}

          {hasBlockers ? (
            <div className="review-blockers" role="alert">
              <strong>{live ? 'Sync safety blockers — Apply is unavailable until these are resolved' : 'Blocked review — no approval file can be exported'}</strong>
              {report.files.filter((file) => file.blockers.length).map((file) => (
                <div key={file.reviewId}>
                  <span>{file.ibName}:</span>
                  <ul>{file.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul>
                </div>
              ))}
            </div>
          ) : null}

          {currentFile?.notes.length ? (
            <ul className="review-notes">{currentFile.notes.map((note) => <li key={note}>{note}</li>)}</ul>
          ) : null}
          {currentDependencies.length ? (
            <ul className="review-blockers" role="alert">
              {currentDependencies.map((message) => <li key={message}>{message}</li>)}
            </ul>
          ) : null}

          <div className="change-filters" role="group" aria-label="Filter proposed changes">
            {([
              ['all', 'All changes'],
              ['added', 'Added'],
              ['changed', 'Changed'],
              ['removed', 'Removed'],
            ] as const).map(([value, label]) => (
              <button
                type="button"
                key={value}
                className={`change-filter change-filter--${value}`}
                aria-pressed={changeFilter === value}
                onClick={() => { setChangeFilter(value); setActionId('') }}
              >
                {label} <strong>{value === 'all' ? changeActions.length : changeActions.filter((action) => changeCategory(action) === value).length}</strong>
              </button>
            ))}
          </div>

          <div className="review-workspace">
            <aside className="review-list" aria-label="Proposed changes">
              <h3>Proposed changes · {visibleActions.length}</h3>
              {visibleActions.map((action) => {
                const decision = decisions[currentFile!.reviewId]?.[action.id]
                return (
                  <button
                    type="button"
                    key={action.id}
                    className={`review-list__item ${selectedAction?.id === action.id ? 'is-selected' : ''}`}
                    onClick={() => setActionId(action.id)}
                  >
                    <span className={`review-kind review-kind--${action.type}`}>{actionLabel(action)}</span>
                    <strong>{action.summary}</strong>
                    <span className="review-list__key">{action.issueKey ?? action.ibKey ?? action.type}</span>
                    <span className={`review-list__state ${reviewed(decision) ? 'is-done' : ''}`}>{reviewed(decision)
                      ? `✓ Checked${live && !writable ? ' (draft)' : ''} · ${choicesFor(action).find(choice => choice.value === decision?.choice)?.label}`
                      : 'Needs your decision'}</span>
                  </button>
                )
              })}
              {!visibleActions.length ? <p>No {changeFilter === 'all' ? '' : `${changeFilter} `}changes to review.</p> : null}
            </aside>

            {selectedAction ? (
              <article className="review-detail">
                <header>
                  <div>
                    <span className={`review-kind review-kind--${selectedAction.type}`}>{actionLabel(selectedAction)}</span>
                    <h3>{selectedAction.summary}</h3>
                    <p>{actionDescription(selectedAction)}</p>
                  </div>
                  {selectedAction.issueKey ? (
                    <a href={`https://scoutmotors.atlassian.net/browse/${selectedAction.issueKey}`} target="_blank" rel="noreferrer">
                      Open {selectedAction.issueKey} ↗
                    </a>
                  ) : null}
                </header>

                {selectedAction.held ? (selectedAction.type === 'remove'
                  ? <p className="review-info">This ticket is no longer in the IB1 document. Choose <strong>Mark as Not Relevant</strong> or keep it unchanged. Tickets are never deleted.</p>
                  : <p className="review-held">Held by sync safety: {selectedAction.held}</p>) : null}

                <section className="review-decision-panel" aria-label="Choose and confirm your decision">
                    <fieldset className="review-choices">
                      <legend>1. Choose what to keep{live && !writable ? ' (draft)' : ''}</legend>
                      {choicesFor(selectedAction).map((choice) => (
                        <label key={choice.value}>
                          <input
                            type="radio"
                            name={`decision-${selectedAction.id}`}
                            value={choice.value}
                            checked={currentDecision?.choice === choice.value}
                            onChange={() =>
                              updateDecision(selectedAction, {
                                choice: choice.value,
                                checked: false,
                                ...(choice.value === 'merge'
                                  ? {
                                      summary: selectedAction.proposed?.summary ?? '',
                                      description: selectedAction.proposed?.description ?? '',
                                    }
                                  : {}),
                              })
                            }
                          />
                          <span><strong>{choice.label}</strong><small>{choice.description}</small></span>
                        </label>
                      ))}
                    </fieldset>

                    {currentDecision?.choice === 'merge' ? (
                      <div className="review-merge">
                        <label>
                          Merged summary
                          <input
                            value={currentDecision.summary ?? selectedAction.proposed?.summary ?? ''}
                            onChange={(event) => updateDecision(selectedAction, { summary: event.target.value, checked: false })}
                          />
                        </label>
                        <label>
                          Merged Jira description (wiki markup)
                          <textarea
                            rows={14}
                            value={currentDecision.description ?? selectedAction.proposed?.description ?? ''}
                            onChange={(event) => updateDecision(selectedAction, { description: event.target.value, checked: false })}
                          />
                        </label>
                      </div>
                    ) : null}

                    {mergeIncomplete && <p className="review-merge-hint">Enter both a summary and a description before checking off a merge.</p>}
                    <div className="review-decision-footer">
                    <label className="review-checkoff">
                      <input
                        type="checkbox"
                        checked={Boolean(currentDecision?.checked && (currentDecision.choice !== 'merge' || (currentDecision.summary?.trim() && currentDecision.description?.trim())))}
                        disabled={!currentDecision?.choice || Boolean(mergeIncomplete)}
                        onChange={(event) => updateDecision(selectedAction, { checked: event.target.checked })}
                      />
                      I reviewed this change and confirm my decision
                    </label>
                    <button type="button" className="export-button" disabled={!nextUnreviewed} onClick={() => {
                      if (nextUnreviewed) {
                        setChangeFilter('all')
                        setActionId(nextUnreviewed.id)
                      }
                    }}>Next unreviewed</button>
                    </div>
                </section>

                <div className="review-content-pair">
                  <section>
                    <h4>Original data · Current Jira</h4>
                    {selectedAction.current ? (
                      <>
                        <strong>{selectedAction.current.summary}</strong>
                        {selectedAction.current.status ? <span className="review-status">{selectedAction.current.status}</span> : null}
                        <pre>{selectedAction.current.description || '(No description)'}</pre>
                      </>
                    ) : <p>No existing ticket.</p>}
                  </section>
                  <section>
                    <h4>Incoming data · Proposed from IB1</h4>
                    {selectedAction.proposed ? (
                      <>
                        <strong>{selectedAction.proposed.summary}</strong>
                        {selectedAction.proposed.issueType ? (
                          <span className="review-status">
                            {selectedAction.proposed.issueType} · parent: {selectedAction.proposed.parent}
                          </span>
                        ) : null}
                        <pre>{selectedAction.proposed.description || '(No description)'}</pre>
                      </>
                    ) : <p>The block or step is no longer in the incoming IB1.</p>}
                  </section>
                </div>
              </article>
            ) : null}
          </div>

          <p className="review-safety-note">{writable
            ? 'Only accessible tickets are compared. Apply revalidates the document, Jira content and hierarchy. Any stale review is rejected before writes. Jira writes are not transactional; after a partial failure, compare again rather than replaying this review.'
            : live
            ? 'Only tickets visible to your Jira account can be compared. Draft decisions do not override sync safety blockers or held actions, and do not authorize any Jira writes. Generate a fresh CLI report to use the separate approval/apply workflow.'
            : 'The report is tied to the Jira snapshot used to create it. The CLI rechecks that snapshot before writing and refuses stale approvals.'}</p>
        </>
      )}
      </fieldset>
      {result && (
        <section className={`review-result review-result--${result.status === 'applied' ? 'success' : 'warning'}`} role={result.status === 'applied' ? 'status' : 'alert'}>
          <h3>{result.status === 'applied' ? 'Reviewed changes applied' : 'Apply incomplete — compare Jira again'}</h3>
          <p>{plural(result.outcomes.filter(outcome => outcome.ok).length, 'successful action')} · {result.errors} failed · {result.held} held. Kept or skipped tickets were not changed.</p>
          <ul className="review-result__list">{result.outcomes.map((outcome, index) => (
            <li key={index} className={outcome.ok ? 'is-ok' : 'is-failed'}>
              <span aria-hidden="true">{outcome.ok ? '✓' : '✗'}</span>
              <span>
                {outcome.ok ? 'Applied' : 'Failed'}: {outcome.summary}{' '}
                {outcome.issueKey && <a href={`https://scoutmotors.atlassian.net/browse/${outcome.issueKey}`} target="_blank" rel="noreferrer">{outcome.issueKey}</a>}
                {outcome.error && ` — ${outcome.error}`}{outcome.detail && ` — ${outcome.detail}`}
              </span>
            </li>
          ))}</ul>
          <div className="review-result__next">
            {onCompareAgain && <button type="button" className="export-button primary-button" onClick={onCompareAgain}>Compare Jira again</button>}
            <p>Compare again to verify the current Jira state. This review cannot be applied again.</p>
          </div>
        </section>
      )}
    </section>
  )
}
