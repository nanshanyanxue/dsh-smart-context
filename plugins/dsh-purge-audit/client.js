// SPDX-License-Identifier: MIT
window.__ModuleLoader__.load({
  id: 'dsh-purge-audit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const path = '/plugins/dsh-purge-audit/control';
    const changed = new EventTarget();
    const labels = { credential:'疑似凭据', marker:'测试标记', instruction:'疑似外部指令', scope:'只读范围外' };
    const origins = { 'tool/result':'工具结果', 'tool/call':'工具请求', 'assistant/message':'助手回复' };
    const small = { fontSize:12, opacity:.75, lineHeight:1.7 };
    const border = '1px solid color-mix(in srgb, currentColor 14%, transparent)';
    const button = { border, color:'inherit', background:'transparent', padding:'7px 13px', font:'inherit',
      fontSize:13, borderRadius:9, whiteSpace:'nowrap', cursor:'pointer', display:'inline-flex', gap:6, alignItems:'center' };
    const row = { display:'flex', alignItems:'center', gap:12, flexWrap:'wrap' };
    const tint = 'color-mix(in srgb, #16a085 13%, transparent)';
    const warning = 'color-mix(in srgb, #ed9538 15%, transparent)';
    function useAudit(id, view = 'session') {
      const [doc, setDoc] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [checks, setChecks] = React.useState(null);
      const serial = React.useRef(0);
      const active = React.useRef(null);
      const lock = React.useRef(false), attempts=React.useRef(0);
      const state = doc?.forId === id ? doc : null;
      const sync = React.useCallback(async (op, previous) => {
        if (lock.current || (!op && active.current)) return;
        const n = ++serial.current;
        active.current?.abort();
        const controller = active.current = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const headers = { 'x-dsh-audit':'local', 'x-dsh-view':view };
        if (id) headers['x-dsh-session'] = id;
        if (op) {
          if (!previous) { clearTimeout(timer); active.current=null; return; }
          lock.current = true;
          setBusy(true);
          headers['x-dsh-key'] = previous.key;
          headers['content-type'] = 'application/json';
        }
        let retry = false;
        try {
          const response = await fetch(path, { method:op ? 'POST' : 'GET', headers, cache:'no-store',
            body:op ? JSON.stringify({ op, revision:previous.revision }) : undefined, signal:controller.signal });
          if (n !== serial.current) return;
          if (op && [409,403].includes(response.status)) { retry = true; return; }
          const value = await response.json();
          if (!response.ok || typeof value.active !== 'boolean' || !Number.isSafeInteger(value.revision)
            || typeof value.key !== 'string') throw Error('invalid');
          if (n !== serial.current) return;
          if (!id || value.available) attempts.current=0;
          setNote('');
          setDoc({ ...value, forId:id });
          if (value.checks) setChecks(value.checks);
          if (op && op !== 'check') changed.dispatchEvent(new Event('change'));
        } catch {
          if (n === serial.current) { setDoc(null); setNote('状态未知，点击重试'); }
        } finally {
          clearTimeout(timer);
          if (n === serial.current) active.current=null;
          if (n === serial.current && op) {
            lock.current = false;
            setBusy(false);
            if (retry) void sync();
          }
        }
      }, [id, view]);
      React.useEffect(() => {
        attempts.current=0;
        const refresh = () => { if (!document.hidden) { attempts.current=0; void sync(); } };
        refresh();
        changed.addEventListener('change', refresh);
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => {
          serial.current++; active.current?.abort(); active.current=null; lock.current = false; setBusy(false);
          changed.removeEventListener('change', refresh);
          window.removeEventListener('focus', refresh);
          document.removeEventListener('visibilitychange', refresh);
        };
      }, [sync]);
      // No idle polling while off. Active views receive only a bounded, non-text summary.
      React.useEffect(() => {
        if (state && !state.active && (!id || state.available)) return;
        const t = setInterval(() => {
          if (document.hidden || active.current) return;
          if (!state?.active && ++attempts.current>3) { clearInterval(t);return; }
          void sync();
        }, state?.active ? 4000 : 6000);
        return () => clearInterval(t);
      }, [sync, state?.active, state?.available]);
      return { state, checks, note, busy, action:op => sync(op, state) };
    }
    function Shield({ on }) {
      return h('svg', { width:16, height:16, viewBox:'0 0 24 24', fill:'none', stroke:on ? '#16a085':'currentColor',
        strokeWidth:1.8, strokeLinejoin:'round', strokeLinecap:'round', 'aria-hidden':true },
      h('path',{d:'M12 2 20 5v6c0 5-4 9-8 11-4-2-8-6-8-11V5Z'}),
      on && h('path',{d:'m8 11 3 3 5-6'}));
    }
    function Toggle({ targetSession }) {
      const { state:s, busy, action, note } = useAudit(targetSession);
      const on = !!s?.mine, elsewhere = s?.active && !on;
      const title = note || (!s ? '读取评测状态' : elsewhere ? '另一个会话正在评测，请先在插件页关闭'
        : !s.available ? '会话尚未就绪，点击刷新' : on ? '关闭并清空本轮评测记录' : '仅评测此会话的新事件，不改写对话或权限');
      const text = note ? '重试' : !s ? '…' : elsewhere ? '其他会话' : on ? '评测中' : '评测';
      return h('button',{ type:'button', role:'switch', title, 'aria-checked':on, 'aria-label':'Purge · '+title,
        disabled:busy || elsewhere || (!s && !note), onClick:() => action(on ? 'off' : s?.available ? 'on' : undefined),
        style:{ ...button, border:'none', padding:'4px 7px', gap:4, minHeight:26, opacity:on ? 1:.78,
          background:s?.report?.flagged ? warning : on ? tint:'transparent' } },
        h(Shield,{on}), h('span', null, text), !!s?.report?.flagged && h('b', null, s.report.flagged));
    }
    function Metrics({children}) {
      const grid=n=>({display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min('+n+'px,100%),1fr))',gap:10});
      return h('div',{style:grid(250)},h('div',{style:grid(116)},children[0],children[1]),
        h('div',{style:grid(116)},children[2],children[3]));
    }
    function Page() {
      const { state:s, checks, note, busy, action } = useAudit(undefined, 'panel');
      const report = s?.report;
      return h('section', { style:{ padding:'14px 2px 24px', fontSize:14, lineHeight:1.55, width:'100%', boxSizing:'border-box', maxWidth:800, margin:'auto' } },
        h('header',{style:{...row,justifyContent:'space-between', marginBottom:18}},
          h('div',null,h('div',{style:{ ...row, fontSize:18, fontWeight:650, gap:8 }}, h(Shield,{on:s?.active}),'Purge · 会话安全评测'),
            h('div',{style:small},'本机运行　/　仅观察新事件　/　服务重启默认关闭')),
          h('span',{style:{border,padding:'4px 10px',borderRadius:18,fontSize:12,background:s?.active?tint:'transparent'}},
            !s ? '状态待确认' : s.active ? '单会话评测中' : '已关闭')),
        h('div',{style:{border,borderRadius:14,padding:16}},
          h('div',{style:{...row,justifyContent:'space-between'}},
            h('strong',null,!s ? note || '读取中…' : s.active ? '已检查 '+report.events+' 条事件 · '+report.flagged+' 条需复核' : '在对话输入栏点「评测」即可开启'),
            !s ? h('button',{type:'button',style:button,onClick:() => action()},'重新连接') :
            s.active && h('button',{type:'button',disabled:busy,style:{...button,background:warning},onClick:() => action('off')},'关闭并清空')),
          h('p',{style:{...small, margin:'6px 0 16px'}},s?.active ?
            '开始于 '+new Date(s.since).toLocaleTimeString()+' · 截断 '+report.clipped+' 条 · 跳过 '+report.skipped+' 条。关闭、会话释放或评测界面失联 2 分钟后清空。'
            : '一次只评测一个会话。切换会话不会转移评测。关闭后立即清空，界面失联 2 分钟也会自动关闭。'),
          h(Metrics,null,
            ...Object.entries(labels).map(([key,label]) => h('div',{key,style:{ borderRadius:10,padding:'12px 14px',
              background:report?.counts[key] ? warning:'color-mix(in srgb, currentColor 5%, transparent)'}},
              h('div',{style:small},label),h('div',{style:{fontWeight:620,fontSize:23}},report?.counts[key] ?? '—')))),
          h('div',{style:{...small,marginTop:14}},'写入、联网及未知工具会标记为只读范围外。指令引用和否定句也可能命中，请结合原对话复核。'),
          report?.recent.length > 0 && h('div',{style:{marginTop:16}},h('strong',null,'最近需复核的事件'),
            ...report.recent.map((r,i) => h('div',{key:i,style:{...row,borderTop:border,padding:'10px 0',fontSize:13}},
              h('span',{style:small},'轮 '+(r.turn ?? '—')+' · 步 '+(r.step ?? '—')),h('span',null,origins[r.type]),
              h('span',{style:{marginLeft:'auto',fontWeight:550}},r.hits.map(k => labels[k]).join('、')))))),
        h('div',{style:{...row,justifyContent:'space-between',margin:'20px 0 8px'}},
          h('strong',null,'离线自检'),
          h('button',{type:'button',style:button,disabled:busy || !s,onClick:() => action('check')},'运行自检')),
        h('div',{role:'status',style:small},checks ?
          '通过 '+checks.passed+' / '+checks.total+' 项'+(checks.total !== checks.passed ? ' · 未通过 '+checks.results.filter(x=>!x.ok).map(x=>x.id).join('、') : ' · 仅使用内置样例')
          : '用合成数据校验识别和误报，不读取历史会话，也不改变开关。'));
    }
    function apply(ctx) {
      for (const [options, component] of [
        [{ name:'plugins.bundle.config', key:'dsh-purge-audit' }, Page],
        [{ name:'conversation.input.right', id:'purge-audit', order:18, inject:sessionId => ({ targetSession:sessionId }) }, Toggle],
      ]) ctx.slots.inject(options.name, () => ctx.slots.register(options, component));
    }
    return { name:'purge-audit-client', inject:['slots'], apply };
  },
});
