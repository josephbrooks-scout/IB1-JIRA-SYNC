import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DOMParser } from '@xmldom/xmldom'
import { buildJiraTicketPlan, ecuIdFromSummary, type JiraPlanOptions, type XmlNode } from '../src/jira/ib1JiraPlan.ts'
import { escapeWiki, ticketWikiDescription, toJiraCsv, toJiraWikiMarkup, toManualReviewCsv, toPlanJson } from '../src/jira/exporters.ts'

const fixture = readFileSync(new URL('./fixtures/ib1-jira-sample.xml', import.meta.url), 'utf8')

function parse(xml: string): XmlNode {
  return new DOMParser().parseFromString(xml, 'text/xml') as unknown as XmlNode
}

// Most tests cover the step-level detail, so they use step mode; block mode (the default) has its own tests.
function plan(options: Partial<JiraPlanOptions> = {}) {
  return buildJiraTicketPlan(parse(fixture), 'ib1-jira-sample.xml', { granularity: 'step', ...options })
}

describe('buildJiraTicketPlan', () => {
  it('reads document and ECU metadata', () => {
    const result = plan()

    expect(result.source).toMatchObject({ ibName: '0099_Test_ECU', version: '2.0', releaseDate: '2026-01-15' })
    expect(result.ecu.ecuId).toBe('0099')
    expect(result.ecu.fields['Diagnostic Address']).toBe('0x0099')
    expect(result.ecu.slaves).toEqual([{ name: 'Test Sensor', ecuId: '00A1' }])
    expect(result.ecu.lookupJql).toBe(
      'project = PRDFSI AND issuetype = "Electronic Control Unit" AND "Diag Address" ~ "0099"',
    )
  })

  it('creates one ticket per step and a single ticket for blocks without steps', () => {
    const result = plan()

    expect(result.stats).toMatchObject({ procedures: 1, blocks: 4, standardBlocks: 1, blocksWithSteps: 3, steps: 6 })
    expect(result.tickets.map((ticket) => ticket.summary)).toEqual([
      'SFD unlock',
      '[ECU Reset] ECU Reset [1101]',
      '[ECU Reset] Wartezeit',
      '[button_worker_check] Press button',
      '[button_worker_check] read_data: Button [0x1841]',
      '[button_worker_check] read_data: Button [0x1841] (2)',
      '[coding (LHD)] write coding',
    ])
    expect(result.warnings.some((warning) => warning.includes('repeated'))).toBe(true)
  })

  it('uses ECU-scoped UUID sync keys', () => {
    const keys = plan().tickets.map((ticket) => ticket.ibKey)

    expect(keys[0]).toBe('ib1:0099:block-std')
    expect(keys[1]).toBe('ib1:0099:step-reset')
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('folds loops into step context and branches into notes, not tickets', () => {
    const result = plan()
    const loopStep = result.tickets.find((ticket) => ticket.sourceId === 'step-read')!

    expect(loopStep.fields['Runs inside']).toBe('Request result (poll 100 ms, timeout 5000 ms)')
    expect(loopStep.fields.Action).toBe('REST POST /api/v1/tasks/buds/read_data')
    expect(result.tickets.some((ticket) => ticket.sourceId === 'hmi-abort')).toBe(false)

    const notes = loopStep.sections.find((section) => section.title === 'Conditional handling')

    expect(notes).toMatchObject({ kind: 'list' })
    expect(JSON.stringify(notes)).toContain('Abort button actuated')
  })

  it('resolves VALUE-REF wait times and describes UDS services', () => {
    const result = plan()
    const reset = result.tickets.find((ticket) => ticket.sourceId === 'step-reset')!
    const wait = result.tickets.find((ticket) => ticket.sourceId === 'step-wait')!

    expect(reset.fields.Action).toBe('UDS 0x11 ECU Reset')
    expect(reset.labels).toEqual(['ib1', 'ecu-0099', 'optional', 'ib1-step'])
    expect(JSON.stringify(wait.sections)).toContain('2500 (block parameter \\"wait_after_reset\\")')
  })

  it('labels HMI steps and standard blocks', () => {
    const result = plan({ extraLabels: ['Mule', 'VFF'] })

    expect(result.tickets[0].labels).toEqual(['ib1', 'ecu-0099', 'standard-block', 'Mule', 'VFF', 'ib1-block'])
    expect(result.tickets[3]).toMatchObject({ kind: 'hmi-step' })
    expect(result.tickets[3].labels).toContain('hmi')
    expect(result.tickets[3].fields.Action).toBe('HMI: Press the window button')
  })

  it('distinguishes base/BBR blocks from normal blocks using XML metadata, not names or color', () => {
    const result = buildJiraTicketPlan(parse(fixture), 'sample.xml')
    const blocks = result.tickets.filter(ticket => ticket.kind === 'block')
    expect(blocks.filter(ticket => ticket.labels.includes('standard-block')).map(ticket => ticket.sourceId)).toEqual(['block-std'])
    expect(result.stats.blocks - result.stats.standardBlocks).toBe(3)
    expect(blocks.find(ticket => ticket.sourceId === 'block-std')?.fields['Standard block']).toContain('yes')
    expect(blocks.find(ticket => ticket.sourceId === 'block-reset')?.fields['Standard block']).toBe('no')
  })

  it.each([
    ['0099_Test_ECU', '0099'], ['IB1_00a1_Sensor', '00A1'], ['0x0044 EPS', '0044'],
    ['PH ECU', ''], ['00990_Not_an_address', ''], ['Controller 2026', ''],
  ])('recognizes diagnostic address prefixes in %s', (summary, expected) => {
    expect(ecuIdFromSummary(summary)).toBe(expected)
  })

  it('creates only block tickets by default, with the step details in each block description', () => {
    const result = buildJiraTicketPlan(parse(fixture), 'ib1-jira-sample.xml')
    const blocks = result.tickets.filter((ticket) => ticket.kind === 'block')

    expect(result.options.granularity).toBe('block')
    expect(result.tickets.length).toBe(blocks.length)
    expect(blocks.find((ticket) => ticket.summary === 'ECU Reset')?.sections).toContainEqual({ kind: 'heading', title: 'Step 1: ECU Reset [1101]' })
  })

  it('creates one block ticket and nested step tickets in Block + steps mode', () => {
    const result = buildJiraTicketPlan(parse(fixture), 'ib1-jira-sample.xml', { granularity: 'nested' })

    const blocks = result.tickets.filter((ticket) => ticket.kind === 'block')
    const steps = result.tickets.filter((ticket) => ticket.kind !== 'block')

    expect(blocks.map((ticket) => ticket.summary)).toEqual([
      'SFD unlock',
      'ECU Reset',
      'button_worker_check',
      'coding (LHD)',
    ])
    expect(blocks[2].fields.Steps).toBe('3')
    expect(steps).toHaveLength(6)
    expect(steps.every((ticket) => ticket.issueType === 'Workaround')).toBe(true)
    expect(steps.every((ticket) => ticket.parentIbKey === ticket.blockKey)).toBe(true)
  })

  it('puts every step with its full detail into the block ticket description', () => {
    const tickets = plan({ granularity: 'block' }).tickets
    const reset = tickets.find((ticket) => ticket.summary === 'ECU Reset')!
    const button = tickets.find((ticket) => ticket.summary === 'button_worker_check')!
    const wiki = ticketWikiDescription(button)

    expect(wiki).toContain('*ECU name:* 0099_Test_ECU')
    expect(reset.sections.filter((section) => section.kind === 'heading').map((section) => section.title)).toEqual([
      'Step 1: ECU Reset [1101]',
      'Step 2: Wartezeit',
    ])
    expect(JSON.stringify(reset.sections)).toContain('2500 (block parameter \\"wait_after_reset\\"')
    expect(wiki).toContain('h4. Steps\n||\\#||Step||Action||Runs inside||')
    expect(wiki).toContain('----\nh3. Step 2: read_data: Button \\[0x1841\\]')
    expect(wiki).toContain('*Runs inside:* Request result (poll 100 ms, timeout 5000 ms)')
    expect(wiki).toContain('{code:json}')
    expect(wiki).toContain('Abort button actuated')
    expect(wiki.indexOf('h3. Step 1: Press button')).toBeLessThan(wiki.indexOf('h3. Step 2'))
  })

  it('falls back to the name prefix and position keys when ids are missing', () => {
    const result = buildJiraTicketPlan(
      parse(
        '<IB-1><NAME>0123_No_Diag</NAME><PROCEDURES><PROCEDURE><NAME>P</NAME><BLOCK><NAME>B</NAME></BLOCK></PROCEDURE></PROCEDURES></IB-1>',
      ),
      'x.xml',
    )

    expect(result.ecu.ecuId).toBe('0123')
    expect(result.tickets[0].ibKey).toBe('ib1:0123:path:p/block-b')
    expect(result.warnings).toHaveLength(2)
  })

  it('rejects documents without an IB-1 root', () => {
    expect(() => buildJiraTicketPlan(parse('<html><body/></html>'), 'x.html')).toThrow(/IB-1 root/)
  })

  it('walks nested procedure groups and includes the group path in block details', () => {
    const result = buildJiraTicketPlan(
      parse(`
        <IB-1>
          <NAME>0001_Engine</NAME>
          <PROCEDURES>
            <PROCEDURE id="procedure">
              <NAME>Engine tests</NAME>
              <GROUP id="group">
                <NAME>Commissioning</NAME>
                <BLOCKS>
                  <BLOCK id="block"><NAME>Warm up</NAME></BLOCK>
                  <GROUP id="nested-group">
                    <NAME>Nested checks</NAME>
                    <BLOCKS><BLOCK id="nested-block"><NAME>Pressure test</NAME></BLOCK></BLOCKS>
                  </GROUP>
                </BLOCKS>
              </GROUP>
            </PROCEDURE>
          </PROCEDURES>
        </IB-1>
      `),
      'nested-groups.xml',
    )

    expect(result.stats).toMatchObject({ procedures: 1, blocks: 2, tickets: 2 })
    expect(result.tickets.map((ticket) => ticket.summary)).toEqual(['Warm up', 'Pressure test'])
    expect(result.tickets[0].fields.Group).toBe('Commissioning')
    expect(result.tickets[1].fields.Group).toBe('Commissioning > Nested checks')
    expect(result.tickets[1].path).toContain('Nested checks')
  })

  it('includes device steps and production adjustments (ignored DTCs) with their LAS', () => {
    const result = buildJiraTicketPlan(
      parse(`
        <IB-1>
          <NAME>8145_Climatronic</NAME>
          <PRODUCTION-ADJUSTMENTS>
            <IGNORED-DTCS>
              <IGNORED-DTC id="dtc">
                <DTC-TI>B1234F0</DTC-TI>
                <ERRORCODE>Sensor fault</ERRORCODE>
                <STATUS-OF-DTC>passive</STATUS-OF-DTC>
                <AREA>ZP8</AREA>
                <LAS>12A</LAS>
                <TNR>All</TNR>
                <SW-V>0100</SW-V>
                <SW-V>0101</SW-V>
                <END-DATE>EOP</END-DATE>
                <START-DATE>2025-07-22</START-DATE>
                <REASON>Product</REASON>
              </IGNORED-DTC>
            </IGNORED-DTCS>
          </PRODUCTION-ADJUSTMENTS>
          <PROCEDURES>
            <PROCEDURE id="procedure">
              <NAME>P</NAME>
              <BLOCK id="block">
                <NAME>Wait for system</NAME>
                <STEPS>
                  <DEVICE-STEP id="device-step">
                    <NAME>Feedback from system</NAME>
                    <DEVICE-PARAMETERS>
                      <DEVICE-PARAMETER id="device-parameter"><KEY>timeout</KEY><VALUE>30</VALUE></DEVICE-PARAMETER>
                    </DEVICE-PARAMETERS>
                  </DEVICE-STEP>
                </STEPS>
              </BLOCK>
            </PROCEDURE>
          </PROCEDURES>
        </IB-1>
      `),
      'device.xml',
    )
    const blockWiki = ticketWikiDescription(result.tickets[0])

    expect(result.stats.steps).toBe(1)
    expect(blockWiki).toContain('|1|Feedback from system|Device: timeout| |')
    expect(blockWiki).toContain('*Step type:* Device step (IB device)')
    expect(blockWiki).toContain('h4. Device parameters\n||Key||Description||Datatype||Value||Default Value||\n|timeout| | |30| |')
    expect(toJiraWikiMarkup(result.ecu.sections)).toContain(
      '|B1234F0|Sensor fault|passive|ZP8|12A|All|0100, 0101| |2025-07-22|EOP| | |Product|',
    )
  })

  describe('IB1 documents covering several ECUs', () => {
    const multiEcu = (stepTag = 'MRR_FrCe') => buildJiraTicketPlan(
      parse(`
        <IB-1 version="1.2">
          <NAME>81xx_Radarbelt</NAME>
          <DIAG-INFOS>
            <DIAG-INFO><DESC>MRR Front Center</DESC><ECU-ID>8178</ECU-ID></DIAG-INFO>
            <DIAG-INFO><DESC>SRR Front Left</DESC><ECU-ID>8109</ECU-ID></DIAG-INFO>
          </DIAG-INFOS>
          <PROCEDURES>
            <PROCEDURE id="p">
              <NAME>Commissioning Radar belt</NAME>
              <BLOCK id="flash"><NAME>flash_and_config</NAME></BLOCK>
              <BLOCK id="activate">
                <NAME>Activation of the Production Mode</NAME>
                <PARAMETERS>
                  <PARAMETER id="p1"><KEY>P_mode</KEY><DESC>[${stepTag}]: Activate</DESC><DEFAULT>active</DEFAULT></PARAMETER>
                  <PARAMETER id="p2"><KEY>P_mode</KEY><DESC>[SRR_FrLe]: Activate</DESC><DEFAULT>active</DEFAULT></PARAMETER>
                </PARAMETERS>
                <STEPS>
                  <STEP id="s1"><NAME>[${stepTag}]: Activate Production Mode</NAME></STEP>
                  <STEP id="s2"><NAME>[SRR_FrLe]: Activate Production Mode</NAME></STEP>
                </STEPS>
              </BLOCK>
              <BLOCK id="other-only">
                <NAME>Side calibration</NAME>
                <STEPS><STEP id="s3"><NAME>[SRR_FrLe]: Calibrate</NAME></STEP></STEPS>
              </BLOCK>
            </PROCEDURE>
          </PROCEDURES>
        </IB-1>
      `),
      'radar.xml',
    )

    it('keeps only the first ECU\'s steps and lists everything else on the manual review sheet', () => {
      const result = multiEcu()
      const activation = result.tickets.find((ticket) => ticket.summary === 'Activation of the Production Mode')!
      const description = ticketWikiDescription(activation)

      expect(result.reviewReasons).toEqual([])
      expect(result.tickets.map((ticket) => ticket.summary)).toEqual(['flash_and_config', 'Activation of the Production Mode'])
      expect(description).toContain('MRR_FrCe\\]: Activate Production Mode')
      expect(description).not.toContain('SRR_FrLe')
      expect(description.match(/\|P_mode\|/g)).toHaveLength(1)
      expect(result.manualReview.map((item) => [item.ecuId, item.block, item.step])).toEqual([
        ['All', 'flash_and_config', ''],
        ['All', 'Side calibration', ''],
        ['8109', 'Activation of the Production Mode', '[SRR_FrLe]: Activate Production Mode'],
        ['8109', 'Side calibration', '[SRR_FrLe]: Calibrate'],
      ])
      expect(result.warnings[0]).toMatch(/covers 2 ECUs \(8178, 8109\)\. Only ECU 8178 \(MRR Front Center\)/)
      expect(toManualReviewCsv(result).split('\r\n')).toHaveLength(5)
    })

    it('blocks syncing when no step can be matched to the ECU', () => {
      expect(multiEcu('MRR_Unknown').reviewReasons[0]).toMatch(/no step is tagged for ECU 8178 \(\[mrr_frce\]\)/)
    })
  })
})

describe('exporters', () => {
  it('escapes Jira wiki markup but keeps URLs and snake_case readable', () => {
    expect(escapeWiki('read_data *bold* [x] {y} a|b')).toBe('read_data \\*bold\\* \\[x\\] \\{y\\} a\\|b')
    expect(escapeWiki('see http://host/api/read_data now')).toBe('see http://host/api/read_data now')
    expect(escapeWiki('- item\n# heading')).toBe('\\- item\n\\# heading')
  })

  it('renders descriptions with tables, code and the sync key', () => {
    const ticket = plan().tickets.find((item) => item.sourceId === 'step-read')!
    const wiki = ticketWikiDescription(ticket)

    expect(wiki).toContain('h4. REST request')
    expect(wiki).toContain('{code:json}\n{\n  "data": {')
    expect(wiki).toContain('{{ib1:0099:step-read}}')
  })

  it('writes a Jira CSV with a new ECU parent row', () => {
    const csv = toJiraCsv(plan())
    const lines = csv.split('\r\n')

    expect(lines[0]).toMatch(/^"Issue Id","Parent Id","Parent","Summary","Issue Type","Description","IB1 Key","Labels"/)
    expect(lines[1]).toMatch(/^"1","","","0099_Test_ECU","Electronic Control Unit"/)
    expect(csv).toContain('"2","1","","SFD unlock","Commissioning Step"')
  })

  it('nests step subtasks under their block rows in Jira CSV', () => {
    const nestedPlan = buildJiraTicketPlan(parse(fixture), 'ib1-jira-sample.xml', { granularity: 'nested' })
    const csv = toJiraCsv(nestedPlan)

    expect(csv).toContain('"3","1","","ECU Reset","Commissioning Step"')
    expect(csv).toContain('"4","3","","[ECU Reset] ECU Reset [1101]","Workaround"')
  })

  it('links CSV rows to an existing ECU ticket when given', () => {
    const csv = toJiraCsv(plan({ ecuIssueKey: 'PRDFSI-150', childIssueType: 'Task' }))

    expect(csv).not.toContain('"Electronic Control Unit"')
    expect(csv).toContain('"2","","PRDFSI-150","SFD unlock","Task"')
  })

  it('exports JSON with wiki descriptions', () => {
    const json = JSON.parse(toPlanJson(plan()))

    expect(json.mode).toBe('dry-run')
    expect(json.tickets).toHaveLength(7)
    expect(json.tickets[0].descriptionWiki).toContain('h4. Block parameters')
  })

  it('writes block conditions, LAS, area and IBNZ from the IB Editor', () => {
    const reset = plan({ granularity: 'block' }).tickets.find((ticket) => ticket.summary === 'ECU Reset')!
    const wiki = ticketWikiDescription(reset)

    expect(wiki).toContain('*LAS:* \\+12A')
    expect(wiki).toContain('*Area:* No Recommendation')
    expect(wiki).toContain('*IBNZ VSI \\[s\\]:* 0.1')
    expect(wiki).toContain('h4. Conditions\n*Build up conditions:* Voltage ok\n*General conditions:* vehicle speed < 2km/h\n*Manual operations:* yes')
    expect(wiki).not.toContain('Conditions dependencies')
  })

  it('keeps commissioning time on the applicable blocks, not the ECU', () => {
    for (const granularity of ['block', 'step'] as const) {
      const result = plan({ granularity })
      expect(toJiraWikiMarkup(result.ecu.sections)).not.toContain('IBNZ')
      const unlock = result.tickets.find((ticket) => ticket.sourceId === 'block-std')!
      expect(ticketWikiDescription(unlock)).toContain('h4. Commissioning time (IBNZ)\n*IBNZ VSI \\[s\\]:* 0.25')
      expect(ticketWikiDescription(unlock)).not.toContain('per seat ECU')
      const reset = result.tickets.find((ticket) => ticket.sourceId === (granularity === 'block' ? 'block-reset' : 'step-reset'))!
      expect(ticketWikiDescription(reset)).toContain('h4. Commissioning time (IBNZ)\n*IBNZ VSI \\[s\\]:* 0.1')
      const untimed = result.tickets.find((ticket) => ticket.blockName === 'button_worker_check')!
      expect(ticketWikiDescription(untimed)).not.toContain('Commissioning time (IBNZ)')
    }
  })

  it('writes block parameters with the IB Editor columns, including the description', () => {
    const wiki = ticketWikiDescription(plan({ granularity: 'block' }).tickets[0])

    expect(wiki).toContain('||Key||Description||Datatype||Value||Default Value||Parameter Type||Changeable||')
    expect(wiki).toContain('|unlock_type|Specifies how the ECU is unlocked. \\\\ FST - production unlock|string|FST| |input|yes|')
  })
})
