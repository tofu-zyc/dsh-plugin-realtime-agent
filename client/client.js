/* Realtime monitor panel for DeepSeek Harness (hand-written client bundle, no build step). */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-realtime-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo } = React
    const TAB_ID = 'dsh-plugin-realtime-agent'
    const TAB_KIND = 'realtime'
    const RPC_PREFIX = 'realtimeMonitor/'

    const CSS = [
      '.rtm-panel{display:flex;flex-direction:column;gap:12px;height:100%;min-height:0;overflow:auto;padding:10px 12px 28px;box-sizing:border-box;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,inherit)}',
      '.rtm-head{display:flex;flex-direction:column;gap:8px;position:sticky;top:0;z-index:5;background:var(--dsw-alias-bg-overlay,var(--background,#fff));padding-bottom:8px}',
      '.rtm-head-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.rtm-title{font-size:14px;font-weight:600;display:flex;align-items:center;gap:6px}',
      '.rtm-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:10.5px;line-height:17px;white-space:nowrap;border:1px solid rgba(128,128,128,.28);background:rgba(128,128,128,.10)}',
      '.rtm-badge-blue{color:#2f6fdf;border-color:rgba(47,111,223,.4);background:rgba(47,111,223,.12)}',
      '.rtm-badge-green{color:#23834a;border-color:rgba(35,131,74,.4);background:rgba(35,131,74,.12)}',
      '.rtm-badge-orange{color:#b85c10;border-color:rgba(184,92,16,.45);background:rgba(184,92,16,.13)}',
      '.rtm-badge-red{color:#c23a2b;border-color:rgba(194,58,43,.45);background:rgba(194,58,43,.12)}',
      '.rtm-badge-gray{opacity:.7}',
      '.rtm-badge-purple{color:#7448c2;border-color:rgba(116,72,194,.4);background:rgba(116,72,194,.12)}',
      '.rtm-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.rtm-btn{font:inherit;font-size:12px;padding:5px 11px;border-radius:7px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;cursor:pointer}',
      '.rtm-btn:hover{border-color:rgba(128,128,128,.7)}',
      '.rtm-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.rtm-btn-primary{border-color:rgba(47,111,223,.65);background:rgba(47,111,223,.14);font-weight:600}',
      '.rtm-btn-warn{border-color:rgba(194,58,43,.55);color:#c23a2b}',
      '.rtm-btn-sm{font-size:11px;padding:2px 7px;border-radius:6px}',
      '.rtm-error{padding:6px 9px;border-radius:7px;border:1px solid rgba(194,58,43,.5);background:rgba(194,58,43,.10);color:#c23a2b;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.rtm-hint{padding:12px;border-radius:9px;border:1px dashed rgba(128,128,128,.4);opacity:.8;line-height:1.7}',
      '.rtm-section{display:flex;flex-direction:column;gap:7px}',
      '.rtm-sec-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;font-weight:600;opacity:.9;padding-top:2px;border-top:1px solid rgba(128,128,128,.18);padding-top:8px}',
      '.rtm-sec-count{font-size:11px;font-weight:400;opacity:.55}',
      '.rtm-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px}',
      '.rtm-card{display:flex;flex-direction:column;gap:5px;padding:8px;border-radius:9px;border:1px solid rgba(128,128,128,.28);background:rgba(128,128,128,.05);min-width:0}',
      '.rtm-card-primary{border-color:rgba(47,111,223,.65);box-shadow:0 0 0 1px rgba(47,111,223,.25)}',
      '.rtm-card-executing{border-color:rgba(35,131,74,.7);box-shadow:0 0 0 1px rgba(35,131,74,.3)}',
      '.rtm-card-desktop{border-style:dashed}',
      '.rtm-thumb{width:100%;aspect-ratio:16/9;object-fit:contain;border-radius:6px;background:rgba(0,0,0,.35);display:block}',
      '.rtm-thumb-empty{width:100%;aspect-ratio:16/9;border-radius:6px;background:rgba(128,128,128,.15);display:flex;align-items:center;justify-content:center;opacity:.55;font-size:11px}',
      '.rtm-card-title{font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.rtm-card-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
      '.rtm-meta{display:flex;flex-wrap:wrap;gap:3px 8px;font-size:11px;opacity:.72;font-variant-numeric:tabular-nums}',
      '.rtm-jev{display:flex;flex-direction:column;gap:4px;padding:8px 9px;border-radius:9px;border:1px solid rgba(128,128,128,.25);background:rgba(128,128,128,.04)}',
      '.rtm-jev-off{opacity:.62}',
      '.rtm-jev-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.rtm-jev-name{font-weight:600;font-size:12px}',
      '.rtm-jev-id{font-size:10.5px;opacity:.5;font-family:ui-monospace,Consolas,monospace}',
      '.rtm-jev-criterion{white-space:pre-wrap;overflow-wrap:anywhere;padding:5px 7px;border-radius:6px;background:rgba(128,128,128,.12);border-left:2px solid rgba(47,111,223,.6)}',
      '.rtm-jev-last{font-size:11px;opacity:.82;overflow-wrap:anywhere}',
      '.rtm-jev-recent{margin-top:2px;padding:5px 8px;border-radius:6px;background:rgba(128,128,128,.08);font-size:11px;display:flex;flex-direction:column;gap:2px;overflow-wrap:anywhere}',
      '.rtm-dir{padding:8px 9px;border-radius:9px;border:1px solid rgba(128,128,128,.28);background:rgba(128,128,128,.04);display:flex;flex-direction:column;gap:5px}',
      '.rtm-dir-text{white-space:pre-wrap;overflow-wrap:anywhere}',
      '.rtm-model-row{display:flex;flex-direction:column;gap:5px}',
      '.rtm-select{font:inherit;font-size:12px;padding:4px 7px;border-radius:7px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;max-width:100%}',
      '.rtm-turn{display:flex;flex-direction:column;gap:4px;padding:7px 8px;border-radius:9px;border:1px solid rgba(128,128,128,.25);background:rgba(128,128,128,.04)}',
      '.rtm-turn-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11px;opacity:.9}',
      '.rtm-action{display:grid;grid-template-columns:22px minmax(0,1fr) auto;gap:4px 6px;align-items:start;padding:3px 4px;border-radius:6px;background:rgba(128,128,128,.07);font-size:11px}',
      '.rtm-action-bad{background:rgba(194,58,43,.10)}',
      '.rtm-action-code{font-family:ui-monospace,Consolas,monospace;overflow-wrap:anywhere}',
      '.rtm-action-err{grid-column:2 / span 2;color:#c23a2b;overflow-wrap:anywhere}',
      '.rtm-action-detail{grid-column:2 / span 2;color:#b5651d;overflow-wrap:anywhere}',
      '.rtm-events{display:flex;flex-direction:column;gap:2px;font-size:11px;max-height:240px;overflow:auto;padding:5px 7px;border-radius:7px;background:rgba(128,128,128,.07);font-variant-numeric:tabular-nums}',
      '.rtm-event-row{display:flex;gap:6px;overflow-wrap:anywhere}',
      '.rtm-event-type{opacity:.55;flex:none;min-width:72px}',
      '.rtm-header-btn{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:12px;padding:3px 8px;border-radius:7px;border:1px solid rgba(128,128,128,.32);background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer}',
      '.rtm-header-btn:hover{background:rgba(128,128,128,.14)}',
      '.rtm-header-dot{width:7px;height:7px;border-radius:50%;background:#2f6fdf;display:inline-block}',
      '.rtm-pre{white-space:pre-wrap}',
      '.rts-page{display:flex;flex-direction:column;gap:14px;padding:4px 2px 24px;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary,inherit);max-width:760px}',
      '.rts-head{display:flex;flex-direction:column;gap:4px}',
      '.rts-title{font-size:16px;font-weight:650}',
      '.rts-hint{font-size:11.5px;opacity:.72;line-height:1.5}',
      '.rts-card{display:flex;flex-direction:column;gap:9px;padding:12px 14px;border-radius:10px;border:1px solid rgba(128,128,128,.25);background:rgba(128,128,128,.04)}',
      '.rts-card-title{font-weight:650;font-size:13px}',
      '.rts-row{display:grid;grid-template-columns:110px minmax(0,1fr);align-items:center;gap:10px}',
      '.rts-label{font-size:12px;opacity:.85}',
      '.rts-control{width:100%;max-width:100%;box-sizing:border-box}',
      '.rts-input{font:inherit;font-size:12px;padding:4px 7px;border-radius:7px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit}',
      '.rts-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.rts-ok{color:#23834a;font-size:12px}',
      '.rts-warn{color:#b5651d;font-size:12px;overflow-wrap:anywhere}',
      '.rts-err{color:#c23a2b;font-size:12px;overflow-wrap:anywhere}',
    ].join('\n')

    function rpcCall(ctx, method, args) {
      return ctx.connection.rpc.call('/api', RPC_PREFIX + method, { args: args || {} }).then(function(res) {
        if (!res || res.ok !== true) {
          const msg = res && res.error && res.error.message ? res.error.message : 'RPC 调用失败'
          throw new Error(msg)
        }
        return res.value
      })
    }

    function formatElapsed(ms) {
      const s = Math.max(0, Math.round((ms || 0) / 100) / 10)
      return s.toFixed(1) + 's'
    }

    function stateText(snap) {
      if (!snap || (!snap.active && (!snap.streams || snap.streams.length === 0))) return '未启动'
      if (snap.state === 'paused') {
        if (snap.pauseReason === 'human_input') return '人类接管中（持续感知）'
        if (snap.pauseReason === 'voice_barge_in') return '语音急停（已暂停）'
        return snap.pauseReason === 'user_input' ? '已暂停（用户输入）' : '已暂停（人工）'
      }
      if (snap.state === 'acting') return '执行中'
      if (snap.state === 'watching') return '运行中'
      return '已停止'
    }

    function stateBadgeClass(snap) {
      if (!snap) return 'rtm-badge rtm-badge-gray'
      if (snap.state === 'paused') return 'rtm-badge rtm-badge-orange'
      if (snap.state === 'acting') return 'rtm-badge rtm-badge-green'
      if (snap.state === 'watching') return 'rtm-badge rtm-badge-blue'
      return 'rtm-badge rtm-badge-gray'
    }

    function streamStateLabel(state) {
      if (state === 'streaming') return '采集中'
      if (state === 'minimized') return '已最小化'
      if (state === 'closed') return '已关闭'
      return '启动中'
    }

    function channelLabel(executor, fallbackReason) {
      if (executor === 'cua') return 'CUA 后台输入'
      if (fallbackReason && String(fallbackReason).indexOf('desktop_stream') === 0) return '原生 SendInput（桌面流）'
      if (fallbackReason) return '原生 SendInput（回退）'
      return '原生 SendInput'
    }

    function sourceLabel(source) {
      if (source === 'executor') return '执行者'
      if (source === 'planner') return '规划者'
      if (source === 'both') return '执行者+规划者'
      return source || '?'
    }

    function wakeSourceLabel(source) {
      if (source === 'jev') return 'Jev'
      if (source === 'directive') return 'directive'
      if (source === 'resume') return '继续'
      if (source === 'loop') return 'loop'
      if (source === 'stream') return '新帧'
      if (source === 'heartbeat') return '心跳观察'
      if (source === 'human') return '人类输入'
      if (source === 'user') return '用户消息'
      if (source === 'voice_delta') return '语音增量'
      if (source === 'voice_barge_in') return '语音急停'
      return 'LOOK'
    }

    function modelSourceLabel(source) {
      if (source === 'session') return '面板/会话覆盖'
      if (source === 'config') return '插件配置'
      if (source === 'main') return '跟随主模型'
      return source || '未知'
    }

    function HeaderButton(props) {
      return h('button', { type: 'button', className: 'rtm-header-btn', title: '打开 Realtime 监控面板', onClick: props.openRealtimePanel },
        h('span', { className: 'rtm-header-dot' }), 'Realtime')
    }

    function RealtimePanel(props) {
      const ctx = props.panelCtx
      const sid = props.panelSessionId || props.sessionId
      const [snap, setSnap] = useState(null)
      const [models, setModels] = useState([])
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [streamFilter, setStreamFilter] = useState('all')
      const [expandedJev, setExpandedJev] = useState({})
      const [showEvents, setShowEvents] = useState(true)

      useEffect(function() {
        if (!sid || !ctx) return undefined
        let disposed = false
        let inFlight = false
        let timer = null
        function poll() {
          if (disposed || inFlight) return
          inFlight = true
          rpcCall(ctx, 'snapshot', { sessionId: sid }).then(function(value) {
            if (!disposed) { setSnap(value); setError('') }
          }).catch(function(err) {
            if (!disposed) setError(String(err && err.message ? err.message : err))
          }).finally(function() { inFlight = false })
        }
        poll()
        timer = setInterval(poll, 700)
        return function() { disposed = true; if (timer) clearInterval(timer) }
      }, [sid, ctx])

      const activeSession = !!(snap && snap.active)
      useEffect(function() {
        if (!sid || !ctx) return undefined
        let disposed = false
        function loadModels() {
          rpcCall(ctx, 'listModels', { sessionId: sid }).then(function(list) {
            if (!disposed) setModels(Array.isArray(list) ? list : [])
          }).catch(function() {})
        }
        loadModels()
        const timer = setInterval(loadModels, 15000)
        return function() { disposed = true; clearInterval(timer) }
      }, [sid, ctx, activeSession])

      function runCommand(label, method, args) {
        if (!ctx) return
        setBusy(label)
        setError('')
        rpcCall(ctx, method, args).then(function(result) {
          if (result && result.ok === false) setError(result.error || result.message || '操作失败')
          if (result && result.snapshot) setSnap(result.snapshot)
        }).catch(function(err) {
          setError(String(err && err.message ? err.message : err))
        }).finally(function() { setBusy('') })
      }

      function onToggleJev(task) {
        runCommand('jev-' + task.id, 'setJevEnabled', { sessionId: sid, jevId: task.id, enabled: !task.enabled })
      }

      function onRemoveJev(task) {
        runCommand('jev-rm-' + task.id, 'removeJev', { sessionId: sid, jevId: task.id })
      }

      function onModelChange(ev) {
        const value = ev.target.value
        if (value === '__main__') { runCommand('model', 'setExecutorModel', { sessionId: sid }); return }
        const idx = value.indexOf('|')
        if (idx < 0) return
        runCommand('model', 'setExecutorModel', { sessionId: sid, provider: value.slice(0, idx), model: value.slice(idx + 1) })
      }

      const streams = (snap && snap.streams) || []
      const jevs = (snap && snap.jevs) || []
      const turns = (snap && snap.executor && snap.executor.turns) || []
      const events = (snap && snap.events) || []
      const effective = snap && snap.executorModel && snap.executorModel.effective
      const override = snap && snap.executorModelOverride
      const modelWarning = snap && snap.modelWarning
      const unified = snap && snap.unified
      const unifiedState = unified && unified.state
      const voice = snap && snap.voice
      const state = snap ? snap.state : 'stopped'
      const visibleTurns = useMemo(function() {
        return turns.filter(function(turn) { return streamFilter === 'all' || turn.primaryStreamId === streamFilter }).slice().reverse()
      }, [turns, streamFilter])

      function renderModelSelect() {
        let selectValue = '__main__'
        if (override && override.provider && override.model) selectValue = override.provider + '|' + override.model
        else if (effective && effective.source === 'config') selectValue = effective.provider + '|' + effective.model
        const byProvider = {}
        models.forEach(function(item) {
          if (!byProvider[item.provider]) byProvider[item.provider] = []
          byProvider[item.provider].push(item)
        })
        const known = {}
        models.forEach(function(item) { known[item.provider + '|' + item.model] = true })
        const groups = Object.keys(byProvider).sort().map(function(provider) {
          return h('optgroup', { key: provider, label: provider }, byProvider[provider].map(function(item) {
            const val = item.provider + '|' + item.model
            return h('option', { key: val, value: val }, item.name + ' (' + item.model + ')')
          }))
        })
        let extra = null
        if (selectValue !== '__main__' && !known[selectValue]) {
          extra = h('option', { key: 'extra', value: selectValue }, selectValue.replace('|', ' / ') + (effective && effective.source === 'config' ? '（插件配置）' : ''))
        }
        return h('select', { className: 'rtm-select', value: selectValue, onChange: onModelChange, disabled: !activeSession || busy === 'model' },
          h('option', { key: '__main__', value: '__main__' }, '跟随主会话模型'), extra, groups.length > 0 ? groups : null)
      }

      return h('div', { className: 'rtm-panel' },
        h('div', { className: 'rtm-head' },
          h('div', { className: 'rtm-head-row' },
            h('div', { className: 'rtm-title' }, 'Realtime 监控',
              h('span', { className: stateBadgeClass(snap) }, stateText(snap)),
              snap ? h('span', { className: 'rtm-badge rtm-badge-purple' }, snap.architecture === 'unified' ? 'UNIFIED' : (snap.executionMode || 'watch') === 'loop' ? 'LOOP' : 'WATCH') : null,
              snap && snap.loopStalled ? h('span', { className: 'rtm-badge rtm-badge-orange' }, '控制环已暂停') : null),
            h('div', { className: 'rtm-meta' }, snap ? ('已运行 ' + formatElapsed(snap.elapsedMs)) : '')),
          h('div', { className: 'rtm-controls' },
            state === 'paused'
              ? h('button', { type: 'button', className: 'rtm-btn rtm-btn-primary', disabled: !activeSession || !!busy, onClick: function() { runCommand('resume', 'resume', { sessionId: sid }) } }, busy === 'resume' ? '继续中…' : '继续')
              : h('button', { type: 'button', className: 'rtm-btn', disabled: !activeSession || state === 'paused' || !!busy, onClick: function() { runCommand('pause', 'pause', { sessionId: sid }) } }, busy === 'pause' ? '暂停中…' : '暂停'),
            h('button', { type: 'button', className: 'rtm-btn rtm-btn-warn', disabled: !activeSession || !!busy, onClick: function() { runCommand('stop', 'stop', { sessionId: sid, reason: 'panel_stop' }) } }, busy === 'stop' ? '停止中…' : '停止会话'),
            snap && snap.goal ? h('span', { className: 'rtm-meta', title: snap.goal }, '目标：' + snap.goal) : null),
          error ? h('div', { className: 'rtm-error' }, error) : null,
          snap && snap.cuaAnimationsBlocked === false ? h('div', { className: 'rtm-error', style: { color: '#b85c10', borderColor: 'rgba(184,92,16,.45)', background: 'rgba(184,92,16,.13)' } }, 'CUA 操作动画当前开启，每次移动点击会增加 200~600ms 延迟；实时操作建议在 CUA 偏好设置中关闭「显示操作动画」') : null),
        !snap ? h('div', { className: 'rtm-hint' }, '加载中…') : null,
        snap && !activeSession && streams.length === 0
          ? h('div', { className: 'rtm-hint' }, '当前会话还没有实时任务。发送消息开启实时会话后，这里会显示当前会话模型（原生 Agent）的桌面画面、语音/ASR 状态、任务队列、虚拟笔记本、动作结果、事件日志和人类接管状态。')
          : null,
        snap && voice ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' }, h('span', null, '语音 / ASR 监控'), h('span', { className: 'rtm-sec-count' }, voice.configuredProvider)),
          h('div', { className: 'rtm-card-row' },
            h('span', { className: 'rtm-badge' + (voice.running ? ' rtm-badge-blue' : ' rtm-badge-gray') }, voice.running ? '语音运行中' : '语音未运行'),
            h('span', { className: 'rtm-badge' + (voice.ready ? ' rtm-badge-green' : ' rtm-badge-orange') }, voice.ready ? '识别器就绪' : (voice.running ? '等待就绪' : '未就绪')),
            h('span', { className: 'rtm-badge' + (voice.speaking ? ' rtm-badge-purple' : ' rtm-badge-gray') }, voice.speaking ? '正在说话' : '静默'),
            h('span', { className: 'rtm-badge rtm-badge-gray' }, '急停 ' + voice.bargeInCount + ' 次'),
            voice.detail ? h('span', { className: 'rtm-badge rtm-badge-gray' }, voice.detail) : null,
            voice.enabled ? null : h('span', { className: 'rtm-badge rtm-badge-orange' }, 'voice.enabled=false')),
          voice.lastError ? h('div', { className: 'rtm-error' }, '语音错误：' + voice.lastError) : null,
          h('div', { className: 'rtm-dir' },
            h('div', { className: 'rtm-meta' }, '正在说的话 live_unfinalized'),
            h('div', { className: 'rtm-dir-text' }, voice.liveUtterance || '（无）'),
            h('div', { className: 'rtm-meta' }, '待模型消费 new_committed'),
            h('div', { className: 'rtm-dir-text' }, voice.committedPending && voice.committedPending.length ? voice.committedPending.join(' | ') : '（无）'),
            voice.recentHistory && voice.recentHistory.length ? h('div', { className: 'rtm-meta' }, '最近已消费：' + voice.recentHistory.join(' | ')) : null),
          h('div', { className: 'rtm-meta' },
            '最近事件：' + (voice.lastEvent || '无')
            + ' · 分流：' + (voice.lastTier || '-')
            + (voice.lastReason ? '（' + voice.lastReason + '）' : '')
            + (voice.lastText ? ' · 文本：' + voice.lastText : ''))) : null,
        streams.length > 0 ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' }, h('span', null, snap.architecture === 'unified' ? '桌面监控' : '窗口监控'), h('span', { className: 'rtm-sec-count' }, streams.length + ' 条流')),
          h('div', { className: 'rtm-cards' }, streams.map(function(s) {
            const cardClass = 'rtm-card' + (s.primary ? ' rtm-card-primary' : '') + (s.executing ? ' rtm-card-executing' : '') + (s.scope === 'desktop' ? ' rtm-card-desktop' : '')
            return h('div', { key: s.streamId, className: cardClass },
              s.thumbnailBase64
                ? h('img', { className: 'rtm-thumb', src: 'data:image/jpeg;base64,' + s.thumbnailBase64, alt: s.title })
                : h('div', { className: 'rtm-thumb-empty' }, '暂无画面'),
              h('div', { className: 'rtm-card-title', title: s.title }, s.title || s.streamId),
              h('div', { className: 'rtm-card-row' },
                h('span', { className: 'rtm-badge' + (s.state === 'streaming' ? ' rtm-badge-green' : s.state === 'closed' ? ' rtm-badge-red' : ' rtm-badge-gray') }, streamStateLabel(s.state)),
                h('span', { className: 'rtm-badge rtm-badge-gray' }, s.scope === 'desktop' ? '桌面 DXGI' : '窗口 WGC'),
                s.primary ? h('span', { className: 'rtm-badge rtm-badge-blue' }, '主目标') : null,
                s.executing ? h('span', { className: 'rtm-badge rtm-badge-green' }, '执行中') : null),
              h('div', { className: 'rtm-card-row' },
                h('span', { className: 'rtm-badge' + (s.cuaChannel === 'cua' ? ' rtm-badge-purple' : ' rtm-badge-orange') },
                  s.cuaChannel === 'cua' ? 'CUA 通道：健康（后台输入·不抢鼠标）' :
                  s.cuaChannel === 'cua_degraded' ? 'CUA 通道：已降级（原生回退）' :
                  s.cuaChannel === 'native_desktop' ? 'CUA 通道：不适用（桌面流原生 SendInput）' :
                  s.cuaChannel === 'native_forced' ? 'CUA 通道：强制原生 SendInput' :
                  (s.pointerOwning ? '原生 SendInput · 会占用鼠标' : 'CUA 后台输入 · 不抢鼠标'))),
              s.degradedReason ? h('div', { className: 'rtm-meta', style: { color: '#c23a2b' } }, 'CUA 已降级：' + s.degradedReason) : null,
              h('div', { className: 'rtm-meta' },
                h('span', null, s.streamId),
                s.process ? h('span', null, s.process) : null,
                s.bounds && s.bounds.width ? h('span', null, s.bounds.width + '×' + s.bounds.height) : null),
              h('div', { className: 'rtm-meta' },
                h('span', null, 'seq ' + s.lastSeq),
                h('span', null, Math.round((s.fps || 0) * 10) / 10 + ' fps'),
                snap.architecture === 'unified' ? null : h('span', null, s.jevCount + ' 个 Jev')),
              s.hwnd ? h('div', { className: 'rtm-meta' }, 'hwnd ' + s.hwnd) : null)
          }))) : null,
        unifiedState ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' },
            h('span', null, '统一任务队列 / 虚拟笔记本'),
            h('span', { className: 'rtm-sec-count' }, 'rev ' + unifiedState.revision + ' · epoch ' + unified.controlEpoch)),
          unified.humanYield ? h('div', { className: 'rtm-error' }, '检测到非注入鼠标或键盘输入：GUI 行动已让权，画面与模型观察继续。') : null,
          h('div', { className: 'rtm-cards' }, unifiedState.tasks.map(function(task) {
            return h('div', { key: task.id, className: 'rtm-card' + (task.id === unifiedState.activeTaskId ? ' rtm-card-primary' : '') },
              h('div', { className: 'rtm-card-row' },
                h('span', { className: 'rtm-card-title' }, task.title),
                h('span', { className: 'rtm-badge' + (task.status === 'done' ? ' rtm-badge-green' : task.status === 'blocked' ? ' rtm-badge-orange' : ' rtm-badge-blue') }, task.status),
                h('span', { className: 'rtm-badge rtm-badge-gray' }, 'P' + task.priority)),
              h('div', { className: 'rtm-meta' }, task.id + ' · ' + task.createdBy + (task.streamId ? ' · ' + task.streamId : '')),
              task.blockedReason ? h('div', { className: 'rtm-meta' }, task.blockedReason) : null,
              task.evidence ? h('div', { className: 'rtm-meta' }, '证据：' + task.evidence) : null)
          })),
          unifiedState.notes.length > 0 ? h('div', { className: 'rtm-events' }, unifiedState.notes.map(function(note) {
            return h('div', { key: note.key, className: 'rtm-event-row' },
              h('span', { className: 'rtm-badge' + (note.kind === 'hypothesis' ? ' rtm-badge-orange' : ' rtm-badge-gray') }, note.kind),
              h('span', null, note.key + '：' + note.value))
          })) : h('div', { className: 'rtm-meta' }, '笔记本为空'),
          h('div', { className: 'rtm-sec-title' }, h('span', null, '共享因果账本'), h('span', { className: 'rtm-sec-count' }, unifiedState.events.length + ' 条')),
          h('div', { className: 'rtm-events' }, unifiedState.events.slice(-16).reverse().map(function(ev) {
            return h('div', { key: ev.id, className: 'rtm-event-row' },
              h('span', { className: 'rtm-badge' + (ev.actor === 'human' ? ' rtm-badge-orange' : ev.actor === 'model' ? ' rtm-badge-blue' : ' rtm-badge-gray') }, ev.actor),
              h('span', null, ev.summary + (ev.outcome ? ' → ' + ev.outcome : '')))
          }))) : null,
        snap && snap.active && snap.architecture !== 'unified' ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' }, h('span', null, 'Jev 触发条件'), h('span', { className: 'rtm-sec-count' }, jevs.length + ' 个任务')),
          (function() {
            const statuses = (snap && snap.jevBatchStatus) || []
            const degraded = statuses.filter(function(b) { return b.degradedNetwork })
            if (!degraded.length && !statuses.length) return null
            return h('div', null,
              degraded.length > 0 ? h('div', { className: 'rtm-error', style: { color: '#b85c10', borderColor: 'rgba(184,92,16,.45)', background: 'rgba(184,92,16,.13)' } },
                '网络延迟较高，已自动降频' + (Math.max.apply(null, degraded.map(function(b) { return b.backoffMultiplier || 1 })) > 1 ? '（×' + Math.max.apply(null, degraded.map(function(b) { return b.backoffMultiplier || 1 })) + '）' : '') + '：' + degraded.map(function(b) { return b.streamId }).join('、')) : null,
              h('div', { className: 'rtm-meta' }, statuses.map(function(b) {
                const remaining = Math.max(0, Math.round((b.backoffUntilMs || 0) - (snap.elapsedMs || 0)))
                return h('span', { key: b.streamId },
                  b.streamId + ' 批处理：' + (b.inFlight ? '判定中' : (b.lastBatchTaskCount || 0) + ' 任务') + ' · ' + (b.lastBatchDurationMs || 0) + 'ms'
                  + (b.backoffMultiplier > 1 ? ' · 退避×' + b.backoffMultiplier + (remaining > 0 ? '（' + remaining + 'ms）' : '') : '')
                  + (b.pendingFrameSeq !== undefined ? ' · 待判 seq ' + b.pendingFrameSeq : ''))
              })))
          })(),
          jevs.length === 0 ? h('div', { className: 'rtm-hint' }, '还没有 Jev 任务。规划者可用 realtime_jev_set 创建（每个任务一条判据）。') : null,
          jevs.map(function(task) {
            const last = task.lastDecision
            const expanded = !!expandedJev[task.id]
            return h('div', { key: task.id, className: 'rtm-jev' + (task.enabled ? '' : ' rtm-jev-off') },
              h('div', { className: 'rtm-jev-head' },
                h('input', { type: 'checkbox', checked: !!task.enabled, disabled: !activeSession || !!busy, onChange: function() { onToggleJev(task) }, title: '启用/停用' }),
                h('span', { className: 'rtm-jev-name' }, task.name),
                h('span', { className: 'rtm-jev-id' }, task.id),
                h('span', { className: 'rtm-badge rtm-badge-gray' }, '→ ' + task.streamId),
                h('span', { className: 'rtm-badge rtm-badge-purple' }, 'deliver: ' + sourceLabel(task.deliver)),
                task.labels.map(function(label) { return h('span', { key: label, className: 'rtm-badge' + (label.toUpperCase() === 'IGNORE' || label.toUpperCase() === 'WAIT' ? ' rtm-badge-gray' : ' rtm-badge-blue') }, label) }),
                task.enabled ? null : h('span', { className: 'rtm-badge rtm-badge-red' }, '已停用'),
                h('span', { style: { flex: 1 } }),
                h('button', { type: 'button', className: 'rtm-btn rtm-btn-sm', disabled: !activeSession || !!busy, onClick: function() { onRemoveJev(task) } }, '删除')),
              h('div', { className: 'rtm-jev-criterion' }, task.criterion),
              h('div', { className: 'rtm-meta' },
                h('span', null, '触发 ' + task.triggerCount + ' 次'),
                task.cooldownMs !== undefined ? h('span', null, '冷却 ' + task.cooldownMs + 'ms') : null,
                task.sampleFps !== undefined ? h('span', null, '采样 ' + task.sampleFps + 'fps') : null,
                task.maxTriggers !== undefined ? h('span', null, '上限 ' + task.triggerCount + '/' + task.maxTriggers) : null,
                task.disabledReason ? h('span', null, '已停用：' + task.disabledReason) : null),
              last ? h('div', { className: 'rtm-jev-last' },
                '最近判定：',
                h('span', { className: 'rtm-badge' + (last.label === 'ERROR' ? ' rtm-badge-red' : (last.label === 'IGNORE' || last.label === 'WAIT') ? ' rtm-badge-gray' : ' rtm-badge-green') }, last.label),
                ' seq ' + last.frameSeq + ' · t=' + last.frameTMs + 'ms · ' + (last.durationMs !== undefined ? last.durationMs + 'ms · ' : '') + last.reason,
                task.recentDecisions && task.recentDecisions.length > 1
                  ? h('button', { type: 'button', className: 'rtm-btn rtm-btn-sm', style: { marginLeft: '6px' }, onClick: function() { setExpandedJev(function(prev) { const next = Object.assign({}, prev); next[task.id] = !prev[task.id]; return next }) } }, expanded ? '收起' : '展开最近判定')
                  : null)
                : h('div', { className: 'rtm-jev-last' }, '尚无判定结果'),
              expanded && task.recentDecisions ? h('div', { className: 'rtm-jev-recent' }, task.recentDecisions.slice().reverse().map(function(item, idx) {
                return h('div', { key: idx }, 'seq ' + item.frameSeq + ' · ' + item.label + ' · ' + item.reason)
              })) : null)
          })) : null,
        snap ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' }, h('span', null, snap.architecture === 'unified' ? '当前任务 / 统一模型' : 'Directive / 执行者'), h('span', { className: 'rtm-sec-count' }, 'v' + (snap.directiveVersion || 0))),
          h('div', { className: 'rtm-dir' },
            snap.directive
              ? [
                h('div', { key: 'head', className: 'rtm-card-row' },
                  h('span', { className: 'rtm-badge rtm-badge-blue' }, 'v' + snap.directive.version),
                  h('span', { className: 'rtm-badge rtm-badge-purple' }, (snap.directive.mode || 'watch') === 'loop' ? 'LOOP' : 'WATCH'),
                  snap.directive.settleMs !== undefined ? h('span', { className: 'rtm-badge rtm-badge-gray' }, 'settle ' + snap.directive.settleMs + 'ms') : null,
                  snap.directive.maxFrames !== undefined ? h('span', { className: 'rtm-badge rtm-badge-gray' }, '帧数 ' + snap.directive.maxFrames) : null,
                  h('span', { className: 'rtm-badge rtm-badge-gray' }, '→ ' + snap.directive.targetStreamId),
                  h('span', { className: 'rtm-meta' }, new Date(snap.directive.updatedAt || Date.now()).toLocaleTimeString())),
                h('div', { key: 'text', className: 'rtm-dir-text' }, snap.directive.text),
                snap.directive.allowedOps && snap.directive.allowedOps.length ? h('div', { key: 'ops', className: 'rtm-meta' }, '允许动作：' + snap.directive.allowedOps.join(', ')) : null,
                snap.directive.constraints ? h('div', { key: 'c', className: 'rtm-meta' }, '约束：' + snap.directive.constraints) : null,
                snap.directive.stopWhen ? h('div', { key: 's', className: 'rtm-meta' }, '停止条件：' + snap.directive.stopWhen) : null,
                snap.directive.ttlMs ? h('div', { key: 'ttl', className: 'rtm-meta' }, '有效期：' + snap.directive.ttlMs + 'ms') : null,
              ]
              : h('div', { className: 'rtm-meta' }, snap.architecture === 'unified' ? '当前没有活动任务。' : '尚未设置 directive。规划者可用 realtime_directive 下发执行者任务提示词。')),
          h('div', { className: 'rtm-model-row' },
            h('div', { className: 'rtm-card-row' },
              h('span', { style: { fontWeight: 600 } }, snap.architecture === 'unified' ? '统一模型' : '执行者模型'),
              effective ? h('span', { className: 'rtm-badge rtm-badge-blue' }, effective.label) : h('span', { className: 'rtm-badge rtm-badge-gray' }, '未解析'),
              effective ? h('span', { className: 'rtm-badge rtm-badge-gray' }, modelSourceLabel(effective.source)) : null),
            renderModelSelect(),
            modelWarning ? h('div', { className: 'rtm-error' }, modelWarning) : null,
            h('div', { className: 'rtm-meta' },
              h('span', null, '执行者：' + ((snap.executor && snap.executor.state) || 'idle')),
              h('span', null, '排队包：' + ((snap.executor && snap.executor.queuedPackets) || 0)),
              snap.executor && snap.executor.currentTurn ? h('span', null, '当前回合：' + snap.executor.currentTurn.turnId + ' · ' + snap.executor.currentTurn.model + ' · ' + snap.executor.currentTurn.actionCount + ' 动作') : null))): null,
        snap ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' },
            h('span', null, (snap.architecture === 'unified' ? '统一模型回合' : '执行者动作日志') + (visibleTurns.length ? '（最近 ' + visibleTurns.length + ' 回合）' : '')),
            h('select', { className: 'rtm-select', value: streamFilter, onChange: function(ev) { setStreamFilter(ev.target.value) } },
              h('option', { value: 'all' }, '全部窗口'),
              streams.map(function(s) { return h('option', { key: s.streamId, value: s.streamId }, s.title + ' (' + s.streamId + ')') }))),
          visibleTurns.length === 0 ? h('div', { className: 'rtm-hint' }, snap.architecture === 'unified'
            ? '还没有模型回合。统一模型观察画面、维护任务与笔记后，这里会按回合列出模型输出、动作结果、通道与耗时。'
            : '还没有执行者回合。Jev 命中或下发 directive 后，这里会按回合列出触发的 Jev、主窗口、动作原文、通道、耗时和失败/降级原因。') : null,
          visibleTurns.map(function(turn) {
            return h('div', { key: turn.turnId, className: 'rtm-turn' },
              h('div', { className: 'rtm-turn-head' },
                h('span', { className: 'rtm-badge rtm-badge-blue' }, turn.turnId),
                h('span', { className: 'rtm-badge' + (turn.endReason === 'error' ? ' rtm-badge-red' : turn.endReason === 'done' ? ' rtm-badge-green' : turn.failedCount > 0 ? ' rtm-badge-orange' : ' rtm-badge-gray') }, turn.endReason),
                turn.finishReason === 'max-tokens' ? h('span', { className: 'rtm-badge rtm-badge-orange' }, '输出上限 MAX-TOKENS') : null,
                turn.finishReason && turn.finishReason !== 'completed' && turn.finishReason !== 'max-tokens' ? h('span', { className: 'rtm-badge rtm-badge-orange' }, '结束原因 ' + turn.finishReason) : null,
                turn.truncated ? h('span', { className: 'rtm-badge rtm-badge-orange' }, '已截断') : null,
                turn.skipped ? h('span', { className: 'rtm-badge rtm-badge-gray' }, 'SKIP') : null,
                h('span', { className: 'rtm-badge rtm-badge-gray' }, '来源：' + wakeSourceLabel(turn.triggerSource)),
                turn.actionName ? h('span', { className: 'rtm-badge rtm-badge-purple' }, turn.actionName) : null,
                h('span', { className: 'rtm-badge rtm-badge-gray' }, turn.primaryStreamId),
                h('span', { className: 'rtm-meta' }, 't=' + formatElapsed(turn.startedAtMs) + ' · 耗时 ' + turn.durationMs + 'ms · ' + turn.successCount + '/' + turn.actionCount + ' 成功' + (turn.failedCount ? ' · ' + turn.failedCount + ' 失败' : '') + (turn.degradedCount ? ' · ' + turn.degradedCount + ' 降级' : '') + (turn.frameAgeMs !== undefined ? ' · 帧龄 ' + turn.frameAgeMs + 'ms' : '') + (turn.queueWaitMs !== undefined ? ' · 排队 ' + turn.queueWaitMs + 'ms' : '') + (turn.model ? ' · ' + turn.model : ''))),
              turn.error ? h('div', { className: 'rtm-action-err' }, turn.error) : null,
              turn.output
                ? h('div', { className: 'rtm-pre', style: { padding: '5px 7px', borderRadius: '6px', background: 'rgba(128,128,128,.08)', overflowWrap: 'anywhere' } }, turn.output)
                : (snap.architecture === 'unified' ? h('div', { className: 'rtm-meta' }, '（模型空输出）') : null),
              !turn.actions || turn.actions.length === 0 ? h('div', { className: 'rtm-meta' }, '（本回合无动作）') : turn.actions.map(function(act, idx) {
                const bad = !act.ok
                return h('div', { key: idx, className: 'rtm-action' + (bad ? ' rtm-action-bad' : '') },
                  h('span', { className: 'rtm-meta' }, String(act.index !== undefined ? act.index : idx + 1)),
                  h('div', { style: { minWidth: 0 } },
                    h('div', { className: 'rtm-action-code' }, act.action),
                    h('div', { className: 'rtm-meta' },
                      h('span', { className: 'rtm-badge' + (act.executor === 'cua' ? ' rtm-badge-purple' : ' rtm-badge-orange') }, channelLabel(act.executor, act.fallbackReason)),
                      act.latencyMs !== undefined ? h('span', null, act.latencyMs + 'ms') : null,
                      (function() {
                        var targetTitle = act.hitTitle || act.fgTitle
                        var targetProcess = act.hitTitle ? act.hitProcess : act.fgProcess
                        return targetTitle || targetProcess ? h('span', { className: 'rtm-meta' }, '→ ' + (targetTitle || '') + (targetProcess ? ' (' + targetProcess + ')' : '')) : null
                      })(),
                      act.fallbackReason ? h('span', { className: 'rtm-meta' }, act.fallbackReason) : null)),
                  h('span', { className: 'rtm-badge' + (bad ? ' rtm-badge-red' : ' rtm-badge-green') }, bad ? '失败' : '成功'),
                  bad && (act.error || act.fallbackReason) ? h('div', { className: 'rtm-action-err' }, (act.error || '') + (act.fallbackReason ? ' [' + act.fallbackReason + ']' : '') + (act.fallbackDetail ? ' — ' + act.fallbackDetail : '')) : null,
                  !bad && act.fallbackDetail ? h('div', { className: 'rtm-action-detail' }, act.fallbackDetail) : null)
              }))
          })) : null,
        snap ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' },
            h('span', null, '事件时间线'),
            h('button', { type: 'button', className: 'rtm-btn rtm-btn-sm', onClick: function() { setShowEvents(!showEvents) } }, showEvents ? '收起' : '展开（最近 ' + Math.min(events.length, 40) + ' 条）')),
          showEvents ? h('div', { className: 'rtm-events' }, events.slice(-40).reverse().map(function(ev, idx) {
            return h('div', { key: ev.seq || idx, className: 'rtm-event-row' },
              h('span', { className: 'rtm-event-type' }, formatElapsed(ev.atMs)),
              h('span', { className: 'rtm-badge rtm-badge-gray' }, ev.type),
              h('span', null, ev.message))
          })) : null): null,
        snap ? h('div', { className: 'rtm-meta' },
          '帧 ' + snap.stats.framesEmitted + (snap.architecture === 'unified' ? '' : ' · Jev 调用 ' + snap.stats.jevCalls + ' / 命中 ' + snap.stats.jevHits + ' / 错误 ' + snap.stats.jevErrors + ' · 触发 ' + snap.stats.triggers) + ' · 包 ' + snap.stats.packetsBuilt + ' · 模型回合 ' + snap.stats.executorTurns + ' · 动作 ' + snap.stats.actionsSucceeded + '/' + snap.stats.actionsDispatched + ' · CUA ' + snap.stats.cuaActions + ' / 原生 ' + snap.stats.nativeActions + ' / 回退 ' + snap.stats.cuaFallbacks) : null,
        snap && snap.stats && snap.stats.trajectoryPath ? h('div', { className: 'rtm-meta', style: { overflowWrap: 'anywhere' } }, '轨迹日志：' + snap.stats.trajectoryPath) : null)
    }

    function settingsFormFromView(view) {
      const models = (view && view.models) || {}
      const executor = models.executor || {}
      const jev = models.jev || {}
      return {
        executorProvider: executor.provider || '',
        executorModel: executor.model || '',
        jevMode: jev.mode || 'systemone',
        jevProvider: jev.provider || '',
        jevModel: jev.model || '',
        jevEndpoint: jev.endpoint || '',
      }
    }

    function modelOptionLabel(model) {
      return model.name === model.id ? model.id : (model.name + '（' + model.id + '）')
    }

    function renderModelOptions(models, currentModel, emptyLabel) {
      const options = []
      if (emptyLabel) options.push(h('option', { key: '__empty__', value: '' }, emptyLabel))
      models.forEach(function(model) {
        options.push(h('option', { key: model.id, value: model.id }, modelOptionLabel(model)))
      })
      if (currentModel && !models.some(function(model) { return model.id === currentModel })) {
        options.push(h('option', { key: '__extra__', value: currentModel }, currentModel + '（当前值）'))
      }
      return options
    }

    function RealtimeSettingsSection(props) {
      const ctx = props.settingsCtx || props.ctx
      const [view, setView] = useState(null)
      const [form, setForm] = useState(settingsFormFromView(null))
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')

      function load() {
        setBusy('load')
        setError('')
        rpcCall(ctx, 'describeSettings', {}).then(function(result) {
          setView(result)
          setForm(settingsFormFromView(result))
        }).catch(function(err) {
          setError(String(err && err.message ? err.message : err))
        }).finally(function() { setBusy('') })
      }

      useEffect(function() {
        load()
      }, [])

      function setField(name, value) {
        setForm(function(prev) {
          const next = Object.assign({}, prev)
          next[name] = value
          if (name === 'executorProvider') {
            const entry = ((view && view.catalog) || []).find(function(p) { return p.id === value })
            next.executorModel = value === '' ? '' : ((entry && entry.models && entry.models[0] && entry.models[0].id) || '')
          }
          if (name === 'jevProvider') {
            const entry = ((view && view.catalog) || []).find(function(p) { return p.id === value })
            next.jevModel = (entry && entry.models && entry.models[0] && entry.models[0].id) || ''
          }
          if (name === 'jevMode' && value === 'llm' && !next.jevProvider) {
            const first = ((view && view.catalog) || [])[0]
            if (first) {
              next.jevProvider = first.id
              next.jevModel = (first.models && first.models[0] && first.models[0].id) || ''
            }
          }
          return next
        })
        setNotice('')
      }

      function save() {
        setBusy('save')
        setError('')
        setNotice('')
        const payload = {
          executor: { provider: form.executorProvider, model: form.executorProvider === '' ? '' : form.executorModel },
          jev: { mode: form.jevMode, provider: form.jevProvider, model: form.jevModel, endpoint: form.jevEndpoint },
        }
        rpcCall(ctx, 'saveSettings', { models: payload }).then(function(result) {
          setView(result)
          setForm(settingsFormFromView(result))
          setNotice('已保存。新启动的实时会话将使用这些模型。')
        }).catch(function(err) {
          setError(String(err && err.message ? err.message : err))
        }).finally(function() { setBusy('') })
      }

      const catalog = (view && view.catalog) || []
      const executorEntry = catalog.find(function(p) { return p.id === form.executorProvider })
      const executorModels = (executorEntry && executorEntry.models) || []
      const jevEntry = catalog.find(function(p) { return p.id === form.jevProvider })
      const jevModels = (jevEntry && jevEntry.models) || []
      const defaultSelection = view && view.defaultSelection
      const followLabel = '跟随主会话模型' + (defaultSelection ? '（' + defaultSelection.provider + ' / ' + defaultSelection.model + '）' : '')
      const jevIsLlm = form.jevMode === 'llm'
      const jevIsRemote = form.jevMode === 'systemone' || form.jevMode === 'openai-compat'
      let effectiveSummary = ''
      if (view && view.models) {
        const ex = view.models.executor.provider ? (view.models.executor.provider + ' / ' + view.models.executor.model) : '跟随主会话模型'
        let jv = view.models.jev.mode
        if (view.models.jev.mode === 'llm') jv = 'llm / ' + view.models.jev.provider + ' / ' + view.models.jev.model
        else if (view.models.jev.mode !== 'direct') jv = view.models.jev.mode + ' / ' + view.models.jev.model
        effectiveSummary = '当前生效：执行者 ' + ex + ' · Jev ' + jv
      }

      return h('div', { className: 'rts-page' },
        h('div', { className: 'rts-head' },
          h('div', { className: 'rts-title' }, 'Realtime Agent 模型设置'),
          h('div', { className: 'rts-hint' }, '提前配置实时执行者与 Jev 看门狗使用的模型；保存后会持久化到当前 profile，并对新启动的实时会话生效。会话运行期间仍可在右侧 Realtime 面板临时切换执行者模型。')),
        error ? h('div', { className: 'rts-err' }, error) : null,
        notice ? h('div', { className: 'rts-ok' }, notice) : null,
        view && view.warning ? h('div', { className: 'rts-warn' }, view.warning) : null,
        !view && !error ? h('div', { className: 'rts-hint' }, '加载中…') : null,
        h('section', { className: 'rts-card' },
          h('div', { className: 'rts-card-title' }, '统一视觉模型（旧版 Executor 共用）'),
          h('div', { className: 'rts-hint' }, '统一模式中负责规划、观察、等待和动作的唯一模型，必须支持图像输入。选择「跟随主会话模型」表示不单独指定，随主对话模型变化。'),
          h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '供应商'),
            h('select', { className: 'rtm-select rts-control', value: form.executorProvider, disabled: !!busy, onChange: function(ev) { setField('executorProvider', ev.target.value) } },
              h('option', { value: '' }, followLabel),
              catalog.map(function(provider) {
                return h('option', { key: provider.id, value: provider.id }, (provider.name && provider.name !== provider.id ? provider.name + '（' + provider.id + '）' : provider.id))
              }),
              form.executorProvider && !catalog.some(function(p) { return p.id === form.executorProvider })
                ? h('option', { value: form.executorProvider }, form.executorProvider + '（当前值）')
                : null)),
          h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '模型'),
            h('select', { className: 'rtm-select rts-control', value: form.executorModel, disabled: !!busy || form.executorProvider === '', onChange: function(ev) { setField('executorModel', ev.target.value) } },
              form.executorProvider === '' ? h('option', { value: '' }, followLabel) : null,
              form.executorProvider === '' ? null : renderModelOptions(executorModels, form.executorModel, null)))),
        h('section', { className: 'rts-card' },
          h('div', { className: 'rts-card-title' }, '旧版 Jev 看门狗模型（仅 legacy）'),
          h('div', { className: 'rts-hint' }, '仅 architecture.mode=legacy 时使用；统一模式不会创建 Jev 请求。「DSH 供应商模型（llm）」复用当前 DSH 图像模型，SystemOne / OpenAI 兼容模式使用独立端点。'),
          h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '判定后端'),
            h('select', { className: 'rtm-select rts-control', value: form.jevMode, disabled: !!busy, onChange: function(ev) { setField('jevMode', ev.target.value) } },
              h('option', { value: 'systemone' }, 'SystemOne 端点（systemone）'),
              h('option', { value: 'llm' }, 'DSH 供应商模型（llm）'),
              h('option', { value: 'openai-compat' }, 'OpenAI 兼容端点（openai-compat）'),
              h('option', { value: 'direct' }, '不调模型，直接触发（direct）'))),
          jevIsLlm ? h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '供应商'),
            h('select', { className: 'rtm-select rts-control', value: form.jevProvider, disabled: !!busy, onChange: function(ev) { setField('jevProvider', ev.target.value) } },
              catalog.map(function(provider) {
                return h('option', { key: provider.id, value: provider.id }, (provider.name && provider.name !== provider.id ? provider.name + '（' + provider.id + '）' : provider.id))
              }),
              form.jevProvider && !catalog.some(function(p) { return p.id === form.jevProvider })
                ? h('option', { value: form.jevProvider }, form.jevProvider + '（当前值）')
                : null)) : null,
          jevIsLlm ? h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '模型'),
            h('select', { className: 'rtm-select rts-control', value: form.jevModel, disabled: !!busy || form.jevProvider === '', onChange: function(ev) { setField('jevModel', ev.target.value) } },
              renderModelOptions(jevModels, form.jevModel, form.jevProvider === '' ? '请选择供应商' : null))) : null,
          jevIsRemote ? h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '模型名'),
            h('input', { className: 'rts-input rts-control', type: 'text', value: form.jevModel, disabled: !!busy, placeholder: 'vision-model', onChange: function(ev) { setField('jevModel', ev.target.value) } })) : null,
          jevIsRemote ? h('label', { className: 'rts-row' },
            h('span', { className: 'rts-label' }, '端点'),
            h('input', { className: 'rts-input rts-control', type: 'text', value: form.jevEndpoint, disabled: !!busy, placeholder: 'http://127.0.0.1:8000/v1/chat/completions', onChange: function(ev) { setField('jevEndpoint', ev.target.value) } })) : null,
          form.jevMode === 'direct' ? h('div', { className: 'rts-hint' }, 'direct 模式不调用判定模型，每个采样帧都会被当作命中（仅用于调试）。') : null),
        h('div', { className: 'rts-actions' },
          h('button', { type: 'button', className: 'rtm-btn rtm-btn-primary', disabled: !!busy || !view, onClick: save }, busy === 'save' ? '保存中…' : '保存模型设置'),
          h('button', { type: 'button', className: 'rtm-btn', disabled: !!busy || !view, onClick: load }, busy === 'load' ? '读取中…' : '重新读取'),
          view && view.saved ? h('span', { className: 'rtm-badge rtm-badge-blue' }, '已保存到 profile') : (view ? h('span', { className: 'rtm-badge rtm-badge-gray' }, '当前使用默认配置') : null),
          effectiveSummary ? h('span', { className: 'rtm-meta' }, effectiveSummary) : null))
    }

    function apply(ctx) {
      const style = document.createElement('style')
      style.dataset.plugin = TAB_ID
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(function() { return function() { style.remove() } })
      ctx.effect(function() {
        return ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          multiple: false,
          priority: 'builtin',
          title: function() { return 'Realtime' },
        })
      }, 'realtime.panel-tab')
      ctx.effect(function() {
        return ctx.slots.inject('sidebar.right.pane.tab', function() {
          return ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: function(sessionId) { return { panelSessionId: sessionId, panelCtx: ctx } },
          }, RealtimePanel)
        })
      }, 'realtime.panel-body')
      ctx.effect(function() {
        return ctx.slots.inject('conversation.session.header.actions', function() {
          return ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: TAB_ID,
            order: 60,
            inject: function(sessionId) {
              return {
                openRealtimePanel: function() {
                  try {
                    ctx.sidebarRight.openTabIn(sessionId, TAB_KIND)
                    if (!ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded()
                  } catch (err) {
                    console.warn('[realtime] open panel failed', err)
                  }
                },
              }
            },
          }, HeaderButton)
        })
      }, 'realtime.panel-header')
      ctx.effect(function() {
        return ctx.slots.inject('settings.section', function() {
          function SettingsView(props) {
            return h(RealtimeSettingsSection, Object.assign({}, props, { settingsCtx: ctx }))
          }
          return ctx.slots.register({
            name: 'settings.section',
            id: TAB_ID,
            order: 24,
            label: function() { return 'Realtime' },
          }, SettingsView)
        })
      }, 'realtime.settings-section')
    }

    return { inject: ['slots', 'connection', 'sidebarRight', 'sidebarRightTabs'], apply: apply }
  },
})
