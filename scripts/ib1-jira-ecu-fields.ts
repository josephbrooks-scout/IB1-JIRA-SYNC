#!/usr/bin/env node
// Copies ECU-level Jira fields onto existing IB1 block tickets. Dry run by default; --apply writes.
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { createJiraRestClient } from '../src/jira/jiraClient.ts'
import { DEFAULT_JIRA_PLAN_OPTIONS } from '../src/jira/ib1JiraPlan.ts'
import { backfillEcuFields, DEFAULT_INHERITED_ECU_FIELDS } from '../src/jira/jiraSync.ts'

const USAGE = `Usage: npm run jira:ecu-fields -- --ecu KEY [--replace-assignee] [--apply]

Fills these fields on the ECU's IB1 block tickets from the ECU ticket, only where the block field is empty:
  ${DEFAULT_INHERITED_ECU_FIELDS.join(', ')}

  --ecu KEY            Electronic Control Unit ticket, e.g. PRDFSI-78
  --replace-assignee   Also reassign blocks whose assignee differs from the ECU's (e.g. Jira's project default)
  --apply              Write the changes (default: show what would change)

Environment (or .env): JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, optional JIRA_CHILD_ISSUE_TYPE.`

const { values } = parseArgs({
  options: {
    ecu: { type: 'string' },
    'replace-assignee': { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help || !values.ecu) {
  console.log(USAGE)
  process.exit(values.help ? 0 : 1)
}

const ecuKey = values.ecu.trim().toUpperCase()

if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(ecuKey)) {
  console.error(`"${values.ecu}" is not a Jira issue key.`)
  process.exit(1)
}

if (existsSync('.env')) process.loadEnvFile('.env')

const env = process.env
const missing = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'].filter((name) => !env[name])

if (missing.length) {
  console.error(`Missing ${missing.join(', ')}. Set them in the environment or in a .env file (see .env.example).`)
  process.exit(1)
}

const api = createJiraRestClient({ baseUrl: env.JIRA_BASE_URL!, email: env.JIRA_EMAIL!, apiToken: env.JIRA_API_TOKEN! })
const ecu = await api.getIssue(ecuKey)

if (ecu?.fields.issuetype?.name !== DEFAULT_JIRA_PLAN_OPTIONS.ecuIssueType) {
  console.error(`${ecuKey} is not a visible ${DEFAULT_JIRA_PLAN_OPTIONS.ecuIssueType} ticket. Nothing was changed.`)
  process.exit(1)
}

const result = await backfillEcuFields(api, ecuKey, {
  fieldNames: DEFAULT_INHERITED_ECU_FIELDS,
  blockIssueType: env.JIRA_CHILD_ISSUE_TYPE || DEFAULT_JIRA_PLAN_OPTIONS.childIssueType,
  apply: values.apply,
  replaceFields: values['replace-assignee'] ? ['Assignee'] : [],
})

console.log(`${values.apply ? 'Updating' : 'Dry run for'} ${ecuKey} — ${ecu.fields.summary ?? ''}`)
for (const warning of result.warnings) console.log(`Warning: ${warning}.`)

let failed = 0
let changed = 0

for (const block of result.blocks) {
  if (!block.ok) {
    failed += 1
    console.log(`FAILED  ${block.key} "${block.summary}" — ${block.error}`)
  } else if (block.fields.length) {
    changed += 1
    console.log(`${values.apply ? 'UPDATED' : 'WOULD SET'} ${block.key} "${block.summary}": ${block.fields.join(', ')}`)
  }
}

console.log(`\n${result.blocks.length} IB1 block ticket(s) checked; ${changed} ${values.apply ? 'updated' : 'would be updated'}; ${failed} failed.`)
if (!values.apply && changed) console.log('Run again with --apply to write these values.')

process.exit(failed ? 1 : 0)
