import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import type { SyncReviewReport } from '../../src/jira/review.ts'

const root = resolve(import.meta.dirname, '../..')
const dist = resolve(root, 'dist')
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as { version: string }
const localOrigin = 'http://localhost:5184'
const publicOrigin = 'https://preview.example.test'
const report: SyncReviewReport = {
  schemaVersion: 1,
  generatedAt: '2026-11-12T14:00:00Z',
  files: [{
    reviewId: 'browser-test-review',
    file: 'ib1-jira-sample.xml',
    ibName: '0099_Test_ECU',
    version: '2.0',
    ecuId: '0099',
    ecuKey: 'PRDFSI-90',
    blockers: [],
    notes: [],
    actions: [
      {
        id: 'block', type: 'create', summary: 'Reviewed block', ibKey: 'ib1:0099:block',
        proposed: { summary: 'Reviewed block', description: 'Block instructions' },
      },
      {
        id: 'step', type: 'create', summary: 'Reviewed step', ibKey: 'ib1:0099:step',
        parentIbKey: 'ib1:0099:block',
        proposed: { summary: 'Reviewed step', description: 'Step instructions' },
      },
    ],
  }],
}

async function openApp(page: Page, origin: string, review = report, canApply = true) {
  const errors: string[] = []
  const requests: Array<{ path: string; body: unknown }> = []
  page.on('pageerror', error => errors.push(error.message))
  // Serve the production bundle without touching an existing local Jira server or the network.
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) throw new Error(`Unexpected external request: ${url.origin}`)
    if (url.pathname.startsWith('/api/')) {
      requests.push({ path: url.pathname, body: request.method() === 'POST' ? request.postDataJSON() : null })
      if (url.pathname === '/api/jira/session') {
        await route.fulfill({ json: { connected: true, authMode: 'api-token', canApply } })
      } else if (url.pathname === '/api/jira/hierarchy') {
        await route.fulfill({ json: {
          rootKey: 'PRDFSI-35', fetchedAt: report.generatedAt,
          issues: [{
            key: 'PRDFSI-90',
            fields: { summary: '0099_Test_ECU', issuetype: { name: 'Electronic Control Unit' } },
          }, {
            key: 'PRDFSI-91',
            fields: { summary: '00A1_Other_ECU', issuetype: { name: 'Electronic Control Unit' } },
          }],
        } })
      } else if (url.pathname === '/api/jira/compare') {
        await route.fulfill({ json: review })
      } else if (url.pathname === '/api/jira/apply') {
        await route.fulfill({ json: {
          status: 'applied', ecuKey: 'PRDFSI-90', errors: 0, held: 0,
          outcomes: [{ type: 'create', summary: 'Reviewed block', issueKey: 'PRDFSI-200', ok: true }],
        } })
      } else if (url.pathname === '/api/offline-baseline') {
        await route.fulfill({ json: { available: false } })
      } else {
        await route.fulfill({ status: 404, json: { error: 'No local baseline configured.' } })
      }
      return
    }
    const path = resolve(dist, `.${url.pathname === '/' ? '/index.html' : url.pathname}`)
    if (!path.startsWith(`${dist}${sep}`)) throw new Error('Invalid production asset path')
    const contentTypes: Record<string, string> = {
      '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.svg': 'image/svg+xml', '.png': 'image/png',
    }
    await route.fulfill({ body: await readFile(path), contentType: contentTypes[extname(path)] })
  })
  await page.goto(origin)
  await expect(page.getByRole('heading', { name: 'IB1 Jira Tickets', exact: true })).toBeVisible()
  return { errors, requests }
}

async function loadXml(page: Page) {
  await page.locator('.jira-setup input[type=file]').setInputFiles(resolve(root, 'tests/fixtures/ib1-jira-sample.xml'))
  await expect(page.getByRole('region', { name: 'Planned tickets', exact: true })).toBeVisible()
}

