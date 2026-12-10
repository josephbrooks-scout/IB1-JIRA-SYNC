import { SHARED_REVIEW_ECU_ID, type JiraTicketPlan } from './ib1JiraPlan.ts'

export function ManualReviewPanel({ plan, onDownload }: { plan: JiraTicketPlan; onDownload: () => void }) {
  const groups = new Map<string, { label: string; count: number }>()

  plan.manualReview.forEach((item) => {
    const label = item.ecuId === SHARED_REVIEW_ECU_ID
      ? 'Shared blocks (created under this ECU only)'
      : `ECU ${item.ecuId}${item.ecuName ? ` (${item.ecuName})` : ''}`
    const group = groups.get(item.ecuId) ?? { label, count: 0 }

    group.count += 1
    groups.set(item.ecuId, group)
  })

  return (
    <section className="jira-manual-review" aria-label="Manual review sheet">
      <div className="jira-manual-review__head">
        <div>
          <strong>Manual review sheet: {plan.manualReview.length} item(s)</strong>
          <p>
            This IB1 covers several ECUs. Only ECU {plan.ecu.ecuId}'s steps become tickets; the items below must be
            looked over by hand.
          </p>
        </div>
        <button className="export-button" type="button" onClick={onDownload}>
          Download review sheet (CSV)
        </button>
      </div>
      <ul>
        {Array.from(groups, ([ecuId, group]) => (
          <li key={ecuId}>
            {group.label}: <strong>{group.count}</strong>
          </li>
        ))}
      </ul>
      <details>
        <summary>Show all items</summary>
        <div className="jira-manual-review__table">
          <table>
            <thead>
              <tr>
                <th>ECU</th>
                <th>Block</th>
                <th>Step</th>
                <th>Why</th>
              </tr>
            </thead>
            <tbody>
              {plan.manualReview.map((item, index) => (
                <tr key={index}>
                  <td>{item.ecuId === SHARED_REVIEW_ECU_ID ? 'Shared' : item.ecuId}</td>
                  <td>{item.block}</td>
                  <td>{item.step || '—'}</td>
                  <td>{item.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  )
}
