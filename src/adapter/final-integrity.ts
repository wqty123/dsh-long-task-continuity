import type { BudgetAvailability } from '../core/budget.ts'
import type { ClosureGap } from '../core/completion.ts'
import type { SessionEventLike } from '../rotation/facts.ts'

export interface FinalTextObservation {
  readonly turn: number
  readonly text: string
  readonly interrupted: boolean
}

interface ContentBlockLike {
  readonly type?: unknown
  readonly text?: unknown
}

/**
 * 本会话内每个 assistant/message 的轻量账本。
 *
 * `agent/turn-stopping` 不带最终文本，而读会话历史在宿主上是 deprecated 面；
 * 因此这里只消费本插件已经订阅的 `session/event`。带 tool-call 的 assistant/message
 * 不是最终答复，但也照文本记账也无害：后续真正的最终消息会覆盖它。
 */
export class FinalTextLedger {
  private readonly rows = new Map<string, FinalTextObservation>()

  observe(sessionId: string, event: SessionEventLike): boolean {
    if (event.type !== 'assistant/message') return false
    const data = event.data as {
      readonly turn?: unknown
      readonly interrupted?: unknown
      readonly message?: { readonly content?: unknown }
    }
    if (typeof data.turn !== 'number' || !Number.isSafeInteger(data.turn)) return false
    const content = Array.isArray(data.message?.content) ? (data.message.content as readonly ContentBlockLike[]) : []
    const text = content
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('\n')
    this.rows.set(sessionId, { turn: data.turn, text, interrupted: data.interrupted === true })
    return true
  }

  finalFor(sessionId: string, turn: number): FinalTextObservation | undefined {
    const row = this.rows.get(sessionId)
    return row !== undefined && row.turn === turn ? row : undefined
  }

  forget(sessionId: string): void {
    this.rows.delete(sessionId)
  }

  clear(): void {
    this.rows.clear()
  }
}

function objectHasToolCallShape(value: unknown, depth = 0): boolean {
  if (depth > 3 || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((item) => objectHasToolCallShape(item, depth + 1))
  const row = value as Record<string, unknown>
  const hasToolName = ['tool', 'toolName', 'tool_name', 'function', 'functionName', 'function_name', 'name'].some((key) => typeof row[key] === 'string')
  const hasArguments = ['arguments', 'args', 'parameters', 'input'].some((key) => row[key] !== undefined)
  if (hasToolName && hasArguments) return true
  if (typeof row.type === 'string' && /tool|function/u.test(row.type) && (hasToolName || hasArguments)) return true
  return Object.values(row).some((item) => objectHasToolCallShape(item, depth + 1))
}

function stripCodeFence(text: string): string {
  const fence = /^```[^\n]*\n/u.exec(text)
  if (fence === null) return text
  return text.slice(fence[0].length).replace(/\n```\s*$/u, '')
}

/**
 * 识别“最终答复不是答复，而是被序列化出来的工具调用”。
 *
 * 只在 turn-stopping 处用，且每轮最多补救一次；误报的代价比放任一整轮假完成低。
 * 合法工具调用块不会走到这里——它们会让 loop 继续执行工具，而不是触发 turn-stopping。
 */
export function looksLikeSerializedToolCall(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  if (/^<\s*(?:tool[_-]?call|function[_-]?call|invoke|tool)\b/iu.test(trimmed)) return true
  if (/^(?:TOOL[_ -]?CALL|CALL[_ -]?TOOL)\s*[:：]/iu.test(trimmed) && /(?:arguments|parameters|input|tool)/iu.test(trimmed)) return true

  const unfenced = stripCodeFence(trimmed).trim()
  if (!unfenced.startsWith('{') && !unfenced.startsWith('[')) return false
  try {
    return objectHasToolCallShape(JSON.parse(unfenced))
  } catch {
    // 模型常把工具调用输出成半截 JSON。此时不要求可解析，只要求文本主体同时出现工具名与参数键。
    const head = unfenced.slice(0, 1600)
    return /"(?:tool|toolName|tool_name|function|functionName|function_name|name)"\s*:/u.test(head)
      && /"(?:arguments|args|parameters|input)"\s*:/u.test(head)
  }
}

