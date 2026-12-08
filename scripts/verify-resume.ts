#!/usr/bin/env node
/**
 * adc-001 · migration resume verification harness.
 *
 * Executes the acceptance scenario requested by the operator:
 *
 *   1. Run a deterministic shard migration with TWO consecutive interruptions.
 *      - Interruption #1 after S0/S1 are confirmed (boundary = S1).
 *      - Resume from that boundary; confirmed prefix is never rewritten.
 *      - Interruption #2 after S2/S3 are confirmed (boundary = S3, which
 *        overwrites the active pointer while the checkpoint source is kept).
 *      - At the second interruption the target node count is changed
 *        (4 -> 3 in the baseline run); the new topology passes the capacity
 *        gate before the final resume writes S4/S5.
 *      - Final recovery is digest-verified against the input checkpoint.
 *   2. Re-run the same scenario with MODIFIED parameters (6 nodes / 96 GB ->
 *      2 nodes / 96 GB) as a brand-new run record; the baseline record is
 *      never touched.
 *   3. Negative control: a parameter change that makes the tail topology
 *      infeasible (1 node / 40 GB for 96 GB of tail shards) must block the
 *      resume at the capacity gate with zero new writes.
 *
 * Every run gets its own immutable directory under records/runs/RUN-XXXX-*
 * (files are created with exclusive 'wx' flags), one append-only line is
 * added to records/index.jsonl, and a Chinese markdown report is rendered.
 * Re-running this script allocates NEW run ids; history is never overwritten.
 *
 * Run:  node scripts/verify-resume.ts   (or: npm run verify)
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { allocateShards, seedShards } from '../src/domain.ts'
import {
  MigrationSession,
  buildTopology,
  summarizeCheckpoint,
  validateTopology,
  tryPlanPlacement,
  createScenarioClock,
  shardWeight,
  type BoundaryCheckpoint,
  type CapacityReport,
  type CheckpointSource,
  type Clock,
  type RecoveryResult,
  type ShardSpec,
  type TopologyVersion,
  type WriteRecord,
} from '../src/migration.ts'

// ---------------------------------------------------------------------------
// Paths / small utilities
// ---------------------------------------------------------------------------

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptDir, '..')
const recordsDir = process.env.RECORDS_DIR
  ? path.resolve(process.cwd(), process.env.RECORDS_DIR)
  : path.join(projectRoot, 'records')
const runsDir = path.join(recordsDir, 'runs')
const stateRoot = path.join(recordsDir, 'suites')

const suiteId = `suite-${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`
const SCENARIO_CLOCK_START = '2026-12-08T09:41:03.000Z'

interface Check {
  name: string
  ok: boolean
  detail: string
}

const suiteChecks: Check[] = []
const outputLines: string[] = []

function emit(line = ''): void {
  outputLines.push(line)
  console.log(line)
}

function check(name: string, condition: boolean, detail = ''): Check {
  const result: Check = { name, ok: Boolean(condition), detail }
  suiteChecks.push(result)
  emit(`${result.ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${detail}` : ''}`)
  return result
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

/** Create a file exclusively: historical run artifacts can never be overwritten. */
function writeImmutable(file: string, content: string): void {
  ensureDir(path.dirname(file))
  try {
    fs.writeFileSync(file, content, { flag: 'wx' })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      throw new Error(`refusing to overwrite historical artifact: ${file}`)
    }
    throw error
  }
}

function writeJsonImmutable(file: string, value: unknown): void {
  writeImmutable(file, `${JSON.stringify(value, null, 2)}\n`)
}

function nextRunId(): string {
  ensureDir(runsDir)
  const max = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => /^RUN-(\d+)-/.exec(entry.name)?.[1])
    .filter((value): value is string => Boolean(value))
    .map((value) => Number(value))
    .reduce((acc, value) => Math.max(acc, value), 0)
  return `RUN-${String(max + 1).padStart(4, '0')}`
}

// ---------------------------------------------------------------------------
// Scenario specification
// ---------------------------------------------------------------------------

interface ScenarioSpec {
  slug: string
  title: string
  expectedConclusion: 'RECOVERY_OK' | 'BLOCKED_CAPACITY'
  initialNodes: number
  initialCapacityGb: number
  changedNodes: number
  changedCapacityGb: number
  /** Confirmed prefix length at interruption #1 (S0..). */
  boundary1Length: number
  /** Confirmed prefix length at interruption #2 (S0..). */
  boundary2Length: number
  parametersNote: string
}

const SPECS: ScenarioSpec[] = [
  {
    slug: 'baseline-two-interruptions',
    title: '基线场景：连续两次中断，第二次中断后节点数 4 → 3',
    expectedConclusion: 'RECOVERY_OK',
    initialNodes: 4,
    initialCapacityGb: 128,
    changedNodes: 3,
    changedCapacityGb: 128,
    boundary1Length: 2,
    boundary2Length: 4,
    parametersNote: '目标 v1：4 节点 × 128 GB；第二次中断后改参为目标 v2：3 节点 × 128 GB（仅承载未确认尾部 S4/S5）',
  },
  {
    slug: 'param-rescale-tight-capacity',
    title: '改参复验：节点 6 → 2，单节点容量收紧为 96 GB',
    expectedConclusion: 'RECOVERY_OK',
    initialNodes: 6,
    initialCapacityGb: 96,
    changedNodes: 2,
    changedCapacityGb: 96,
    boundary1Length: 2,
    boundary2Length: 4,
    parametersNote: '参数修改：初始目标 6 节点 × 96 GB（每分片独占节点）；第二次中断后改为 2 节点 × 96 GB 承载尾部 S4/S5（42 + 54 GB）',
  },
  {
    slug: 'capacity-guard-blocked',
    title: '容量闸门负例：改参为 1 节点 × 40 GB，尾部 96 GB 无法放入',
    expectedConclusion: 'BLOCKED_CAPACITY',
    initialNodes: 4,
    initialCapacityGb: 128,
    changedNodes: 1,
    changedCapacityGb: 40,
    boundary1Length: 2,
    boundary2Length: 4,
    parametersNote: '参数修改：第二次中断后目标 v2 仅 1 节点 × 40 GB；剩余 S4(42 GB)+S5(54 GB) 超出容量，恢复必须被容量闸门拦截且不得产生新写入',
  },
]

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------

interface CapacityCheckRecord {
  stage: string
  at: string
  topologyVersion: string
  ok: boolean
  report?: CapacityReport
  error?: { code: string; message: string; details?: unknown }
}

interface RewriteProbe {
  shardId: string
  blockedByCode: string
  message: string
}

