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
        snap ? h('div', { className: 'rtm-section' },
          h('div', { className: 'rtm-sec-title' }, h('span', null, '当前任务'), h('span', { className: 'rtm-sec-count' }, 'v' + (snap.directiveVersion || 0))),
          h('div', { className: 'rtm-dir' },
            snap.directive
              ? [
                h('div', { key: 'head', className: 'rtm-card-row' },
                  h('span', { className: 'rtm-badge rtm-badge-blue' }, 'v' + snap.directive.version),
                  h('span', { className: 'rtm-badge rtm-badge-gray' }, '→ ' + snap.directive.targetStreamId),
                  h('span', { className: 'rtm-meta' }, new Date(snap.directive.updatedAt || Date.now()).toLocaleTimeString())),
                h('div', { key: 'text', className: 'rtm-dir-text' }, snap.directive.text),
              ]
              : h('div', { className: 'rtm-meta' }, '当前没有活动任务。')),
          h('div', { className: 'rtm-model-row' },
            h('div', { className: 'rtm-card-row' },
              h('span', { style: { fontWeight: 600 } }, '当前模型'),
              effective ? h('span', { className: 'rtm-badge rtm-badge-blue' }, effective.label) : h('span', { className: 'rtm-badge rtm-badge-gray' }, '跟随主会话模型')),
            h('div', { className: 'rtm-meta' },
              h('span', null, '状态：' + ((snap.executor && snap.executor.state) || 'idle')),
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
    }

    return { inject: ['slots', 'connection', 'sidebarRight', 'sidebarRightTabs'], apply: apply }
  },
})