/** 只把“整份交付已经完成”的表述当作需要收口审查；普通进展汇报不算。 */
export function claimsCompletion(text: string): boolean {
  if (/(?:尚未|未完成|部分完成|partial|not complete|not done|incomplete)/iu.test(text)) return false
  const english = /\b(?:task|work|objective|mission|deliverable)?\s*(?:is\s+)?(?:complete|completed|done|finished)\b/iu.test(text)
  const chinese = /(?:任务|工作|目标|交付).{0,8}(?:已完成|完成了|完成)|(?:全部|整体).{0,4}完成|(?:已完成交付|交付完成)/u.test(text)
  return english || chinese
}

function bounded(items: readonly string[], limit: number): readonly string[] {
  return items.length <= limit ? items : [...items.slice(0, limit), `…另有 ${items.length - limit} 项`]
}

/** 把 closureGaps 翻译成人能执行的收尾清单；空清单返回空数组。 */
export function closureGapLines(gaps: ClosureGap): string[] {
  const lines: string[] = []
  if (gaps.unregisteredArtifacts.length > 0) lines.push(`未登记/仍草稿的产物：${bounded(gaps.unregisteredArtifacts, 4).join('、')}`)
  if (gaps.openOperations.length > 0) lines.push(`操作结果未定：${bounded(gaps.openOperations, 4).join('、')}`)
  if (gaps.missingCheckpoint) lines.push('当前 Attempt 尚无 checkpoint')
  if (gaps.unverifiedSubmits.length > 0) lines.push(`已提交但待验收：${bounded(gaps.unverifiedSubmits, 4).join('、')}`)
  if (gaps.openObligations.length > 0) lines.push(`未闭环承诺：${bounded(gaps.openObligations, 4).join('、')}`)
  if (gaps.openChallenges.length > 0) lines.push(`未决质疑：${bounded(gaps.openChallenges, 4).join('、')}`)
  if (gaps.unconfirmedDeliveries.length > 0) lines.push(`交付未获处理确认：${bounded(gaps.unconfirmedDeliveries, 4).join('、')}`)
  if (gaps.staleBasis) lines.push('存在待传播的依据撤回：当前结论的依据新鲜度未确认')
  return lines
}

export interface FinalIntegrityInput {
  readonly finalText: string
  readonly gaps: ClosureGap
  /** 任务已进入 submitted/completed 或最终文本自称完成时才用缺口拦截；平常进展轮不拦。 */
  readonly completionAttention: boolean
  readonly recoveryCount: number
  readonly maxRecoverySteps: number
  readonly budget?: BudgetAvailability
}

export type FinalIntegrityDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'steer'; readonly reason: string; readonly prompt: string }

export function decideFinalIntegrity(input: FinalIntegrityInput): FinalIntegrityDecision {
  const malformed = input.finalText.trim().length === 0 || looksLikeSerializedToolCall(input.finalText)
  const attention = input.completionAttention || claimsCompletion(input.finalText)
  const gaps = attention ? closureGapLines(input.gaps) : []
  if (!malformed && gaps.length === 0) return { kind: 'none' }
  if (input.recoveryCount >= input.maxRecoverySteps) return { kind: 'none' }

  const reason = malformed ? 'malformed-final' : 'open-closure-gaps'
  const lines = [
    '[[continuity-final-integrity]]',
    malformed
      ? '本轮最终答复为空或疑似把工具调用序列化成了文本；这不能算交付。'
      : '本轮正在声称完成/进入交付，但台账仍有未闭环缺口；不能按“完成”收尾。',
    ...(gaps.length === 0 ? [] : ['未闭环缺口：', ...gaps.map((line) => `- ${line}`)]),
    input.budget === undefined
      ? '预算读数不可用：不要扩大任务范围。'
      : `预算剩余约 ${input.budget.tokensAvailable} tokens / ${input.budget.callsAvailable} 次模型调用 / ${Math.floor(input.budget.wallClockAvailable / 60_000)} 分钟 wall-clock：只做必要收尾，不要扩大范围。`,
    '下一步只做收口：登记 checkpoint/证据/产物/承诺，或明确哪些项无法完成并登记 blocker/obligation；然后给用户一份诚实最终答复。',
    '禁止把 JSON/XML 形式的工具调用当作最终答复输出；禁止在缺口未说明时声称任务已完成。若只能部分完成，明确写 partial、已验证事实、剩余缺口与下一步。',
  ]
  return { kind: 'steer', reason, prompt: lines.join('\n') }
}
