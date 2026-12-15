import assert from 'node:assert/strict'
import test from 'node:test'

import { continuityDeliverableTool, type ToolDeps } from '../src/adapter/tools.ts'
import type { Command, CommandContext } from '../src/core/commands.ts'
import { dispatch } from '../src/core/commands.ts'
import type { MissionControl } from '../src/core/control.ts'
import { ctx, withClaimedTask } from './fixtures.ts'

function toolRig() {
  const world = withClaimedTask()
  let state: MissionControl = world.state
  const submitted: string[] = []
  const deps = {
    kernel: {
      read: async () => state,
      submit: async (_missionId: string, cmd: Command, commandCtx: CommandContext) => {
        submitted.push(cmd.kind)
        const result = dispatch(state, cmd, commandCtx)
        if (result.applied) state = result.state
        return result
      },
    },
    identity: async () => ctx('lead', 'lead-1'),
    defaultMissionId: () => state.missionId,
  } as unknown as ToolDeps
  const tool = continuityDeliverableTool(deps)
  return { world, tool, state: () => state, submitted }
}

const args = (taskId: string) => ({
  taskId,
  deliverableKind: 'dataset',
  uri: 'workspace/out/dataset.json',
  contentHash: 'a'.repeat(64),
  evidenceRefs: ['tool-result:fetch-1', 'workspace/raw/source.json#L1-L20'],
  evidenceKind: 'observation',
  summary: '原始抓取结果已转成正式 dataset',
})

test('continuity_deliverable 一次登记正式交付物版本并绑定证据线索', async () => {
  const rig = toolRig()
  const result = await rig.tool.execute(args(rig.world.taskId) as never, { agent: { id: 'sess-1' } } as never)
  assert.equal(result.applied, true, result.reason)
  assert.deepEqual(rig.submitted, ['artifact.registerVersion', 'artifact.attachEvidence'])
  const artifacts = Object.values(rig.state().artifacts).flat()
  assert.equal(artifacts.length, 1)
  assert.equal(artifacts[0]?.deliverableKind, 'dataset')
  assert.equal(artifacts[0]?.uri, 'workspace/out/dataset.json')
  const evidence = Object.values(rig.state().evidence)
  assert.equal(evidence.length, 2)
  assert.ok(evidence.every((item) => item.artifactId === artifacts[0]?.artifactId && item.kind === 'observation'))
})

test('continuity_deliverable 请求号稳定：超时后原样重试走内核去重，不产生第二版本或重复证据', async () => {
  const rig = toolRig()
  const first = await rig.tool.execute(args(rig.world.taskId) as never, { agent: { id: 'sess-1' } } as never)
  const retry = await rig.tool.execute(args(rig.world.taskId) as never, { agent: { id: 'sess-1' } } as never)
  assert.equal(first.applied, true)
  assert.equal(retry.applied, true)
  assert.equal(Object.values(rig.state().artifacts).flat().length, 1)
  assert.equal(Object.values(rig.state().evidence).length, 2)
})

test('continuity_deliverable 拒绝无证据交付物，避免把 raw 输出冒充正式交付物', async () => {
  const rig = toolRig()
  const result = await rig.tool.execute({ ...args(rig.world.taskId), evidenceRefs: [] } as never, { agent: { id: 'sess-1' } } as never)
  assert.equal(result.applied, false)
  assert.match(result.reason, /至少要绑定一条证据/)
  assert.equal(Object.values(rig.state().artifacts).flat().length, 0)
})
