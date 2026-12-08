/**
 * Framework-free interactive script for the Checkpoint Transfer Lab workbench.
 *
 * This is the browser-facing counterpart of `scripts/verify-resume.ts`: it
 * drives the SAME engine rules (confirmation boundary, write ledger dedupe,
 * topology capacity gate, boundary overwrite with source retention) through
 * the requested two-interruption timeline and exposes plain mutable state
 * that React renders after each action. It performs no file I/O; the
 * audit-grade immutable run records are produced by the CLI harness.
 */

import { allocateShards, seedShards } from './domain.ts'
import {
  MigrationSession,
  buildTopology,
  summarizeCheckpoint,
  tryPlanPlacement,
  type BoundaryCheckpoint,
  type CapacityReport,
  type CheckpointSource,
  type FailurePhase,
  type PlacementNode,
  type RecoveryResult,
  type ShardSpec,
  type TopologyVersion,
  type TransferEvent,
  type WriteRecord,
} from './migration.ts'

export type LabStage = 'idle' | 'paused-1' | 'paused-2' | 'resized' | 'complete'

export interface LabRewriteProbe {
  shardId: string
  code: string
  message: string
}

export interface LabEventView {
  phase: string
  seq: number
  type: string
  at: string
  message: string
  shardId?: string
  topologyVersion?: string
}

export interface LabResizeError {
  code: string
  message: string
  partialNodes?: PlacementNode[] | null
  unplacedShardIds?: string[] | null
}

const BOUNDARY_1_COUNT = 2 // S0, S1 confirmed at interruption #1
const BOUNDARY_2_COUNT = 4 // S0..S3 confirmed at interruption #2
const INITIAL_CAPACITY_GB = 128

export class LabScenario {
  readonly runId: string
  readonly shards: ShardSpec[] = seedShards
  readonly sourceTopology: TopologyVersion
  readonly checkpoint: CheckpointSource

  stage: LabStage = 'idle'
  initialNodes: number
  readonly initialCapacityGb = INITIAL_CAPACITY_GB
  targetV1: TopologyVersion
  v1Error: LabResizeError | null = null
  v1PartialNodes: PlacementNode[] | null = null

  boundary1: BoundaryCheckpoint | null = null
  boundary2: BoundaryCheckpoint | null = null
  boundaryReady: BoundaryCheckpoint | null = null
  targetV2: TopologyVersion | null = null
  resizeReport: CapacityReport | null = null
  resizeError: LabResizeError | null = null

  probes: LabRewriteProbe[] = []
  recovery: RecoveryResult | null = null
  lastFailurePhase: FailurePhase | null = null
  lastNotice: string = '调整节点数预览目标布局；点击「开始迁移」后剧本将在 S0、S1 确认后注入第一次中断。'

  private session1: MigrationSession | null = null
  private session2: MigrationSession | null = null
  private session3: MigrationSession | null = null

  constructor(initialNodes = 4) {
    this.runId = `lab-${Math.random().toString(36).slice(2, 8)}`
    this.initialNodes = initialNodes
    const sourcePlacement = allocateShards(4, seedShards).map((slot) => ({
      id: slot.id,
      capacityGb: INITIAL_CAPACITY_GB,
      shardIds: slot.shards,
    }))
    this.sourceTopology = buildTopology({
      version: 'source-topo-v1-4n-c128-roundrobin',
      role: 'source',
      nodeCount: 4,
      capacityGb: INITIAL_CAPACITY_GB,
      shards: seedShards,
      placement: sourcePlacement,
      note: 'checkpoint-48200 origin training topology snapshot',
    })
    this.checkpoint = summarizeCheckpoint(seedShards, this.sourceTopology)
    this.targetV1 = this.planInitial(initialNodes)
  }

  // -- topology preview -----------------------------------------------------

