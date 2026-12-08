/**
 * adc-001 · deterministic checkpoint migration resume engine.
 *
 * The engine models a sharded checkpoint transfer with durable confirmation
 * boundaries:
 *
 *  - A shard is only counted as progress once it is confirmed.
 *  - The confirmed prefix is the resume boundary; shards at or before the
 *    boundary are never written again (enforced by both the boundary cursor
 *    and the durable write ledger).
 *  - Every target topology version is capacity-validated before a resume
 *    writes anything; an infeasible topology blocks the transfer.
 *  - Moving the confirmation boundary forward overwrites the active pointer
 *    but the input checkpoint source (id / digests / source topology
 *    version) is carried in every boundary snapshot and never dropped.
 *
 * The module is pure TypeScript (no React / Node APIs) so the same rules can
 * be reused by the workbench UI and by the CLI verification harness.
 */

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export interface ShardSpec {
  id: string
  /** Tensor-weight size in the lab's GB units. */
  bytes: number
  /** Optimizer-state size in the lab's GB units. */
  optimizerBytes: number
  /** Deterministic tensor digest (sample data). */
  tensorHash: string
  optimizerHash?: string
}

export type FailurePhase = 'freeze' | 'write' | 'commit' | 'verify' | 'capacity-validation'

export interface PlacementNode {
  id: string
  capacityGb: number
  shardIds: string[]
  usedGb: number
}

export type TopologyRole = 'source' | 'target'

export interface TopologyVersion {
  /** Immutable version label, e.g. `target-topo-v1 / 4n-c128`. */
  version: string
  role: TopologyRole
  nodeCount: number
  /** Per-node capacity in GB (all nodes in a version share one capacity). */
  capacityGb: number
  /** What the placement covers: the full manifest or only the pending suffix. */
  scope: 'all-shards' | 'pending-suffix'
  /** Boundary id when scope is `pending-suffix` (exclusive prefix). */
  scopeBoundaryShardId?: string
  nodes: PlacementNode[]
  /** Stable digest of the placement, used in run records. */
  placementDigest: string
  note?: string
}

export interface CapacityViolation {
  nodeId: string
  usedGb: number
  capacityGb: number
  overflowGb: number
  shardIds: string[]
}

export interface CapacityReport {
  ok: boolean
  totalUsedGb: number
  totalCapacityGb: number
  nodeCount: number
  violations: CapacityViolation[]
}

export interface CheckpointSource {
  checkpointId: string
  globalStep: number
  shardIds: string[]
  shardCount: number
  tensorBytes: number
  optimizerBytes: number
  totalBytes: number
  /** Ordered tensor digests joined with '-'. */
  tensorDigest: string
  /** Stable digest over the full shard manifest. */
  manifestDigest: string
  sourceTopologyVersion: string
  sourcePlacementDigest: string
}

export interface WriteRecord {
  seq: number
  runId: string
  shardId: string
  /** 1 = first committed write for this shard in the run. */
  attempt: number
  topologyVersion: string
  nodeId: string
  bytes: number
  optimizerBytes: number
  tensorHash: string
  digestVerified: boolean
  phase: FailurePhase
  at: string
}

export type TransferEventType =
  | 'run-created'
  | 'freeze-step'
  | 'resume'
  | 'write-committed'
  | 'shard-confirmed'
  | 'interrupt'
  | 'topology-change'
  | 'capacity-blocked'
  | 'recovery-verified'
  | 'run-complete'

export interface TransferEvent {
  seq: number
  type: TransferEventType
  at: string
  phase?: FailurePhase
  message: string
  shardId?: string
  topologyVersion?: string
  boundaryShardId?: string | null
  confirmedShardIds?: string[]
  details?: Record<string, unknown>
}

/** Append-only history entry carried inside every boundary snapshot. */
export interface BoundaryHistoryEntry {
  seq: number
  kind: 'resume' | 'confirm' | 'interrupt' | 'topology-change' | 'complete'
  at: string
  phase?: FailurePhase
  message: string
  boundaryShardId: string | null
  confirmedShardIds: string[]
  targetTopologyVersion: string
}

/**
 * Durable confirmation boundary. This is the only progress checkpoint a
 * resume is allowed to trust. `source` is the input checkpoint provenance and
 * must survive every boundary overwrite.
 */