interface InterruptionRecord {
  index: 1 | 2
  at: string
  failurePhase: string
  reason: string
  confirmedShardIds: string[]
  boundaryShardId: string | null
  confirmedCount: number
  remainingShardIds: string[]
  targetTopologyVersion: string
  stateFile: string
  remainingManifest: RemainingManifest
  topologyChangeAfter?: {
    fromVersion: string
    toVersion: string
    fromNodeCount: number
    toNodeCount: number
    capacityGb: number
    capacityOk: boolean
  }
}

interface RemainingManifestEntry {
  shardId: string
  weightGb: number
  bytes: number
  optimizerBytes: number
  tensorHash: string
  plannedNodeId: string | null
  topologyVersion: string
}

interface RemainingManifest {
  boundaryShardId: string | null
  confirmedCount: number
  remainingCount: number
  entries: RemainingManifestEntry[]
}

interface RunRecord {
  schema: 'adc001.migration-run/v1'
  runId: string
  suiteId: string
  slug: string
  title: string
  recordedAt: string
  scenarioClockStart: string
  params: ScenarioSpec
  conclusion: 'RECOVERY_OK' | 'BLOCKED_CAPACITY' | 'FAILED'
  sourceTopology: TopologyVersion
  inputCheckpoint: CheckpointSource
  targetTopologyVersions: TopologyVersion[]
  capacityChecks: CapacityCheckRecord[]
  interruptions: InterruptionRecord[]
  boundarySnapshots: BoundaryCheckpoint[]
  rewriteProbes: RewriteProbe[]
  writeLedger: WriteRecord[]
  eventStream: Array<{ phase: string; seq: number; type: string; at: string; message: string; shardId?: string; topologyVersion?: string }>
  stateSummary: {
    confirmedShardIds: string[]
    confirmedCount: number
    totalShards: number
    progressPercent: number
    remainingShardIds: string[]
    boundaryShardId: string | null
    lastFailurePhase: string | null
  }
  recovery: RecoveryResult | null
  guard?: {
    blockedStage: string
    planError?: { code: string; message: string; details?: unknown }
    gateReport?: CapacityReport
    writesAfterBlock: number
  }
  assertions: Check[]
  artifacts: Record<string, string>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function remainingManifest(
  boundary: BoundaryCheckpoint,
  topology: TopologyVersion,
  shards: ShardSpec[],
): RemainingManifest {
  const confirmed = new Set(boundary.confirmedShardIds)
  const entries: RemainingManifestEntry[] = shards
    .filter((shard) => !confirmed.has(shard.id))
    .map((shard) => {
      const node = topology.nodes.find((candidate) => candidate.shardIds.includes(shard.id))
      return {
        shardId: shard.id,
        weightGb: shardWeight(shard),
        bytes: shard.bytes,
        optimizerBytes: shard.optimizerBytes,
        tensorHash: shard.tensorHash,
        plannedNodeId: node?.id ?? null,
        topologyVersion: topology.version,
      }
    })
  return {
    boundaryShardId: boundary.boundaryShardId,
    confirmedCount: boundary.confirmedShardIds.length,
    remainingCount: entries.length,
    entries,
  }
}

function collectEvents(session: MigrationSession, phase: string): RunRecord['eventStream'] {
  return session.eventsLog.map((event) => ({
    phase,
    seq: event.seq,
    type: event.type,
    at: event.at,
    message: event.message,
    shardId: event.shardId,
    topologyVersion: event.topologyVersion,
  }))
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

// ---------------------------------------------------------------------------
// One full scenario execution
// ---------------------------------------------------------------------------

function runScenario(spec: ScenarioSpec, indexInSuite: number): RunRecord {
  const runId = nextRunId()
  const runDir = path.join(runsDir, `${runId}-${spec.slug}`)
  const stateDir = path.join(runDir, 'state')
  ensureDir(stateDir)
  emit('')
  emit(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`)
  emit(`▶ ${runId} · ${spec.title}`)
  emit(`  参数: ${spec.parametersNote}`)
  emit(`  记录目录: records/runs/${runId}-${spec.slug}/`)

  const runChecks: Check[] = []
  const checkRun = (name: string, condition: boolean, detail = ''): Check => {
    const result = check(`${runId} ${name}`, condition, detail)
    runChecks.push(result)
    return result
  }

  const clock: Clock = createScenarioClock(SCENARIO_CLOCK_START)
  const recordedAt = new Date().toISOString()

  // --- Input checkpoint provenance + immutable source topology -------------
  const sourcePlacement = allocateShards(4, seedShards).map((slot) => ({
    id: slot.id,
    capacityGb: 128,
    shardIds: slot.shards,
  }))
  const sourceTopology = buildTopology({
    version: 'source-topo-v1-4n-c128-roundrobin',
    role: 'source',
    nodeCount: 4,
    capacityGb: 128,
    shards: seedShards,
    placement: sourcePlacement,
    note: 'checkpoint-48200 origin training topology snapshot (round-robin placement from domain.allocateShards)',
  })
  const inputCheckpoint = summarizeCheckpoint(seedShards, sourceTopology)
  const sourceReport = validateTopology(sourceTopology, seedShards)
  const capacityChecks: CapacityCheckRecord[] = [
    { stage: 'source-topology', at: recordedAt, topologyVersion: sourceTopology.version, ok: sourceReport.ok, report: sourceReport },
  ]
  checkRun(
    '源拓扑容量满足',
    sourceReport.ok,
    sourceReport.ok
      ? `4 节点总用 ${sourceReport.totalUsedGb}/${sourceReport.totalCapacityGb} GB`
      : JSON.stringify(sourceReport.violations),
  )
  checkRun('输入检查点摘要固定', inputCheckpoint.tensorDigest === 'a91c-e20f-53b8-c184-14da-7f33', inputCheckpoint.tensorDigest)
  checkRun('输入检查点总量 324 GB', inputCheckpoint.totalBytes === 324, `${inputCheckpoint.totalBytes} GB`)

  // --- Target topology v1 (initial node count) -----------------------------
  const targetV1 = buildTopology({
    version: `target-topo-v1-${spec.initialNodes}n-c${spec.initialCapacityGb}`,
    role: 'target',
    nodeCount: spec.initialNodes,
    capacityGb: spec.initialCapacityGb,
    shards: seedShards,
    scope: 'all-shards',
    note: 'initial migration target topology',
  })
  const v1Report = validateTopology(targetV1, seedShards)
  capacityChecks.push({ stage: 'target-v1-planning', at: recordedAt, topologyVersion: targetV1.version, ok: v1Report.ok, report: v1Report })
  checkRun(
    '目标 v1 容量满足（全量规划）',
    v1Report.ok,
    v1Report.ok
      ? `${targetV1.nodeCount} 节点总用 ${v1Report.totalUsedGb}/${v1Report.totalCapacityGb} GB`
      : JSON.stringify(v1Report.violations),
  )

  const targetVersions: TopologyVersion[] = [targetV1]
  const interruptions: InterruptionRecord[] = []
  const boundarySnapshots: BoundaryCheckpoint[] = []
  const rewriteProbes: RewriteProbe[] = []
  const eventStream: RunRecord['eventStream'] = []

  // --- Wave 1: freeze, transfer S0..S(boundary1-1), interruption #1 ---------
  const session1 = new MigrationSession({
    runId,
    shards: seedShards,
    sourceTopology,
    targetTopology: targetV1,
    checkpoint: inputCheckpoint,
    clock,
  })
  session1.freezeStep()
  session1.transferCount(spec.boundary1Length)
  const reason1 = '传输链路重置：流式发送下一批分片时连接中断，worker 会话退出'
  const boundary1 = session1.interrupt('write', reason1)
  boundarySnapshots.push(boundary1)
  eventStream.push(...collectEvents(session1, 'wave-1-before-interrupt-1'))
  const b1StateFile = path.join('state', 'boundary-after-interrupt-1.json')
  writeJsonImmutable(path.join(runDir, b1StateFile), boundary1)

  const expectedFirst = seedShards.slice(0, spec.boundary1Length).map((shard) => shard.id)
  const remainingAfter1 = seedShards.slice(spec.boundary1Length).map((shard) => shard.id)
  const expectedProgressAfter1 = Number(((spec.boundary1Length / seedShards.length) * 100).toFixed(2))
  interruptions.push({
    index: 1,
    at: boundary1.updatedAt,
    failurePhase: 'write',
    reason: reason1,
    confirmedShardIds: boundary1.confirmedShardIds,
    boundaryShardId: boundary1.boundaryShardId,
    confirmedCount: boundary1.confirmedPrefixLength,
    remainingShardIds: remainingAfter1,
    targetTopologyVersion: boundary1.targetTopologyVersion,
    stateFile: b1StateFile,
    remainingManifest: remainingManifest(boundary1, targetV1, seedShards),
  })

  emit(`  [中断 #1] 失败阶段=write；确认边界=${boundary1.boundaryShardId}；已确认=[${boundary1.confirmedShardIds.join(', ')}]；剩余=[${remainingAfter1.join(', ')}]`)
  checkRun('中断#1 已确认前缀正确', deepEqualJson(boundary1.confirmedShardIds, expectedFirst), boundary1.confirmedShardIds.join(','))
  checkRun('中断#1 剩余清单正确', deepEqualJson(interruptions[0]!.remainingManifest.entries.map((e) => e.shardId), remainingAfter1), remainingAfter1.join(','))
  checkRun('中断#1 进度只计确认分片', session1.progress.percent === expectedProgressAfter1, `${session1.progress.percent}%（未确认分片不计入）`)
  checkRun('中断#1 检查点来源摘要完整', boundary1.source.manifestDigest === inputCheckpoint.manifestDigest && boundary1.source.checkpointId === inputCheckpoint.checkpointId)

  // --- Resume #1: load boundary from disk state, rebuild session ------------
  const loadedBoundary1 = JSON.parse(fs.readFileSync(path.join(runDir, b1StateFile), 'utf8')) as BoundaryCheckpoint
  const session2 = new MigrationSession({
    runId,
    shards: seedShards,
    sourceTopology,
    targetTopology: targetV1,
    checkpoint: inputCheckpoint,
    clock,
    boundary: loadedBoundary1,
    priorWrites: session1.writeLedger,
  })
  session2.markResumed('恢复 #1：从边界 S1 继续，跳过已确认前缀 S0/S1')
  const resumeCap1 = session2.ensureCapacity(targetV1)
  capacityChecks.push({ stage: 'resume-after-interrupt-1', at: new Date().toISOString(), topologyVersion: targetV1.version, ok: resumeCap1.ok, report: resumeCap1 })
  checkRun('恢复#1 容量闸门通过', resumeCap1.ok)

  // Explicit rewrite probes against the confirmed prefix.
  for (const forbiddenId of expectedFirst) {
    let code = 'NO_ERROR'
    let message = ''
    try {
      session2.writeShard(forbiddenId)
    } catch (error) {
      code = (error as { code?: string }).code ?? 'UNKNOWN'
      message = (error as Error).message
    }
    rewriteProbes.push({ shardId: forbiddenId, blockedByCode: code, message })
    checkRun(`边界保护：${forbiddenId} 重复写入被拒`, code === 'BOUNDARY_REWRITE_FORBIDDEN', code)
  }
  checkRun('重复写入探测后账本仍为 2 条', session2.writeLedger.length === spec.boundary1Length, `${session2.writeLedger.length} writes`)

  // --- Wave 2: transfer S2..S(boundary2-1), interruption #2 -----------------
  session2.transferCount(spec.boundary2Length - spec.boundary1Length)
  const reason2 = '第二次中断：目标拓扑提交阶段控制面 ACK 丢失，迁移进程终止'
  const boundary2 = session2.interrupt('commit', reason2)
  boundarySnapshots.push(boundary2)
  eventStream.push(...collectEvents(session2, 'resume-1-and-wave-2-before-interrupt-2'))
  const b2StateFile = path.join('state', 'boundary-after-interrupt-2.json')
  writeJsonImmutable(path.join(runDir, b2StateFile), boundary2)

  const expectedSecond = seedShards.slice(0, spec.boundary2Length).map((shard) => shard.id)
  const remainingAfter2 = seedShards.slice(spec.boundary2Length).map((shard) => shard.id)
  const interruption2: InterruptionRecord = {
    index: 2,
    at: boundary2.updatedAt,
    failurePhase: 'commit',
    reason: reason2,
    confirmedShardIds: boundary2.confirmedShardIds,
    boundaryShardId: boundary2.boundaryShardId,
    confirmedCount: boundary2.confirmedPrefixLength,
    remainingShardIds: remainingAfter2,
    targetTopologyVersion: boundary2.targetTopologyVersion,
    stateFile: b2StateFile,
    remainingManifest: remainingManifest(boundary2, targetV1, seedShards),
  }
  interruptions.push(interruption2)

  emit(`  [中断 #2] 失败阶段=commit；新确认边界=${boundary2.boundaryShardId}（覆盖旧边界 ${boundary1.boundaryShardId}）；已确认=[${boundary2.confirmedShardIds.join(', ')}]；剩余=[${remainingAfter2.join(', ')}]`)
  checkRun('中断#2 新边界覆盖旧边界', boundary2.boundaryShardId === expectedSecond[expectedSecond.length - 1] && boundary2.boundaryShardId !== boundary1.boundaryShardId, `${boundary1.boundaryShardId} -> ${boundary2.boundaryShardId}`)
  checkRun('中断#2 已确认前缀正确', deepEqualJson(boundary2.confirmedShardIds, expectedSecond), boundary2.confirmedShardIds.join(','))
  checkRun('中断#2 剩余清单正确', deepEqualJson(interruption2.remainingManifest.entries.map((e) => e.shardId), remainingAfter2), remainingAfter2.join(','))
  checkRun('中断#2 检查点来源未丢失', boundary2.source.manifestDigest === boundary1.source.manifestDigest && boundary2.source.tensorDigest === boundary1.source.tensorDigest && boundary2.source.sourceTopologyVersion === boundary1.source.sourceTopologyVersion, boundary2.source.checkpointId)
  checkRun('中断#2 边界历史保留首次中断', boundary2.history.some((entry) => entry.kind === 'interrupt' && entry.message.includes('write')), `${boundary2.history.length} history entries`)
  checkRun('中断#2 后写入账本仅含 S0..S3 各一次', session2.writeLedger.length === spec.boundary2Length && new Set(session2.writeLedger.map((w) => w.shardId)).size === spec.boundary2Length, session2.writeLedger.map((w) => w.shardId).join(','))

  // --- Parameter change after interruption #2: target topology v2 -----------
  const pendingShards = seedShards.slice(spec.boundary2Length)
  const v2Plan = tryPlanPlacement(pendingShards, spec.changedNodes, spec.changedCapacityGb)
  let targetV2: TopologyVersion | null = null
  let recovery: RecoveryResult | null = null
  let guard: RunRecord['guard'] | undefined
  let conclusion: RunRecord['conclusion'] = 'FAILED'
  let finalBoundary: BoundaryCheckpoint | null = null
  let session3: MigrationSession | null = null

  if (v2Plan.ok && v2Plan.nodes) {
    targetV2 = buildTopology({
      version: `target-topo-v2-${spec.changedNodes}n-c${spec.changedCapacityGb}`,
      role: 'target',
      nodeCount: spec.changedNodes,
      capacityGb: spec.changedCapacityGb,
      shards: pendingShards,
      scope: 'pending-suffix',
      scopeBoundaryShardId: boundary2.boundaryShardId ?? undefined,
      note: 'target topology after node-count change at the second interruption; placement covers only the unconfirmed suffix (confirmed prefix stays at its committed nodes)',
    })
    targetVersions.push(targetV2)
    const v2Report = validateTopology(targetV2, pendingShards)
    capacityChecks.push({ stage: 'target-v2-after-parameter-change', at: new Date().toISOString(), topologyVersion: targetV2.version, ok: v2Report.ok, report: v2Report })
    const changeReport = session2.applyTopologyChange(
      targetV2,
      `第二次中断后修改参数：节点数 ${spec.initialNodes} -> ${spec.changedNodes}，单节点容量 ${spec.initialCapacityGb} -> ${spec.changedCapacityGb} GB`,
    )
    capacityChecks.push({ stage: 'topology-change-gate', at: new Date().toISOString(), topologyVersion: targetV2.version, ok: changeReport.ok, report: changeReport })
    interruption2.topologyChangeAfter = {
      fromVersion: targetV1.version,
      toVersion: targetV2.version,
      fromNodeCount: spec.initialNodes,
      toNodeCount: spec.changedNodes,
      capacityGb: spec.changedCapacityGb,
      capacityOk: changeReport.ok,
    }
    checkRun('改参后目标 v2 容量满足', changeReport.ok, `${targetV2.nodeCount} 节点；尾部 ${pendingShards.map((s) => `${s.id}=${shardWeight(s)}GB`).join(' + ')}`)

    // The post-change boundary pointer (same boundary S3, new target version).
    const boundaryReady = session2.snapshotBoundary()
    boundarySnapshots.push(boundaryReady)
    const readyFile = path.join('state', 'boundary-resume-ready-2.json')
    writeJsonImmutable(path.join(runDir, readyFile), boundaryReady)
    fs.writeFileSync(path.join(runDir, 'state', 'boundary-current.json'), `${JSON.stringify(boundaryReady, null, 2)}\n`)
    checkRun('新活动边界覆盖旧指针且指向 v2', boundaryReady.boundaryShardId === 'S3' && boundaryReady.targetTopologyVersion === targetV2.version, boundaryReady.targetTopologyVersion)

    // --- Resume #2: load the new active boundary and the full ledger ------
    session3 = new MigrationSession({
      runId,
      shards: seedShards,
      sourceTopology,
      targetTopology: targetV2,
      checkpoint: inputCheckpoint,
      clock,
      boundary: boundaryReady,
      priorWrites: session2.writeLedger,
    })
    session3.markResumed('恢复 #2：第二次中断并改参后，从边界 S3 继续，目标拓扑切换为 v2')
    const resumeCap2 = session3.ensureCapacity(targetV2)
    capacityChecks.push({ stage: 'resume-after-interrupt-2', at: new Date().toISOString(), topologyVersion: targetV2.version, ok: resumeCap2.ok, report: resumeCap2 })
    checkRun('恢复#2 容量闸门通过', resumeCap2.ok)

    const writesBeforeFinal = session3.writeLedger.length
    session3.transferCount(pendingShards.length)
    eventStream.push(...collectEvents(session3, 'resume-2-and-final-transfer'))
    checkRun('最终阶段写入数量=剩余分片数', session3.writeLedger.length - writesBeforeFinal === pendingShards.length, `${pendingShards.length} new writes`)

    recovery = session3.verifyRecovery()
    writeJsonImmutable(path.join(runDir, 'recovery.json'), recovery)
    finalBoundary = session3.snapshotBoundary()
    boundarySnapshots.push(finalBoundary)
    writeJsonImmutable(path.join(runDir, 'state', 'boundary-complete.json'), finalBoundary)
    fs.writeFileSync(path.join(runDir, 'state', 'boundary-current.json'), `${JSON.stringify(finalBoundary, null, 2)}\n`)

    checkRun('最终恢复结论 RECOVERY_OK', recovery.ok && recovery.conclusion === 'RECOVERY_OK', recovery.conclusion)
    checkRun('恢复摘要与输入检查点一致', recovery.observedTensorDigest === inputCheckpoint.tensorDigest, recovery.observedTensorDigest)
    checkRun('全部 6 分片逐项 MATCH', recovery.shards.every((shard) => shard.match), recovery.shards.map((shard) => `${shard.shardId}:${shard.match ? 'MATCH' : 'MISMATCH'}`).join(' '))
    checkRun('写入账本每分片恰好一次', session3.writeLedger.length === seedShards.length && new Set(session3.writeLedger.map((w) => w.shardId)).size === seedShards.length, session3.writeLedger.map((w) => w.shardId).join(','))
    const prefixIds = new Set(seedShards.slice(0, spec.boundary2Length).map((shard) => shard.id))
    const tailIds = new Set(pendingShards.map((shard) => shard.id))
    const prefixWrites = session3.writeLedger.filter((w) => prefixIds.has(w.shardId))
    const tailWrites = session3.writeLedger.filter((w) => tailIds.has(w.shardId))
    checkRun('已确认前缀分片未在恢复阶段重写', prefixWrites.every((w) => w.topologyVersion === targetV1.version && w.seq <= spec.boundary2Length), `prefix seqs ${prefixWrites.map((w) => w.seq).join(',')}`)
    checkRun('尾部分片全部写入新拓扑 v2', tailWrites.length === pendingShards.length && tailWrites.every((w) => w.topologyVersion === targetV2.version), tailWrites.map((w) => `${w.shardId}@${w.nodeId}`).join(' '))
    checkRun('最终进度 100% 且剩余清单为空', session3.progress.percent === 100 && session3.remainingShardIds.length === 0, `${session3.progress.percent}%`)

    conclusion = recovery.ok ? 'RECOVERY_OK' : 'FAILED'
    emit(`  [恢复] ${recovery.conclusion}；摘要 ${recovery.observedTensorDigest}`)
  } else {
    // --- Capacity guard path: the modified topology is infeasible ---------
    const planError = v2Plan.error!
    capacityChecks.push({
      stage: 'target-v2-after-parameter-change',
      at: new Date().toISOString(),
      topologyVersion: `target-topo-v2-${spec.changedNodes}n-c${spec.changedCapacityGb}`,
      ok: false,
      error: { code: planError.code, message: planError.message, details: planError.details },
    })
    emit(`  [容量闸门] 改参后拓扑规划失败：${planError.message}`)

    // Exercise the in-session gate with an explicitly over-capacity snapshot
    // so the blocking report (not only the planner error) is on record.
    const badTopology = buildTopology({
      version: `target-topo-v2-blocked-${spec.changedNodes}n-c${spec.changedCapacityGb}`,
      role: 'target',
      nodeCount: spec.changedNodes,
      capacityGb: spec.changedCapacityGb,
      shards: pendingShards,
      scope: 'pending-suffix',
      scopeBoundaryShardId: boundary2.boundaryShardId ?? undefined,
      placement: [{ id: 'worker-01', capacityGb: spec.changedCapacityGb, shardIds: pendingShards.map((s) => s.id) }],
    })
    let gateReport: CapacityReport | undefined
    let gateCode = 'NO_ERROR'
    try {
      session2.ensureCapacity(badTopology)
    } catch (error) {
      gateCode = (error as { code?: string }).code ?? 'UNKNOWN'
      gateReport = (error as { report?: CapacityReport }).report
    }
    capacityChecks.push({
      stage: 'resume-capacity-gate-probe',
      at: new Date().toISOString(),
      topologyVersion: badTopology.version,
      ok: false,
      report: gateReport,
      error: gateReport ? undefined : { code: gateCode, message: 'gate did not throw' },
    })
    const writesAfterBlock = session2.writeLedger.length - spec.boundary2Length
    guard = {
      blockedStage: 'resume-after-interrupt-2 / target-v2-capacity-gate',
      planError: { code: planError.code, message: planError.message, details: planError.details },
      gateReport,
      writesAfterBlock,
    }
    writeJsonImmutable(path.join(runDir, 'state', 'capacity-block.json'), guard)
    fs.writeFileSync(path.join(runDir, 'state', 'boundary-current.json'), `${JSON.stringify(boundary2, null, 2)}\n`)

    checkRun('容量闸门以 CAPACITY_VIOLATION 拦截恢复', gateCode === 'CAPACITY_VIOLATION', gateCode)
    checkRun('拦截报告包含越界节点', Boolean(gateReport?.violations.length), gateReport ? JSON.stringify(gateReport.violations) : 'no report')
    checkRun('拦截后未产生任何新写入', writesAfterBlock === 0 && session2.writeLedger.length === spec.boundary2Length, `ledger=${session2.writeLedger.length}`)
    checkRun('边界仍停在 S3、剩余清单仍为 S4/S5', session2.boundaryShardId === 'S3' && deepEqualJson(session2.remainingShardIds, remainingAfter2), session2.remainingShardIds.join(','))
    checkRun('检查点来源在拦截后仍可追溯', boundary2.source.manifestDigest === inputCheckpoint.manifestDigest)
    conclusion = 'BLOCKED_CAPACITY'
    emit(`  [容量闸门] 恢复被阻止；账本保持 ${session2.writeLedger.length} 条已确认写入，边界=${session2.boundaryShardId}`)
  }

  // --- Final state summary --------------------------------------------------
  const expectedArtifactFiles = [
    path.join('state', 'boundary-after-interrupt-1.json'),
    path.join('state', 'boundary-after-interrupt-2.json'),
    path.join('state', 'boundary-current.json'),
  ]
  if (conclusion === 'RECOVERY_OK') {
    expectedArtifactFiles.push(
      path.join('state', 'boundary-resume-ready-2.json'),
      path.join('state', 'boundary-complete.json'),
      'recovery.json',
    )
  }
  if (conclusion === 'BLOCKED_CAPACITY') {
    expectedArtifactFiles.push(path.join('state', 'capacity-block.json'))
  }
  const missingArtifacts = expectedArtifactFiles.filter((relative) => !fs.existsSync(path.join(runDir, relative)))
  checkRun(
    '运行证据文件齐全且位于 RUN 目录内',
    missingArtifacts.length === 0,
    missingArtifacts.length ? `missing: ${missingArtifacts.join(', ')}` : `${expectedArtifactFiles.length} evidence files`,
  )

  const activeSession = session3 ?? session2
  const stateSummary: RunRecord['stateSummary'] = {
    confirmedShardIds: activeSession.confirmedShardIds,
    confirmedCount: activeSession.confirmedShardIds.length,
    totalShards: seedShards.length,
    progressPercent: activeSession.progress.percent,
    remainingShardIds: activeSession.remainingShardIds,
    boundaryShardId: activeSession.boundaryShardId,
    lastFailurePhase: interruptions[interruptions.length - 1]?.failurePhase ?? null,
  }

  const record: RunRecord = {
    schema: 'adc001.migration-run/v1',
    runId,
    suiteId,
    slug: spec.slug,
    title: spec.title,
    recordedAt,
    scenarioClockStart: SCENARIO_CLOCK_START,
    params: spec,
    conclusion,
    sourceTopology,
    inputCheckpoint,
    targetTopologyVersions: targetVersions,
    capacityChecks,
    interruptions,
    boundarySnapshots,
    rewriteProbes,
    writeLedger: activeSession.writeLedger,
    eventStream,
    stateSummary,
    recovery,
    guard,
    assertions: runChecks,
    artifacts: {
      record: 'record.json',
      report: 'report.md',
      events: 'events.jsonl',
      'state/boundary-after-interrupt-1': 'state/boundary-after-interrupt-1.json',
      'state/boundary-after-interrupt-2': 'state/boundary-after-interrupt-2.json',
      'state/boundary-current': 'state/boundary-current.json',
      ...(boundarySnapshots.length >= 3 ? { 'state/boundary-resume-ready-2': 'state/boundary-resume-ready-2.json' } : {}),
      ...(recovery ? { recovery: 'recovery.json', 'state/boundary-complete': 'state/boundary-complete.json' } : {}),
      ...(guard ? { guard: 'state/capacity-block.json' } : {}),
    },
  }

  // --- Persist run artifacts (exclusive writes) ----------------------------
  writeJsonImmutable(path.join(runDir, 'record.json'), record)
  const eventsJsonl = eventStream.map((event) => JSON.stringify(event)).join('\n') + '\n'
  writeImmutable(path.join(runDir, 'events.jsonl'), eventsJsonl)
  writeImmutable(path.join(runDir, 'report.md'), renderReport(record))

  // Append-only global index (one line per run; never rewritten).
  ensureDir(recordsDir)
  fs.appendFileSync(
    path.join(recordsDir, 'index.jsonl'),
    `${JSON.stringify({
      runId,
      suiteId,
      slug: spec.slug,
      title: spec.title,
      recordedAt,
      conclusion,
      params: {
        initialNodes: spec.initialNodes,
        initialCapacityGb: spec.initialCapacityGb,
        changedNodes: spec.changedNodes,
        changedCapacityGb: spec.changedCapacityGb,
      },
      sourceTopologyVersion: sourceTopology.version,
      targetTopologyVersions: targetVersions.map((topology) => topology.version),
      checkpointId: inputCheckpoint.checkpointId,
      manifestDigest: inputCheckpoint.manifestDigest,
      confirmedShardIds: stateSummary.confirmedShardIds,
      failurePhases: interruptions.map((item) => item.failurePhase),
      runDir: `records/runs/${runId}-${spec.slug}`,
    })}\n`,
  )

  emit(`  ✓ 运行记录已固化: records/runs/${runId}-${spec.slug}/record.json (conclusion=${conclusion}, checks=${runChecks.filter((c) => c.ok).length}/${runChecks.length})`)
  return record
}

// ---------------------------------------------------------------------------
// Markdown report per run
// ---------------------------------------------------------------------------

function renderReport(record: RunRecord): string {
  const lines: string[] = []
  lines.push(`# ${record.runId} · ${record.title}`)
  lines.push('')
  lines.push(`- 运行 ID：\`${record.runId}\``)
  lines.push(`- 验证套件：\`${record.suiteId}\``)
  lines.push(`- 记录生成时间（墙钟）：${record.recordedAt}`)
  lines.push(`- 场景时钟起点：${record.scenarioClockStart}（确定性模拟时间）`)
  lines.push(`- **恢复结论：\`${record.conclusion}\`**`)
  lines.push(`- 断言通过：${record.assertions.filter((item) => item.ok).length}/${record.assertions.length}`)
  lines.push('')
  lines.push('## 1. 拓扑版本与容量')
  lines.push('')
  lines.push('| 角色 | 拓扑版本 | 节点数 | 单节点容量 | 覆盖范围 | 容量校验 | 放置摘要 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  const topologyRows: Array<{ role: string; topology: TopologyVersion }> = [
    { role: '源（检查点来源）', topology: record.sourceTopology },
    ...record.targetTopologyVersions.map((topology) => ({ role: '目标', topology })),
  ]
  for (const { role, topology } of topologyRows) {
    const report = record.capacityChecks.find((check) => check.topologyVersion === topology.version && check.report)?.report
    const ok = report ? (report.ok ? '✅ 通过' : '❌ 越界') : '—'
    const placement = topology.nodes
      .map((node) => `${node.id}[${node.shardIds.join('+') || '空'}=${node.usedGb}/${node.capacityGb}GB]`)
      .join('；')
    lines.push(`| ${role} | \`${topology.version}\` | ${topology.nodeCount} | ${topology.capacityGb} GB | ${topology.scope} | ${ok} | ${placement} |`)
  }
  lines.push('')
  lines.push('容量校验明细：')
  lines.push('')
  for (const check of record.capacityChecks) {
    if (check.report) {
      lines.push(`- \`${check.stage}\` @ \`${check.topologyVersion}\`：${check.report.ok ? '通过' : '**拒绝**'}（用 ${check.report.totalUsedGb}/${check.report.totalCapacityGb} GB；违规 ${check.report.violations.length} 项）`)
      for (const violation of check.report.violations) {
        lines.push(`  - 越界节点 ${violation.nodeId}：${violation.usedGb}/${violation.capacityGb} GB，溢出 ${violation.overflowGb} GB（${violation.shardIds.join(', ')}）`)
      }
    } else if (check.error) {
      lines.push(`- \`${check.stage}\` @ \`${check.topologyVersion}\`：**失败** — ${check.error.code}：${check.error.message}`)
    }
  }
  lines.push('')
  lines.push('## 2. 输入检查点摘要（检查点来源）')
  lines.push('')
  const checkpoint = record.inputCheckpoint
  lines.push('| 字段 | 值 |')
  lines.push('| --- | --- |')
  lines.push(`| 检查点 ID | \`${checkpoint.checkpointId}\` |`)
  lines.push(`| 全局 step | ${checkpoint.globalStep} |`)
  lines.push(`| 分片数 | ${checkpoint.shardCount} |`)
  lines.push(`| Tensor / Optimizer 体量 | ${checkpoint.tensorBytes} GB / ${checkpoint.optimizerBytes} GB（合计 ${checkpoint.totalBytes} GB） |`)
  lines.push(`| Tensor 摘要 | \`${checkpoint.tensorDigest}\` |`)
  lines.push(`| 清单摘要 | \`${checkpoint.manifestDigest}\` |`)
  lines.push(`| 源拓扑版本 | \`${checkpoint.sourceTopologyVersion}\`（放置摘要 \`${checkpoint.sourcePlacementDigest}\`） |`)
  lines.push('')
  lines.push('## 3. 两次中断、确认边界与剩余清单')
  lines.push('')
  for (const interruption of record.interruptions) {
    lines.push(`### 中断 #${interruption.index}`)
    lines.push('')
    lines.push(`- 失败阶段：\`${interruption.failurePhase}\``)
    lines.push(`- 原因：${interruption.reason}`)
    lines.push(`- 时刻（场景时钟）：${interruption.at}`)
    lines.push(`- 确认边界：\`${interruption.boundaryShardId}\`（已确认 ${interruption.confirmedCount}/${record.inputCheckpoint.shardCount}）`)
    lines.push(`- 已确认分片：\`[${interruption.confirmedShardIds.join(', ')}]\``)
    lines.push(`- 当时目标拓扑：\`${interruption.targetTopologyVersion}\``)
    lines.push(`- 边界快照：\`${interruption.stateFile}\``)
    if (interruption.topologyChangeAfter) {
      const change = interruption.topologyChangeAfter
      lines.push(`- 中断后改参：\`${change.fromVersion}\`（${change.fromNodeCount} 节点） → \`${change.toVersion}\`（${change.toNodeCount} 节点 × ${change.capacityGb} GB）；容量：${change.capacityOk ? '✅ 满足' : '❌ 不满足'}`)
    }
    lines.push('')
    lines.push('剩余清单（尚未确认，不计入完成进度）：')
    lines.push('')
    lines.push('| Shard | 权重(T+O) | Tensor digest | 计划节点 | 目标拓扑 |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const entry of interruption.remainingManifest.entries) {
      lines.push(`| ${entry.shardId} | ${entry.weightGb} GB (${entry.bytes}+${entry.optimizerBytes}) | \`${entry.tensorHash}\` | ${entry.plannedNodeId ?? '—'} | \`${entry.topologyVersion}\` |`)
    }
    lines.push('')
  }
  if (record.rewriteProbes.length) {
    lines.push('## 4. 边界防重写探测')
    lines.push('')
    lines.push('| 探测分片 | 结果错误码 | 说明 |')
    lines.push('| --- | --- | --- |')
    for (const probe of record.rewriteProbes) {
      lines.push(`| ${probe.shardId} | \`${probe.blockedByCode}\` | ${probe.message} |`)
    }
    lines.push('')
  }
  lines.push(`## ${record.rewriteProbes.length ? 5 : 4}. 写入账本（实际提交记录）`)
  lines.push('')
  lines.push('| Seq | Shard | 目标拓扑 | 节点 | 大小(T+O) | Digest | 校验 | 时刻 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const write of record.writeLedger) {
    lines.push(`| ${write.seq} | ${write.shardId} | \`${write.topologyVersion}\` | ${write.nodeId} | ${write.bytes + write.optimizerBytes} GB | \`${write.tensorHash}\` | ${write.digestVerified ? '✅' : '❌'} | ${write.at} |`)
  }
  lines.push('')
  lines.push(`## ${record.rewriteProbes.length ? 6 : 5}. 状态摘要与恢复结论`)
  lines.push('')
  lines.push(`- 最终已确认分片：\`[${record.stateSummary.confirmedShardIds.join(', ')}]\`（${record.stateSummary.confirmedCount}/${record.stateSummary.totalShards}，进度 ${record.stateSummary.progressPercent}%）`)
  lines.push(`- 最终剩余分片：\`[${record.stateSummary.remainingShardIds.join(', ')}]\``)
  lines.push(`- 活动边界：\`${record.stateSummary.boundaryShardId}\`；最近失败阶段：\`${record.stateSummary.lastFailurePhase ?? '—'}\``)
  if (record.recovery) {
    lines.push('')
    lines.push('| Shard | 期望 digest | 恢复观测 | 结果 | 落盘节点 | 写入 Seq |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const shard of record.recovery.shards) {
      lines.push(`| ${shard.shardId} | \`${shard.expectedTensorHash}\` | \`${shard.observedTensorHash}\` | ${shard.match ? 'MATCH ✅' : 'MISMATCH ❌'} | ${shard.writtenOnNode} | ${shard.writeSeq} |`)
    }
    lines.push('')
    lines.push(`- 期望摘要：\`${record.recovery.expectedTensorDigest}\``)
    lines.push(`- 观测摘要：\`${record.recovery.observedTensorDigest}\``)
    lines.push(`- 恢复结论：**${record.recovery.conclusion}**（checkpoint \`${record.recovery.checkpointId}\` @ step ${record.recovery.globalStep}）`)
  }
  if (record.guard) {
    lines.push('')
    lines.push('### 容量拦截记录')
    lines.push('')
    lines.push(`- 拦截阶段：\`${record.guard.blockedStage}\``)
    if (record.guard.planError) lines.push(`- 规划错误：\`${record.guard.planError.code}\` — ${record.guard.planError.message}`)
    if (record.guard.gateReport) {
      lines.push('- 闸门报告：')
      for (const violation of record.guard.gateReport.violations) {
        lines.push(`  - ${violation.nodeId}: used ${violation.usedGb}/${violation.capacityGb} GB, overflow ${violation.overflowGb} GB, shards [${violation.shardIds.join(', ')}]`)
      }
    }
    lines.push(`- 拦截后新增写入数：${record.guard.writesAfterBlock}（必须为 0）`)
  }
  lines.push('')
  lines.push('## 7. 断言清单')
  lines.push('')
  for (const assertion of record.assertions) {
    lines.push(`- ${assertion.ok ? '✅' : '❌'} ${assertion.name}${assertion.detail ? ` — ${assertion.detail}` : ''}`)
  }
  lines.push('')
  lines.push('---')
  lines.push('_本报告由 `scripts/verify-resume.ts` 确定性生成；同目录 `record.json` 为不可变完整运行记录，`events.jsonl` 为事件流，`state/` 保存各次确认边界快照。重新运行验证会生成新的 RUN 目录，不会覆盖本运行。_')
  lines.push('')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Cumulative INDEX.md (derived from immutable run records)
// ---------------------------------------------------------------------------

function regenerateIndex(): void {
  ensureDir(recordsDir)
  const runDirs = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('RUN-'))
    .map((entry) => entry.name)
    .sort()
  const rows: Array<{ id: string; slug: string; title: string; recordedAt: string; conclusion: string; params: string; checks: string; source: string; targets: string; confirmed: string; phases: string }> = []
  for (const dirName of runDirs) {
    const recordFile = path.join(runsDir, dirName, 'record.json')
    if (!fs.existsSync(recordFile)) continue
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as RunRecord
    rows.push({
      id: record.runId,
      slug: record.slug,
      title: record.title,
      recordedAt: record.recordedAt,
      conclusion: record.conclusion,
      params: `${record.params.initialNodes}n/${record.params.initialCapacityGb}GB → ${record.params.changedNodes}n/${record.params.changedCapacityGb}GB`,
      checks: `${record.assertions.filter((c) => c.ok).length}/${record.assertions.length}`,
      source: record.sourceTopology.version,
      targets: record.targetTopologyVersions.map((t) => t.version).join(', '),
      confirmed: `[${record.stateSummary.confirmedShardIds.join(',')}]`,
      phases: record.interruptions.map((i) => i.failurePhase).join('+'),
    })
  }
  const md: string[] = []
  md.push('# 迁移恢复验证 · 运行记录索引')
  md.push('')
  md.push('每个 `RUN-XXXX-*` 目录是一次不可变运行（`record.json` 以独占模式创建，重复执行脚本会分配新 RUN 编号）。`index.jsonl` 为只追加索引。')
  md.push('')
  md.push(`当前共 ${rows.length} 次运行；索引由全部 record.json 重新生成，不改动任何历史运行目录。`)
  md.push('')
  md.push('| Run | 场景 | 参数(初始→改后) | 结论 | 断言 | 源拓扑 | 目标拓扑 | 最终已确认 | 失败阶段 |')
  md.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of rows) {
    md.push(`| [${row.id}](${row.id}-${row.slug}/report.md) | ${row.title} | ${row.params} | **${row.conclusion}** | ${row.checks} | \`${row.source}\` | \`${row.targets}\` | ${row.confirmed} | ${row.phases} |`)
  }
  md.push('')
  fs.writeFileSync(path.join(recordsDir, 'INDEX.md'), md.join('\n'))
}

function writeRecordsReadme(): void {
  const readme = `# 运行记录目录（adc-001 迁移恢复验证）

本目录保存 \`npm run verify\`（\`node scripts/verify-resume.ts\`）的全部证据：

- \`runs/RUN-XXXX-<slug>/record.json\` — 单次运行的完整不可变记录：源/目标拓扑版本、输入检查点摘要、容量校验、两次中断与失败阶段、各版确认边界、防重写探测、写入账本、状态摘要、恢复结论、断言结果。
- \`runs/RUN-XXXX-<slug>/report.md\` — 同一运行的中文可读报告。
- \`runs/RUN-XXXX-<slug>/events.jsonl\` — 引擎事件流（每行一个 JSON 事件）。
- \`runs/RUN-XXXX-<slug>/state/boundary-after-interrupt-1.json\`、\`boundary-after-interrupt-2.json\` — 两次中断后的确认边界快照。
- \`runs/RUN-XXXX-<slug>/state/boundary-resume-ready-2.json\` — 第二次中断并改参后的活动边界（新边界覆盖旧指针，但 \`source\` 检查点来源原样保留）。
- \`runs/RUN-XXXX-<slug>/state/boundary-complete.json\` / \`recovery.json\` — 最终边界与逐项恢复校验。
- \`runs/RUN-XXXX-<slug>/state/capacity-block.json\` — 容量闸门负例的拦截报告。
- \`index.jsonl\` — 只追加的运行索引；\`INDEX.md\` — 由全部 record.json 重新生成的汇总索引。
- \`suites/<suite-id>/console.txt\` — 每次脚本执行的控制台核对清单。

**不可变约定**：运行目录内所有证据产物以 \`fs.writeFileSync(..., { flag: 'wx' })\` 独占创建；再次运行脚本只会分配新的 RUN 编号并追加 \`index.jsonl\`，绝不覆盖历史运行目录。本 README 与 \`INDEX.md\` 是由运行记录派生的导航文件，可随每次执行刷新。
`
  fs.writeFileSync(path.join(recordsDir, 'README.md'), readme)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): number {
  ensureDir(recordsDir)
  ensureDir(runsDir)
  const suiteDir = path.join(stateRoot, suiteId)
  ensureDir(suiteDir)

  emit(`adc-001 migration resume verification`)
  emit(`suite: ${suiteId}`)
  emit(`records: ${recordsDir}`)
  emit(`node: ${process.version}`)

  writeRecordsReadme()

  const records: RunRecord[] = []
  SPECS.forEach((spec, index) => {
    records.push(runScenario(spec, index))
  })

  // --- Suite-level cross-run invariants -----------------------------------
  emit('')
  emit('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  emit('▶ 套件级一致性与历史保留校验')

  const successRecords = records.filter((record) => record.params.expectedConclusion === 'RECOVERY_OK')
  const guardRecords = records.filter((record) => record.params.expectedConclusion === 'BLOCKED_CAPACITY')

  for (const record of successRecords) {
    check(`${record.runId} 结论为 RECOVERY_OK`, record.conclusion === 'RECOVERY_OK', record.conclusion)
    check(`${record.runId} 账本 6 个分片各一次写入`, record.writeLedger.length === 6 && new Set(record.writeLedger.map((w) => w.shardId)).size === 6)
    check(`${record.runId} 记录包含必需字段`, Boolean(record.sourceTopology.version && record.inputCheckpoint.manifestDigest && record.interruptions.length === 2 && record.interruptions.every((i) => i.failurePhase) && record.stateSummary.confirmedShardIds.length === 6))
  }
  for (const record of guardRecords) {
    check(`${record.runId} 结论为 BLOCKED_CAPACITY`, record.conclusion === 'BLOCKED_CAPACITY', record.conclusion)
    check(`${record.runId} 拦截运行账本停在 4 条`, record.writeLedger.length === 4, `${record.writeLedger.length}`)
  }

  // Index append check: every new run has exactly one index line.
  const indexPath = path.join(recordsDir, 'index.jsonl')
  const indexLines = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8').split('\n').filter(Boolean) : []
  const thisSuiteLines = indexLines.filter((line) => JSON.parse(line).suiteId === suiteId)
  check('index.jsonl 追加了本次套件的全部运行', thisSuiteLines.length === SPECS.length, `${thisSuiteLines.length}/${SPECS.length}`)
  check('本次运行目录互不相同且均落盘 record.json', records.every((record) => fs.existsSync(path.join(runsDir, `${record.runId}-${record.slug}`, 'record.json'))))

  regenerateIndex()

  // Save suite console transcript (immutable per suite).
  writeImmutable(path.join(suiteDir, 'console.txt'), `${outputLines.join('\n')}\n`)

  const failed = suiteChecks.filter((checkItem) => !checkItem.ok)
  emit('')
  emit(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`)
  emit(`套件 ${suiteId} 完成：断言 ${suiteChecks.length - failed.length}/${suiteChecks.length} 通过；运行 ${records.length} 个（成功 ${successRecords.length}，容量拦截 ${guardRecords.length}）`)
  if (failed.length) {
    emit(`❌ ${failed.length} 项断言失败：`)
    for (const item of failed) emit(`  - ${item.name}${item.detail ? ` — ${item.detail}` : ''}`)
    return 1
  }
  emit('✅ 全部验证通过：两次中断边界续传、防重复写入、容量约束、改参复验与历史记录保留均符合预期。')
  return 0
}

const exitCode = main()
process.exitCode = exitCode
