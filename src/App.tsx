import { useRef, useState } from 'react'
import { Activity, ArrowDownUp, Boxes, Check, CircleAlert, Clock3, FileStack, Gauge, Play, RotateCcw, ShieldCheck } from 'lucide-react'
import { seedShards } from './domain'
import { LabScenario } from './scenario'

const areas = [
  { id: 'topology', label: '训练拓扑', icon: Boxes },
  { id: 'shards', label: '分片检查点', icon: FileStack },
  { id: 'schedule', label: '迁移调度', icon: ArrowDownUp },
  { id: 'restore', label: '恢复验证', icon: ShieldCheck },
  { id: 'compare', label: '性能对比', icon: Gauge },
]

type StepState = 'done' | 'current' | 'todo'

export function App() {
  const scenarioRef = useRef<LabScenario | null>(null)
  if (scenarioRef.current === null) scenarioRef.current = new LabScenario(4)
  const sc = scenarioRef.current

  const [, setTick] = useState(0)
  const bump = () => setTick((value) => value + 1)
  const [active, setActive] = useState('topology')
  const [initialNodes, setInitialNodes] = useState(4)
  const [resizeNodes, setResizeNodes] = useState(3)
  const [resizeCapacity, setResizeCapacity] = useState(128)
  const [revision, setRevision] = useState(1)

  const stage = sc.stage
  const confirmed = sc.confirmedIds
  const confirmedSet = new Set(confirmed)
  const progress = sc.progressPercent
  const activeTopology = sc.activeTopology
  const recoveryMap = new Map((sc.recovery?.shards ?? []).map((item) => [item.shardId, item]))
  const total = seedShards.reduce((sum, shard) => sum + shard.bytes + shard.optimizerBytes, 0)

  function resetScenario(nodes = initialNodes) {
    scenarioRef.current = new LabScenario(nodes)
    setInitialNodes(nodes)
    setResizeNodes(3)
    setResizeCapacity(128)
    setRevision((value) => value + 1)
    bump()
  }

  function handleInitialNodes(value: number) {
    setInitialNodes(value)
    sc.previewInitial(value)
    bump()
  }

  function primaryAction() {
    if (stage === 'idle') sc.start()
    else if (stage === 'paused-1') sc.continueAfterFirst()
    else if (stage === 'paused-2') sc.applyResize(resizeNodes, resizeCapacity)
    else if (stage === 'resized') sc.continueFinal()
    else resetScenario()
    bump()
  }

  const primaryLabel =
    stage === 'idle'
      ? '运行迁移剧本'
      : stage === 'paused-1'
        ? '从边界 S1 继续'
        : stage === 'paused-2'
          ? '应用改参拓扑并校验'
          : stage === 'resized'
            ? '从边界 S3 恢复并完成'
            : '重新运行剧本'
  const primaryDisabled = stage === 'idle' && sc.v1Error !== null

  const stageWord =
    stage === 'idle'
      ? '待执行'
      : stage === 'paused-1'
        ? '暂停于边界 S1'
        : stage === 'paused-2'
          ? '暂停于边界 S3'
          : stage === 'resized'
            ? '已改参 · 待恢复'
            : '迁移已完成'
  const stageSmall =
    stage === 'complete'
      ? '两次中断续传 · 6/6 摘要一致'
      : stage === 'idle'
        ? '4 个阶段 · 增量确认提交'
        : `失败阶段 ${sc.lastFailurePhase ?? '—'} · 仅确认分片计入进度`

  const eventViews = sc.eventViews
  const stepStates: StepState[] = [
    stage !== 'idle' ? 'done' : 'todo',
    stage === 'complete' ? 'done' : stage === 'idle' ? 'todo' : 'current',
    stage === 'resized' || stage === 'complete' ? 'done' : stage === 'paused-2' ? 'current' : 'todo',
    stage === 'complete' ? 'done' : stage === 'resized' ? 'current' : 'todo',
  ]
  const stepSubs = [
    'step 48,200 已固定',
    stage === 'idle'
      ? '等待传输与确认'
      : stage === 'paused-1'
        ? 'S0、S1 已确认于边界 S1'
        : stage === 'paused-2'
          ? 'S0–S3 已确认于边界 S3'
          : stage === 'resized'
            ? 'S0–S3 已确认，尾部待写入'
            : 'S0–S5 全部确认',
    stage === 'paused-2'
      ? `等待改参：${sc.targetV1.nodeCount} 节点 → 新拓扑`
      : sc.targetV2
        ? `${sc.targetV2.version} 容量校验通过`
        : '等待目标节点就绪',
    stage === 'complete' ? 'tensor / state / step 全部 MATCH' : 'tensor / state / step 摘要比对',
  ]
  const stepTimes = [
    LabScenario.clockTime(eventViews.find((event) => event.type === 'freeze-step')?.at),
    LabScenario.clockTime(sc.boundary2?.updatedAt ?? sc.boundary1?.updatedAt),
    LabScenario.clockTime(sc.boundaryReady?.updatedAt),
    LabScenario.clockTime(sc.recovery?.recoveredAt),
  ]
  const stepLabels = ['冻结训练步', '写入临时分片', '提交目标拓扑', '恢复并校验']

  return <main className="shell">
    <header className="topbar">
      <a className="brand" href="#"><span className="brand-mark"><Activity size={18} /></span><span>Checkpoint Transfer Lab<small>TRAINING SYSTEMS / MIGRATION</small></span></a>
      <div className="top-meta"><span className="live-dot" />模拟集群在线 <span className="divider" />run-0248 <button className="avatar" onClick={() => resetScenario(4)} aria-label="重置实验">ML</button></div>
    </header>
    <div className="layout">
      <aside className="rail">
        <div className="rail-title">工作区</div>
        <nav>{areas.map(({ id, label, icon: Icon }) => <button key={id} className={active === id ? 'nav-item selected' : 'nav-item'} onClick={() => { setActive(id); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }}><Icon size={17} />{label}{id === 'restore' && stage === 'complete' && <Check className="nav-check" size={15} />}</button>)}</nav>
        <div className="rail-bottom"><div className="rail-title">当前任务</div><div className="task-card"><span className="task-status">{stage === 'complete' ? 'RECOVERED' : stage === 'idle' ? 'READY' : 'PAUSED'}</span><b>decoder-v4 / 18B</b><small>step 48,200 · optimizer AdamW</small><small>global batch 512</small></div><button className="rail-link" onClick={() => resetScenario(4)}><RotateCcw size={14} />重置实验</button></div>
      </aside>
      <section className="work-area">
        <div className="page-head"><div><div className="crumb">TRAINING / ELASTICITY / RUN-0248 · ENGINE {sc.runId.toUpperCase()}</div><h1>弹性检查点迁移</h1><p>按确认边界续传分片，中断改参后仍须通过容量闸门，并逐项校验恢复。</p></div><button className="primary" onClick={primaryAction} disabled={primaryDisabled}><Play size={15} fill="currentColor" />{primaryLabel}</button></div>
        <div className="metrics">
          <div className="metric"><span>检查点总量</span><b>{total}<i> GB</i></b><small>Tensor 108 GB · Optimizer 216 GB</small></div>
          <div className="metric"><span>迁移阶段</span><b className="metric-word">{stageWord}</b><small>{stageSmall}</small></div>
          <div className="metric"><span>恢复一致性</span><b>{progress}%<i> 验证</i></b><small>已确认 {confirmed.length}/6 · 未确认不计进度</small></div>
          <div className="metric"><span>写入账本</span><b>{sc.ledger.length}<i> / 6 提交</i></b><small>每分片至多一次 committed write</small></div>
        </div>
        <div className="content-grid">
          <article id="topology" className="panel topology-panel">
            <div className="panel-head"><div><h2>拓扑与分片映射</h2><p>节点数改变后，查看目标布局与容量边界（引擎 BFD 规划 + 容量校验）。</p></div><span className="tag">{activeTopology.scope === 'pending-suffix' ? 'V2 · PENDING SUFFIX' : 'PARAMETER SHARDING'}</span></div>
            <div className="controls">
              <div className="capacity-badge"><span className="live-dot" />初始单节点容量 <b>128 GB</b><span className="capacity-badge-hint">（第二次中断后可在调度面板改参）</span></div>
              <div className="stepper"><span>初始工作节点</span><button aria-label="减少节点" disabled={stage !== 'idle' || initialNodes <= 2} onClick={() => handleInitialNodes(Math.max(2, initialNodes - 1))}>−</button><b>{initialNodes}</b><button aria-label="增加节点" disabled={stage !== 'idle' || initialNodes >= 8} onClick={() => handleInitialNodes(Math.min(8, initialNodes + 1))}>+</button></div>
            </div>
            {sc.v1Error && stage === 'idle' && <div className="notice notice-error" style={{ margin: '0 14px 10px' }}><CircleAlert size={16} /><span>初始拓扑容量不可行：{sc.v1Error.message}（开始按钮已禁用，请增加节点数）。</span></div>}
            <div id="shards" className="node-grid">{activeTopology.nodes.map((slot) => {
              const assigned = sc.shards.filter((shard) => slot.shardIds.includes(shard.id))
              const over = slot.usedGb > slot.capacityGb
              return <div className="node" key={slot.id}><div className="node-head"><span><i className="node-dot" />{slot.id}</span><small className={over ? 'mono' : ''} style={over ? { color: '#b4493a', fontWeight: 600 } : undefined}>{slot.usedGb}/{slot.capacityGb} GB{over ? ' · OVER' : ''}</small></div><div className="capacity"><span className={over ? 'over' : ''} style={{ width: `${Math.min(100, slot.usedGb / slot.capacityGb * 100)}%` }} /></div><div className="shard-list">{assigned.length ? assigned.map((shard) => <div className="shard" key={shard.id}><b>{shard.id}</b><span>{shard.bytes} GB weights</span><span>{shard.optimizerBytes} GB state</span></div>) : <div className="empty-node">空闲节点，可接收迁移分片</div>}</div></div>
            })}</div>
            {activeTopology.scope === 'pending-suffix' && <div className="topo-note">当前展示改参后的 {activeTopology.version}：仅规划未确认尾部 S4/S5；S0–S3 已按 {sc.targetV1.version} 提交到原节点，恢复不会重写。</div>}
            <div className="legend"><span><i className="legend-a" />张量权重</span><span><i className="legend-b" />优化器状态</span><span className="hint">容量越界将被恢复闸门拒绝</span></div>
          </article>
          <article id="schedule" className="panel schedule-panel">
            <div className="panel-head"><div><h2>迁移检查点</h2><p>每个阶段单独确认后才能用于恢复；中断只保留已确认边界。</p></div><span className={stage === 'complete' ? 'tag' : 'tag tag-orange'}>{stage === 'complete' ? 'RECOVERY_OK' : stage === 'idle' ? 'READY' : 'PAUSED'}</span></div>
            <ol className="steps">{stepLabels.map((item, index) => <li key={item} className={stepStates[index]}><span className="step-icon">{stepStates[index] === 'done' ? <Check size={13} /> : index + 1}</span><div><b>{item}</b><small>{stepSubs[index]}</small></div><time>{stepTimes[index]}</time></li>)}</ol>
            <div className="checkpoint"><div><FileStack size={17} /><b>checkpoint-48200</b></div><small>6 shards · 324 GB · digest {sc.checkpoint.tensorDigest.slice(0, 12)}…</small></div>
            <div className="script-console">
              <div className="boundary-strip">
                <span className="bs-label">当前边界</span>
                <span className={`chip ${sc.boundary2 ? 'chip-boundary' : ''}`}>{sc.boundary2?.boundaryShardId ?? sc.boundary1?.boundaryShardId ?? '无'}</span>
                <span className="bs-label" style={{ marginLeft: 6 }}>已确认</span>
                {seedShards.map((shard) => <span key={shard.id} className={`chip ${confirmedSet.has(shard.id) ? 'chip-ok' : 'chip-pending'}`}>{shard.id}</span>)}
              </div>
              {stage === 'paused-2' && <div className="resize-row">
                <span style={{ fontSize: 10, color: 'var(--muted)' }}>第二次中断后改参</span>
                <div className="stepper"><span>节点</span><button aria-label="改后减少节点" onClick={() => setResizeNodes((v) => Math.max(1, v - 1))}>−</button><b>{resizeNodes}</b><button aria-label="改后增加节点" onClick={() => setResizeNodes((v) => Math.min(8, v + 1))}>+</button></div>
                <label className="resize-cap">单节点容量
                  <select value={resizeCapacity} onChange={(event) => setResizeCapacity(Number(event.target.value))}>
                    {[40, 96, 128, 192].map((value) => <option key={value} value={value}>{value} GB</option>)}
                  </select>
                </label>
                <button className="btn-run" onClick={() => { sc.applyResize(resizeNodes, resizeCapacity); bump() }}><ArrowDownUp size={13} />应用并校验容量</button>
              </div>}
              {sc.resizeError && stage === 'paused-2' && <div className="notice notice-error" style={{ margin: 0 }}><CircleAlert size={16} /><span>{sc.resizeError.message}</span></div>}
              <div className="script-actions">
                {stage === 'idle' && <button className="btn-run" onClick={() => { sc.start(); bump() }} disabled={primaryDisabled}><Play size={13} fill="currentColor" />开始：传输 S0/S1 后注入中断 #1</button>}
                {stage === 'paused-1' && <button className="btn-run" onClick={() => { sc.continueAfterFirst(); bump() }}><Play size={13} fill="currentColor" />恢复 #1：从边界 S1 续传 S2/S3（随后中断 #2）</button>}
                {stage === 'paused-2' && <button className="btn-ghost" onClick={primaryAction}><ArrowDownUp size={13} />用上方参数应用改参拓扑</button>}
                {stage === 'resized' && <button className="btn-run" onClick={() => { sc.continueFinal(); bump() }}><Play size={13} fill="currentColor" />恢复 #2：从边界 S3 写入 S4/S5 并校验</button>}
                {stage === 'complete' && <button className="btn-ghost" onClick={() => resetScenario()}><RotateCcw size={13} />重新运行剧本</button>}
              </div>
              <div className="notice" style={{ margin: 0 }}><CircleAlert size={16} /><span>{sc.lastNotice}</span></div>
              <div className="event-log">
                <div className="event-log-title">引擎事件流（与 npm run verify 的运行记录共用同一套边界 / 容量规则）</div>
                {eventViews.slice(-6).map((event, index) => <div className="event-row" key={`${event.phase}-${event.seq}-${index}`}><time>{LabScenario.clockTime(event.at)}</time><span><span className="ev-type">{event.type}</span> · {event.message}{event.shardId ? ` [${event.shardId}]` : ''}</span></div>)}
              </div>
            </div>
          </article>
          <article id="restore" className="panel table-panel"><div className="panel-head"><div><h2>分片恢复验证</h2><p>源分片与目标分片逐项比较校验摘要；已确认分片才可用于恢复。</p></div>{stage === 'complete' ? <span className="tag">RECOVERY_OK · {sc.recovery?.observedTensorDigest}</span> : <span className="tag tag-orange">边界确认中 · {confirmed.length}/6</span>}</div><div className="table-wrap"><table><thead><tr><th>Shard</th><th>Tensor digest</th><th>Optimizer</th><th>Global step</th><th>落盘拓扑/节点</th><th>状态</th></tr></thead><tbody>{seedShards.map((shard) => {
            const isConfirmed = confirmedSet.has(shard.id)
            const recovered = recoveryMap.get(shard.id)
            const ledgerWrite = sc.ledger.find((write) => write.shardId === shard.id)
            return <tr key={shard.id}><td>{shard.id}</td><td className="mono">{shard.tensorHash} → {recovered?.observedTensorHash ?? shard.tensorHash}</td><td>{isConfirmed ? 'MATCH' : 'PENDING'}</td><td>48,200</td><td className="mono" style={{ fontSize: 9 }}>{ledgerWrite ? `${ledgerWrite.topologyVersion.split('-').slice(0, 3).join('-')} / ${ledgerWrite.nodeId}` : '—'}</td><td><span className={isConfirmed ? 'status-ok' : 'status-pending'}>{recovered?.match === false ? '不一致' : isConfirmed ? '一致' : '待验证'}</span></td></tr>
          })}</tbody></table></div></article>
          <article id="compare" className="panel perf-panel"><div className="panel-head"><div><h2>迁移耗时估计</h2><p>基于分片字节数和链路带宽的模型值</p></div><span className="muted-label"><Clock3 size={14} /> MODEL</span></div><div className="bars">{['冻结', '打包', '传输', '恢复'].map((label, index) => <div className="bar-row" key={label}><span>{label}</span><div><i style={{ width: `${[22, 42, 78, 35][index]}%` }} /></div><b>{[8, 21, 47, 18][index]}s</b></div>)}</div><div className="perf-foot">活动拓扑 {activeTopology.nodeCount} 节点 <span>·</span> 已确认 {confirmed.length}/6 分片 <span>·</span> 链路 7.2 GB/s</div></article>
        </div>
        <footer><span>Simulation model · tensor and optimizer digests are deterministic sample data · 验收记录见 records/</span><span>local experiment / revision {revision}</span></footer>
      </section>
    </div>
  </main>
}