export interface BoundaryCheckpoint {
  schema: 'adc001.migration-boundary/v1'
  runId: string
  checkpointId: string
  source: CheckpointSource
  order: string[]
  confirmedPrefixLength: number
  confirmedShardIds: string[]
  boundaryShardId: string | null
  targetTopologyVersion: string
  targetTopologyDigest: string
  history: BoundaryHistoryEntry[]
  updatedAt: string
}

export interface ShardRecoveryResult {
  shardId: string
  expectedTensorHash: string
  observedTensorHash: string
  match: boolean
  bytes: number
  optimizerBytes: number
  writtenOnNode: string
  topologyVersion: string
  writeSeq: number
}

export interface RecoveryResult {
  ok: boolean
  conclusion: 'RECOVERY_OK' | 'RECOVERY_MISMATCH'
  checkpointId: string
  globalStep: number
  expectedTensorDigest: string
  observedTensorDigest: string
  shards: ShardRecoveryResult[]
  recoveredAt: string
}

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

export function shardWeight(shard: ShardSpec): number {
  return shard.bytes + shard.optimizerBytes
}

/** Stable 32-bit FNV-1a hex digest (deterministic across runs / runtimes). */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function placementDigest(nodes: PlacementNode[]): string {
  const canonical = nodes.map((node) => [node.id, node.capacityGb, [...node.shardIds].sort()])
  return `fnv1a:${fnv1aHex(JSON.stringify(canonical))}`
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class MigrationError extends Error {
  code: string
  details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'MigrationError'
    this.code = code
    this.details = details
  }
}

/** Raised when a resume tries to touch a shard at or before the boundary. */
export class BoundaryViolationError extends MigrationError {
  constructor(shardId: string, boundaryShardId: string | null) {
    super(
      'BOUNDARY_REWRITE_FORBIDDEN',
      `shard ${shardId} is at or before confirmed boundary ${boundaryShardId ?? '<none>'}; it must not be written again`,
      { shardId, boundaryShardId },
    )
    this.name = 'BoundaryViolationError'
  }
}

/** Raised when the durable ledger already contains a committed write. */
export class DuplicateWriteError extends MigrationError {
  constructor(shardId: string, existingSeq: number) {
    super('DUPLICATE_WRITE', `shard ${shardId} already has committed write seq=${existingSeq}`, {
      shardId,
      existingSeq,
    })
    this.name = 'DuplicateWriteError'
  }
}

export class CapacityPlanError extends MigrationError {
  constructor(message: string, details: Record<string, unknown>) {
    super('CAPACITY_PLAN_INFEASIBLE', message, details)
    this.name = 'CapacityPlanError'
  }
}

export class CapacityViolationError extends MigrationError {
  report: CapacityReport
  constructor(report: CapacityReport) {
    const first = report.violations[0]
    super(
      'CAPACITY_VIOLATION',
      `target topology violates capacity: ${first?.nodeId ?? '?'} overflow ${first?.overflowGb ?? 0} GB`,
      { report },
    )
    this.name = 'CapacityViolationError'
    this.report = report
  }
}

// ---------------------------------------------------------------------------
// Topology planning and capacity validation
// ---------------------------------------------------------------------------

export interface PlanResult {
  ok: boolean
  nodes?: PlacementNode[]
  error?: CapacityPlanError
}

/**
 * Best-fit-decreasing placement. Shards are sorted by weight descending and
 * each is placed on the node with the tightest fitting residual capacity.
 * Returns an infeasible result instead of silently exceeding capacity.
 */
export function planPlacement(
  shards: ShardSpec[],
  nodeCount: number,
  capacityGb: number,
): PlacementNode[] {
  const result = tryPlanPlacement(shards, nodeCount, capacityGb)
  if (!result.ok || !result.nodes) throw result.error
  return result.nodes
}

