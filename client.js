// SPDX-License-Identifier: MIT
window.__ModuleLoader__.load({
  id:'dsh-smart-context',
  factory(require) {
    const React = require('react'), h=React.createElement;
    const pageSlot='plugins.bundle.config', settingsSlot='dsh-smart-context.inspector-settings';
    const border='1px solid color-mix(in srgb, currentColor 14%, transparent)';
    const subtle='color-mix(in srgb, currentColor 5%, transparent)';
    const tint='color-mix(in srgb, #3285ee 12%, transparent)';
    const flex={display:'flex',alignItems:'center',flexWrap:'wrap',gap:10};
    const box={border,borderRadius:14,padding:16,minWidth:0};
    const caption={fontSize:12,lineHeight:1.6,opacity:.76};
    const font={fontVariantNumeric:'tabular-nums'};
    const ctrl={font:'inherit',fontSize:13,padding:'6px 11px',borderRadius:8,border,background:'transparent',color:'inherit',cursor:'pointer'};
    const percent=x=>Number.isFinite(x) ? (100*x).toFixed(1)+'%' : '—';
    const number=x=>Number.isFinite(x) ? x.toLocaleString('zh-CN',{maximumFractionDigits:2}) : '—';
    const seconds=x=>Number.isFinite(x) ? (x/1000).toFixed(2)+' s' : '—';
    const duration=x=>Number.isFinite(x) && x<1000 ? (x<1?'<1':number(Math.round(x)))+' ms' : seconds(x);
    const bytes=x=>!Number.isFinite(x)?'—':x>=1048576?number(x/1048576)+' MiB':x>=1024?number(x/1024)+' KiB':number(x)+' 字节';
    function tile(label,value,help) {
      return h('div',{style:{minWidth:0,padding:'12px 14px',borderRadius:11,background:subtle}},
        h('div',{style:caption},label),h('div',{style:{...font,fontSize:22,letterSpacing:'-.3px',fontWeight:630,overflowWrap:'anywhere'}},value),
        h('div',{style:caption},help));
    }
    function Metrics({children}) {
      const grid=n=>({display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min('+n+'px,100%),1fr))',gap:9});
      return h('div',{style:grid(281)},h('div',{style:grid(130)},children[0],children[1]),
        h('div',{style:grid(130)},children[2],children[3]));
    }
    function Pair({title,value,hint}) {
      return h('div',{style:{...flex,justifyContent:'space-between',padding:'7px 0',borderBottom:border,fontSize:13}},
        h('span',null,title),h('span',{style:font,title:hint},value));
    }
    const pair=(title,value,hint)=>h(Pair,{title,value,hint});
    function Meter({values}) {
      if (!values.length) return null;
      const y=v=>Math.max(2,42-Math.min(1,v)*40);
      const points=values.map((v,i)=>(i*196/Math.max(1,values.length-1)+2)+','+y(v)).join(' ');
      return h('svg',{viewBox:'0 0 200 46',width:180,height:46,'aria-label':'近 '+values.length+' 步窗口占用',role:'img'},
        h('path',{d:'M2 42H198 M2 22H198 M2 2H198',stroke:'currentColor',opacity:.12,fill:'none'}),
        h('polyline',{points,stroke:'#65adff',fill:'none',strokeWidth:2,strokeLinejoin:'round'}),
        h('circle',{cx:values.length>1?198:2,cy:y(values.at(-1)),r:2,fill:'#65adff'}));
    }
    const signs=n=>Number.isFinite(n)?(n>0?'+':'')+number(n):'—';
    const groups={job:'后台任务',shell:'命令行',source:'读取与检索',web:'网页工具',other:'其他工具'};
    const owners={native_search:'交由原生搜索处理',other_policy:'已有插件处理',nested:'嵌套调用',
      disabled:'暂停优化',compacting:'压缩进行中',tool_error:'工具报错',shell_status:'保留执行状态',stale:'状态已变化',fallback:'处理异常'};
    const results={small:'保留原文',unchanged:'未调整',redact_only:'只检查脱敏',redacted:'已脱敏',host_output:'宿主已处理',
      sensitive_dump:'敏感转储已拦截',cross_block_sensitive:'跨行或分块内容已保护',ambiguous_secret:'已隐藏疑似凭据',
      compacted:'可回查节选',spill_failed:'保存失败',redaction_failed:'安全检查失败',line_groups:'行号分组',
      same_transition:'页面状态去重',completed_job_labels:'成功命令引用',focused_matches:'搜索定位',
      superseded:'宿主替换了结果',aborted:'已取消',ineligible:'按原样返回'};
    const edits={tools:'工具定义',system:'系统字段',history:'历史消息',separators:'分隔符',envelope:'其他字段',
      model:'模型',append:'仅追加',repeat:'请求相同'};
    function Decisions({s}) {
      const d=s.dispatch;
      const delegated=d.native_search+d.other_policy+d.nested;
      return h('details',{style:box},
        h('summary',{style:{cursor:'pointer',fontWeight:620}},'工具调度 · 已调整 '+s.projected+' 次，跳过重复处理 '+delegated+' 次'),
        pair('交由原生搜索处理',d.native_search+' 次'),
        d.shell_status>0 && pair('保留命令状态或错误输出',d.shell_status+' 次'),
        pair('已有处理或附加信息',d.other_policy+' 次'),
        pair('嵌套调用',d.nested+' 次'),
        pair('宿主替换了调整结果',s.superseded+' 次'),
        pair('状态变化或异常回退',(d.stale+d.fallback)+' 次'),
        pair('行号分组 / 已保存脱敏全文',s.reduced+' / '+s.spilled+' 次'),
        pair('本次运行已发建议',s.hints+' 次'),
        s.repeatedReads>0 && pair('重复读取相同内容',s.repeatedReads+' 次 · '+number(s.repeatedReadChars)+' 字符'),
        ...s.readMatches.map((r,i)=>h(Pair,{key:'read'+i,title:'第 '+r.turn+' 轮 · 重读保留正文',
          value:'步骤 '+r.from+' → '+r.to})),
        s.decisions.length>0 && h('div',{style:{...caption,marginTop:13}},'最近 '+s.decisions.length+' 次 · 从新到旧'),
        ...s.decisions.map((r,i)=>h(Pair,{key:'choice'+i,title:(groups[r.group]??'其他工具')+
          (r.step===undefined?'':' · 第 '+r.turn+' 轮第 '+r.step+' 步'),value:
          (r.owner==='eligible'?'':(owners[r.owner]??'工具')+' · ')+(results[r.status]??'未调整')+(r.changed && r.delta!==null?'　'+signs(-r.delta)+' 字符':'')})),
        h('p',{style:{...caption,marginBottom:0}},'按宿主最终返回核对文本。重复读取只统计同轮相同返回，原文照常保留。字符差不能直接换算成费用。'));
    }
    function RequestDetails({s}) {
      const shape=s.shape, input=s.inputShape;
      return h('details',{style:box},
        h('summary',{style:{cursor:'pointer',fontWeight:620}},'请求与缓存 · '+s.comparisons+' 次可比，'+s.gaps+' 次断点'),
        pair('已匹配到原生请求尝试',s.attempts+' 次'),
        pair('完全相同 / 仅追加消息',shape.repeat+' / '+shape.append+' 次'),
        pair('历史内容 / 分隔符变化',shape.history+' / '+shape.separators+' 次'),
        pair('工具定义 / 系统字段变化',shape.tools+' / '+shape.system+' 次'),
        pair('其他字段或模型变化',(shape.envelope+shape.model)+' 次'),
        input && h(React.Fragment,null,
          h('div',{style:{...caption,marginTop:13}},'最近一次直接归属的输入'),
          pair('完整请求体',bytes(input.body_bytes)),
          input.image_messages>0 && pair('其中含图的消息',number(input.image_messages)+' 条 · '+bytes(input.image_message_bytes)),
          pair('工具定义',number(input.tool_count)+' 项 · '+number(input.tool_bytes)+' 字节'),
          pair('逐字节重复的定义',number(input.duplicate_tools)),
          pair('系统与开发者字段',number(input.system_bytes)+' 字节')),
        s.cacheChanges.length>0 && h('div',{style:{...caption,marginTop:13}},'与前一次可比请求的差值 · token · 从新到旧'),
        ...s.cacheChanges.map((r,i)=>h(Pair,{key:'cache'+i,title:r.changes.map(k=>edits[k]).filter(Boolean).join('、'),
          value:'命中 '+signs(r.cached)+'　未命中 '+signs(r.uncached)})),
        h('p',{style:{...caption,marginBottom:0}},(input?.image_messages>0?'含图消息计入整条消息的字节，包含同条文字。':'')+'同一请求可有多项变化。失败、重试、并发或请求系列切换会中断比较。字节和缓存变化不能直接换算成费用。'));
    }
    function Activity({current:a}) {
      if(!a) return null;
      const waiting=a.phase==='waiting';
      const phases={request:'等待模型首个增量',reasoning:'最近收到推理增量',text:'最近收到文本增量',tool:'最近收到工具调用增量'};
      const title=waiting ? (groups[a.group]??'工具')+' · 等待结果' : phases[a.phase];
      const note=waiting ? a.count+' 项待返回'+(a.blocking?'，其中 '+a.blocking+' 项阻塞等待后台任务':'') :
        a.lastDeltaMs===null ? '从原生请求尝试开始计时' : '距上次增量 '+seconds(a.lastDeltaMs);
      return h('div',{role:'status',style:{...box,background:subtle,padding:'10px 14px'}},
        h('div',{style:{...flex,justifyContent:'space-between'}},
          h('strong',null,title),h('span',{style:font},(waiting?'最长等待 ':'请求已用 ')+seconds(a.elapsedMs))),
        h('div',{style:{...caption,marginTop:3}},'第 '+a.turn+' 轮第 '+a.step+' 步 · '+note));
    }
    function Breakdown({s}) {
      const total=s.breakdown.user.requests;
      const activeTools=Object.entries(s.byTool).filter(([,t])=>t.count).sort((a,b)=>b[1].p90Ms-a[1].p90Ms);
      const labels={user:'会话',compaction:'压缩',title:'标题',other:'其他'};
      const costs=Object.values(s.breakdown);
      const known=costs.reduce((n,c)=>n+c.known,0);
      const credit=costs.reduce((n,c)=>n+c.observed,0);
      const pressure = s.occupancy >= .9 ? '窗口紧张' : s.occupancy >= .8 ? '接近窗口上限' : s.occupancy === null ? '等待新用量' : '窗口占用';
      const alerts=[
        s.jobWaits.blocking.medianMs>=10000 ? '后台任务阻塞等待的中位数为 '+seconds(s.jobWaits.blocking.medianMs)+'。有独立工作时可先推进，等需要结果时再收取。' : '',
        s.inputShape?.duplicate_tools>0 ? '发现逐字节相同的工具定义，建议检查插件是否重复注册。' : '',
        s.compactions.failures ? '压缩失败 '+s.compactions.failures+' 次，请先检查原生压缩记录。' : '',
        s.pressureLimited ? '高占用时缩短了 '+s.pressureLimited+' 份新日志，完整脱敏文本可按返回路径查回。' : '',
        s.unmeasured ? '有 '+s.unmeasured+' 条助手消息缺少完整用量，暂不据此调整日志。' : '',
        s.failed ? '有 '+s.failed+' 次请求失败。请核对重试记录。':'',
        s.batchHints ? '已提示批量提取 '+s.batchHints+' 次。相邻源码片段可合并在一次读取中。':'',
      ].filter(Boolean);
      return h(React.Fragment,null,
        h(Activity,{current:s.activity}),
        h('div',{style:{...box,...flex,justifyContent:'space-between',gap:15,background:tint}},
          h('div',null,h('div',{style:caption},pressure+' · 最近一次原生用量'),
            h('div',{style:{...flex,alignItems:'baseline'}},
              h('strong',{style:{...font,fontSize:29,letterSpacing:'-.7px'}},percent(s.occupancy)),
              h('span',{style:{...font,fontSize:13}},number(s.used)+' / '+number(s.capacity)+' token')),
            h('div',{style:caption},s.compactions.running ? '原生压缩进行中' : '原生压缩摘要 '+s.compactions.summaries+' 次 · 裁剪 '+s.compactions.pruned+' 次')),
          h(Meter,{values:s.samples})),
        h(Metrics,null,
          tile('输入缓存命中',percent(s.cacheRatio),'可核算 '+s.cacheSamples+' / '+total+' 次'),
          tile('推理占输出',percent(s.reasoningRatio),'0–1 token 有 '+s.shortReasoning+' / '+s.reasoningSamples+' 次'),
          tile('工具净减字符',number(s.before-s.after),'处理 '+s.projected+' / '+s.tools+' 次'),
          tile('已观测积分',known ? number(credit) : '—','覆盖 '+known+' / '+s.requests+' 次')),
        h('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(218px,100%),1fr))',gap:12}},
          h('section',{style:box},h('strong',null,'耗时中位数'),
            s.beforeSend?.count>0 && pair('发送前准备',duration(s.beforeSend.medianMs),'从适配器开始取流至创建上游请求，共 '+s.beforeSend.count+' 次'),
            s.forward?.count>0 && pair('其中 WorkBuddy 本机耗时',duration(s.forward.medianMs),'从本机接收至创建上游请求，共 '+s.forward.count+' 次'),
            pair('请求至首个增量', seconds(s.ttft.medianMs)),
            pair('原生流至首段推理', seconds(s.stream.reasoning.medianMs)),
            pair('原生流至文本或工具', seconds(s.stream.visible.medianMs)),
            pair('模型请求全程', seconds(s.wireTime.medianMs)),
            pair('工具调用至结果提交', seconds(s.toolTime.medianMs)),
            pair('工具结束至下次请求', seconds(s.gapTime.medianMs)),
            h('p',{style:{...caption,margin:'10px 0 0'}},'每项最多取最近 128 次。'+(s.forward?.count?'发送前准备包含本机转发前的等待。':'')+'首个增量可含推理。原生流从尝试开始计时，各项有重叠。')),
          h('section',{style:box},h('strong',null,'请求用途与积分'),
            ...Object.entries(s.breakdown).map(([k,v])=>h(Pair,{key:k,title:labels[k]+' · '+v.requests+' 次',
              value:v.known ? number(v.observed)+' 积分' : '—',hint:'返回积分 '+v.known+' 次'})),
            h('p',{style:{...caption,margin:'10px 0 0'}},'直接归属 '+s.confirmed+' 次，按唯一在途请求推断 '+s.inferred+' 次。推断值计入统计，缺失值留空。'))),
        s.tools>0 && h(Decisions,{s}),
        h(RequestDetails,{s}),
        activeTools.length>0 && h('details',{style:box},
          h('summary',{style:{cursor:'pointer',fontWeight:620}},'工具等待 · '+groups[activeTools[0][0]]+' P90 '+seconds(activeTools[0][1].p90Ms)),
          ...activeTools.map(([key,t])=>h(Pair,{key,title:groups[key]+' · '+t.count+' 次',
            value:'中位 '+seconds(t.medianMs)+'　P90 '+seconds(t.p90Ms)})),
          ...[['blocking','阻塞等结果'],['nonblocking','非阻塞读取']].filter(([k])=>s.jobWaits[k].count)
            .map(([k,label])=>h(Pair,{key:k,title:label+' · '+s.jobWaits[k].count+' 次',value:'中位 '+seconds(s.jobWaits[k].medianMs)})),
          h('div',{style:{...caption,marginTop:10}},'后台任务中单列 job_output 的两种读取方式。每类保留最近 128 次调用。P90 表示约九成样本在该时间内提交结果，含并行等待。')),
        (s.sources.length>0 || s.compactions.starts>0) && h('details',{style:box},
          h('summary',{style:{cursor:'pointer',fontWeight:620}},'原生压缩回查 · 最近 '+s.sources.length+' 条'),
          ...s.sources.map(r=>h(Pair,{key:r.seq,title:(r.kind==='prune'?'裁剪':'摘要')+' #'+r.seq+' · '+number(r.count)+' 个来源',
            value:'覆盖估算 '+number(r.estimate)+(r.usage!==null?'　摘要用量 '+number(r.usage):'')})),
          h('p',{style:caption},'覆盖估算不能当作节省量。可用插件 scripts 目录的命令追溯原始节点，只显示位置。'),
          s.sources.length>0 && h('code',{style:{fontSize:12,overflowWrap:'anywhere'}},
            'node trace-context.mjs --session '+s.key+' --seq '+s.sources[0].seq)),
        ...alerts.map((v,i)=>h('div',{key:i,style:{...caption,background:subtle,padding:10,borderRadius:9}},v)));
    }

    function Overview() {
      const [doc,setDoc]=React.useState(null),[selected,setSelected]=React.useState('');
      const [failed,setFailed]=React.useState(false),[rev,refresh]=React.useReducer(x=>x+1,0);
      React.useEffect(()=>{
        let cancelled=false, timer, current;
        async function load() {
          if (cancelled) return;
          let delay=8000;
          if (!document.hidden) {
            current=new AbortController();
            const timeout=setTimeout(()=>current.abort(),4500);
            try {
              const headers={'x-smart-context':'local'};
              if (selected) headers['x-smart-session']=selected;
              const res=await fetch('/plugins/dsh-smart-context/overview',{headers,signal:current.signal,cache:'no-store'});
              const data=await res.json();
              if (!res.ok || data.name !== 'dsh-smart-context' || !Array.isArray(data.sessions)) throw Error('invalid');
              if (!cancelled) {
                if(data.selected?.activity) delay=2000;
                setDoc(data); setFailed(false);
                if (selected && !data.selected) setSelected('');
              }
            } catch { if (!cancelled) { setDoc(null); setFailed(true); } }
            finally { clearTimeout(timeout); }
          }
          if (!cancelled) timer=setTimeout(load,delay);
        }
        void load();
        return ()=>{ cancelled=true;clearTimeout(timer);current?.abort(); };
      },[selected,rev]);
      const s=doc?.selected;
      const missing=(doc?.unassigned??0)+(doc?.missed??0)+(doc?.logErrors??0);
      return h('div',{style:{display:'grid',gap:12}},
        h('div',{style:{...flex,justifyContent:'space-between'}},
          h('div',{style:{...flex,minWidth:0}},
            h('select',{'aria-label':'选择会话',value:selected,style:{...ctrl,maxWidth:'100%'},onChange:e=>{setSelected(e.target.value);setDoc(null);}},
              h('option',{value:''},'最近活跃会话'),
              ...(doc?.sessions??[]).map(item=>h('option',{key:item.key,value:item.key},item.key+' · '+item.steps+' 步'))),
            s && h('span',{style:caption},s.key+' · '+s.nativeSteps+' 步')),
          h('button',{style:ctrl,type:'button',onClick:refresh},'刷新')),
        doc && h('div',{style:{...flex,justifyContent:'space-between',...caption}},
          h('span',null,doc.efficiency.enabled?'优化已开启 · '+Object.entries(doc.efficiency).filter(([k,v])=>k!=='enabled' && v).length+' 项生效':'优化已暂停 · 保留脱敏与计量'),
          h('span',null,'原生压缩 · v'+doc.version)),
        failed ? h('div',{role:'status',style:box},'暂时无法读取本机数据，请刷新重试。') :
          !doc ? h('div',{style:caption},'读取本机数据…') :
          s ? h(Breakdown,{s}) :
          h('div',{style:{...box,background:tint}},h('strong',null,'等待首个会话'),
            h('p',{style:{...caption,margin:'6px 0 0'}},'下次对话时自动记录用量。输入 /context 可查看现有会话的上下文构成。')),
        doc?.independentWirePresent && h('strong',null,'检测到独立采集器，请核对插件清单，避免重复记录。'),
        doc && h('div',{style:caption},'本次运行 · 概览保留最近 32 个会话 · 不展示对话正文',
          h('br'), '行号分组 '+(doc.efficiency.enabled && doc.efficiency.lineGroups?'开':'关')+
          '　动态日志预算 '+(doc.efficiency.enabled && doc.efficiency.adaptive?'开':'关')+
          '　工具建议 '+(doc.efficiency.enabled && doc.efficiency.advice?'开':'关'),
          missing>0 && h('div',null,'未归属 '+doc.unassigned+' 次 · 采集丢失 '+doc.missed+' 次 · 写入失败 '+doc.logErrors+' 次')));
    }
    function Controls({form}) {
      const data=React.useSyncExternalStore(
        React.useCallback(fn=>form.subscribe(fn),[form]),
        React.useCallback(()=>form.getSnapshot(),[form]));
      const [busy,setBusy]=React.useState(''),[feedback,setFeedback]=React.useState('');
      const writing=React.useRef(false);
      if(data.status!=='ready' || !data.value) return h('div',{style:box,role:'status'},
        data.status==='loading'?'等待 DSH 加载设置…':'当前设置不可用，请检查插件是否已加载。');
      const locked=!data.writable||Boolean(busy);
      const change=async(key,value)=>{
        if(locked || writing.current) return;
        writing.current=true;
        setBusy(key);setFeedback('');
        try {
          if(await form.set(key,value)===false) setFeedback('设置未保存，请核对当前选项后重试。');
        } catch { setFeedback('暂时无法确认保存结果，请检查连接后重试。'); }
        finally { writing.current=false;setBusy(''); }
      };
      const master=data.value?.smartOptimize!==false, trim=data.value?.smartTrim!==false;
      const items=[
        ['smartOptimize','优化总开关','暂停后保留分项选择。脱敏、用量统计、上下文看板和 DSH 原生压缩继续工作。'],
        ['smartTrim','大输出裁剪','长日志、源码和搜索保留节选与脱敏回查路径。超限搜索交给 DSH，是否保存以返回信息为准。'],
        ['smartAdaptive','动态日志预算','有本步用量时，窗口占用达到 80% 或 90% 后，新日志上限降至 9,000 或 6,000 字符。'],
        ['smartLineGroups','行号分组','每 8 行标一次位置。优先保留完整正文、缩进和空行，脱敏后使用纯文本。'],
        ['smartFocusSearch','搜索定位','超长代码行只在可核对时给出字面匹配偏移。原生回查以工具返回为准。'],
        ['smartTransitions','页面状态去重','相邻 Tabbit 工具返回相同页面状态时缩短重复字段，保留本次结果和请求 ID。'],
        ['smartJobs','任务列表去重','仅引用已核对且成功完成的长命令。再次查询可见全文。'],
        ['smartAdvice','工具建议','仅在低推理档且证据充分时给出简短建议，每轮至多一次。建议会占用少量输入。'],
      ];
      return h('section',{style:{...box,margin:'8px 0 18px'}},
        h('div',{style:{...flex,justifyContent:'space-between'}},
          h('strong',{style:{fontSize:15}},'工具输出与效率'),
          h('span',{style:caption},!master?'已暂停优化':'由 DSH 管理压缩')),
        ...items.map(([key,label,desc])=>{
          const on=data.value?.[key]!==false;
          const paused=key!=='smartOptimize' && (!master || (key==='smartAdaptive' && !trim));
          const effective=!paused && on;
          return h('div',{key,style:{...flex,justifyContent:'space-between',padding:'13px 0',borderBottom:border}},
            h('div',{style:{flex:'1 1 160px'}},
              h('span',{style:{fontWeight:key==='smartOptimize'?650:500}},label),
              h('div',{id:'hint-'+key,style:caption},desc),
              paused && h('div',{style:caption},(!master?'总开关已关':'大输出裁剪已关')+' · 已保存为'+(on?'开':'关'))),
            h('button',{style:{...ctrl,background:effective?tint:'transparent',minWidth:62,opacity:locked||paused ? .65 : 1,
              cursor:locked||paused?'default':'pointer'},
              type:'button',role:'switch','aria-checked':effective,'aria-label':label,'aria-describedby':'hint-'+key,
              disabled:locked||paused,onClick:()=>change(key,!on)},busy===key?'保存中':paused?'暂停':on?'已开':'已关'));
        }),
        h('div',{role:'status',style:{...caption,marginTop:10}},feedback ||
          (busy?'正在保存设置…':!data.writable?'当前配置只读。':'自动保存，从下一次工具调用或步骤开始生效。')));
    }
    function Page(props) {
      const [view,setView]=React.useState('overview');
      const settings=view==='settings';
      return h('section',{style:{fontSize:14,lineHeight:1.55,padding:'12px 2px 24px',width:'100%',boxSizing:'border-box',maxWidth:820,margin:'auto',minWidth:0}},
        h('div',{style:{...flex,justifyContent:'space-between',marginBottom:17}},
          h('strong',{style:{fontSize:18}},'Smart Context'),
          h('nav',{style:{...flex,gap:3,padding:3,background:subtle,borderRadius:10},'aria-label':'智能上下文'},
            ...[['overview','运行概览'],['tools','优化设置'],['settings','看板设置']].map(([value,label])=>
              h('button',{key:value,type:'button',style:{...ctrl,background:view===value?tint:'transparent',border:'none'},
                'aria-pressed':view===value,onClick:()=>setView(value)},label)))),
        view==='tools' ? h(Controls,{form:props.smartForm}) : settings ? h('section',null,
          props.renderSlot(settingsSlot,{view:props.view,form:props.form})) : h(Overview));
    }

    function apply(ctx) {
      ctx.slots.inject(pageSlot,()=>ctx.slots.register({name:pageSlot,key:'dsh-smart-context',
        inject:()=>({smartForm:ctx.configForms.get('dsh-context')}),
        children:{ [settingsSlot]:{kind:'single',scope:'root'} }},Page));
      ctx.slots.inject(settingsSlot,()=>{
        let current,off,closed=false;
        const sync=()=>{
          if (closed) return;
          const next=ctx.slots.entriesOfSlot(pageSlot).find(x=>x.options.key==='dsh-context');
          if (next===current) return;
          off?.();off=undefined;current=next;
          if (next) off=ctx.slots.register({name:settingsSlot,inject:next.inject,locale:next.locale},next.component);
        };
        const un=ctx.slots.subscribe(pageSlot,sync);
        try { sync(); } catch (error) { un(); throw error; }
        return ()=>{ closed=true;un();off?.(); };
      });
    }
    return {name:'smart-context-client',inject:['slots','configForms'],apply};
  },
});