test('public production preview, export, comparison and invalid-file recovery', async ({ page }) => {
  const { errors, requests } = await openApp(page, publicOrigin)
  await expect(page.getByText(`IB1 Jira Tickets v${version}`, { exact: true })).toBeVisible()
  await expect(page.getByText('Preview · files stay in your browser', { exact: true })).toBeVisible()
  await loadXml(page)
  await expect(page.locator('.jira-ticket')).toHaveCount(4)
  await expect(page.getByRole('region', { name: 'Local Jira connection' })).toHaveCount(0)
  await page.getByText('Download ticket plan', { exact: true }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export JSON', exact: true }).click()
  const exported = await download
  const path = await exported.path()
  expect(path).not.toBeNull()
  const plan = JSON.parse(await readFile(path!, 'utf8'))
  expect(plan.tickets).toHaveLength(4)
  expect(plan.options.granularity).toBe('block')
  expect(plan.source.version).toBe('2.0')
  await page.getByRole('link', { name: 'Compare IB1 versions' }).click()
  await page.locator('.compare-view input[type=file]').nth(0).setInputFiles(resolve(root, 'samples/baseline.xml'))
  await page.locator('.compare-view input[type=file]').nth(1).setInputFiles(resolve(root, 'samples/new-version.xml'))
  await expect(page.getByRole('region', { name: 'Differences', exact: true })).toBeVisible()
  const diffDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export report', exact: true }).click()
  const diffPath = await (await diffDownload).path()
  const diff = JSON.parse(await readFile(diffPath!, 'utf8'))
  expect(diff.comparisonMode).toBe('native')
  expect(diff.totals.added).toBeGreaterThan(0)
  expect(diff.totals.changed).toBeGreaterThan(0)
  await page.getByRole('link', { name: 'Back to Jira tickets' }).click()
  await page.locator('.jira-setup input[type=file]').setInputFiles({
    name: 'invalid.xml', mimeType: 'application/xml', buffer: Buffer.from('<wrong/>'),
  })
  await expect(page.getByText('This XML has no IB-1 root element.', { exact: true })).toBeVisible()
  await loadXml(page)
  expect(requests.some(request => request.path.startsWith('/api/jira/'))).toBe(false)
  expect(errors).toEqual([])
})

test('local review requires checked decisions, valid dependencies and explicit confirmation', async ({ page }) => {
  const { errors, requests } = await openApp(page, localOrigin)
  await loadXml(page)
  await page.getByRole('combobox', { name: 'Live Jira ECU', exact: true }).selectOption('PRDFSI-90')
  await page.getByRole('button', { name: 'Compare XML with live Jira', exact: true }).click()
  const review = page.getByRole('region', { name: 'Review Jira changes', exact: true }).filter({ hasText: 'Review live Jira changes' })
  const apply = review.getByRole('button', { name: 'Apply reviewed changes to Jira', exact: true })
  const checked = review.getByRole('checkbox', { name: 'I reviewed this change and confirm my decision', exact: true })
  await expect(apply).toBeDisabled()
  await expect(review.getByText('Check off 2 more decisions to enable Apply (0 of 2 done).', { exact: true })).toBeVisible()
  await expect(review.getByText(/needs its new block/)).toHaveCount(0)
  await review.getByRole('radio', { name: 'Skip new ticket', exact: false }).check()
  await checked.check()
  await review.getByRole('button', { name: /Added Reviewed step/ }).click()
  await review.getByRole('radio', { name: 'Use incoming data', exact: false }).check()
  await checked.check()
  await expect(apply).toBeDisabled()
  await expect(review.getByText(/needs its new block/)).toBeVisible()
  await review.getByRole('button', { name: /Added Reviewed block/ }).click()
  await review.getByRole('radio', { name: 'Use incoming data', exact: false }).check()
  await expect(checked).not.toBeChecked()
  await checked.check()
  await expect(apply).toBeDisabled()
  await expect(review.getByText('2 tickets to create')).toBeVisible()
  await review.getByRole('checkbox', { name: /I confirm this is the correct ECU/ }).check()
  await expect(apply).toBeEnabled()
  expect(requests.filter(request => request.path === '/api/jira/apply')).toHaveLength(0)
  await apply.click()
  await expect(page.getByRole('heading', { name: 'Reviewed changes applied', exact: true })).toBeVisible()
  await expect(apply).toBeDisabled()
  expect(requests.filter(request => request.path === '/api/jira/apply')).toEqual([{
    path: '/api/jira/apply',
    body: { reviewId: 'browser-test-review', actions: {
      block: { choice: 'accept', checked: true },
      step: { choice: 'accept', checked: true },
    } },
  }])
  await review.getByRole('button', { name: 'Compare Jira again', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Reviewed changes applied', exact: true })).toHaveCount(0)
  await expect(apply).toBeDisabled()
  expect(requests.filter(request => request.path === '/api/jira/compare')).toHaveLength(2)
  expect(errors).toEqual([])
})

test('suggests the matching ECU and blocks comparison with a mismatched diagnostic address', async ({ page }) => {
  const { requests } = await openApp(page, localOrigin)
  await loadXml(page)
  const destination = page.getByRole('combobox', { name: 'Live Jira ECU', exact: true })
  const compare = page.getByRole('button', { name: 'Compare XML with live Jira', exact: true })
  await expect(compare).toBeDisabled()
  await page.getByRole('button', { name: 'Select matching ECU PRDFSI-90', exact: true }).click()
  await expect(destination).toHaveValue('PRDFSI-90')
  await expect(page.getByText(/PRDFSI-90 matches the document’s diagnostic address 0099/)).toBeVisible()
  await expect(compare).toBeEnabled()
  await destination.selectOption('PRDFSI-91')
  await expect(page.getByText(/PRDFSI-91 has diagnostic address 00A1, but this document is ECU 0099/)).toBeVisible()
  await expect(compare).toBeDisabled()
  expect(requests.some(request => request.path === '/api/jira/compare')).toBe(false)
})

test('file-level blockers cannot be approved in the local browser', async ({ page }) => {
  const blocked: SyncReviewReport = {
    ...report, files: [{ ...report.files[0], blockers: ['Missing stable XML identity.'] }],
  }
  await openApp(page, localOrigin, blocked)
  await loadXml(page)
  await page.getByRole('combobox', { name: 'Live Jira ECU', exact: true }).selectOption('PRDFSI-90')
  await page.getByRole('button', { name: 'Compare XML with live Jira', exact: true }).click()
  await expect(page.getByText('Missing stable XML identity.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Apply reviewed changes to Jira', exact: true })).toBeDisabled()
  await expect(page.getByRole('checkbox', { name: /I confirm this is the correct ECU/ })).toBeDisabled()
})

test('read-only token mode permits draft review but exposes no Apply or approval export', async ({ page }) => {
  const { requests } = await openApp(page, localOrigin, report, false)
  await loadXml(page)
  await page.getByRole('combobox', { name: 'Live Jira ECU', exact: true }).selectOption('PRDFSI-90')
  await page.getByRole('button', { name: 'Compare XML with live Jira', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Review live Jira changes', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Apply reviewed changes to Jira', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Export approvals', exact: true })).toHaveCount(0)
  expect(requests.some(request => request.path === '/api/jira/apply')).toBe(false)
})

test('CLI review exports only checked decisions and resets check-off after merge edits', async ({ page }) => {
  await openApp(page, publicOrigin)
  await page.getByRole('link', { name: '3 Review changes', exact: true }).click()
  await page.locator('.review-upload input[type=file]').setInputFiles({
    name: 'review.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report)),
  })
  const review = page.getByRole('region', { name: 'Review Jira changes', exact: true })
  const exportButton = review.getByRole('button', { name: 'Export approvals', exact: true })
  const checked = review.getByRole('checkbox', { name: 'I reviewed this change and confirm my decision', exact: true })
  await expect(exportButton).toBeDisabled()
  await review.getByRole('radio', { name: 'Merge and edit', exact: false }).check()
  await checked.check()
  await review.getByRole('textbox', { name: 'Merged summary', exact: true }).fill('Team-reviewed block')
  await expect(checked).not.toBeChecked()
  await checked.check()
  await review.getByRole('button', { name: /Added Reviewed step/ }).click()
  await review.getByRole('radio', { name: 'Use incoming data', exact: false }).check()
  await checked.check()
  const download = page.waitForEvent('download')
  await exportButton.click()
  const path = await (await download).path()
  const approval = JSON.parse(await readFile(path!, 'utf8'))
  expect(approval.schemaVersion).toBe(1)
  expect(approval.files).toEqual([{
    reviewId: 'browser-test-review',
    actions: {
      block: { choice: 'merge', checked: true, summary: 'Team-reviewed block', description: 'Block instructions' },
      step: { choice: 'accept', checked: true },
    },
  }])
})