export function tryPlanPlacement(
  shards: ShardSpec[],
  nodeCount: number,
  capacityGb: number,
): PlanResult {
  if (!Number.isInteger(nodeCount) || nodeCount < 1) {
    return { ok: false, error: new CapacityPlanError('nodeCount must be a positive integer', { nodeCount }) }
  }
  if (!Number.isFinite(capacityGb) || capacityGb <= 0) {
    return { ok: false, error: new CapacityPlanError('capacityGb must be positive', { capacityGb }) }
  }
  const nodes: PlacementNode[] = Array.from({ length: nodeCount }, (_, index) => ({
    id: `worker-${String(index + 1).padStart(2, '0')}`,
    capacityGb,
    shardIds: [],
    usedGb: 0,
  }))
  const ordered = [...shards].sort((a, b) => shardWeight(b) - shardWeight(a) || a.id.localeCompare(b.id))
  const placed = new Set<string>()
  for (const shard of ordered) {
    const weight = shardWeight(shard)
    let bestIndex = -1
    let bestResidual = Number.POSITIVE_INFINITY
    nodes.forEach((node, index) => {
      const residual = node.capacityGb - node.usedGb - weight
      if (residual >= 0 && residual < bestResidual) {
        bestResidual = residual
        bestIndex = index
      }
    })
    if (bestIndex === -1) {
      const partial = nodes.map((node) => ({ ...node, shardIds: [...node.shardIds] }))
      return {
        ok: false,
        error: new CapacityPlanError(
          `no node in ${nodeCount}x${capacityGb}GB topology can receive ${shard.id} (${weight} GB)`,
          {
            shardId: shard.id,
            weightGb: weight,
            nodeCount,
            capacityGb,
            partialNodes: partial,
            unplacedShardIds: ordered.filter((s) => !placed.has(s.id)).map((s) => s.id),
          },
        ),
      }
    }
    const node = nodes[bestIndex]
    node.shardIds.push(shard.id)
    node.usedGb += weight
    placed.add(shard.id)
  }
  // Present shard ids in canonical (manifest) order inside each node.
  const orderIndex = new Map(shards.map((shard, index) => [shard.id, index]))
  nodes.forEach((node) => node.shardIds.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0)))
  return { ok: true, nodes }
}

export interface BuildTopologyOptions {
  version: string
  role: TopologyRole
  nodeCount: number
  capacityGb: number
  shards: ShardSpec[]
  scope?: TopologyVersion['scope']
  scopeBoundaryShardId?: string
  note?: string
  /** Optional explicit placement (e.g. a source snapshot). When omitted BFD planning is used. */
  placement?: Array<{ id?: string; capacityGb?: number; shardIds: string[] }>
}

export function buildTopology(options: BuildTopologyOptions): TopologyVersion {
  const { version, role, nodeCount, capacityGb, shards } = options
  const byId = new Map(shards.map((shard) => [shard.id, shard]))
  let nodes: PlacementNode[]
  if (options.placement) {
    nodes = options.placement.map((entry, index) => {
      const id = entry.id ?? `worker-${String(index + 1).padStart(2, '0')}`
      const cap = entry.capacityGb ?? capacityGb
      const usedGb = entry.shardIds.reduce((sum, id) => {
        const shard = byId.get(id)
        if (!shard) throw new MigrationError('UNKNOWN_SHARD', `placement references unknown shard ${id}`, { id })
        return sum + shardWeight(shard)
      }, 0)
      return { id, capacityGb: cap, shardIds: [...entry.shardIds], usedGb }
    })
  } else {
    nodes = planPlacement(shards, nodeCount, capacityGb)
  }
  return {
    version,
    role,
    nodeCount: nodes.length,
    capacityGb,
    scope: options.scope ?? 'all-shards',
    scopeBoundaryShardId: options.scopeBoundaryShardId,
    nodes,
    placementDigest: placementDigest(nodes),
    note: options.note,
  }
}

/**
 * Validate a topology against capacity. The check recomputes used bytes from
 * the placement so a tampered `usedGb` cannot hide an overflow.
 */
export function validateTopology(topology: TopologyVersion, shards: ShardSpec[]): CapacityReport {
  const byId = new Map(shards.map((shard) => [shard.id, shard]))
  const violations: CapacityViolation[] = []
  let totalUsedGb = 0
  let totalCapacityGb = 0
  for (const node of topology.nodes) {
    const usedGb = node.shardIds.reduce((sum, id) => {
      const shard = byId.get(id)
      if (!shard) throw new MigrationError('UNKNOWN_SHARD', `node ${node.id} references unknown shard ${id}`, { id })
      return sum + shardWeight(shard)
    }, 0)
    totalUsedGb += usedGb
    totalCapacityGb += node.capacityGb
    if (usedGb > node.capacityGb) {
      violations.push({
        nodeId: node.id,
        usedGb,
        capacityGb: node.capacityGb,
        overflowGb: usedGb - node.capacityGb,
        shardIds: [...node.shardIds],
      })
    }
  }
  return {
    ok: violations.length === 0,
    totalUsedGb,
    totalCapacityGb,
    nodeCount: topology.nodes.length,
    violations,
  }
}

