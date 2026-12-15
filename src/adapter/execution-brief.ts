import type { BudgetAvailability } from '../core/budget.ts'
import type { MissionControl } from '../core/control.ts'
import type { Attempt, Task } from '../core/entities.ts'

function wallClockMinutes(ms: number): string {
  return `${Math.floor(ms / 60_000)}min`
}

/** 模型可直接执行的预算行；wall-clock 不可见时不能编。 */
export function budgetLine(budget: BudgetAvailability): string {
  return `tokens ${budget.tokensAvailable} / calls ${budget.callsAvailable} / wall-clock ${wallClockMinutes(budget.wallClockAvailable)}`
}

export interface DeadlinePressure {
  readonly deadlineAt: number
  readonly remainingMs: number
  readonly ratio: number
  readonly dispatchId: string
}

/**
 * 任务级外部截止时间只认派单里显式登记的 `deadlineAt`；插件不猜 benchmark runner 的硬超时。
 * 分母用派单登记点到截止点的窗口，分子是当前剩余时间；attempt 开始晚了只会更小，不会被重置宽限。
 */
export function taskDeadlinePressure(state: MissionControl, taskId: string, attemptId: string | undefined, now: number): DeadlinePressure | undefined {
  const plans = Object.values(state.dispatches)
    .filter((item) => item.taskId === taskId && item.deadlineAt !== undefined)
    .sort((left, right) => {
      const attemptScore = Number(right.attemptId === attemptId) - Number(left.attemptId === attemptId)
      return attemptScore !== 0 ? attemptScore : right.createdAt - left.createdAt
    })
  const plan = plans[0]
  if (plan?.deadlineAt === undefined) return undefined
  const total = Math.max(1, plan.deadlineAt - plan.createdAt)
  const remainingMs = plan.deadlineAt - now
  return { deadlineAt: plan.deadlineAt, remainingMs, ratio: remainingMs / total, dispatchId: plan.dispatchId }
}

function deadlineLine(deadline: DeadlinePressure | undefined): string | undefined {
  if (deadline === undefined) return undefined
  return `派单截止剩余约 ${wallClockMinutes(Math.max(0, deadline.remainingMs))}（deadline=${new Date(deadline.deadlineAt).toISOString()}，dispatch=${deadline.dispatchId}）`
}

/**
 * 开工简报：把 deliverable-first、cohort 样本量、预算阈值与 evidence→deliverable 路线
 * 在执行权签发那一刻送到模型面前。它不是验收结论，也不能替代外部 benchmark executor
 * 的硬超时；它能把长任务最容易失控的四条纪律变成开工时的显式上下文。
 */
export function renderExecutionBrief(input: {
  readonly state: MissionControl
  readonly task: Task
  readonly attempt: Attempt
  readonly budget: BudgetAvailability
  readonly now?: number
}): string {
  const criteria = input.task.criteria.map((item) => item.text).filter((item) => item.trim().length > 0)
  const deadline = taskDeadlinePressure(input.state, input.task.taskId, input.attempt.attemptId, input.now ?? Date.now())
  const deadlineText = deadlineLine(deadline)
  const budgetText = deadlineText === undefined
    ? `预算当前剩余约 ${budgetLine(input.budget)}`
    : `${deadlineText}；预算当前剩余约 ${budgetLine(input.budget)}`
  return [
    '[[continuity-execution-brief]]',
    `任务 ${input.task.taskId}「${input.task.title}」已由 ${input.attempt.actorId} 开工（attempt=${input.attempt.attemptId}）。`,
    '执行纪律：',
    '1. 交付优先：立即建立正式交付物骨架（按任务需要采用 source ledger / verification log / dataset / brief），探索过程中持续增量写入；raw JSON/HTML 只是证据输入，不是交付物。',
    '2. 样本先定量：在扩大抓取/验证前写下目标样本量与覆盖边界；达到目标即停止扩张。要发起新 batch 时，先说明现有样本为什么不足。',
    `3. ${budgetText}。预算当前剩余约 ${budgetLine(input.budget)}。任一预算/截止维度低于 25% 后禁止扩大范围或发起新 batch；低于 10% 后只做 finalize partial。`,
    '4. 每批原始结果尽快用 continuity_deliverable 转为结构化 source-ledger/dataset/verification-log/brief 并绑定证据，再写 checkpoint；不要让 shell/bash 成为无台账的时间黑洞。',
    criteria.length === 0 ? '5. 验收判据未登记：先补验收口径，或在 checkpoint 里明确说明为什么只能 partial。' : `5. 验收判据：${criteria.join('；')}`,
    '最终答复必须如实区分 verified facts、partial coverage、403/challenge/blocker 与 unresolved gaps；禁止空 final 或把序列化工具调用当 final。',
  ].join('\n')
}

export interface BudgetPressure {
  readonly ratio: number
  readonly dimension: 'tokens' | 'calls' | 'wallClock' | 'deadline'
  readonly remainingMs?: number
}

/** 最低剩余比例；派单 deadline 只在显式登记后参与，缺失时不把未知当充足。 */
export function budgetPressure(state: MissionControl, budget: BudgetAvailability, deadline?: DeadlinePressure): BudgetPressure {
  const rows: BudgetPressure[] = [
    { ratio: state.budgetLimits.maxTotalTokens === 0 ? 0 : budget.tokensAvailable / state.budgetLimits.maxTotalTokens, dimension: 'tokens' },
    { ratio: state.budgetLimits.maxModelCalls === 0 ? 0 : budget.callsAvailable / state.budgetLimits.maxModelCalls, dimension: 'calls' },
    { ratio: state.budgetLimits.maxWallClockMs === 0 ? 0 : budget.wallClockAvailable / state.budgetLimits.maxWallClockMs, dimension: 'wallClock' },
  ]
  if (deadline !== undefined) rows.push({ ratio: deadline.ratio, dimension: 'deadline', remainingMs: deadline.remainingMs })
  return rows.sort((left, right) => left.ratio - right.ratio)[0] ?? { ratio: 0, dimension: 'tokens' }
}

/** 100=充足，25=收口预警，10=只允许 finalize。预算只会变少，因此按降档触发一次。 */
export function pressureBucket(pressure: BudgetPressure): 100 | 25 | 10 {
  if (pressure.ratio <= 0.1) return 10
  if (pressure.ratio <= 0.25) return 25
  return 100
}

export function renderBudgetNotice(input: {
  readonly task: Task
  readonly attempt: Attempt
  readonly budget: BudgetAvailability
  readonly pressure: BudgetPressure
  readonly bucket: 25 | 10
}): string {
  const action = input.bucket === 10
    ? '只允许 finalize partial：停止新探索/新 batch，立即整理已验证事实、证据引用、缺口与 blocker。'
    : '进入收口预警：禁止扩大范围或发起新 batch；只允许完成已开始的必要验证，并把证据增量写入交付物。'
  const deadline = input.pressure.dimension === 'deadline' && input.pressure.remainingMs !== undefined
    ? `；派单截止剩余约 ${wallClockMinutes(Math.max(0, input.pressure.remainingMs))}`
    : ''
  return [
    '[[continuity-budget-notice]]',
    `任务 ${input.task.taskId} 预算最低剩余维度为 ${input.pressure.dimension}（约 ${Math.max(0, Math.floor(input.pressure.ratio * 100))}%）${deadline}；当前剩余 ${budgetLine(input.budget)}。`,
    action,
    '若无法完成，最终答复必须明确 partial、已验证事实、403/challenge/blocker 与 unresolved gaps。',
  ].join('\n')
}
