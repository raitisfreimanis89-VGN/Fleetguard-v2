// ── Progress: the third view on the Safety log page (migration 041) ──
// Admins only, made to be printed for the owner: no driver names on it. The driving
// numbers come from Weekly coaching (COACH.totals), pre-trips and overdue checks from
// progress_weeks. js/progress-core.js decides what is better or worse.
const PROGRESS=(()=>{
  let available=false, saved=[], loadedAt=0;
  const WORD={better:'Better',worse:'Worse',same:'About the same'}, CHIP={better:'is-ok',worse:'crit',same:'minor'};
  const nice=(day,y)=>new Date(day+'T12:00:00Z').toLocaleDateString('en-US',{timeZone:'UTC',month:'short',day:'numeric',...(y?{year:'numeric'}:{})});

  async function load(){
    if(!isAdmin()){ available=false; return; }
    if(Date.now()-loadedAt<10*6e4) return;
    const r=await sb.from('progress_weeks').select('week_start,active_trucks,pretrip_trucks,brake_overdue,yard_overdue').gte('week_start',Progress.PRETRIPS_FROM).limit(1000);
    available=!r.error; if(available){ saved=r.data; loadedAt=Date.now(); }
  }
  // One line per week from both sources; what is missing stays missing.
  function weeks(){
    const all=new Map(COACH.totals().map(t=>[t.week,t]));
    saved.forEach(s=>all.set(s.week_start,{week:s.week_start,over:COACH.isOver(s.week_start),...all.get(s.week_start),pretrip:s.pretrip_trucks,active:s.active_trucks,brake:s.brake_overdue,yard:s.yard_overdue}));
    return [...all.values()];
  }
  function print(){
    const b=document.body, h=document.documentElement, dark=!b.classList.contains('light');
    const back=()=>{ b.classList.remove('fg-print'); if(dark){ b.classList.remove('light'); h.classList.remove('light'); } window.removeEventListener('afterprint',back); };
    b.classList.add('fg-print'); if(dark){ b.classList.add('light'); h.classList.add('light'); }
    window.addEventListener('afterprint',back); window.print();
  }

  // ── Drawing ──
  const chip=v=>v?'<span class="fg-sev '+CHIP[v]+'">'+WORD[v]+'</span>':'';
  function tile(r){
    const ended=r.cells.filter(c=>c.over&&c.value!==null).slice(-5), bars=[['Before',r.before,'']].concat(ended.map(c=>[nice(c.week),c.value,'now'])).filter(b=>b[1]!==null);
    const max=Math.max(r.goal||0,...bars.map(b=>b[1]))||1;
    return '<div class="fg-pr-tile"><h3>'+r.label+'</h3><p class="fg-pr-big">'+(r.now!==null?Progress.show(r,r.now):'&ndash;')+'</p>'
      +'<p class="fg-note">Before: <b>'+(Progress.show(r,r.before)||'no data')+'</b>'+(r.goal!==undefined?' &middot; Goal: <b>'+Progress.show(r,r.goal)+(r.up?' or more':' or less')+'</b>':'')+'</p>'+(chip(r.verdict)||'<span class="fg-note">First result after January 10</span>')
      +'<div class="fg-pr-bars" role="img" aria-label="'+r.label+': '+bars.map(b=>b[0]+' '+Progress.show(r,b[1])).join(', ')+'">'
      +(r.goal?'<i class="fg-pr-goal" style="bottom:'+(r.goal/max*100).toFixed(1)+'%"></i>':'')
      +bars.map(b=>'<span title="'+b[0]+': '+Progress.show(r,b[1])+'" class="'+b[2]+'" style="height:'+Math.max(2,b[1]/max*100).toFixed(1)+'%"></span>').join('')+'</div>'
      +'<div class="fg-pr-x">'+bars.map(b=>'<span>'+b[0]+'</span>').join('')+'</div></div>';
  }
  function html(){
    const p=Progress.progress(weeks()), cols=p.weeks.slice(-6), by=v=>p.rows.filter(r=>r.verdict===v).map(r=>r.label.replace(/, (per|end).*$/,''));
    let h='<div class="fg-pr"><p class="fg-pr-paper">VGN Trucking</p><div class="fg-strip"><div><h2>Safety progress since '+nice(Progress.START,true)+'</h2><p class="fg-note">'
      +(p.ended?p.ended+(p.ended===1?' full week':' full weeks')+' counted':'Starts Monday, '+nice(Progress.START)+'. The numbers below are the starting point')+' &middot; '+new Date().toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'})+'</p></div>'
      +'<span class="fg-strip-gap"></span><button class="v2-btn-primary fg-pr-hide" type="button" onclick="PROGRESS.print()">Print for the owner</button></div>';
    if(p.ended) h+='<p class="fg-pr-sum">'+[['better','Better'],['same','About the same'],['worse','Worse']].filter(([v])=>by(v).length).map(([v,t])=>'<b>'+t+':</b> '+by(v).join(', ')+'.').join(' ')+'</p>';
    h+='<div class="fg-pr-tiles">'+p.rows.slice(0,3).map(tile).join('')+'</div>';
    h+='<section class="v2-table-card" aria-label="Every week"><div class="v2-table-wrap"><table class="v2-table fg-pr-table"><thead><tr><th>What we measure</th><th>Before</th>'
      +cols.map(c=>'<th>'+nice(c.week)+(c.over?'':'<small>so far</small>')+'</th>').join('')+'<th>Since Jan 4</th><th>Goal</th><th>Result</th></tr></thead><tbody>'
      +p.rows.map(r=>'<tr><td>'+r.label+'</td><td>'+Progress.show(r,r.before)+'</td>'
        +cols.map(c=>{ const x=r.cells.find(y=>y.week===c.week); return '<td'+(c.over?'':' class="fg-pr-soon"')+'>'+Progress.show(r,x.value)+(x.of!==null&&x.value!==null?'<small>of '+x.of+'</small>':'')+'</td>'; }).join('')
        +'<td><b>'+Progress.show(r,r.now)+'</b></td><td>'+Progress.show(r,r.goal)+(r.reached?' <span class="fg-pr-ok">reached</span>':'')+'</td><td>'+chip(r.verdict)+'</td></tr>').join('')
      +'</tbody></table></div></section>';
    if(p.coaching) h+='<p class="fg-pr-sum"><b>Coaching done:</b> '+p.coaching.done+' of '+p.coaching.needed+' calls and tips since January 4.</p>';
    return h+'<div class="fg-note fg-pr-notes"><p><b>How to read it.</b> Before means December 21 to January 3, for pre-trips November 30 to January 3. These include the holidays, so driving is counted per mile or per driving hour. '
      +'Over the limit means 5 mph or more. A change under 10% is shown as about the same. The week that is still running is not counted.</p>'
      +'<p>More alerts can also come from more or better cameras. Crashes are not on this page, because one month is too short to prove anything with them.</p></div></div>';
  }
  return {load,html,print,ready:()=>available&&COACH.ready()};
})();