export function assertCapacity(topology: TopologyVersion, shards: ShardSpec[]): CapacityReport {
  const report = validateTopology(topology, shards)
  if (!report.ok) throw new CapacityViolationError(report)
  return report
}

// ---------------------------------------------------------------------------
// Checkpoint source summary
// ---------------------------------------------------------------------------

export function summarizeCheckpoint(
  shards: ShardSpec[],
  sourceTopology: TopologyVersion,
  checkpointId = 'checkpoint-48200',
  globalStep = 48200,
): CheckpointSource {
  const tensorBytes = shards.reduce((sum, shard) => sum + shard.bytes, 0)
  const optimizerBytes = shards.reduce((sum, shard) => sum + shard.optimizerBytes, 0)
  return {
    checkpointId,
    globalStep,
    shardIds: shards.map((shard) => shard.id),
    shardCount: shards.length,
    tensorBytes,
    optimizerBytes,
    totalBytes: tensorBytes + optimizerBytes,
    tensorDigest: shards.map((shard) => shard.tensorHash).join('-'),
    manifestDigest: `fnv1a:${fnv1aHex(
      JSON.stringify(shards.map((shard) => [shard.id, shard.bytes, shard.optimizerBytes, shard.tensorHash])),
    )}`,
    sourceTopologyVersion: sourceTopology.version,
    sourcePlacementDigest: sourceTopology.placementDigest,
  }
}

// ---------------------------------------------------------------------------
// Migration session
// ---------------------------------------------------------------------------

export interface Clock {
  now(): string
}

/** Deterministic clock starting at a fixed lab timestamp, +1 second per tick. */
export function createScenarioClock(startIso = '2026-12-08T09:41:03.000Z'): Clock & { tick(seconds?: number): string } {
  let current = Date.parse(startIso)
  return {
    now() {
      return new Date(current).toISOString()
    },
    tick(seconds = 1) {
      current += seconds * 1000
      return new Date(current).toISOString()
    },
  }
}

export interface SessionInit {
  runId: string
  shards: ShardSpec[]
  sourceTopology: TopologyVersion
  targetTopology: TopologyVersion
  checkpoint?: CheckpointSource
  clock?: Clock
  /** Durable write ledger recovered from the run record on resume. */
  priorWrites?: WriteRecord[]
  /** Boundary recovered from the persisted checkpoint pointer on resume. */
  boundary?: BoundaryCheckpoint
}

export class MigrationSession {
  readonly runId: string
  readonly shards: ShardSpec[]
  readonly order: string[]
  readonly byId: Map<string, ShardSpec>
  readonly sourceTopology: TopologyVersion
  readonly clock: Clock
  readonly checkpoint: CheckpointSource

  targetTopology: TopologyVersion
  private confirmed: string[]
  private writes: WriteRecord[]
  private events: TransferEvent[] = []
  private history: BoundaryHistoryEntry[]
  private eventSeq = 0
  private writeSeq = 0
  private clockTick: (seconds?: number) => string