  private planInitial(nodeCount: number): TopologyVersion {
    const plan = tryPlanPlacement(this.shards, nodeCount, this.initialCapacityGb)
    if (plan.ok && plan.nodes) {
      this.v1Error = null
      this.v1PartialNodes = null
      return buildTopology({
        version: `target-topo-v1-${nodeCount}n-c${this.initialCapacityGb}`,
        role: 'target',
        nodeCount,
        capacityGb: this.initialCapacityGb,
        shards: this.shards,
        scope: 'all-shards',
        note: 'initial migration target (best-fit-decreasing placement)',
      })
    }
    const error = plan.error!
    this.v1Error = {
      code: error.code,
      message: error.message,
      partialNodes: (error.details?.partialNodes as PlacementNode[] | undefined) ?? null,
      unplacedShardIds: (error.details?.unplacedShardIds as string[] | undefined) ?? null,
    }
    this.v1PartialNodes = this.v1Error.partialNodes ?? null
    // Placeholder topology keeps the panel renderable; start() is blocked.
    return buildTopology({
      version: `target-topo-v1-${nodeCount}n-c${this.initialCapacityGb}-infeasible`,
      role: 'target',
      nodeCount,
      capacityGb: this.initialCapacityGb,
      shards: this.shards,
      scope: 'all-shards',
      placement: (this.v1Error.partialNodes ?? []).map((node) => ({
        id: node.id,
        capacityGb: node.capacityGb,
        shardIds: node.shardIds,
      })),
    })
  }

  /** Change the initial node count while the scenario has not started. */
  previewInitial(nodeCount: number): void {
    if (this.stage !== 'idle') return
    this.initialNodes = nodeCount
    this.targetV1 = this.planInitial(nodeCount)
  }

  /** The topology version currently governing the node grid. */
  get activeTopology(): TopologyVersion {
    return this.targetV2 ?? this.targetV1
  }

  // -- stage actions --------------------------------------------------------

  /** Wave 1: freeze + transfer/confirm S0,S1, then interruption #1. */
  start(): void {
    if (this.stage !== 'idle' || this.v1Error) return
    const session = new MigrationSession({
      runId: this.runId,
      shards: this.shards,
      sourceTopology: this.sourceTopology,
      targetTopology: this.targetV1,
      checkpoint: this.checkpoint,
    })
    session.freezeStep()
    session.transferCount(BOUNDARY_1_COUNT)
    this.boundary1 = session.interrupt('write', '传输链路重置：流式发送下一批分片时连接中断')
    this.session1 = session
    this.lastFailurePhase = 'write'
    this.stage = 'paused-1'
    this.lastNotice = `第一次中断停在确认边界 ${this.boundary1.boundaryShardId}：S0、S1 已 durable 确认；恢复时将跳过它们，剩余 ${this.remainingIds.join('、')}。`
  }

  /** Resume #1 from boundary S1, probe the prefix guard, transfer S2/S3, interrupt #2. */
  continueAfterFirst(): void {
    if (this.stage !== 'paused-1' || !this.boundary1 || !this.session1) return
    const session = new MigrationSession({
      runId: this.runId,
      shards: this.shards,
      sourceTopology: this.sourceTopology,
      targetTopology: this.targetV1,
      checkpoint: this.checkpoint,
      boundary: this.boundary1,
      priorWrites: this.session1.writeLedger,
    })
    session.markResumed(`恢复 #1：从边界 ${this.boundary1.boundaryShardId} 继续`)
    session.ensureCapacity(this.targetV1)

    this.probes = []
    for (const shardId of this.boundary1.confirmedShardIds) {
      try {
        session.writeShard(shardId)
      } catch (error) {
        this.probes.push({
          shardId,
          code: (error as { code?: string }).code ?? 'UNKNOWN',
          message: (error as Error).message,
        })
      }
    }

    session.transferCount(BOUNDARY_2_COUNT - BOUNDARY_1_COUNT)
    this.boundary2 = session.interrupt('commit', '第二次中断：目标拓扑提交阶段控制面 ACK 丢失')
    this.session2 = session
    this.lastFailurePhase = 'commit'
    this.stage = 'paused-2'
    this.lastNotice = `第二次中断：新确认边界 ${this.boundary2.boundaryShardId} 已覆盖旧边界 ${this.boundary1.boundaryShardId}，检查点来源摘要不变；请在下方修改节点数/容量并应用新目标拓扑。`
  }

