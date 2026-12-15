import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

import {
  FinalTextLedger,
  claimsCompletion,
  closureGapLines,
  decideFinalIntegrity,
  looksLikeSerializedToolCall,
} from '../src/adapter/final-integrity.ts'
import { closureGaps } from '../src/core/completion.ts'
import type { ClosureGap } from '../src/core/completion.ts'
import { asLead, readyTask, submittedTask, withSubmittedTask } from './discipline-fixtures.ts'

const emptyGaps: ClosureGap = {
  unregisteredArtifacts: [],
  openOperations: [],
  missingCheckpoint: false,
  unverifiedSubmits: [],
  openObligations: [],
  openChallenges: [],
  unconfirmedDeliveries: [],
  staleBasis: false,
}

const openGaps: ClosureGap = {
  ...emptyGaps,
  missingCheckpoint: true,
  openObligations: ['obl_1 owner=lead stage=running'],
}

const testBudget = { tokensAvailable: 1000, callsAvailable: 2, wallClockAvailable: 30 * 60_000, retryAvailable: 1, mailboxAvailable: 10, blockedBy: [] }

test('序列化工具调用识别：JSON、半截 JSON 与 XML 包装都算畸形最终答复', () => {
  assert.equal(looksLikeSerializedToolCall('{"name":"dsh_browser_open","arguments":{"url":"https://example.com"}}'), true)
  assert.equal(looksLikeSerializedToolCall('{"tool":"run_code","parameters":{"code":"…"'), true)
  assert.equal(looksLikeSerializedToolCall('<tool_call name="dsh_browser_open"><arguments>{}</arguments></tool_call>'), true)
  assert.equal(looksLikeSerializedToolCall('```json\n[{"name":"x","input":{}}]\n```'), true)
})

test('序列化工具调用识别：普通答复与普通 JSON 交付物不误伤', () => {
  assert.equal(looksLikeSerializedToolCall('已完成。报告在 reports/final.md。'), false)
  assert.equal(looksLikeSerializedToolCall('{"summary":"done","files":["reports/final.md"]}'), false)
  assert.equal(looksLikeSerializedToolCall(''), false)
})

test('完成声称识别：强完成句触发，进展与 partial 不触发', () => {
  assert.equal(claimsCompletion('任务已完成，证据如下。'), true)
  assert.equal(claimsCompletion('The task is completed.'), true)
  assert.equal(claimsCompletion('完成第一步后我继续检查。'), false)
  assert.equal(claimsCompletion('部分完成，剩余 blocker 已登记。'), false)
})

test('decideFinalIntegrity：普通进展轮即使有缺口也不拦截', () => {
  const decision = decideFinalIntegrity({
    finalText: '已完成第一轮侦察，接下来继续实现。',
    gaps: openGaps,
    completionAttention: false,
    recoveryCount: 0,
    maxRecoverySteps: 1,
    budget: testBudget,
  })
  assert.equal(decision.kind, 'none')
})

test('decideFinalIntegrity：自称完成且台账有缺口时给有界收口 steering', () => {
  const decision = decideFinalIntegrity({
    finalText: '任务已完成。',
    gaps: openGaps,
    completionAttention: false,
    recoveryCount: 0,
    maxRecoverySteps: 1,
    budget: testBudget,
  })
  assert.equal(decision.kind, 'steer')
  if (decision.kind !== 'steer') return
  assert.equal(decision.reason, 'open-closure-gaps')
  assert.match(decision.prompt, /未闭环缺口/)
  assert.match(decision.prompt, /obl_1/)
  assert.match(decision.prompt, /1000 tokens \/ 2 次/)
  assert.match(decision.prompt, /不要扩大范围/)
  assert.match(decision.prompt, /partial/)
})

test('decideFinalIntegrity：空最终答复或序列化工具调用总是拦截，但每轮次数有界', () => {
  for (const finalText of ['', '{"name":"x","arguments":{}}']) {
    const decision = decideFinalIntegrity({
      finalText,
      gaps: emptyGaps,
      completionAttention: false,
      recoveryCount: 0,
      maxRecoverySteps: 1,
    })
    assert.equal(decision.kind, 'steer')
    if (decision.kind === 'steer') assert.equal(decision.reason, 'malformed-final')
  }
  const capped = decideFinalIntegrity({
    finalText: '',
    gaps: emptyGaps,
    completionAttention: false,
    recoveryCount: 1,
    maxRecoverySteps: 1,
  })
  assert.equal(capped.kind, 'none')
})

test('closureGapLines 只列真实缺口并限制数量', () => {
  const lines = closureGapLines({
    ...emptyGaps,
    unregisteredArtifacts: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
    missingCheckpoint: true,
  })
  assert.equal(lines.length, 2)
  assert.match(lines[0] ?? '', /另有 1 项/)
  assert.equal(lines[1], '当前 Attempt 尚无 checkpoint')
})

test('FinalTextLedger 按 turn 记录最终文本并只在同轮返回', () => {
  const ledger = new FinalTextLedger()
  assert.equal(ledger.observe('s1', { type: 'assistant/message', seq: 7, data: { turn: 3, message: { content: [{ type: 'text', text: 'final' }] } } }), true)
  assert.equal(ledger.finalFor('s1', 3)?.text, 'final')
  assert.equal(ledger.finalFor('s1', 4), undefined)
  assert.equal(ledger.observe('s1', { type: 'tool/call', seq: 8, data: {} }), false)
  ledger.forget('s1')
  assert.equal(ledger.finalFor('s1', 3), undefined)
})


test('closureGaps 的 unverifiedSubmits 只算本任务，不拿无关任务的待验收状态误伤', () => {
  const first = withSubmittedTask()
  const secondReady = readyTask(first.state)
  const secondSubmitted = submittedTask(secondReady.state, secondReady.taskId, asLead())
  assert.deepEqual(closureGaps(secondSubmitted, first.taskId).unverifiedSubmits, [first.taskId])
  assert.deepEqual(closureGaps(secondSubmitted, secondReady.taskId).unverifiedSubmits, [secondReady.taskId])
})

test('final-integrity 接线：宿主 turn-stopping 口、final 文本账本与收口判定都在装配路径上', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(source, /on\('agent\/turn-stopping'/)
  assert.match(source, /finalTexts\.observe\(sessionId, event\)/)
  assert.match(source, /closureGaps\(state, task\.taskId\)/)
  assert.match(source, /decideFinalIntegrity\(/)
  assert.doesNotMatch(source, /kind: 'plugin', plugin: name/)
  assert.match(source, /source: \{ kind: name \} as never/)
})