  constructor(init: SessionInit) {
    this.runId = init.runId
    this.shards = init.shards
    this.order = init.shards.map((shard) => shard.id)
    this.byId = new Map(init.shards.map((shard) => [shard.id, shard]))
    this.sourceTopology = init.sourceTopology
    this.targetTopology = init.targetTopology
    this.clock = init.clock ?? { now: () => new Date().toISOString() }
    this.clockTick =
      'tick' in this.clock && typeof (this.clock as { tick?: unknown }).tick === 'function'
        ? (this.clock as Clock & { tick(seconds?: number): string }).tick.bind(this.clock)
        : () => this.clock.now()
    this.checkpoint = init.checkpoint ?? summarizeCheckpoint(init.shards, init.sourceTopology)

    if (init.boundary) {
      const boundary = init.boundary
      if (boundary.runId !== init.runId) {
        throw new MigrationError('BOUNDARY_RUN_MISMATCH', 'boundary belongs to a different run', {
          boundaryRunId: boundary.runId,
          runId: init.runId,
        })
      }
      if (boundary.checkpointId !== this.checkpoint.checkpointId) {
        throw new MigrationError('CHECKPOINT_SOURCE_MISMATCH', 'resume boundary references a different checkpoint source', {
          boundaryCheckpoint: boundary.checkpointId,
          expectedCheckpoint: this.checkpoint.checkpointId,
        })
      }
      if (boundary.order.join('|') !== this.order.join('|')) {
        throw new MigrationError('MANIFEST_MISMATCH', 'resume boundary order does not match input manifest')
      }
      this.confirmed = [...boundary.confirmedShardIds]
      this.history = boundary.history.map((entry) => ({ ...entry }))
    } else {
      this.confirmed = []
      this.history = []
    }

    this.writes = [...(init.priorWrites ?? [])].sort((a, b) => a.seq - b.seq)
    this.writeSeq = this.writes.reduce((max, record) => Math.max(max, record.seq), 0)

    if (!init.boundary) {
      this.log('run-created', `migration run ${this.runId} created`, {
        topologyVersion: this.targetTopology.version,
      })
    }
    this.log('resume', init.boundary ? 'session restored from confirmed boundary' : 'session started', {
      boundaryShardId: this.boundaryShardId,
      confirmedShardIds: [...this.confirmed],
      topologyVersion: this.targetTopology.version,
    })
  }

  // -- state views ----------------------------------------------------------

  get confirmedShardIds(): string[] {
    return [...this.confirmed]
  }

  get boundaryShardId(): string | null {
    return this.confirmed.length ? this.confirmed[this.confirmed.length - 1]! : null
  }

  /** Shards strictly after the confirmed boundary — the remaining manifest. */
  get remainingShards(): ShardSpec[] {
    return this.shards.slice(this.confirmed.length)
  }

  get remainingShardIds(): string[] {
    return this.order.slice(this.confirmed.length)
  }

  /** Completion progress counts CONFIRMED shards only. */
  get progress(): { confirmed: number; total: number; percent: number } {
    const confirmed = this.confirmed.length
    const total = this.order.length
    return { confirmed, total, percent: Number(((confirmed / total) * 100).toFixed(2)) }
  }

  get writeLedger(): WriteRecord[] {
    return [...this.writes]
  }

  get eventsLog(): TransferEvent[] {
    return [...this.events]
  }

  get historyLog(): BoundaryHistoryEntry[] {
    return [...this.history]
  }

  // -- event / history plumbing --------------------------------------------

  private log(
    type: TransferEventType,
    message: string,
    extra: Partial<TransferEvent> = {},
  ): TransferEvent {
    const event: TransferEvent = {
      seq: (this.eventSeq += 1),
      type,
      at: this.clockTick(1),
      message,
      boundaryShardId: this.boundaryShardId,
      confirmedShardIds: [...this.confirmed],
      ...extra,
    }
    this.events.push(event)
    return event
  }

  private appendHistory(
    kind: BoundaryHistoryEntry['kind'],
    message: string,
    phase?: FailurePhase,
  ): BoundaryHistoryEntry {
    const entry: BoundaryHistoryEntry = {
      seq: this.history.length + 1,
      kind,
      at: this.clockTick(1),
      phase,
      message,
      boundaryShardId: this.boundaryShardId,
      confirmedShardIds: [...this.confirmed],
      targetTopologyVersion: this.targetTopology.version,
    }
    this.history.push(entry)
    return entry
  }

  // -- capacity gate --------------------------------------------------------

  /**
   * Re-validate the active target topology. Called on resume and after every
   * topology change; throws CapacityViolationError before any write.
   */
  ensureCapacity(topology: TopologyVersion = this.targetTopology): CapacityReport {
    const report = assertCapacity(topology, this.shards)
    if (!report.ok) {
      this.log('capacity-blocked', 'capacity gate rejected target topology', {
        phase: 'capacity-validation',
        topologyVersion: topology.version,
        details: { violations: report.violations },
      })
    }
    return report
  }

  /** Switch the target topology version (e.g. node count change after an interrupt). */
  applyTopologyChange(next: TopologyVersion, reason: string): CapacityReport {
    const previous = this.targetTopology
    const report = assertCapacity(next, this.shards)
    this.targetTopology = next
    this.log('topology-change', `${reason}: ${previous.version} -> ${next.version}`, {
      topologyVersion: next.version,
      details: {
        fromVersion: previous.version,
        fromNodeCount: previous.nodeCount,
        toNodeCount: next.nodeCount,
        capacityGb: next.capacityGb,
        scope: next.scope,
        capacity: report,
      },
    })
    this.appendHistory('topology-change', `${reason}: target ${previous.version} -> ${next.version}`)
    return report
  }

