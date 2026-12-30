// ── Samsara alerts waiting for a decision (migration 033) ───────────────────
// Admins only, at the top of the Safety log page. samsara-poll asks Samsara for
// major violations every 5 minutes; here an admin sends the text, only logs it, or skips it.
// A violation switched to automatic is texted by samsara-poll without a press.
// Drowsy, phone and seat belt alerts have no text at all: an admin calls the driver.
// Reads go through RLS; every change goes through the samsara-inbox function.
// Uses app.js globals (sb, isAdmin, esc, render, showToast, confirm2, _ssv).
const SAMSARA=(()=>{
  const KIND={speeding:'Speeding',rolling_stop:'Rolling stop',red_light:'Red light',drowsy:'Drowsy',phone:'Phone use',seat_belt:'No seat belt',other:'Safety event'};
  const TEXT_KINDS=['speeding','rolling_stop','red_light'];
  const CALL_FROM={drowsy:1,phone:3,seat_belt:3}, CALL_DAYS=7;   // the same as in _shared/samsara.ts; a test checks it
  const isCall=r=>r.kind in CALL_FROM;
  const PART_MAX=153, TPL_MAX=220;
  let available=false, rows=[], templates={}, lastText={};
  let open=null;          // {id, place, parts, touched}: the alert being read
  let setup=null;         // {kind, status, key}: the Texts and setup panel
  let busy=false, pollTimer=null, health=null, healthAt=0;
  const STALE_MS=10*6e4;   // same as in the samsara-inbox function
  const attr=s=>esc(s).replace(/"/g,'&quot;');   // esc() leaves quotes alone; inside an attribute they matter

  async function load(){
    if(!isAdmin()){ available=false; return; }
    const since=new Date(Date.now()-7*864e5).toISOString();
    const [r,t,n]=await Promise.all([
      sb.from('samsara_inbox').select('id,kind,occurred_at,truck_number,driver_id,driver_name,speed_mph,limit_mph,over_mph,times,place,incident_url,status,message_parts,parts_sent,last_error,handled_at,handled_by_email,auto,clips:raw->clips')
        .or('status.in.(new,sending,failed),handled_at.gte.'+since).order('occurred_at',{ascending:false}).limit(200),
      sb.from('safety_text_templates').select('kind,parts,approved_at,approved_by_email'),
      sb.from('sms_notifications').select('driver_id,sent_at').eq('reminder_type','safety_alert').gte('sent_at',since).order('sent_at',{ascending:false}).limit(200),
    ]);
    available=!r.error&&!t.error;
    if(!available) return;
    // A send that died half way must not stay locked for ever.
    rows=r.data.map(x=>x.status==='sending'&&Date.now()-new Date(x.handled_at)>=STALE_MS
      ?{...x,status:'failed',last_error:'Sending stopped half way. Check Google Voice before you send the rest.'}:x);
    templates=Object.fromEntries(t.data.map(x=>[x.kind,x]));
    lastText={}; (n.data||[]).forEach(x=>{ if(x.driver_id&&!lastText[x.driver_id]) lastText[x.driver_id]=x.sent_at; });
    badge(); poll(); checkHealth();
  }
  // No alerts can mean good driving or a broken link, so say it when the link is broken.
  async function checkHealth(){
    if(Date.now()-healthAt<5*6e4) return; healthAt=Date.now();
    const seen=()=>trouble()+autoLine(), before=seen(); health=await call('status');
    if(seen()!==before&&currentPage==='safety'&&!isUserBusy()) render();
  }
  function trouble(){
    if(!health||!health.ok||!health.lastPolledAt) return '';
    if(health.pollError) return health.pollError;
    if(health.callsOn&&health.callsError) return 'Only drowsy, phone and seat belt: '+health.callsError;
    return Date.now()-new Date(health.lastPolledAt)>30*6e4?'The last check was '+dayOf(health.lastPolledAt)+' at '+timeOf(health.lastPolledAt)+'.':'';
  }
  // ── Automatic texts (sent by samsara-poll, limits in _shared/samsara.ts) ──
  const autoOn=k=>health&&health.ok&&health.autoOn?health.autoOn[k]:null;
  function autoLine(){
    const on=TEXT_KINDS.filter(autoOn); if(!on.length) return '';
    return '<p class="fg-note">Sent automatically, 9 AM to 9 PM CT: <b>'+on.map(k=>KIND[k].toLowerCase()).join(', ')+'</b>. Everything else waits for you.</p>'
      +(health.autoNote?'<p class="fg-ssr-err" role="status">'+esc(health.autoNote)+'</p>':'');
  }
  function autoHTML(k){
    if(!health) return 'Checking&hellip;';
    if(!health.ok) return '';
    const a=autoOn(k), ok=!!(templates[k]&&templates[k].approved_at);
    if(a) return '<span>Automatic: <b>on</b> since '+dayOf(a.since)+' at '+timeOf(a.since)+(ok?'':'. Nothing goes out until the wording is approved')+'</span>'
      +'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.setAuto(\''+k+'\',false)">Turn off</button>';
    return '<span>Automatic: <b>off</b></span>'+(ok?'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.setAuto(\''+k+'\',true)">Turn on</button>':'');
  }
  const drawAuto=()=>TEXT_KINDS.forEach(k=>{ const el=document.getElementById('ssr-auto-'+k); if(el) el.innerHTML=autoHTML(k); });
  const setAuto=(k,on)=>run(async()=>{
    if(on&&!await confirm2('Send '+KIND[k].toLowerCase()+' texts automatically?',
      'Drivers get your approved text without anyone pressing Send, 9 AM to 9 PM CT, and the dispatcher gets a short one. It goes in the safety log. '
      +(k==='speeding'?'One speeding text per driver per day.':'The camera can be wrong, and you will not see the alert before the driver does.')
      +' At most 2 texts per driver in 24 hours; anything more waits for you. Alerts already waiting are not sent.','Turn on','btn btn-primary')) return;
    const x=await call('set_auto',{kind:k,on}); if(!x.ok) return showToast(x.error,'danger');
    health={...health,autoOn:x.autoOn}; drawAuto();
    showToast(KIND[k]+': automatic texts are '+(on?'on':'off'));
  });
  // ── Drowsy, phone, seat belt: how many in the last 7 days decides ──
  const clipsOf=r=>(r.clips||(r.raw&&r.raw.clips)||[]).slice().sort((a,b)=>new Date(b.at)-new Date(a.at));
  const recent=r=>clipsOf(r).filter(c=>Date.now()-new Date(c.at)<CALL_DAYS*864e5).length;
  const due=r=>r.status==='new'&&recent(r)>=CALL_FROM[r.kind];
  const order=r=>isCall(r)?Object.keys(CALL_FROM).indexOf(r.kind):9;
  const quiet=()=>rows.filter(r=>isCall(r)&&r.status==='new'&&!due(r)&&recent(r)>0);
  const waiting=()=>rows.filter(r=>isCall(r)?due(r):['new','failed','sending'].includes(r.status)).sort((a,b)=>order(a)-order(b));
  const isBusy=()=>!!(open||setup);
  function reset(){ open=null; setup=null; }

  // The number on the Safety Log menu item.
  function badge(){
    const nav=document.getElementById('nav-safety'); if(!nav) return;
    const n=available&&isAdmin()?waiting().filter(r=>r.status!=='sending').length:0;
    let b=nav.querySelector('.fg-ssr-badge');
    if(!n){ if(b) b.remove(); return; }
    if(!b){ b=document.createElement('span'); b.className='fg-ssr-badge'; nav.appendChild(b); }
    b.textContent=n; b.title=n+' Samsara alert'+(n===1?'':'s')+' waiting';
  }
  // A text goes out in parts, about a minute in all: look again until it is done.
  function poll(){
    clearTimeout(pollTimer);
    if(!rows.some(r=>r.status==='sending')) return;
    pollTimer=setTimeout(async()=>{ await load(); if(currentPage==='safety'&&!isUserBusy()) render(); },15000);
  }
  async function call(action,body){
    const {data,error}=await sb.functions.invoke('samsara-inbox',{body:{action,...body}});
    if(!error) return data;
    let msg='Could not reach FleetGuard. Try again.';
    try{ const e=await error.context.json(); if(e&&e.error) msg=e.error; }catch(e){}
    return {ok:false,error:msg};
  }

  // ── The text ──
  const fmt=(iso,o)=>new Intl.DateTimeFormat('en-US',{timeZone:'America/Chicago',...o}).format(new Date(iso)).replace(/\u202f/g,' ');
  const dayOf=iso=>fmt(iso,{month:'short',day:'numeric'});
  const timeOf=iso=>fmt(iso,{hour:'numeric',minute:'2-digit'})+' CT';
  const ascii=s=>String(s||'').replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"').replace(/[\u2013\u2014]/g,'-').normalize('NFKD').replace(/[^\x20-\x7E]/g,'').replace(/\s+/g,' ').trim();
  function firstName(n){ const f=ascii(n).split(' ')[0]||''; return f===f.toUpperCase()?f.charAt(0)+f.slice(1).toLowerCase():f; }
  function fill(row,place){
    const t=templates[row.kind]; if(!t) return [];
    const p=ascii(place);
    const v={name:firstName(row.driver_name)||null,speed:row.speed_mph,limit:row.limit_mph,over:row.over_mph,
      when:dayOf(row.occurred_at)+' at '+timeOf(row.occurred_at),place:p?' at '+p:''};
    // A value we do not have stays visible as {blank}, and the text cannot be sent.
    return t.parts.map(x=>x.replace(/\{(\w+)\}/g,(m,k)=>v[k]===null||v[k]===undefined?m:String(v[k])));
  }
  // Samsara's address can make a text too long: then only the city and state, then nothing.
  function fitPlace(row){
    const full=row.place||'', city=full.split(', ').slice(-2).join(', ');
    return [full,city,''].find(p=>fill(row,p).every(x=>x.length<=PART_MAX))??full;
  }
  function problem(parts){
    for(let i=0;i<parts.length;i++){
      const p=parts[i].trim();
      if(!p) return 'Part '+(i+1)+' is empty.';
      if(/[{}\[\]]/.test(p)) return 'Part '+(i+1)+' still has a blank to fill in.';
      if(!/^[\x20-\x7E]+$/.test(p)) return 'Part '+(i+1)+' has a special character.';
      if(p.length>PART_MAX) return 'Part '+(i+1)+' is too long.';
    }
    return parts.length?'':'There is no wording for this violation yet.';
  }

  // The dispatcher gets one short text after the driver's (samsara-inbox writes it).
  function dispatcherOf(r){ const v=VEHICLES.find(x=>x.truckNumber===r.truck_number); return v?String(v.assignedDispatcher||'').trim():''; }

  // ── Actions ──
  const find=id=>rows.find(r=>r.id===id);
  function toggle(id){
    if(open&&open.id===id){ open=null; render(); return; }
    const r=find(id); if(!r) return;
    if(isCall(r)){ open={id,place:'',parts:[],touched:false}; setup=null; render(); return; }
    // A failed text keeps the wording it was sent with; the parts already out are locked.
    const place=fitPlace(r);
    open={id,place,parts:r.status==='failed'&&r.message_parts?r.message_parts.slice():fill(r,place),touched:false};
    setup=null; render();
  }
  function onPlace(v){
    if(!open) return; const r=find(open.id); open.place=v;
    if(!open.touched&&r.status==='new'){
      open.parts=fill(r,v);
      open.parts.forEach((p,i)=>{ const el=document.getElementById('ssr-p'+i); if(el) el.value=p; });
    }
    marks();
  }
  function onPart(i,v){ if(open){ open.parts[i]=v; open.touched=true; marks(); } }
  function marks(){
    open.parts.forEach((p,i)=>{ const c=document.getElementById('ssr-c'+i); if(c){ c.textContent=p.trim().length+' / '+PART_MAX; c.classList.toggle('is-bad',!!problem([p])); } });
    const b=document.getElementById('ssr-send'), w=document.getElementById('ssr-why'), why=blocked(find(open.id));
    if(b) b.disabled=!!why; if(w) w.textContent=why;
  }
  function blocked(r){
    if(!r.driver_id) return 'No driver on truck '+(r.truck_number||'?')+' in FleetGuard, so there is nobody to text.';
    if(r.kind==='other') return 'Pick what happened first.';
    if(!(templates[r.kind]&&templates[r.kind].approved_at)) return 'The wording for "'+KIND[r.kind].toLowerCase()+'" is not approved yet. Open Texts and setup.';
    return problem(open.parts);
  }
  async function run(fn){ if(busy) return; busy=true; try{ await fn(); }finally{ busy=false; } }
  async function done(msg){ open=null; await loadAll(); render(); showToast(msg); }
  const setKind=(id,kind)=>run(async()=>{
    const r=await call('set_kind',{id,kind}); if(!r.ok) return showToast(r.error,'danger');
    find(id).kind=kind; open=null; toggle(id);
  });
  const send=id=>run(async()=>{
    const r=find(id); if(!open||blocked(r)) return;
    const parts=open.parts.map(p=>p.trim());
    if(!await confirm2('Send this text to '+r.driver_name+'?',KIND[r.kind]+', truck '+r.truck_number+', '+dayOf(r.occurred_at)+' '+timeOf(r.occurred_at)+'. It also goes in the safety log.'+(dispatcherOf(r)?' Dispatcher '+dispatcherOf(r)+' gets a short text after it.':''),'Send text','btn btn-primary')) return;
    const x=await call('send',{id,parts,place:open.place,seen:r.occurred_at}); if(!x.ok) return showToast(x.error,'danger');
    await done('Sending to '+r.driver_name);
  });
  const logOnly=id=>run(async()=>{
    const x=await call('log_only',{id,place:open?open.place:''}); if(!x.ok) return showToast(x.error,'danger');
    await done('Saved to the safety log');
  });
  const called=id=>run(async()=>{
    const r=find(id), who=r.driver_name||'the driver of truck '+(r.truck_number||'?');
    if(!await confirm2('You talked to '+who+'?','Only after you watched the clip. It goes in the safety log as '+KIND[r.kind].toLowerCase()+', coached by a call. No text goes out.','Yes, I called','btn btn-primary')) return;
    const x=await call('called',{id}); if(!x.ok) return showToast(x.error,'danger');
    await done('Saved to the safety log');
  });
  const setCalls=on=>run(async()=>{
    const x=await call('set_calls',{on}); if(!x.ok) return showToast(x.error,'danger');
    health={...(health||{}),callsOn:x.callsOn}; if(setup&&setup.status) setup.status.callsOn=x.callsOn;
    const el=document.getElementById('ssr-calls'); if(el) el.innerHTML=callsHTML();
    showToast('Drowsy, phone and seat belt alerts are '+(on?'on':'off'));
  });
  const skip=id=>run(async()=>{
    const x=await call('skip',{id}); if(!x.ok) return showToast(x.error,'danger');
    await done('Skipped');
  });
  const restore=id=>run(async()=>{
    const x=await call('restore',{id}); if(!x.ok) return showToast(x.error,'danger');
    await done('Back on the list');
  });

  // ── Texts and setup ──
  async function openSetup(){
    if(setup){ setup=null; render(); return; }
    open=null; setup={status:null,key:null}; render();
    const s=await call('status'); if(s.ok||!health){ health=s; drawAuto(); } if(setup){ setup.status=s; const el=document.getElementById('ssr-status'); if(el) el.innerHTML=statusHTML(); const c=document.getElementById('ssr-calls'); if(c) c.innerHTML=callsHTML(); }
  }
  const saveTemplate=(kind,approve)=>run(async()=>{
    const parts=[0,1,2,3].map(i=>{ const el=document.getElementById('ssr-t-'+kind+i); return el?el.value.trim():''; }).filter(Boolean);
    const x=await call('save_template',{kind,parts,approve}); if(!x.ok) return showToast(x.error,'danger');
    templates[kind]={kind,parts,approved_at:approve?new Date().toISOString():null};
    showToast(approve?KIND[kind]+': wording approved':KIND[kind]+': draft saved');
    const el=document.getElementById('ssr-tpl-'+kind); if(el) el.outerHTML=tplHTML(kind);
  });
  const newKey=()=>run(async()=>{
    if(setup.status&&setup.status.hasKey&&!await confirm2('Make a new key?','The old key stops working right away. Alerts stop until the new key is pasted into Samsara.','Make new key')) return;
    const x=await call('new_key'); if(!x.ok) return showToast(x.error,'danger');
    setup.key=x.key; setup.status={...(setup.status||{}),ok:true,hasKey:true,keyCreatedAt:new Date().toISOString()};
    document.getElementById('ssr-status').innerHTML=statusHTML();
  });
  async function copyKey(){
    try{ await navigator.clipboard.writeText(setup.key); showToast('Key copied'); }
    catch(e){ showToast('Copy did not work. Select the key and press Ctrl+C.','danger'); }
  }

  // ── Drawing ──
  const unknownHTML=s=>s.unknownTruck?'<p class="fg-note">Truck <b>'+esc(s.unknownTruck)+'</b> sent an alert but is not in FleetGuard, so it was ignored. If it is yours, add the truck.</p>':'';
  function statusHTML(){
    const s=setup.status;
    if(!s) return '<p class="fg-note">Checking the connection&hellip;</p>';
    if(!s.ok) return '<p class="fg-note">'+esc(s.error)+'</p>';
    if(s.lastPolledAt) return '<p class="fg-note">FleetGuard asks Samsara every 5 minutes. Last check: <b>'+dayOf(s.lastPolledAt)+' at '+timeOf(s.lastPolledAt)+'</b>'
      +(s.pollError?'. <b>Problem:</b> '+esc(s.pollError):', all good.')+' Speeding is shown from <b>'+esc(s.minOver)+' mph over</b>.</p>'
      +(s.milesAt||s.milesError?'<p class="fg-note">Truck miles are read about once an hour.'+(s.milesAt?' Last time: <b>'+dayOf(s.milesAt)+' at '+timeOf(s.milesAt)+'</b>.':'')
        +(s.milesError?' <b>Problem:</b> '+esc(s.milesError):'')+'</p>':'')+unknownHTML(s);
    let h='<p class="fg-note">'+(s.lastReceivedAt?'Samsara last sent something on <b>'+dayOf(s.lastReceivedAt)+' at '+timeOf(s.lastReceivedAt)+'</b>.'
      :s.hasKey?'The key is made. Samsara has not sent anything yet.':'Not connected yet. Make a key, then paste it into the Samsara webhook.')
      +' Speeding is shown from <b>'+esc(s.minOver)+' mph over</b>.</p>';
    h+=unknownHTML(s);
    if(setup.key) h+='<div class="fg-ssr-key"><code>'+esc(setup.key)+'</code><button class="v2-btn-primary" type="button" onclick="SAMSARA.copyKey()">Copy key</button></div>'
      +'<p class="fg-note">Paste it into Samsara as the value of the header <b>X-FleetGuard-Key</b>. It is shown only once.</p>';
    else h+='<button class="v2-btn-ghost" type="button" onclick="SAMSARA.newKey()">'+(s.hasKey?'Make a new key':'Make the key')+'</button>';
    return h;
  }
  function tplHTML(k){
    const t=templates[k]||{parts:[]}, ok=!!t.approved_at;
    return '<div class="fg-ssr-tpl" id="ssr-tpl-'+k+'"><h3>'+KIND[k]+' <span class="fg-sev '+(ok?'is-ok':'major')+'">'+(ok?'Approved':'Not approved')+'</span></h3>'
      +[0,1,2,3].map(i=>i<3||t.parts[i]?'<textarea class="v2-input" rows="2" maxlength="'+TPL_MAX+'" id="ssr-t-'+k+i+'" aria-label="'+KIND[k]+' part '+(i+1)+'">'+esc(t.parts[i]||'')+'</textarea>':'').join('')
      +'<div class="fg-ssr-auto" id="ssr-auto-'+k+'">'+autoHTML(k)+'</div>'
      +'<div class="fg-ssr-acts"><button class="v2-btn-primary" type="button" onclick="SAMSARA.saveTemplate(\''+k+'\',true)">Save and approve</button>'
      +'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.saveTemplate(\''+k+'\',false)">Save as draft</button></div></div>';
  }
  function setupHTML(){
    return '<div class="fg-ssr-setup"><div id="ssr-status">'+statusHTML()+'</div>'
      +'<div class="fg-ssr-auto" id="ssr-calls">'+callsHTML()+'</div><p class="fg-note">These are never texted. You call the driver from 1 drowsy, 3 phone or 3 seat belt alerts in '+CALL_DAYS+' days.</p>'
      +'<p class="fg-note">Each box is one text message. FleetGuard fills in <b>{name}</b>, <b>{when}</b>, <b>{place}</b>, and for speeding <b>{speed}</b>, <b>{limit}</b> and <b>{over}</b>.</p>'
      +TEXT_KINDS.map(tplHTML).join('')+'</div>';
  }
  function callsHTML(){
    const s=setup&&setup.status; if(!s) return 'Checking&hellip;'; if(!s.ok) return '';
    return '<span>Drowsy, phone and seat belt alerts: <b>'+(s.callsOn?'on':'off')+'</b></span><button class="v2-btn-ghost" type="button" onclick="SAMSARA.setCalls('+!s.callsOn+')">Turn '+(s.callsOn?'off':'on')+'</button>';
  }
  const times=n=>n===1?'1 time':n+' times';
  const facts=r=>isCall(r)?'<b>'+times(recent(r))+'</b> in '+CALL_DAYS+' days':r.kind==='speeding'?(r.speed_mph?r.speed_mph+' mph in a '+r.limit_mph+' zone, <b>+'+r.over_mph+'</b>'+(r.times>1?' &middot; '+r.times+' times':''):'<b>'+esc(r.over_mph)+' mph</b> over the limit'):r.place?esc(r.place):'';
  function cardHTML(r){
    const on=open&&open.id===r.id;
    const st=r.status==='sending'?'<span class="fg-st open">Sending '+r.parts_sent+' / '+(r.message_parts||[]).length+'</span>'
      :r.status==='failed'?'<span class="fg-st open is-due">'+(r.parts_sent?'Stopped at '+r.parts_sent+' / '+(r.message_parts||[]).length:'Not sent')+'</span>'
      :isCall(r)&&due(r)?'<span class="fg-st open is-due">Call the driver</span>':'';
    let h='<div class="fg-ssr-item'+(on?' is-open':'')+'"><button type="button" class="fg-ssr-row" aria-expanded="'+!!on+'" onclick="SAMSARA.toggle(\''+r.id+'\')"'+(r.status==='sending'?' disabled':'')+'>'
      +'<span class="fg-sev '+(r.kind==='speeding'||r.kind==='red_light'||r.kind==='drowsy'?'crit':'major')+'">'+KIND[r.kind]+'</span>'
      +'<span class="fg-ssr-who"><b>'+esc(r.driver_name||'No driver')+'</b><small>#'+esc(r.truck_number||'?')+(facts(r)?' &middot; '+facts(r):'')+'</small></span>'
      +'<span class="fg-ssr-when">'+dayOf(r.occurred_at)+'<small>'+timeOf(r.occurred_at)+'</small></span>'+st+'</button>';
    if(on) h+=detailHTML(r);
    return h+'</div>';
  }
  function callHTML(r){
    const ph=r.driver_id&&PHONES_BY_DRIVER[r.driver_id], list=clipsOf(r), shown=list.slice(0,6);
    return '<div class="fg-ssr-body"><p class="fg-note">'+(r.kind==='drowsy'?'Watch the clip, then call as soon as the truck is parked. If the driver is tired, they stop and sleep. A late load is fine.':'Watch the clips first, then call when the truck is parked.')+' The camera can be wrong, or someone else may be in the picture.</p>'
      +'<p class="fg-links">'+shown.map(c=>{ const t=dayOf(c.at)+', '+timeOf(c.at)+(c.place?' &middot; '+esc(c.place):''); return c.url?'<a href="'+attr(c.url)+'" target="_blank" rel="noopener noreferrer">'+_ssv(_SAFETY_IC.play)+t+'</a>':'<span>'+t+'</span>'; }).join('')+'</p>'
      +(list.length>shown.length?'<p class="fg-note">And '+(list.length-shown.length)+' older. All of them are in Samsara.</p>':'')
      +'<p class="fg-ssr-tel">'+(ph?'Call '+esc(r.driver_name)+': <a href="tel:'+attr(ph.number)+'">'+esc(fmtPhone(ph.number))+'</a>':r.driver_id?'No phone number for '+esc(r.driver_name)+' in FleetGuard.':'No driver on truck '+esc(r.truck_number||'?')+' in FleetGuard.')+'</p>'
      +'<div class="fg-ssr-acts"><button class="v2-btn-primary" type="button" onclick="SAMSARA.called(\''+r.id+'\')">I called</button>'
      +'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.skip(\''+r.id+'\')">Camera was wrong</button></div></div>';
  }
  function detailHTML(r){
    if(isCall(r)) return callHTML(r);
    const same=rows.filter(x=>x.id!==r.id&&x.driver_id&&x.driver_id===r.driver_id&&dayOf(x.occurred_at)===dayOf(r.occurred_at)&&x.status!=='skipped').length;
    const last=lastText[r.driver_id], why=blocked(r), sent=r.parts_sent||0;
    let h='<div class="fg-ssr-body">';
    if(r.last_error) h+='<p class="fg-ssr-err">'+esc(r.last_error)+'</p>';
    const notes=[r.times>1?'Speeding '+r.times+' times that day. This is the worst one':'',last?'Last violation text: '+dayOf(last)+' at '+timeOf(last):'',same?same+' more alert'+(same===1?'':'s')+' for this driver the same day':''].filter(Boolean);
    if(notes.length) h+='<p class="fg-note">'+notes.join('. ')+'.</p>';
    if(r.incident_url) h+='<p class="fg-links"><a href="'+attr(r.incident_url)+'" target="_blank" rel="noopener noreferrer">'+_ssv(_SAFETY_IC.play)+'Open in Samsara</a></p>';
    if(r.kind==='other'){
      h+='<p class="fg-note">Samsara did not say what this was. Pick it once, and FleetGuard remembers it for the next ones.</p><div class="fg-ssr-acts">'
        +'<button class="v2-btn-primary" type="button" onclick="SAMSARA.setKind(\''+r.id+'\',\'rolling_stop\')">Rolling stop</button>'
        +'<button class="v2-btn-primary" type="button" onclick="SAMSARA.setKind(\''+r.id+'\',\'red_light\')">Red light</button>'
        +'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.skip(\''+r.id+'\')">Skip</button></div>';
      return h+'</div>';
    }
    if(r.status==='new') h+='<label class="fg-ssr-label" for="ssr-place">Place (you can leave it empty)</label>'
      +'<input class="v2-input" id="ssr-place" maxlength="80" value="'+attr(open.place)+'" oninput="SAMSARA.onPlace(this.value)">';
    h+='<div class="fg-ssr-label">Text to the driver</div>'
      +open.parts.map((p,i)=>'<div class="fg-ssr-part"><textarea class="v2-input" rows="2" id="ssr-p'+i+'" aria-label="Part '+(i+1)+'"'+(i<sent?' disabled':'')+' oninput="SAMSARA.onPart('+i+',this.value)">'+esc(p)+'</textarea>'
        +'<span id="ssr-c'+i+'" class="'+(problem([p])?'is-bad':'')+'">'+(i<sent?'already sent':p.trim().length+' / '+PART_MAX)+'</span></div>').join('');
    if(r.driver_id) h+='<p class="fg-note">'+(dispatcherOf(r)?'After the driver, dispatcher <b>'+esc(dispatcherOf(r))+'</b> gets one short text: name, truck, violation, time and place.':'This truck has no dispatcher in FleetGuard, so only the driver gets a text.')+'</p>';
    h+='<p class="fg-ssr-why" id="ssr-why" role="status">'+esc(why)+'</p><div class="fg-ssr-acts">'
      +'<button class="v2-btn-primary" type="button" id="ssr-send"'+(why?' disabled':'')+' onclick="SAMSARA.send(\''+r.id+'\')">'+(sent?'Send the rest':'Send text')+'</button>'
      +'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.logOnly(\''+r.id+'\')">'+(sent?'Stop here, keep it in the log':'Log only, no text')+'</button>'
      +(r.status==='new'?'<button class="v2-btn-ghost" type="button" onclick="SAMSARA.skip(\''+r.id+'\')">Skip, false alert</button>':'')+'</div>';
    return h+'</div>';
  }
  function html(){
    if(!available||!isAdmin()) return '';
    const w=waiting(), skipped=rows.filter(r=>r.status==='skipped').slice(0,5), auto=rows.filter(r=>r.auto&&r.status==='sent'), line=autoLine(), few=quiet();
    return '<section class="v2-form-card fg-ssr '+(w.length?'v2-accent-red':'v2-accent-green')+'" aria-label="Samsara alerts">'
      +'<div class="v2-form-head"><span class="v2-form-ic">'+_ssv(_SAFETY_IC.camera)+'</span><h2>Samsara alerts'+(w.length?' &middot; '+w.length+' waiting':'')+'</h2>'
      +'<button class="v2-btn-ghost fg-ssr-setup-btn" type="button" aria-expanded="'+!!setup+'" onclick="SAMSARA.openSetup()">'+(setup?'Close setup':'Texts and setup')+'</button></div>'
      +'<div class="v2-form-body">'+(setup?setupHTML():trouble()?'<p class="fg-ssr-err" role="status">Samsara alerts are not coming in. '+esc(trouble())+'</p>':'')+(setup?'':line)
      +(w.length?w.map(cardHTML).join(''):setup?'':'<p class="fg-note">Nothing is waiting. Speeding, rolling stops and red lights show up here.'+(line?'':' No text goes out until you press Send.')+'</p>')
      +(few.length&&!setup?'<details class="fg-ssr-skipped"'+(few.some(r=>open&&open.id===r.id)?' open':'')+'><summary>Seen, not enough for a call yet: '+few.length+'</summary>'+few.map(cardHTML).join('')+'</details>':'')
      +(auto.length&&!setup?'<details class="fg-ssr-skipped"><summary>Sent automatically this week: '+auto.length+'</summary>'+auto.map(r=>'<div>'+KIND[r.kind]+' &middot; '+esc(r.driver_name||'')+' #'+esc(r.truck_number||'?')+' &middot; '+(r.kind==='speeding'?r.speed_mph+' in a '+r.limit_mph+' &middot; ':'')+dayOf(r.occurred_at)+' '+timeOf(r.occurred_at)+'</div>').join('')+'</details>':'')
      +(skipped.length&&!setup?'<details class="fg-ssr-skipped"><summary>Skipped this week</summary>'+skipped.map(r=>'<div>'+KIND[r.kind]+' &middot; '+esc(r.driver_name||'No driver')+' #'+esc(r.truck_number||'?')+' &middot; '+dayOf(r.occurred_at)
        +' <button class="v2-btn-ghost" type="button" onclick="SAMSARA.restore(\''+r.id+'\')">Put back</button></div>').join('')+'</details>':'')
      +'</div></section>';
  }
  return {load,html,isBusy,reset,badge,toggle,onPlace,onPart,setKind,send,logOnly,called,setCalls,skip,restore,openSetup,setAuto,saveTemplate,newKey,copyKey};
})();