  /**
   * Parameter change after interruption #2: build + gate the v2 topology for
   * the unconfirmed suffix. Returns true when the gate passed and the scenario
   * moved to `resized`; false when capacity blocks the change (stage stays
   * `paused-2` so the operator can adjust parameters and retry).
   */
  applyResize(nodeCount: number, capacityGb: number): boolean {
    if (this.stage !== 'paused-2' || !this.boundary2 || !this.session2) return false
    const pending = this.shards.slice(BOUNDARY_2_COUNT)
    const plan = tryPlanPlacement(pending, nodeCount, capacityGb)
    if (!plan.ok || !plan.nodes) {
      const error = plan.error!
      this.resizeError = {
        code: error.code,
        message: error.message,
        partialNodes: (error.details?.partialNodes as PlacementNode[] | undefined) ?? null,
        unplacedShardIds: (error.details?.unplacedShardIds as string[] | undefined) ?? null,
      }
      this.lastNotice = `容量闸门拦截改参：${error.message}。恢复不会写入任何尾部分片，可调整节点数/容量后重试。`
      return false
    }
    const topology = buildTopology({
      version: `target-topo-v2-${nodeCount}n-c${capacityGb}`,
      role: 'target',
      nodeCount,
      capacityGb,
      shards: pending,
      scope: 'pending-suffix',
      scopeBoundaryShardId: this.boundary2.boundaryShardId ?? undefined,
      note: 'topology after node-count change at the second interruption; covers unconfirmed suffix only',
    })
    const report = this.session2.applyTopologyChange(
      topology,
      `第二次中断后修改参数：${this.targetV1.nodeCount} 节点 → ${nodeCount} 节点，容量 ${this.targetV1.capacityGb} → ${capacityGb} GB`,
    )
    this.targetV2 = topology
    this.resizeReport = report
    this.resizeError = null
    this.boundaryReady = this.session2.snapshotBoundary()
    this.stage = 'resized'
    this.lastNotice = `目标拓扑已切换为 ${topology.version}（容量校验 ${report.ok ? '通过' : '不通过'}）；活动边界仍为 S3 但指向 v2。点击「从边界 S3 恢复并完成」写入尾部 S4/S5。`
    return true
  }

  /** Resume #2 from the post-change boundary, transfer the tail, verify recovery. */
  continueFinal(): void {
    if (this.stage !== 'resized' || !this.boundaryReady || !this.targetV2 || !this.session2) return
    const session = new MigrationSession({
      runId: this.runId,
      shards: this.shards,
      sourceTopology: this.sourceTopology,
      targetTopology: this.targetV2,
      checkpoint: this.checkpoint,
      boundary: this.boundaryReady,
      priorWrites: this.session2.writeLedger,
    })
    session.markResumed(`恢复 #2：从边界 ${this.boundaryReady.boundaryShardId} 继续至新拓扑 ${this.targetV2.version}`)
    session.ensureCapacity(this.targetV2)
    session.transferCount(this.shards.length - BOUNDARY_2_COUNT)
    this.recovery = session.verifyRecovery()
    this.session3 = session
    this.stage = 'complete'
    this.lastNotice = `恢复结论 ${this.recovery.conclusion}：观测摘要 ${this.recovery.observedTensorDigest} 与输入检查点一致，写入账本每分片恰好一次。`
  }

  // -- view state -----------------------------------------------------------

  get confirmedIds(): string[] {
    const active = this.session3 ?? this.session2 ?? this.session1
    return active ? active.confirmedShardIds : []
  }

  get remainingIds(): string[] {
    const confirmed = new Set(this.confirmedIds)
    return this.shards.map((shard) => shard.id).filter((id) => !confirmed.has(id))
  }

  get progressPercent(): number {
    return Number(((this.confirmedIds.length / this.shards.length) * 100).toFixed(2))
  }

  get ledger(): WriteRecord[] {
    const active = this.session3 ?? this.session2 ?? this.session1
    return active ? active.writeLedger : []
  }

  get eventViews(): LabEventView[] {
    const views: LabEventView[] = []
    const phases: Array<[MigrationSession | null, string]> = [
      [this.session1, 'wave-1'],
      [this.session2, 'resume-1/wave-2'],
      [this.session3, 'resume-2/final'],
    ]
    for (const [session, phase] of phases) {
      if (!session) continue
      for (const event of session.eventsLog as TransferEvent[]) {
        views.push({
          phase,
          seq: event.seq,
          type: event.type,
          at: event.at,
          message: event.message,
          shardId: event.shardId,
          topologyVersion: event.topologyVersion,
        })
      }
    }
    return views
  }

  /** Human-readable HH:MM:SS from an ISO timestamp. */
  static clockTime(iso: string | null | undefined): string {
    if (!iso) return '—'
    return iso.slice(11, 19)
  }
}