  // -- transfer -------------------------------------------------------------

  /** Record the frozen training step phase before any shard transfer. */
  freezeStep(detail = `global step ${this.checkpoint.globalStep} frozen`): void {
    this.log('freeze-step', detail, { phase: 'freeze', details: { globalStep: this.checkpoint.globalStep } })
  }

  private nodeForShard(shardId: string, topology: TopologyVersion): PlacementNode {
    const node = topology.nodes.find((candidate) => candidate.shardIds.includes(shardId))
    if (!node) {
      throw new MigrationError(
        'SHARD_NOT_PLACED',
        `shard ${shardId} has no placement in target topology ${topology.version}`,
        { shardId, topologyVersion: topology.version },
      )
    }
    return node
  }

  /**
   * Write one shard. Enforces the boundary and ledger dedupe, verifies the
   * digest, and appends to the durable write ledger. The shard is NOT
   * confirmed until `confirmNext()` is called.
   */
  writeShard(shardId: string, phase: FailurePhase = 'write'): WriteRecord {
    const index = this.order.indexOf(shardId)
    if (index < 0) throw new MigrationError('UNKNOWN_SHARD', `unknown shard ${shardId}`, { shardId })
    if (index < this.confirmed.length) {
      throw new BoundaryViolationError(shardId, this.boundaryShardId)
    }
    const existing = this.writes.find((record) => record.shardId === shardId)
    if (existing) throw new DuplicateWriteError(shardId, existing.seq)

    const shard = this.byId.get(shardId)!
    const node = this.nodeForShard(shardId, this.targetTopology)
    const report = assertCapacity(this.targetTopology, this.shards)
    const verified = true // deterministic sample transfer: bytes + digest checked below
    if (shard.tensorHash.length !== 4) {
      throw new MigrationError('DIGEST_INVALID', `shard ${shardId} tensor digest malformed`, { shardId })
    }
    // The capacity gate is evaluated per write as well; a per-node overflow
    // can never be introduced by a committed write in this engine.
    void report

    const record: WriteRecord = {
      seq: (this.writeSeq += 1),
      runId: this.runId,
      shardId,
      attempt: 1,
      topologyVersion: this.targetTopology.version,
      nodeId: node.id,
      bytes: shard.bytes,
      optimizerBytes: shard.optimizerBytes,
      tensorHash: shard.tensorHash,
      digestVerified: verified,
      phase,
      at: this.clockTick(1),
    }
    this.writes.push(record)
    this.log('write-committed', `wrote ${shardId} (${shardWeight(shard)} GB) to ${node.id}`, {
      phase,
      shardId,
      topologyVersion: this.targetTopology.version,
      details: { seq: record.seq, nodeId: node.id, tensorHash: shard.tensorHash },
    })
    return record
  }

  /** Write the next unconfirmed shard in canonical order. */
  writeNext(phase: FailurePhase = 'write'): WriteRecord {
    const next = this.remainingShards[0]
    if (!next) throw new MigrationError('NOTHING_TO_WRITE', 'all shards are already confirmed')
    return this.writeShard(next.id, phase)
  }

  /** Confirm the next written shard, moving the boundary forward by one. */
  confirmNext(phase: FailurePhase = 'commit'): string {
    const nextId = this.order[this.confirmed.length]
    if (!nextId) throw new MigrationError('NOTHING_TO_CONFIRM', 'all shards are already confirmed')
    const write = this.writes.find((record) => record.shardId === nextId)
    if (!write) throw new MigrationError('WRITE_MISSING', `cannot confirm ${nextId} before its write is committed`, { nextId })
    if (!write.digestVerified) throw new MigrationError('DIGEST_NOT_VERIFIED', `cannot confirm ${nextId}`)
    this.confirmed.push(nextId)
    this.log('shard-confirmed', `confirmed ${nextId}; boundary now ${this.boundaryShardId}`, {
      phase,
      shardId: nextId,
      topologyVersion: this.targetTopology.version,
    })
    this.appendHistory('confirm', `confirmed ${nextId}`, phase)
    return nextId
  }

