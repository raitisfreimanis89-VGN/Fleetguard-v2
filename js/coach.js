// ── Weekly coaching: the second view on the Safety log page (migration 040) ──
// Admins only. samsara-poll writes each truck's week into coach_weeks; the rules in
// js/coach-core.js decide who needs a call, a tip or a thank-you. Nothing is sent
// from here: an admin calls, or copies the text. coach_marks remembers what was done.
// Uses app.js globals (sb, isAdmin, esc, render, showToast, fmtPhone, PHONES_BY_DRIVER, _ssv).
const COACH=(()=>{
  const NAMES={call:'Call first',tip:'Tip and lesson',thanks:'Thank you',summary:'Nothing to do',none:'Not counted'};
  const ORDER=Object.keys(NAMES), CHIP={call:'crit',tip:'major',thanks:'is-ok',summary:'minor',none:'minor'};
  const STATE={done:'Done',skipped:'Skipped',wrong:'Camera was wrong'};
  const KEEP_MS=10*6e4, WEEKS=26, CHIPS=6;   // half a year for Progress; the week buttons show the newest
  let available=false, weeks=[], periods=[], marks=[], loadedAt=0;
  let pick=null, filter='all', open=null, busy=false;
  const attr=s=>esc(s).replace(/"/g,'&quot;');

  // ── Weeks run Monday to Sunday in Chicago ──
  const CT='America/Chicago';
  const chicago=(d,o)=>new Intl.DateTimeFormat('en-CA',{timeZone:CT,...o}).format(d);
  const dayOf=d=>chicago(d,{year:'numeric',month:'2-digit',day:'2-digit'});
  const add=(day,n)=>new Date(Date.parse(day+'T12:00:00Z')+n*864e5).toISOString().slice(0,10);
  function midnight(day){ for(const h of ['05','06']){ const d=new Date(day+'T'+h+':00:00Z'); if(dayOf(d)===day&&+chicago(d,{hour:'2-digit',hourCycle:'h23'})===0) return d; } return new Date(day+'T06:00:00Z'); }
  const nice=day=>new Date(day+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',month:'short',day:'numeric'});
  const isOver=w=>Date.now()>=+midnight(add(w,7));

  async function load(force){
    if(!isAdmin()){ available=false; return; }
    if(!force&&Date.now()-loadedAt<KEEP_MS) return;
    const old=add(dayOf(new Date()),-7*WEEKS), from=old>Coach.SPEED_FROM?old:Coach.SPEED_FROM;
    const [w,p,m]=await Promise.all([
      sb.from('coach_weeks').select('vehicle_id,week_start,truck_number,miles,drive_min,light_min,moderate_min,heavy_min,events,read_at').gte('week_start',from).limit(1000),
      sb.from('truck_drivers').select('vehicle_id,driver_id,driver_name,from_at,to_at').or('to_at.is.null,to_at.gte.'+from).limit(1000),
      sb.from('coach_marks').select('vehicle_id,week_start,action,state,by_email,at').gte('week_start',from).limit(1000),
    ]);
    available=!w.error&&!p.error&&!m.error; if(!available) return;
    weeks=w.data; periods=p.data; marks=m.data; loadedAt=Date.now();
  }
  const list=()=>[...new Set(weeks.map(w=>w.week_start))].sort().reverse();
  // The last week that is over; the running one only while there is nothing else.
  const current=()=>{ const l=list(); return pick&&l.includes(pick)?pick:l.find(isOver)||l[0]||null; };

  function items(week){
    const till=isOver(week)?midnight(add(week,7)):new Date();
    const row=(id,start)=>weeks.find(w=>w.vehicle_id===id&&w.week_start===start);
    const own=id=>periods.filter(p=>p.vehicle_id===id);
    const make=(w,mine)=>w&&{start:w.week_start,mine,over:isOver(w.week_start),miles:w.miles,driveMin:w.drive_min,light:w.light_min,moderate:w.moderate_min,heavy:w.heavy_min,events:w.events};
    return weeks.filter(w=>w.week_start===week).map(w=>{
      const who=Coach.ownerOf(own(w.vehicle_id),midnight(week),till), old=row(w.vehicle_id,add(week,-7));
      const before=old&&Coach.ownerOf(own(w.vehicle_id),midnight(old.week_start),midnight(week));
      const r=Coach.decide(make(w,!!who),make(old,!!who&&!!before&&before.driver_name===who.driver_name));
      const k=marks.find(x=>x.vehicle_id===w.vehicle_id&&x.week_start===week);
      // A mark made for one kind of talk does not count when later trips moved the driver to another.
      return {w,who,r,mark:k&&k.action===r.action&&k.state!=='open'?k:null};
    }).sort((a,b)=>ORDER.indexOf(a.r.action)-ORDER.indexOf(b.r.action)||((b.r.now||{}).drowsy||0)-((a.r.now||{}).drowsy||0)||((b.r.now||{}).speedPct||0)-((a.r.now||{}).speedPct||0)||a.w.truck_number.localeCompare(b.w.truck_number));
  }
  // The fleet's week in one line, for the Progress view.
  const totals=()=>list().map(week=>{
    const ws=weeks.filter(w=>w.week_start===week), x=items(week), n=f=>ws.reduce((a,w)=>a+f(w),0), act=a=>x.filter(i=>i.r.action===a).length, talk=x.filter(i=>i.r.action==='call'||i.r.action==='tip');
    return {week,over:isOver(week),miles:n(w=>w.miles),drive:n(w=>w.drive_min),overMin:n(w=>w.light_min+w.moderate_min+w.heavy_min),follow:n(w=>w.events.following),stops:n(w=>w.events.rolling+w.events.red),
      call:act('call'),thanks:act('thanks'),needed:talk.length,done:talk.filter(i=>i.mark).length};
  });
  const todo=()=>{ const w=available&&current(); return w?items(w).filter(x=>x.r.action==='call'&&!x.mark).length:0; };

  // ── Actions ──
  const redraw=()=>{ if(currentPage==='safety') render(); };
  function setWeek(w){ pick=w; open=null; filter='all'; redraw(); }
  function setFilter(f){ filter=f; open=null; redraw(); }
  function toggle(id){ open=open===id?null:id; redraw(); }
  async function mark(id,state){
    if(busy) return; busy=true;
    try{
      const week=current(), x=items(week).find(i=>i.w.vehicle_id===id); if(!x) return;
      const row={vehicle_id:id,week_start:week,driver_name:x.who?x.who.driver_name:null,action:x.r.action,state,by_email:currentUser&&currentUser.email||null,at:new Date().toISOString()};
      const {error}=await sb.from('coach_marks').upsert(row,{onConflict:'vehicle_id,week_start'});
      if(error) return showToast('Could not save. Try again.','danger');
      marks=marks.filter(k=>!(k.vehicle_id===id&&k.week_start===week)).concat(row);
      open=state==='open'?id:null; redraw(); showToast(state==='open'?'Back on the list':'Saved');
    }finally{ busy=false; }
  }
  async function copy(id){
    const x=items(current()).find(i=>i.w.vehicle_id===id), t=x&&text(x); if(!t) return;
    try{ await navigator.clipboard.writeText(t); showToast('Text copied. Nothing was sent.'); }
    catch(e){ showToast('Copy did not work. Select the text and press Ctrl+C.','danger'); }
  }

  // ── Drawing ──
  function firstName(n){ const f=String(n||'').normalize('NFKD').replace(/[^\x20-\x7E]/g,'').trim().split(/\s+/)[0]||''; return f===f.toUpperCase()?f.charAt(0)+f.slice(1).toLowerCase():f; }
  // "last week" is only true for the newest week that is over.
  const text=x=>x.who&&current()===list().find(isOver)?Coach.readyText(firstName(x.who.driver_name),x.r):null;
  function numbers(x){
    const a=x.r.now, b=x.r.before; if(!a) return '';
    const v=(o,k,u)=>!o||o[k]===null||o[k]===undefined?'':(typeof o[k]==='number'?o[k].toLocaleString('en-US'):esc(o[k]))+(u||'');
    const rows=[['Miles','miles'],['Time over the limit','speedPct','%'],['Too close','following'],['Too close per 1,000 miles','followPer1000']]
      .concat([['Drowsy','drowsy'],['Phone','phone'],['No seat belt','belt'],['Eyes off the road','inattentive'],['Hard braking','brake'],['Sharp turn','turn'],['Rolling stop','rolling'],['Red light','red']].filter(([,k])=>a[k]||(b&&b[k])));
    return '<table class="fg-co-num"><thead><tr><th></th><th>Week before</th><th>'+(isOver(current())?'This week':'So far')+'</th></tr></thead><tbody>'
      +rows.map(([t,k,u])=>'<tr><td>'+t+'</td><td>'+v(b,k,u)+'</td><td><b>'+v(a,k,u)+'</b></td></tr>').join('')+'</tbody></table>'
      +(b?'':'<p class="fg-note">No fair week before to compare with.</p>');
  }
  function detail(x){
    const id=x.w.vehicle_id, r=x.r, L=r.topic&&COACH_LESSONS[r.topic], ph=x.who&&PHONES_BY_DRIVER[x.who.driver_id], t=text(x);
    const btn=(cls,state,label)=>'<button class="v2-btn-'+cls+'" type="button" onclick="COACH.mark(\''+id+'\',\''+state+'\')">'+label+'</button>';
    let h='<div class="fg-co-body"><div>';
    if(r.action==='call') h+='<p class="fg-note">Watch the clips in Samsara first. The camera can be wrong, or someone else may be in the picture. Call when the truck is parked.</p>';
    if(ph&&(r.action==='call'||r.action==='tip')) h+='<p class="fg-ssr-tel">Call '+esc(x.who.driver_name)+': <a href="tel:'+attr(ph.number)+'">'+esc(fmtPhone(ph.number))+'</a></p>';
    if(L) h+='<h3>Talk about: '+esc(L.title)+'</h3><ol>'+L.steps.map(s=>'<li>'+esc(s)+'</li>').join('')+'</ol><p class="fg-note">'+esc(L.rule)+'</p>';
    if(t) h+='<h3>Text you can send yourself</h3><p class="fg-co-sms">'+esc(t)+'</p><button class="v2-btn-ghost" type="button" onclick="COACH.copy(\''+id+'\')">Copy text</button>';
    if(r.action==='summary') h+='<p class="fg-note">A normal week. Nothing to do.</p>';
    if(r.action==='none') h+='<p class="fg-note">'+esc(r.why)+'</p>';
    if(x.mark) h+='<div class="fg-ssr-acts"><span class="fg-note">'+STATE[x.mark.state]+(x.mark.by_email?', '+esc(x.mark.by_email):'')+'</span>'+btn('ghost','open','Undo')+'</div>';
    else if(r.action==='call') h+='<div class="fg-ssr-acts">'+btn('primary','done','I talked to the driver')+btn('ghost','wrong','Camera was wrong')+'</div>';
    else if(r.action==='tip'||r.action==='thanks') h+='<div class="fg-ssr-acts">'+btn('primary','done','Done')+btn('ghost','skipped','Skip this week')+'</div>';
    if(!x.mark&&r.action==='call') h+='<p class="fg-note">This only marks it here. To keep the talk in the safety log, use Log violation there.</p>';
    return h+'</div><div>'+numbers(x)+'</div></div>';
  }
  function html(){
    const l=list(), week=current();
    if(!week) return '<div class="v2-form-card"><div class="v2-form-body"><p class="fg-note">No weekly numbers yet. FleetGuard reads them from Samsara every 3 hours.</p></div></div>';
    const all=items(week), n=k=>all.filter(x=>x.r.action===k).length, over=isOver(week);
    if(filter!=='all'&&!n(filter)) filter='all';
    const read=weeks.filter(w=>w.week_start===week).map(w=>w.read_at).sort().pop();
    let h='<div class="fg-strip" role="group" aria-label="Week">'+l.slice(0,CHIPS).map(w=>'<button type="button" class="v2-chip v2-accent-blue'+(w===week?' is-on':'')+'" aria-pressed="'+(w===week)+'" onclick="COACH.setWeek(\''+w+'\')">'+(isOver(w)?nice(w)+' to '+nice(add(w,6)):'This week so far')+'</button>').join('')
      +'<span class="fg-strip-gap"></span><span class="fg-note">Read '+new Date(read).toLocaleString('en-US',{timeZone:CT,month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})+' CT</span></div>';
    h+='<div class="fg-strip" role="group" aria-label="Show">'+[['all','All drivers',all.length,'v2-accent-cyan'],['call',NAMES.call,n('call'),'v2-accent-red'],['tip',NAMES.tip,n('tip'),'v2-accent-amber'],['thanks',NAMES.thanks,n('thanks'),'v2-accent-green'],['summary',NAMES.summary,n('summary'),'v2-accent-blue'],['none',NAMES.none,n('none'),'v2-accent-blue']]
      .map(([k,t,c,a])=>'<button type="button" class="v2-chip '+a+(filter===k?' is-on':'')+'" aria-pressed="'+(filter===k)+'" onclick="COACH.setFilter(\''+k+'\')">'+t+' '+c+'</button>').join('')+'</div>';
    // Old numbers can mean a broken link to Samsara, so say it.
    const newest=weeks.map(w=>w.read_at).sort().pop();
    if(Date.now()-new Date(newest)>12*36e5) h+='<p class="fg-ssr-err" role="status">Samsara has sent no new weekly numbers since '+new Date(newest).toLocaleString('en-US',{timeZone:CT,month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})+' CT.</p>';
    if(!over) h+='<p class="fg-note">The week is not over, so nobody gets a thank-you yet.</p>';
    h+='<section class="v2-table-card" aria-label="Weekly coaching"><div class="v2-table-wrap"><table class="v2-table fg-sf-table fg-co-table"><thead><tr><th>Driver &middot; truck</th><th>What stands out</th><th>Miles</th><th>Over the limit</th><th>Too close</th><th>What to do</th></tr></thead><tbody>';
    all.filter(x=>filter==='all'||x.r.action===filter).forEach(x=>{
      const id=x.w.vehicle_id, on=open===id, a=x.r.now;
      h+='<tr class="fg-sf-tr'+(x.mark?' fg-co-done':'')+'" tabindex="0" aria-expanded="'+on+'" onclick="COACH.toggle(\''+id+'\')" onkeydown="if(event.key===\'Enter\')COACH.toggle(\''+id+'\')">'
        +'<td class="v2-td-driver">'+esc(x.who?x.who.driver_name:'Changed drivers')+'<small>#'+esc(x.w.truck_number)+'</small></td>'
        +'<td>'+esc(x.r.why)+'</td><td>'+(a?a.miles.toLocaleString('en-US'):'')+'</td><td>'+(a&&a.speedPct!==null?a.speedPct+'%':'')+'</td><td>'+(a&&a.following!==null?a.following:'')+'</td>'
        +'<td><span class="fg-sev '+(x.mark?'is-ok':CHIP[x.r.action])+'">'+(x.mark?STATE[x.mark.state]:NAMES[x.r.action])+'</span></td></tr>';
      if(on) h+='<tr class="fg-co-open"><td colspan="6">'+detail(x)+'</td></tr>';
    });
    return h+'</tbody></table></div></section>'
      +'<p class="fg-note">Call first: from 1 drowsy, 3 phone or 3 seat belt alerts. Tip: from 5% of driving time over the limit, or 5 &ldquo;too close&rdquo; alerts per 1,000 miles. Thank you: 1,000 miles or more and a clean week. FleetGuard sends nothing from this page.</p>';
  }
  return {load,html,ready:()=>available&&isAdmin(),todo,totals,isOver,setWeek,setFilter,toggle,mark,copy};
})();
