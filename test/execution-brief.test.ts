import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { budgetPressure, pressureBucket, renderBudgetNotice, renderExecutionBrief, taskDeadlinePressure } from '../src/adapter/execution-brief.ts'
import { availability, settle } from '../src/core/budget.ts'
import { NOW, apply, req, withClaimedTask } from './fixtures.ts'

test('开工简报显式携带 deliverable-first、cohort 样本量、预算阈值与证据转交付纪律', () => {
  const { state, taskId, attemptId } = withClaimedTask()
  const task = state.tasks[taskId]!
  const attempt = state.attempts[attemptId]!
  const brief = renderExecutionBrief({ state, task, attempt, budget: availability(state) })
  assert.match(brief, /continuity-execution-brief/)
  assert.match(brief, /交付优先/)
  assert.match(brief, /source ledger \/ verification log \/ dataset \/ brief/)
  assert.match(brief, /目标样本量/)
  assert.match(brief, /tokens .* \/ calls .* \/ wall-clock/)
  assert.match(brief, /低于 25%/)
  assert.match(brief, /低于 10%/)
  assert.match(brief, /raw JSON\/HTML 只是证据输入/)
  assert.match(brief, /continuity_deliverable/)
  assert.match(brief, /verified facts、partial coverage、403\/challenge\/blocker/)
})

test('预算可用量计入 operation wall-clock 与治理 wall-clock，并在耗尽时点名 wallClock', () => {
  const { state } = withClaimedTask()
  const limited = {
    ...state,
    budgetLimits: { ...state.budgetLimits, maxWallClockMs: 10_000 },
    budget: { ...state.budget, wallClockMs: 4_000, governanceWallClockMs: 5_000 },
  }
  const before = availability(limited)
  assert.equal(before.wallClockAvailable, 1_000)
  assert.deepEqual(before.blockedBy, [])

  const exhausted = availability({ ...limited, budget: { ...limited.budget, wallClockMs: 6_000 } })
  assert.equal(exhausted.wallClockAvailable, 0)
  assert.ok(exhausted.blockedBy.includes('wallClock'))
})

test('settle 记账 wall-clock；operation receipt 未自报时按 operation 起止推导', () => {
  const direct = settle(
    { ...withClaimedTask().state.budget, wallClockMs: 100, reservations: [] },
    'op_direct',
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, calls: 1, wallClockMs: 250 },
  )
  assert.equal(direct.wallClockMs, 350)

  let { state, taskId } = withClaimedTask()
  state = apply(state, {
    kind: 'operation.intent',
    requestId: req(),
    taskId,
    operationKind: 'browser.batch',
    target: 'https://example.com',
    intent: 'fetch evidence',
    idempotencyKey: 'idem-wall-clock',
    retryable: false,
  })
  const operationId = Object.keys(state.operations)[0]!
  const startedAt = state.operations[operationId]!.startedAt
  const receiptAt = startedAt + 7_000
  state = apply(state, {
    kind: 'operation.receipt',
    requestId: req(),
    operationId,
    status: 'succeeded',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, calls: 1 },
  }, { actorId: 'lead-1', role: 'lead', now: receiptAt })
  assert.equal(state.budget.wallClockMs, 7_000)
})

test('预算压力按最低剩余维度降档，25/10 两档文案都要求停止扩张并诚实 partial', () => {
  const { state, taskId, attemptId } = withClaimedTask()
  const constrained = {
    ...state,
    budgetLimits: { ...state.budgetLimits, maxTotalTokens: 100, maxModelCalls: 4000, maxWallClockMs: 120 * 60 * 60 * 1000 },
    budget: { ...state.budget, inputTokens: 80 },
  }
  const budget = availability(constrained)
  const pressure = budgetPressure(constrained, budget)
  assert.equal(pressure.dimension, 'tokens')
  assert.equal(pressureBucket(pressure), 25)
  const notice = renderBudgetNotice({ task: constrained.tasks[taskId]!, attempt: constrained.attempts[attemptId]!, budget, pressure, bucket: 25 })
  assert.match(notice, /continuity-budget-notice/)
  assert.match(notice, /禁止扩大范围或发起新 batch/)
  assert.match(notice, /partial/)

  const critical = pressureBucket({ ratio: 0.08, dimension: 'wallClock' })
  assert.equal(critical, 10)
})


test('派单 deadline 参与预算压力并在开工简报中显式给出剩余时间', () => {
  const { state, taskId, attemptId } = withClaimedTask()
  const deadlineAt = NOW + 10 * 60_000
  const plan = {
    dispatchId: 'dsp-deadline',
    taskId,
    attemptId,
    createdAt: NOW,
    deadlineAt,
  } as unknown as (typeof state.dispatches)[string]
  const withDeadline = { ...state, dispatches: { ...state.dispatches, [plan.dispatchId]: plan } }
  const now = NOW + 8 * 60_000
  const deadline = taskDeadlinePressure(withDeadline, taskId, attemptId, now)
  assert.ok(deadline)
  assert.equal(deadline.remainingMs, 2 * 60_000)
  assert.ok(Math.abs(deadline.ratio - 0.2) < 1e-9)

  const brief = renderExecutionBrief({ state: withDeadline, task: withDeadline.tasks[taskId]!, attempt: withDeadline.attempts[attemptId]!, budget: availability(withDeadline), now })
  assert.match(brief, /派单截止剩余约 2min/)
  assert.match(brief, /dsp-deadline/)

  const pressure = budgetPressure(withDeadline, availability(withDeadline), deadline)
  assert.equal(pressure.dimension, 'deadline')
  assert.equal(pressureBucket(pressure), 25)
  const notice = renderBudgetNotice({ task: withDeadline.tasks[taskId]!, attempt: withDeadline.attempts[attemptId]!, budget: availability(withDeadline), pressure, bucket: 25 })
  assert.match(notice, /deadline/)
  assert.match(notice, /派单截止剩余约 2min/)
})

test('执行简报与预算压力提醒都接在装配路径上', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(source, /renderExecutionBrief\(/)
  assert.match(source, /inject\.call\(invocation\.agent/)
  assert.match(source, /taskDeadlinePressure\(state, task\.taskId, attempt\.attemptId/)
  assert.match(source, /budgetPressure\(state, budget, deadline\)/)
  assert.match(source, /renderBudgetNotice\(/)
  assert.match(source, /messages: \[\.\.\.decision\.messages, notice\]/)
  assert.match(source, /offBudgetPreStep\(\)/)
})