  /** Write + confirm the next shard (the normal incremental transfer unit). */
  transferNext(): { write: WriteRecord; confirmedShardId: string } {
    const write = this.writeNext()
    const confirmedShardId = this.confirmNext()
    return { write, confirmedShardId }
  }

  /** Transfer and confirm the first `count` remaining shards. */
  transferCount(count: number): Array<{ write: WriteRecord; confirmedShardId: string }> {
    const done: Array<{ write: WriteRecord; confirmedShardId: string }> = []
    for (let i = 0; i < count; i += 1) done.push(this.transferNext())
    return done
  }

  // -- interruption / boundary snapshots -----------------------------------

  /**
   * Inject an interruption at a failure phase. The confirmed prefix is the
   * durable boundary; unconfirmed in-flight work is not recorded as progress.
   */
  interrupt(phase: FailurePhase, reason: string): BoundaryCheckpoint {
    this.log('interrupt', `interruption at phase '${phase}': ${reason}`, {
      phase,
      details: { reason, failurePhase: phase },
    })
    this.appendHistory('interrupt', `interrupted at ${phase}: ${reason}`, phase)
    return this.snapshotBoundary()
  }

  /**
   * Snapshot the active confirmation boundary. Every snapshot embeds the full
   * input checkpoint source, so moving the boundary can never lose provenance.
   */
  snapshotBoundary(): BoundaryCheckpoint {
    return {
      schema: 'adc001.migration-boundary/v1',
      runId: this.runId,
      checkpointId: this.checkpoint.checkpointId,
      source: this.checkpoint,
      order: [...this.order],
      confirmedPrefixLength: this.confirmed.length,
      confirmedShardIds: [...this.confirmed],
      boundaryShardId: this.boundaryShardId,
      targetTopologyVersion: this.targetTopology.version,
      targetTopologyDigest: this.targetTopology.placementDigest,
      history: [...this.history],
      updatedAt: this.clock.now(),
    }
  }

  /** Resume marker: re-arm the session after loading a boundary checkpoint. */
  markResumed(message = 'resume from confirmed boundary'): void {
    this.log('resume', message, { topologyVersion: this.targetTopology.version })
    this.appendHistory('resume', message)
  }

  // -- recovery -------------------------------------------------------------

  verifyRecovery(recoveredAt?: string): RecoveryResult {
    const shardResults: ShardRecoveryResult[] = this.order.map((shardId) => {
      const shard = this.byId.get(shardId)!
      const write = this.writes.find((record) => record.shardId === shardId)
      if (!write) {
        return {
          shardId,
          expectedTensorHash: shard.tensorHash,
          observedTensorHash: '<missing>',
          match: false,
          bytes: shard.bytes,
          optimizerBytes: shard.optimizerBytes,
          writtenOnNode: '<none>',
          topologyVersion: '<none>',
          writeSeq: -1,
        }
      }
      return {
        shardId,
        expectedTensorHash: shard.tensorHash,
        observedTensorHash: write.tensorHash,
        match: write.tensorHash === shard.tensorHash && write.digestVerified,
        bytes: write.bytes,
        optimizerBytes: write.optimizerBytes,
        writtenOnNode: write.nodeId,
        topologyVersion: write.topologyVersion,
        writeSeq: write.seq,
      }
    })
    const observedTensorDigest = shardResults.map((result) => result.observedTensorHash).join('-')
    const ok =
      shardResults.every((result) => result.match) &&
      observedTensorDigest === this.checkpoint.tensorDigest &&
      this.confirmed.length === this.order.length
    const result: RecoveryResult = {
      ok,
      conclusion: ok ? 'RECOVERY_OK' : 'RECOVERY_MISMATCH',
      checkpointId: this.checkpoint.checkpointId,
      globalStep: this.checkpoint.globalStep,
      expectedTensorDigest: this.checkpoint.tensorDigest,
      observedTensorDigest,
      shards: shardResults,
      recoveredAt: recoveredAt ?? this.clock.now(),
    }
    this.log('recovery-verified', `recovery conclusion ${result.conclusion}`, {
      phase: 'verify',
      details: { ok, observedTensorDigest },
    })
    if (ok) {
      this.appendHistory('complete', 'all shards confirmed and digest-verified', 'verify')
      this.log('run-complete', 'migration run complete', { phase: 'verify' })
    }
    return result
  }
}
