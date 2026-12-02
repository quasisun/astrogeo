/* ============================================================
   app.js — Управляющая логика приложения
   ============================================================ */
(function () {
  'use strict';
  var Astro = window.Astro, ACG = window.ACG, Interp = window.Interp;
  var $ = function(id){return document.getElementById(id);};
  var ORB = 1400; // км — орб влияния линий
  // Режим бесплатного превью (?preview=1): открытый доступ, только Солнце+Луна, 3+3 города, CTA.
  var PREVIEW = /[?&]preview=1/.test(location.search);
  var PREVIEW_PLANETS = ['Sun','Moon'];

  var state = {
    bodies:null, lines:null, map:null, world:null,
    place:null,                 // {label,lat,lon}
    analysisCities:[],          // выбранные пользователем города
    chart:null
  };

  /* ---------- Часовые пояса ---------- */
  var TZ = [];
  for(var t=-12;t<=14;t++) TZ.push(t);
  function fillTZ(){
    var s=$('in-tz'); s.innerHTML='';
    var auto=document.createElement('option'); auto.value='auto'; auto.textContent='Авто (по месту и дате)';
    s.appendChild(auto);
    TZ.forEach(function(o){
      var op=document.createElement('option'); op.value=o;
      op.textContent='UTC'+(o>=0?'+':'')+o; s.appendChild(op);
    });
    s.value='auto';
  }
  function estimateTZ(lon){ return Math.round(lon/15); }

  /* ---------- Часовой пояс с учётом летнего/зимнего времени и истории ---------- */
  // смещение зоны IANA (мин, восток +) в указанный момент (Date)
  function tzOffsetMinutes(tzid, date){
    try{
      var dtf=new Intl.DateTimeFormat('en-US',{timeZone:tzid,hour12:false,
        year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
      var m={}; dtf.formatToParts(date).forEach(function(p){m[p.type]=p.value;});
      var hh=(m.hour==='24')?0:+m.hour;
      var asUTC=Date.UTC(+m.year, m.month-1, +m.day, hh, +m.minute, +m.second);
      return Math.round((asUTC-date.getTime())/60000);
    }catch(e){ return null; }
  }
  // местное «настенное» время -> UTC (учитывает переход DST на дату рождения)
  function localToUTC(tzid, y,mo,d,h,mi){
    var guess=Date.UTC(y,mo-1,d,h,mi,0);
    var off=tzOffsetMinutes(tzid, new Date(guess));
    if(off===null) return null;
    var utc=guess-off*60000;
    off=tzOffsetMinutes(tzid, new Date(utc));      // уточнение у границы перехода
    utc=guess-off*60000;
    return {utcMs:utc, offsetMin:off};
  }
  function fmtOffset(min){
    var sign=min<0?'-':'+', a=Math.abs(min), h=Math.floor(a/60), m=a%60;
    return 'UTC'+sign+h+(m?(':'+(m<10?'0':'')+m):'');
  }
  // обновить подсказку «определённая зона/смещение» по текущему месту и дате
  function updateTzInfo(){
    var info=$('tz-info');
    if($('in-tz').value!=='auto'){ info.textContent='Выбран вручную: '+fmtOffset(parseFloat($('in-tz').value)*60); return; }
    if(!state.tzid || !state.place){ info.textContent='Определяется автоматически по месту и дате'; return; }
    var dp=($('in-date').value||'1990-01-01').split('-'), tp=($('in-time').value||'12:00').split(':');
    var r=localToUTC(state.tzid, +dp[0],+dp[1],+dp[2], +tp[0],+tp[1]);
    if(!r){ info.textContent='Зона: '+state.tzid; return; }
    info.textContent='Зона: '+state.tzid+' · '+fmtOffset(r.offsetMin);
  }

  /* ---------- Геокодер: бэкенд (server.py) или напрямую OpenStreetMap ----------
     На GitHub Pages / в Tilda бэкенда нет — тогда обращаемся к Nominatim из браузера. */
  var GEO_PREFIXES = ['городской округ ','муниципальное образование ','сельское поселение ',
    'городское поселение ','посёлок городского типа ','полярная станция ',
    'деревня ','село ','посёлок ','город '];
  function cleanName(s){
    s=(s||'').trim(); var low=s.toLowerCase();
    for(var i=0;i<GEO_PREFIXES.length;i++){ if(low.indexOf(GEO_PREFIXES[i])===0) return s.slice(GEO_PREFIXES[i].length); }
    return s;
  }
  function parseNominatim(data){
    if(!Array.isArray(data)) return [];
    var out=[], seen={};
    data.forEach(function(it){
      var a=it.address||{};
      var name=cleanName(a.city||a.town||a.village||a.hamlet||it.name||a.municipality||(it.display_name||'').split(',')[0]);
      var lat=parseFloat(it.lat), lon=parseFloat(it.lon);
      if(isNaN(lat)||isNaN(lon)) return;
      var key=Math.round(lat*1000)/1000+','+Math.round(lon*1000)/1000;
      if(seen[key]) return; seen[key]=1;
      out.push({name:name, region:a.state||a.region||a.county||'', country:a.country||'',
                lat:lat, lon:lon, remote:true, continent:''});
    });
    return out;
  }
  function geocodeNominatim(q){
    var url='https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&addressdetails=1&accept-language=ru&q='+encodeURIComponent(q);
    return fetch(url).then(function(r){return r.ok?r.json():[];}).then(parseNominatim).catch(function(){return [];});
  }
  // Сначала пробуем локальный бэкенд; если его нет — напрямую в OpenStreetMap.
  function geocodeQuery(q){
    return fetch('/api/geocode?q='+encodeURIComponent(q))
      .then(function(r){ if(!r.ok) throw 0; return r.json(); })
      .then(function(arr){ if(Array.isArray(arr)) { arr.forEach(function(x){x.remote=true;}); return arr; } throw 0; })
      .catch(function(){ return geocodeNominatim(q); });
  }

  /* ---------- Автодополнение городов (локальная база + геокодер мира) ---------- */
  function setupAutocomplete(inputId, listId, onPick){
    var input=$(inputId), list=$(listId), sel=-1, items=[], reqId=0, timer=null, loading=false;
    function localMatches(q){
      return window.CITIES.filter(function(c){
        return c.name.toLowerCase().indexOf(q)>=0 || c.country.toLowerCase().indexOf(q)>=0;
      }).slice(0,6);
    }
    function render(){
      list.innerHTML=''; sel=-1;
      if(!items.length && !loading){ list.classList.remove('open'); return; }
      items.forEach(function(c,i){
        var d=document.createElement('div'); d.className='ac-item';
        var right=c.remote ? ((c.region?c.region+', ':'')+(c.country||'')) : c.country;
        d.innerHTML='<span>'+c.name+'</span><span class="c">'+right+'</span>';
        d.onmousedown=function(e){e.preventDefault();pick(i);};
        list.appendChild(d);
      });
      if(loading){
        var l=document.createElement('div'); l.className='ac-item'; l.style.opacity='.6'; l.style.cursor='default';
        l.innerHTML='<span>Ищу города по всему миру…</span>';
        list.appendChild(l);
      }
      list.classList.add('open');
    }
    function pick(i){
      var c=items[i]; if(!c)return;
      input.value=c.name; list.classList.remove('open');
      onPick(c);
    }
    function search(raw){
      var q=raw.trim();
      if(!q){ items=[]; loading=false; render(); return; }
      items=localMatches(q.toLowerCase());
      loading=q.length>=2;
      render();
      clearTimeout(timer);
      if(q.length<2) return;
      var myReq=++reqId;
      timer=setTimeout(function(){
        geocodeQuery(q)
          .then(function(arr){
            if(myReq!==reqId) return;            // ответ устарел
            loading=false;
            if(Array.isArray(arr)){
              var have={}; items.forEach(function(x){have[(x.name||'').toLowerCase()+'|'+(x.country||'')]=1;});
              arr.forEach(function(g){
                g.remote=true; g.continent=g.continent||'';
                var k=(g.name||'').toLowerCase()+'|'+(g.country||'');
                if(!have[k]){ have[k]=1; items.push(g); }
              });
            }
            render();
          })
          .catch(function(){ loading=false; render(); });
      },350);
    }
    input.addEventListener('input',function(){search(input.value);});
    input.addEventListener('focus',function(){if(input.value)search(input.value);});
    input.addEventListener('keydown',function(e){
      var rows=list.querySelectorAll('.ac-item');
      if(e.key==='ArrowDown'){sel=Math.min(items.length-1,sel+1);}
      else if(e.key==='ArrowUp'){sel=Math.max(0,sel-1);}
      else if(e.key==='Enter'){ if(sel>=0)pick(sel); else if(items.length)pick(0); return;}
      else if(e.key==='Escape'){list.classList.remove('open');return;}
      else return;
      rows.forEach(function(r,i){r.classList.toggle('sel',i===sel);});
      e.preventDefault();
    });
    document.addEventListener('click',function(e){ if(!input.contains(e.target)&&!list.contains(e.target))list.classList.remove('open'); });
  }

  /* ---------- Фильтры ---------- */
  function fillFilters(){
    var clim={}, cont={};
    window.CITIES.forEach(function(c){clim[c.climate]=1;cont[c.continent]=1;});
    Object.keys(clim).sort().forEach(function(k){var o=document.createElement('option');o.value=k;o.textContent=k;$('in-climate').appendChild(o);});
    // спец-опция «Только Россия» — для клиентов без переезда за границу
    var ru=document.createElement('option'); ru.value='__ru__'; ru.textContent='Только Россия';
    $('in-continent').appendChild(ru);
    Object.keys(cont).sort().forEach(function(k){var o=document.createElement('option');o.value=k;o.textContent=k;$('in-continent').appendChild(o);});
  }

  /* ---------- Чипы городов ---------- */
  function renderChips(){
    var box=$('city-chips'); box.innerHTML='';
    state.analysisCities.forEach(function(c,i){
      var sp=document.createElement('span'); sp.className='chip';
      sp.innerHTML=c.name+' <b title="убрать">✕</b>';
      sp.querySelector('b').onclick=function(){state.analysisCities.splice(i,1);renderChips();if(state.lines)refreshAfterCities();};
      box.appendChild(sp);
    });
  }

  /* ---------- Загрузка карты мира ---------- */
  function loadWorld(){
    return fetch('data/world.geojson').then(function(r){return r.json();}).then(function(j){state.world=j;return j;});
  }

  /* ---------- Расчёт ---------- */
  function compute(){
    if(!state.place){ alert('Укажите место рождения (выберите город из списка).'); return; }
    var date=$('in-date').value, time=$('in-time').value||'12:00';
    if(!date){alert('Укажите дату рождения.');return;}
    var name=($('in-name').value||'').trim();
    var tzSel=$('in-tz').value;
    var outer=$('in-outer').value==='yes';
    var dp=date.split('-'), tp=time.split(':');
    var y=+dp[0],mo=+dp[1],d=+dp[2],hh=+tp[0],mm=+tp[1];
    var hourLocal=hh+mm/60;
    var tzOffH, jd, hourUTC, y2=y,mo2=mo,d2=d;
    if(tzSel==='auto' && state.tzid){
      var r=localToUTC(state.tzid, y,mo,d,hh,mm);   // учитывает DST/историю
      if(r){
        var du=new Date(r.utcMs);
        y2=du.getUTCFullYear(); mo2=du.getUTCMonth()+1; d2=du.getUTCDate();
        hourUTC=du.getUTCHours()+du.getUTCMinutes()/60+du.getUTCSeconds()/3600;
        tzOffH=r.offsetMin/60;
        jd=Astro.julianDay(y2,mo2,d2,hourUTC);
      }
    }
    if(jd===undefined){                              // ручной выбор или нет зоны
      tzOffH=(tzSel==='auto')?estimateTZ(state.place.lon):parseFloat(tzSel);
      hourUTC=hourLocal-tzOffH;
      jd=Astro.julianDay(y,mo,d,hourUTC);
    }

    $('map-section').style.display='block';   // покажем секцию карты, чтобы был виден лоадер
    $('loader').classList.add('on');

    fetchChart(y2,mo2,d2,hourUTC,outer).then(function(res){
      var bodies, engine;
      if(res){ bodies=apiToBodies(res); engine=res.engine; }
      else { bodies=Astro.computeBodies(jd,outer); engine='Встроенный движок (приближённый)'; }
      var order=Astro.PLANET_ORDER.filter(function(p){
        return outer || ['Uranus','Neptune','Pluto'].indexOf(p)<0;
      });
      if(PREVIEW) order=order.filter(function(p){return PREVIEW_PLANETS.indexOf(p)>=0;}); // превью: только Солнце+Луна
      var lines=ACG.buildLines(bodies,order);
      state.bodies=bodies; state.lines=lines; state.order=order; state.engine=engine;
      state.chart={jd:jd,date:date,time:time,name:name,tz:tzOffH,tzLabel:fmtOffset(Math.round(tzOffH*60)),tzid:state.tzid,outer:outer};

      if(PREVIEW){
        state.heat=null;
        initMap();
        buildLegend();
        renderSubject();
        renderPreview();
        $('result-top').style.display='block';
        $('map-section').style.display='block';
        $('legend').style.display='block';
        $('results').style.display='block';
        $('loader').classList.remove('on');
        return;
      }

      buildHeat();
      initMap();
      renderNatal();
      buildLegend();
      renderResults();

      renderSubject();
      $('result-top').style.display='block';
      $('map-tools').style.display='flex';
      $('legend').style.display='block';
      $('result-actions').style.display='block';
      $('results').style.display='block';
      $('natal-section').style.display='block';
      // Если выбраны конкретные города — показываем сразу их анализ, а не общую картину мира.
      if(state.analysisCities.length) activateTab('cities');
      $('loader').classList.remove('on');
      if(state.fromShare){ state.fromShare=false; setTimeout(function(){ $('result-top').scrollIntoView({behavior:'smooth'}); }, 150); }
    });
  }

  // Запрос точных позиций у бэкенда (Swiss Ephemeris); null -> резервный JS-движок
  function fetchChart(y,mo,d,ut,outer){
    return fetch('/api/chart?y='+y+'&m='+mo+'&d='+d+'&ut='+ut+'&outer='+(outer?1:0))
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(j){ return (j && j.bodies) ? j : null; })
      .catch(function(){ return null; });
  }
  function apiToBodies(res){
    var b = res.bodies; b._meta = res.meta; return b;
  }

  /* ---------- Тепловая карта (относительная: по разбросу баллов) ---------- */
  function pctRange(vals){
    var s=vals.slice().sort(function(a,b){return a-b;});
    var lo=s[Math.floor(0.05*(s.length-1))], hi=s[Math.floor(0.95*(s.length-1))];
    if(hi-lo<6){ var m=(hi+lo)/2; lo=m-4; hi=m+4; }   // защита от слишком узкого диапазона
    return {lo:lo,hi:hi};
  }
  function buildHeat(){
    var step=3, grid=[], vals=[];
    for(var lat=84;lat>=-84;lat-=step){
      for(var lon=-180;lon<180;lon+=step){
        var v=Interp.scoreLocation(state.bodies,state.lines,lat,lon,ORB).overall;
        grid.push({lat:lat,lon:lon,v:v}); vals.push(v);
      }
    }
    var r=pctRange(vals);
    state.heat={step:step,grid:grid,lo:r.lo,hi:r.hi};
  }

  /* ---------- Карта ---------- */
  function initMap(){
    if(!state.map){
      state.map=new MapView($('map-canvas'),{
        onClickPoint:onClickPoint, onClickLine:onClickLine, onHoverLine:onHoverLine
      });
      state.order && state.order.forEach(function(p){state.map.visPlanet[p]=true;});
      bindMapButtons();
    }
    state.order.forEach(function(p){ if(state.map.visPlanet[p]===undefined)state.map.visPlanet[p]=true; });
    state.map.world=state.world;
    state.map.lines=state.lines;
    state.map.heat=state.heat;
    state.map.birth={lat:state.place.lat,lon:state.place.lon,label:state.place.label};
    state.map.cities=state.analysisCities.slice();
    state.map.resize();
    // центрировать на месте рождения
    state.map.z=2; var s=state.map.baseScale*state.map.z;
    state.map.panX=state.map.W/2-(state.place.lon+180)*s;
    state.map.panY=state.map.H/2-(90-state.place.lat)*s;
    state.map.wrapPanX(); state.map.clampPan();
    if(!PREVIEW){
      // города на карте по умолчанию (справочник подгружается лениво один раз)
      state.map.showCities=true;
      var _bc=$('btn-cities'); if(_bc){ _bc.classList.add('btn-primary'); _bc.classList.remove('btn-ghost'); }
      ensureRefCities(function(){ state.map.refCities=window.ACG_CITIES_REF||[]; state.map.draw(); });
    }
    // детальная география (реки/озёра/моря + чёткие берега) — грузится лениво один раз, для всех режимов
    ensureGeo(function(){ state.map.setGeo(window.ACG_GEO); state.map.draw(); });
    state.map.draw();
  }

  function bindMapButtons(){
    $('zin').onclick=function(){state.map.zoomAt(state.map.W/2,state.map.H/2,1.4);};
    $('zout').onclick=function(){state.map.zoomAt(state.map.W/2,state.map.H/2,1/1.4);};
    $('zreset').onclick=function(){state.map.z=1;state.map.panX=0;state.map.clampPan();state.map.draw();};
    $('btn-heat').onclick=function(){
      state.map.showHeat=!state.map.showHeat;
      this.classList.toggle('btn-primary',state.map.showHeat);
      this.classList.toggle('btn-ghost',!state.map.showHeat);
      $('heat-legend').style.display=state.map.showHeat?'block':'none';
      state.map.draw();
    };
    $('btn-cities').onclick=function(){
      state.map.showCities=!state.map.showCities;
      this.classList.toggle('btn-primary',state.map.showCities);
      this.classList.toggle('btn-ghost',!state.map.showCities);
      if(state.map.showCities){
        ensureRefCities(function(){ state.map.refCities=window.ACG_CITIES_REF||[]; state.map.draw(); });
      }
      state.map.draw();
    };

    // Полный экран. Пытаемся нативный Fullscreen API (нужен allowfullscreen у iframe в Tilda);
    // если недоступен (напр. iframe без разрешения) — запасной режим: карта на весь блок страницы.
    var fsBtn=$('btn-fs'), wrap=document.querySelector('.map-wrap');
    if(fsBtn && wrap){
      function syncFs(){
        var on = (document.fullscreenElement===wrap) || wrap.classList.contains('fs-fallback');
        fsBtn.classList.toggle('btn-primary',on);
        fsBtn.textContent = on ? '✕ Свернуть карту' : '⛶ Во весь экран';
        state.map.resize(); state.map.clampPan(); state.map.draw();
      }
      fsBtn.onclick=function(){
        if(document.fullscreenElement===wrap){ document.exitFullscreen(); return; }
        if(wrap.classList.contains('fs-fallback')){ wrap.classList.remove('fs-fallback'); setTimeout(syncFs,60); return; }
        var req=wrap.requestFullscreen||wrap.webkitRequestFullscreen;
        if(req){
          var pr=req.call(wrap);
          if(pr&&pr.catch) pr.catch(function(){ wrap.classList.add('fs-fallback'); setTimeout(syncFs,60); });
        } else { wrap.classList.add('fs-fallback'); setTimeout(syncFs,60); }
      };
      document.addEventListener('fullscreenchange', function(){ setTimeout(syncFs,70); });
      document.addEventListener('webkitfullscreenchange', function(){ setTimeout(syncFs,70); });
      // Esc в запасном режиме (нативный Fullscreen Esc обрабатывает сам)
      document.addEventListener('keydown', function(e){
        if(e.key==='Escape' && wrap.classList.contains('fs-fallback')){ wrap.classList.remove('fs-fallback'); setTimeout(syncFs,60); }
      });
    }
  }

  // Ленивая загрузка плотного справочника городов (~1 МБ) — только при первом включении слоя.
  var _refLoading=false;
  function ensureRefCities(cb){
    if(window.ACG_CITIES_REF){ cb&&cb(); return; }
    if(_refLoading) return;
    _refLoading=true;
    var s=document.createElement('script');
    s.src='data/cities-ref.js?v=39';
    s.onload=function(){ _refLoading=false; cb&&cb(); };
    s.onerror=function(){ _refLoading=false; };
    document.head.appendChild(s);
  }

  // Ленивая загрузка детальной географии (~0.6 МБ в gzip) — один раз при первом показе карты.
  var _geoLoading=false;
  function ensureGeo(cb){
    if(window.ACG_GEO){ cb&&cb(); return; }
    if(_geoLoading) return;
    _geoLoading=true;
    var s=document.createElement('script');
    s.src='data/geo-detail.js?v=47';
    s.onload=function(){ _geoLoading=false; cb&&cb(); };
    s.onerror=function(){ _geoLoading=false; };
    document.head.appendChild(s);
  }

  function refreshAfterCities(){
    state.map.cities=state.analysisCities.slice();
    state.map.draw();
    renderResults();
  }

  /* ---------- Легенда ---------- */
  function buildLegend(){
    var types=$('lg-types'); types.innerHTML='';
    [['MC','MC'],['IC','IC'],['ASC','ASC'],['DSC','DSC']].forEach(function(t){
      var b=document.createElement('div'); b.className='tg on'; b.textContent=t[1];
      b.onclick=function(){
        state.map.visType[t[0]]=!state.map.visType[t[0]];
        b.classList.toggle('on',state.map.visType[t[0]]); state.map.draw();
      };
      types.appendChild(b);
    });
    var rows=$('lg-rows'); rows.innerHTML='';
    state.order.forEach(function(p){
      var b=state.bodies[p];
      var row=document.createElement('div'); row.className='lg-row';
      row.innerHTML='<span class="sw" style="background:'+ACG.COLORS[p]+'"></span>'+
        '<span class="gl" style="color:'+ACG.COLORS[p]+'">'+ACG.GLYPH[p]+'</span>'+
        '<span class="nm">'+ACG.NAME_RU[p]+'<div class="sg">'+Astro.signOf(b.sidLon)+'</div></span>';
      row.onclick=function(){
        state.map.visPlanet[p]=!state.map.visPlanet[p];
        row.classList.toggle('off',!state.map.visPlanet[p]); state.map.draw();
      };
      rows.appendChild(row);
    });
    // Сворачивание легенды (на мобильном по умолчанию — чтобы не перекрывала карту).
    var lg=$('legend'), h=lg&&lg.querySelector('h4');
    if(h && !h._wired){
      h._wired=true;
      h.onclick=function(){ lg.classList.toggle('collapsed'); };
      if(window.innerWidth<=600) lg.classList.add('collapsed');
    }
  }

  /* ---------- Шапка результата: имя и данные человека ---------- */
  function renderSubject(){
    var ch=state.chart, el=$('subject-info'); if(!el) return;
    var data=ch.date+' '+ch.time+(ch.tzLabel?' ('+ch.tzLabel+')':'')+' · '+state.place.label;
    el.innerHTML=(ch.name?'<div class="subj-name">'+ch.name+'</div>':'')+
      '<div class="subj-label">Персональная карта астрокартографии</div>'+
      '<div class="subj-data">'+data+'</div>';
  }

  /* ---------- Натальная сводка ---------- */
  function renderNatal(){
    var b=state.bodies, m=b._meta;
    var html='<table class="rep"><tr><th>Планета</th><th>Знак</th><th>Градус</th><th>Накшатра</th></tr>';
    state.order.forEach(function(p){
      var x=b[p], nk=Astro.nakshatraOf(x.sidLon);
      html+='<tr><td><span style="color:'+ACG.COLORS[p]+'">'+ACG.GLYPH[p]+'</span> '+ACG.NAME_RU[p]+'</td>'+
        '<td>'+Astro.signOf(x.sidLon)+'</td><td>'+Astro.degInSign(x.sidLon).toFixed(1)+'°</td>'+
        '<td>'+nk.name+' ('+nk.pada+')</td></tr>';
    });
    html+='</table><div class="hint" style="margin-top:8px;">Аянамша Лахири: '+m.ayanamsha.toFixed(3)+'° · сидерический зодиак<br>Движок: '+(state.engine||'—')+'</div>';
    $('natal-body').innerHTML=html;
  }

  /* ---------- Взаимодействие с картой ---------- */
  var hoverRAF;
  function onHoverLine(line,e,geo){
    var tip=$('cursor-tip');
    if(!line){tip.style.display='none';return;}
    var r=state.map.cv.getBoundingClientRect();
    var px=e.clientX-r.left, py=e.clientY-r.top;
    var dist=ACG.distToLine(geo.lat,geo.lon,line);
    tip.innerHTML='<span class="g" style="color:'+line.color+'">'+ACG.GLYPH[line.planet]+'</span> <b>'+
      ACG.NAME_RU[line.planet]+' '+line.type+'</b><br><span style="color:#6b6166">~'+Math.round(dist)+' км · нажмите для подробностей</span>';
    tip.style.left=(px+14)+'px'; tip.style.top=(py+14)+'px'; tip.style.display='block';
  }

  function onClickLine(line,geo){
    var info=Interp.lineInterpretation(line,state.bodies);
    var dist=ACG.distToLine(geo.lat,geo.lon,line);
    showLinePanel(info,dist);
    state.map.selected=geo; state.map.draw();
  }

  function onClickPoint(geo){
    state.map.selected=geo; state.map.draw();
    var sc=Interp.scoreLocation(state.bodies,state.lines,geo.lat,geo.lon,ORB);
    showPointPanel(geo,sc);
  }

  /* ---------- Инфопанели ---------- */
  function ringSVG(score){
    var c=2*Math.PI*26, off=c*(1-score/100);
    var col=score>=66?'#1FA84F':score>=45?'#E5A300':'#df2227';
    return '<svg class="score-ring" viewBox="0 0 62 62"><circle cx="31" cy="31" r="26" fill="none" stroke="#f0e6e4" stroke-width="7"/>'+
      '<circle cx="31" cy="31" r="26" fill="none" stroke="'+col+'" stroke-width="7" stroke-linecap="round" stroke-dasharray="'+c+'" stroke-dashoffset="'+off+'" transform="rotate(-90 31 31)"/>'+
      '<text x="31" y="36" text-anchor="middle" font-family="Arial" font-size="17" font-weight="bold" fill="'+col+'">'+score+'</text></svg>';
  }
  function barsHTML(scores){
    var keys=['career','finance','love','marriage','family','health','spirituality','creativity'];
    var h='<div class="bars">';
    keys.forEach(function(k){
      var v=scores[k];
      h+='<div class="bar"><span class="nm">'+Interp.AREA_RU[k]+'</span><div class="track"><div class="fill" style="width:'+v+'%"></div></div><span class="vv">'+v+'</span></div>';
    });
    return h+'</div>';
  }

  function showLinePanel(info,dist){
    var head=$('ip-head'); head.style.background='linear-gradient(135deg,'+info.color+','+shade(info.color)+')';
    head.innerHTML='<span class="g">'+info.glyph+'</span><div class="t"><div class="p">'+info.planetRu+'</div><div class="l">'+info.typeRu+'</div></div><div class="ip-ctrls"><button class="ip-btn" id="ip-min" type="button" title="Свернуть" aria-label="Свернуть">–</button><button class="ip-btn" id="ip-close" type="button" title="Закрыть" aria-label="Закрыть">✕</button></div>';
    var b=$('ip-body');
    b.innerHTML=
      '<div class="ip-score">'+ringSVG(info.overall)+
        '<div class="meta"><b>Общая благоприятность</b><br>Знак: '+info.sign+'<br>Накшатра: '+info.nakshatra.name+' (пада '+info.nakshatra.pada+')'+
        (dist!=null?'<br>Расстояние от точки: ~'+Math.round(dist)+' км':'')+'</div></div>'+
      '<div class="pillrow"><span class="pill">ПМЖ: <b>'+info.relocation+'</b></span><span class="pill">Поездки: <b>'+info.travel+'</b></span><span class="pill">Отдых: <b>'+info.retirement+'</b></span></div>'+
      barsHTML(info.scores)+
      '<div style="font-size:12.5px;margin:6px 0;"><span class="ip-text" style="display:block"><span class="lbl">Основные темы:</span> '+info.themes+'</span></div>'+
      '<div class="ip-text"><span class="lbl">Преимущества:</span> '+info.advantages+'.<br><span class="lbl">Риски:</span> '+info.risks+'.</div>'+
      '<div class="ip-text" style="margin-top:8px;"><span class="lbl">Джйотиш-трактовка:</span> '+info.jyotish+'</div>';
    openPanel();
  }

  function showPointPanel(geo,sc){
    var head=$('ip-head'); head.style.background='linear-gradient(135deg,var(--c-red),var(--c-orange))';
    var place='Точка '+geo.lat.toFixed(1)+'°, '+geo.lon.toFixed(1)+'°';
    head.innerHTML='<span class="g">⌖</span><div class="t"><div class="p">'+place+'</div><div class="l">Анализ локации</div></div><div class="ip-ctrls"><button class="ip-btn" id="ip-min" type="button" title="Свернуть" aria-label="Свернуть">–</button><button class="ip-btn" id="ip-close" type="button" title="Закрыть" aria-label="Закрыть">✕</button></div>';
    var doms=sc.dominant.map(function(d){return '<span class="pill"><span style="color:'+ACG.COLORS[d.planet]+'">'+ACG.GLYPH[d.planet]+'</span> '+ACG.NAME_RU[d.planet]+' '+d.type+'</span>';}).join('');
    $('ip-body').innerHTML=
      '<div class="ip-score">'+ringSVG(sc.overall)+'<div class="meta"><b>Общая благоприятность места</b><br>Доминирующие влияния:</div></div>'+
      '<div class="pillrow" style="flex-wrap:wrap">'+(doms||'<span class="pill">Нет сильных линий поблизости</span>')+'</div>'+
      barsHTMLfull(sc.areas)+
      '<div class="ip-text" style="margin-top:8px;">'+pointNarrative(sc)+'</div>';
    openPanel();
  }
  function barsHTMLfull(scores){
    var h='<div class="bars">';
    Interp.AREA_KEYS.forEach(function(k){
      var v=scores[k];
      h+='<div class="bar"><span class="nm">'+Interp.AREA_RU[k]+'</span><div class="track"><div class="fill" style="width:'+v+'%"></div></div><span class="vv">'+v+'</span></div>';
    });
    return h+'</div>';
  }
  function pointNarrative(sc){
    if(!sc.dominant.length) return 'Вдали от основных планетных линий — место с нейтральным, спокойным фоном без выраженных акцентов.';
    var d=sc.dominant[0];
    var aff=Interp.AFF[d.planet];
    var strong=[],weak=[];
    Interp.AREA_KEYS.forEach(function(k){ if(sc.areas[k]>=66)strong.push(Interp.AREA_RU[k].toLowerCase()); if(sc.areas[k]<=38)weak.push(Interp.AREA_RU[k].toLowerCase()); });
    var txt='Ближайшее сильное влияние — линия '+ACG.NAME_RU[d.planet]+' '+d.type+' (как '+Interp.NATURE[d.planet]+'). ';
    if(strong.length) txt+='Место особенно поддерживает: '+strong.slice(0,4).join(', ')+'. ';
    if(weak.length) txt+='Осторожнее со сферами: '+weak.slice(0,3).join(', ')+'. ';
    txt+='Общий энергетический профиль оценивается в '+sc.overall+' из 100.';
    return txt;
  }

  function closePanel(){ $('infopanel').classList.remove('open','min'); }
  function openPanel(){
    var ip=$('infopanel');
    ip.classList.add('open'); ip.classList.remove('min');
    $('ip-close').onclick=closePanel;
    $('ip-min').onclick=function(){ ip.classList.toggle('min'); };
    // свернуть/развернуть кликом по шапке (кроме кнопок)
    $('ip-head').onclick=function(e){ if(e.target.closest('.ip-btn'))return; ip.classList.toggle('min'); };
  }
  document.addEventListener('keydown', function(e){
    if(e.key==='Escape'){ var ip=$('infopanel'); if(ip&&ip.classList.contains('open')) closePanel(); }
  });
  function shade(hex){ // затемнить цвет для градиента
    var n=parseInt(hex.slice(1),16);
    var r=Math.max(0,(n>>16)-30),g=Math.max(0,((n>>8)&255)-30),b=Math.max(0,(n&255)-30);
    return 'rgb('+r+','+g+','+b+')';
  }

  /* ============================================================
     РЕЗУЛЬТАТЫ: рекомендации, города, сравнение, отчёт
     ============================================================ */
  function scoreCity(c){
    var sc=Interp.scoreLocation(state.bodies,state.lines,c.lat,c.lon,ORB);
    return Object.assign({},c,{score:sc.overall,areas:sc.areas,dominant:sc.dominant});
  }

  function allScored(){
    var pool=window.CITIES.slice();
    // добавить пользовательские, если их нет в базе
    state.analysisCities.forEach(function(c){
      if(!pool.some(function(p){return p.name===c.name;})) pool.push(c);
    });
    // фильтры
    var clim=$('in-climate').value, cont=$('in-continent').value;
    if(clim) pool=pool.filter(function(c){return c.climate===clim;});
    if(cont==='__ru__') pool=pool.filter(function(c){return c.country==='Россия';});
    else if(cont) pool=pool.filter(function(c){return c.continent===cont;});
    return pool.map(scoreCity);
  }

  var REC_CATS=[
    {key:'overall',title:'Лучшие места для ПМЖ',sub:'Гармоничный общий фон для постоянного проживания',areas:['residence','health','family','finance']},
    {key:'career',title:'Лучшие места для карьеры',sub:'Рост статуса, признание, профессиональный успех',areas:['career']},
    {key:'business',title:'Лучшие места для бизнеса',sub:'Предпринимательство, сделки, партнёрства',areas:['business','finance']},
    {key:'love',title:'Лучшие места для отношений',sub:'Любовь, брак, гармония в паре',areas:['love','marriage']},
    {key:'spirituality',title:'Лучшие места для духовной практики',sub:'Медитация, паломничество, внутренний рост',areas:['spirituality']},
    {key:'retirement',title:'Лучшие места для отдыха и пенсии',sub:'Покой, комфорт, восстановление',areas:['retirement','health']},
    {key:'travel',title:'Лучшие места для путешествий',sub:'Яркие впечатления и лёгкость поездок',areas:['travel','creativity']},
    {key:'remote',title:'Лучшие места для цифровых кочевников',sub:'Удалённая работа и продуктивность',areas:['remote','business']}
  ];
  var AVOID_CATS=[
    {key:'residence',title:'Избегать для ПМЖ',areas:['residence','health','family']},
    {key:'business',title:'Избегать для бизнеса',areas:['business','finance']},
    {key:'travel',title:'Осторожно в поездках',areas:['travel','health']},
    {key:'conflict',title:'Зоны напряжения и конфликтов',areas:['health','marriage','family'],conflict:true}
  ];

  function catScore(city,areas){
    var s=0; areas.forEach(function(a){s+=city.areas[a];}); return Math.round(s/areas.length);
  }

  function domGlyphs(city){
    return city.dominant.slice(0,3).map(function(d){return '<span style="color:'+ACG.COLORS[d.planet]+'" title="'+ACG.NAME_RU[d.planet]+' '+d.type+'">'+ACG.GLYPH[d.planet]+'</span>';}).join(' ');
  }
  function explainCity(city,areas,bad){
    var d=city.dominant[0];
    if(!d) return 'Спокойный нейтральный фон без сильных планетных акцентов — ровное, ненавязчивое влияние.';
    var genit=ACG.NAME_GEN[d.planet];
    var sign=Astro.signOf(state.bodies[d.planet].sidLon);
    var typeRu={MC:'у зенита (MC)',IC:'у основания (IC)',ASC:'на восходе (ASC)',DSC:'на закате (DSC)'}[d.type];
    var info=Interp.lineInterpretation({planet:d.planet,type:d.type},state.bodies);
    // конкретная сфера: самая выраженная среди категории для этого города
    var area=areas[0], extreme=areas[0];
    areas.forEach(function(a){ if(bad){ if(city.areas[a]<city.areas[extreme])extreme=a; } else { if(city.areas[a]>city.areas[extreme])extreme=a; } });
    var areaTxt=Interp.AREA_RU[extreme].toLowerCase();
    var second=city.dominant[1];
    var secTxt=second?(' Дополнительно ощущается влияние '+ACG.NAME_GEN[second.planet]+' ('+second.type+').'):'';
    if(bad){
      return 'Линия '+genit+' ('+sign+') '+typeRu+' создаёт напряжение в сфере «'+areaTxt+'»: '+lower(info.risks)+'.'+secTxt;
    }
    return 'Линия '+genit+' ('+sign+') '+typeRu+' поддерживает сферу «'+areaTxt+'»: '+lower(info.advantages)+'.'+secTxt;
  }
  function lower(s){return s.charAt(0).toLowerCase()+s.slice(1);}

  function renderResults(){
    var scored=allScored();
    // точки городов на карте (относительно вашего разброса: зелёный лучше, красный хуже)
    if(state.map){
      state.map.cityScores=scored.map(function(c){return {name:c.name,lat:c.lat,lon:c.lon,score:c.score};});
      var r=pctRange(scored.map(function(c){return c.score;}));
      state.map.cityLo=r.lo; state.map.cityHi=r.hi;
      state.map.draw();
    }
    renderRecs(scored);
    renderCities(scored);
    renderCompare(scored);
    renderReport(scored);
  }

  /* ---------- Бесплатное превью (только Солнце+Луна, 3+3 города, CTA) ---------- */
  function buildPayload(){
    var p={d:$('in-date').value,t:$('in-time').value,tz:$('in-tz').value,o:$('in-outer').value,
      nm:($('in-name').value||''),cl:$('in-climate').value,co:$('in-continent').value};
    if(state.place) p.pl=state.place.label+'|'+state.place.lat+'|'+state.place.lon;
    return p;
  }
  function previewNatalHTML(){
    function row(p){
      var b=state.bodies[p]; if(!b) return '';
      var sign=Astro.signOf(b.sidLon), nak=Astro.nakshatraOf(b.sidLon);
      return '<div class="pv-lum"><span class="pv-gl" style="color:'+ACG.COLORS[p]+'">'+ACG.GLYPH[p]+'</span> <b>'+
        ACG.NAME_RU[p]+'</b> — '+sign+', накшатра '+nak.name+'</div>';
    }
    return '<div class="preview-natal"><h2 class="section-title">Ваши светила</h2>'+row('Sun')+row('Moon')+
      '<p class="section-sub">В полном отчёте — все 9 планет и их линии.</p></div>';
  }
  function previewCTAHTML(){
    return '<div class="preview-cta">'+
      '<h2 class="section-title" style="margin-top:0;">Это сокращённое превью</h2>'+
      '<p>Показаны только линии Солнца и Луны и по три города. В полном отчёте:</p>'+
      '<ul class="pv-list">'+
        '<li>все 9 планет (Солнце, Луна, Марс, Меркурий, Юпитер, Венера, Сатурн, Раху, Кету);</li>'+
        '<li>тепловая карта благоприятности и плотные города при зуме;</li>'+
        '<li>рекомендации по всем сферам: ПМЖ, карьера, финансы, бизнес, любовь, духовность, путешествия;</li>'+
        '<li>полный анализ городов, фильтр «только Россия» и свои города;</li>'+
        '<li>натальная карта целиком и скачивание PDF.</li>'+
      '</ul>'+
      '<button class="btn btn-primary" id="btn-getfull" style="width:100%;min-height:54px;font-size:var(--fs-body);">Получить полный отчёт</button>'+
      '</div>';
  }
  // Кнопка ведёт на товар в общей корзине (оплата полного расчёта). Данные рождения
  // человек укажет в комментарии к заказу — портал разберёт их после оплаты.
  var FULL_URL = 'https://goroskop1008.ru/uslugi/#goroskop#!/tproduct/769363362-1781659868190';
  function bindPreviewCTA(){
    var b=$('btn-getfull'); if(!b) return;
    var url = window.ACG_LANDING_URL || FULL_URL;
    b.onclick=function(){
      try{ window.top.location.href = url; }      // если в iframe Tilda — уводим всю страницу
      catch(e){ window.open(url, '_blank'); }       // если запрещено — открываем в новой вкладке
    };
  }
  function renderPreview(){
    var scored=allScored();
    var resAreas=['residence','health','family','finance'];
    var ranked=scored.map(function(c){return {c:c,s:catScore(c,resAreas)};}).sort(function(a,b){return b.s-a.s;});
    var best=ranked.slice(0,3);
    var worst=ranked.slice(-3).reverse();
    if(state.map){
      var pins=best.concat(worst).map(function(x){return {name:x.c.name,lat:x.c.lat,lon:x.c.lon,score:x.s};});
      state.map.showCities=true; state.map.refCities=[];
      state.map.cityScores=pins;
      var rr=pctRange(pins.map(function(p){return p.score;}));
      state.map.cityLo=rr.lo; state.map.cityHi=rr.hi;
      state.map.draw();
    }
    var html=previewNatalHTML();
    html+='<h2 class="section-title">3 лучших города для жизни</h2><div class="grid-cards">';
    best.forEach(function(x,i){ html+=recCardHTML(i+1,x.c,x.s,resAreas); });
    html+='</div>';
    html+='<h2 class="section-title" style="color:var(--brand-1);">3 наименее благоприятных города</h2>'+
      '<p class="section-sub">По двум светилам. Зоны повышенного напряжения (линии Марса, Сатурна, Раху/Кету) — в полном отчёте.</p><div class="grid-cards">';
    worst.forEach(function(x,i){ html+=recCardHTML(i+1,x.c,x.s,['residence','health','family'],true); });
    html+='</div>';
    html+=previewCTAHTML();
    $('pane-recs').innerHTML=html;
    bindRecCards($('pane-recs'));
    bindPreviewCTA();
  }

  function recCardHTML(rank,city,score,areas,bad){
    return '<div class="rec-card" data-lat="'+city.lat+'" data-lon="'+city.lon+'">'+
      '<span class="sc" style="color:'+(score>=66?'#1FA84F':score>=45?'#E5A300':'#df2227')+'">'+score+'</span>'+
      '<div class="rk">#'+rank+'</div><div class="ct">'+city.name+'</div><div class="co">'+city.country+' · '+city.continent+'</div>'+
      '<div class="doms">'+domGlyphs(city)+'</div>'+
      '<div class="ex">'+explainCity(city,areas,bad)+'</div></div>';
  }

  function renderRecs(scored){
    var html='<h2 class="section-title">Рекомендации по миру</h2><p class="section-sub">Рассчитано по '+scored.length+' городам на основе вашей сидерической карты. Нажмите на карточку, чтобы найти город на карте.</p>';
    REC_CATS.forEach(function(cat){
      var ranked=scored.map(function(c){return {c:c,s:catScore(c,cat.areas)};}).sort(function(a,b){return b.s-a.s;}).slice(0,6);
      html+='<div class="rec-cat"><h3 style="margin:22px 0 4px;">'+cat.title+'</h3><p class="section-sub">'+cat.sub+'</p><div class="grid-cards">';
      ranked.forEach(function(r,i){ html+=recCardHTML(i+1,r.c,r.s,cat.areas); });
      html+='</div></div>';
    });
    // избегать
    html+='<h2 class="section-title pdf-newpage" style="margin-top:34px;color:var(--brand-1);">Места, требующие осторожности</h2><p class="section-sub">Здесь карта указывает на повышенное напряжение в соответствующих сферах.</p>';
    AVOID_CATS.forEach(function(cat){
      var ranked=scored.map(function(c){return {c:c,s:catScore(c,cat.areas)};}).sort(function(a,b){return a.s-b.s;}).slice(0,4);
      html+='<div class="rec-cat"><h3 style="margin:22px 0 4px;">'+cat.title+'</h3><div class="grid-cards">';
      ranked.forEach(function(r,i){ html+=recCardHTML(i+1,r.c,r.s,cat.areas,true); });
      html+='</div></div>';
    });
    $('pane-recs').innerHTML=html;
    bindRecCards($('pane-recs'));
  }

  function bindRecCards(root){
    root.querySelectorAll('.rec-card').forEach(function(el){
      el.onclick=function(){
        var lat=+el.dataset.lat, lon=+el.dataset.lon;
        var s=state.map.baseScale*(state.map.z=3);
        state.map.panX=state.map.W/2-(lon+180)*s; state.map.panY=state.map.H/2-(90-lat)*s;
        state.map.wrapPanX();state.map.clampPan();state.map.selected={lat:lat,lon:lon};state.map.draw();
        onClickPoint({lat:lat,lon:lon});
        $('map-section').scrollIntoView({behavior:'smooth'});
      };
    });
  }

  function renderCities(scored){
    var chosen=state.analysisCities.length
      ? scored.filter(function(c){return state.analysisCities.some(function(a){return a.name===c.name;});})
      : scored.slice().sort(function(a,b){return b.score-a.score;}).slice(0,12);
    var html='<h2 class="section-title">Анализ городов</h2><p class="section-sub">'+
      (state.analysisCities.length?'Выбранные вами города.':'Города не заданы — показаны 12 наиболее благоприятных для вас.')+'</p>';
    html+='<table class="rep"><tr><th>Город</th><th>Страна</th><th>Общий</th><th>Карьера</th><th>Финансы</th><th>Любовь</th><th>Здоровье</th><th>Духовность</th><th>Доминанты</th></tr>';
    chosen.sort(function(a,b){return b.score-a.score;}).forEach(function(c){
      html+='<tr><td><b>'+c.name+'</b></td><td>'+c.country+'</td>'+
        td(c.score)+td(c.areas.career)+td(c.areas.finance)+td(c.areas.love)+td(c.areas.health)+td(c.areas.spirituality)+
        '<td>'+domGlyphs(c)+'</td></tr>';
    });
    html+='</table>';
    $('pane-cities').innerHTML=html;
  }
  function td(v){var cl=v>=66?'good':v>=45?'mid':'bad';return '<td><span class="badge '+cl+'">'+v+'</span></td>';}

  function renderCompare(scored){
    var chosen=state.analysisCities.length
      ? scored.filter(function(c){return state.analysisCities.some(function(a){return a.name===c.name;});})
      : scored.slice().sort(function(a,b){return b.score-a.score;}).slice(0,3);
    if(chosen.length<1){$('pane-compare').innerHTML='<p class="section-sub">Добавьте города слева для сравнения.</p>';return;}
    var html='<h2 class="section-title">Сравнение городов</h2><p class="section-sub">Сравнение по всем сферам жизни.</p><table class="rep"><tr><th>Сфера</th>';
    chosen.forEach(function(c){html+='<th>'+c.name+'</th>';});
    html+='</tr>';
    [['overall','Общий балл']].concat(Interp.AREAS).forEach(function(a){
      var key=a[0]==='overall'?'overall':a[0];
      html+='<tr><td>'+a[1]+'</td>';
      chosen.forEach(function(c){ var v=key==='overall'?c.score:c.areas[key]; html+=td(v);});
      html+='</tr>';
    });
    html+='</table>';
    $('pane-compare').innerHTML=html;
  }

  /* ---------- Отчёт ---------- */
  function renderReport(scored){
    var b=state.bodies, ch=state.chart;
    var best=scored.slice().sort(function(a,b){return b.score-a.score;});
    var top=best.slice(0,5), worst=best.slice(-3).reverse();
    var html='<h2 class="section-title">Персональный отчёт астрокартографии'+(ch.name?' — '+ch.name:'')+'</h2>';
    html+='<p class="section-sub">'+(ch.name?'Расчёт для: <b>'+ch.name+'</b> · ':'')+'Дата рождения: '+ch.date+' '+ch.time+' ('+(ch.tzLabel||'')+') · '+state.place.label+' · аянамша Лахири '+b._meta.ayanamsha.toFixed(2)+'°</p>';

    html+='<div class="card"><h3>Сводка натальной карты</h3><div class="ex" style="font-size:13.5px;color:var(--ink)">';
    html+='Ключевые планетные позиции в сидерическом зодиаке: ';
    html+=state.order.slice(0,7).map(function(p){return ACG.NAME_RU[p]+' — '+Astro.signOf(b[p].sidLon);}).join('; ')+'. ';
    html+='Эти положения определяют, как планетные линии будут окрашивать различные регионы Земли.</div></div>';

    html+='<div class="card"><h3>Лучшие регионы для жизни</h3><ol style="margin:0;padding-left:18px;">';
    top.forEach(function(c){
      html+='<li style="margin-bottom:8px;"><b>'+c.name+'</b> ('+c.country+') — '+c.score+'/100. '+explainCity(c,['residence','career'])+'</li>';
    });
    html+='</ol></div>';

    html+='<div class="card"><h3>Лучшие направления для поездок</h3><ol style="margin:0;padding-left:18px;">';
    scored.map(function(c){return {c:c,s:catScore(c,['travel','creativity','love'])};}).sort(function(a,b){return b.s-a.s;}).slice(0,4).forEach(function(r){
      html+='<li style="margin-bottom:6px;"><b>'+r.c.name+'</b> — '+r.s+'/100. '+explainCity(r.c,['travel'])+'</li>';
    });
    html+='</ol></div>';

    html+='<div class="card"><h3>Места, которых стоит избегать для ПМЖ</h3><ol style="margin:0;padding-left:18px;">';
    worst.forEach(function(c){ html+='<li style="margin-bottom:8px;"><b>'+c.name+'</b> ('+c.country+') — '+c.score+'/100. '+explainCity(c,['residence','health'],true)+'</li>'; });
    html+='</ol></div>';

    html+='<div class="card"><h3>Планета за планетой</h3>';
    state.order.forEach(function(p){
      var info=Interp.lineInterpretation({planet:p,type:'MC'},b);
      html+='<p style="margin:6px 0;font-size:13px;"><b style="color:'+ACG.COLORS[p]+'">'+ACG.GLYPH[p]+' '+ACG.NAME_RU[p]+'</b> ('+Astro.signOf(b[p].sidLon)+'): '+info.themes+'. Преимущества линий: '+lower(info.advantages)+'; риски: '+lower(info.risks)+'.</p>';
    });
    html+='</div>';

    html+='<div class="card"><h3>Практические рекомендации</h3><ul style="font-size:13.5px;line-height:1.7;">'+
      '<li>Для долгосрочного переезда выбирайте города у линий Юпитера и Венеры (MC/IC) — они дают устойчивый рост и гармонию.</li>'+
      '<li>Линии Сатурна подходят для дисциплины, карьеры через труд и спокойной зрелости, но не для лёгкости и удовольствий.</li>'+
      '<li>Линии Марса и Раху хороши для коротких энергичных рывков (бизнес-поездки, старт проектов), но утомительны для ПМЖ.</li>'+
      '<li>Для духовной практики и ретритов ищите линии Кету, Юпитера и Луны.</li>'+
      '<li>Чем ближе вы к линии (в пределах ~'+Math.round(ORB/3)+'–'+ORB+' км), тем сильнее её влияние.</li></ul></div>';

    html+='<div class="disclaimer">Астрокартография (астрогеография) не является прямой рекомендацией к смене места жительства или поездке — это информационный астрологический расчёт на основе традиционной индийской астрологии (Джйотиш), носящий ознакомительный характер. Решения вы принимаете самостоятельно.<br><br>© 2026 Индийская астрология со Светланой Кройцер · goroskop1008.ru</div>';
    $('pane-report').innerHTML=html;
  }

  /* ---------- Вкладки ---------- */
  function activateTab(pane){
    document.querySelectorAll('.tab').forEach(function(x){x.classList.toggle('on', x.dataset.pane===pane);});
    document.querySelectorAll('.tabpane').forEach(function(x){x.classList.remove('on');});
    var p=$('pane-'+pane); if(p) p.classList.add('on');
  }
  function setupTabs(){
    $('tabs').addEventListener('click',function(e){
      var t=e.target.closest('.tab'); if(!t)return;
      activateTab(t.dataset.pane);
    });
  }

  /* ---------- Скачивание PDF-отчёта через печать (надёжно, без CDN) ----------
     Собираем чистый документ отчёта в скрытом iframe и вызываем печать —
     пользователь выбирает «Сохранить как PDF». Работает офлайн и в Tilda. */

  // снимок карты «весь мир», обрезанный по широте (без пустых полярных полей)
  function worldSnapshot(withHeat){
    var mv=state.map; if(!mv) return '';
    var save={z:mv.z,panX:mv.panX,panY:mv.panY,heat:mv.showHeat,cities:mv.showCities};
    mv.showHeat=!!withHeat; mv.showCities=!!mv.showCities && false; // на снимке без точек городов
    mv.z=1; mv.panX=0; mv.clampPan(); mv.draw();
    var url='';
    try{
      var dpr=window.devicePixelRatio||1;
      var yTop=Math.max(0, mv.toScreen(0,84).y);
      var yBot=Math.min(mv.H, mv.toScreen(0,-58).y);
      var sw=Math.round(mv.W*dpr), sh=Math.round((yBot-yTop)*dpr);
      var tmp=document.createElement('canvas'); tmp.width=sw; tmp.height=sh;
      tmp.getContext('2d').drawImage(mv.cv, 0, Math.round(yTop*dpr), sw, sh, 0, 0, sw, sh);
      url=tmp.toDataURL('image/jpeg',0.9);
    }catch(e){ try{ url=mv.cv.toDataURL('image/jpeg',0.9); }catch(e2){ url=''; } }
    mv.z=save.z; mv.panX=save.panX; mv.panY=save.panY; mv.showHeat=save.heat; mv.showCities=save.cities; mv.clampPan(); mv.draw();
    return url;
  }

  // цветная легенда планет с положениями в знаках
  function legendHTML(){
    var rows=state.order.map(function(p){
      var b=state.bodies[p];
      return '<div style="display:flex;align-items:center;gap:8px;padding:4px 0;break-inside:avoid;">'+
        '<span style="width:24px;height:5px;border-radius:3px;background:'+ACG.COLORS[p]+';display:inline-block;flex:0 0 auto;"></span>'+
        '<span style="color:'+ACG.COLORS[p]+';font-size:16px;width:18px;text-align:center;">'+ACG.GLYPH[p]+'</span>'+
        '<span style="font-size:13px;">'+ACG.NAME_RU[p]+' — '+Astro.signOf(b.sidLon)+
        ', '+Astro.nakshatraOf(b.sidLon).name+'</span></div>';
    }).join('');
    return '<div style="columns:2;column-gap:30px;">'+rows+'</div>';
  }

  function buildReportHTML(){
    var b=state.bodies, ch=state.chart;
    var base=location.href.replace(/[?#].*$/,'').replace(/[^/]*$/,''); // каталог приложения
    var lineMap=worldSnapshot(false);
    var heatMap=worldSnapshot(true);

    var head='<div class="rep-head"><div class="rep-title">Джйотиш Астрокартография</div>'+
      '<div class="rep-sub">Персональный отчёт · сидерический зодиак · аянамша Лахири '+b._meta.ayanamsha.toFixed(2)+'°</div>'+
      (ch.name?'<div class="rep-name">Расчёт для: <b>'+ch.name+'</b></div>':'')+
      '<div class="rep-birth"><b>'+state.place.label+'</b> · '+ch.date+' '+ch.time+' ('+(ch.tzLabel||'')+')</div></div>';

    // карта + легенда держим вместе на одной странице
    var s1='<div class="pdf-sec keep">'+
      '<h2 class="section-title">Карта астрокартографии</h2>'+
      '<p class="section-sub">Планетные линии MC / IC / ASC / DSC по всему миру.</p>'+
      (lineMap?'<img class="rep-map" src="'+lineMap+'">':'')+
      '<h3 style="margin:12px 0 6px;">Легенда планет</h3>'+legendHTML()+'</div>';

    var s2=heatMap?'<div class="pdf-sec pb keep">'+
      '<h2 class="section-title">Тепловая карта благоприятности</h2>'+
      '<p class="section-sub">Зелёные зоны — более благоприятные, красные — требующие осторожности.</p>'+
      '<img class="rep-map" src="'+heatMap+'"></div>':'';

    var s3='<div class="pdf-sec pb"><h2 class="section-title">Натальная карта</h2>'+$('natal-body').innerHTML+'</div>';
    var s4='<div class="pdf-sec pb">'+$('pane-recs').innerHTML+'</div>';
    var s5='<div class="pdf-sec pb">'+$('pane-cities').innerHTML+'</div>';
    var s6='<div class="pdf-sec pb">'+$('pane-compare').innerHTML+'</div>';
    // отчёт без дублирующего дисклеймера (он есть в подвале s8)
    var repTmp=document.createElement('div'); repTmp.innerHTML=$('pane-report').innerHTML;
    var dz=repTmp.querySelector('.disclaimer'); if(dz) dz.remove();
    var s7='<div class="pdf-sec pb">'+repTmp.innerHTML+'</div>';
    var s8='<div class="pdf-sec rep-foot">'+
      '<p class="foot-disc"><b>Дисклеймер.</b> Астрокартография (астрогеография) не является прямой рекомендацией '+
      'к смене места жительства, переезду или поездке. Это информационный астрологический расчёт на основе традиционной '+
      'индийской астрологии (Джйотиш) для образовательных и личных целей. Результаты носят ознакомительный характер, '+
      'не гарантируют наступления каких-либо событий и не заменяют юридических, финансовых, медицинских или иных '+
      'профессиональных консультаций. Все решения вы принимаете самостоятельно.</p>'+
      '<p class="foot-cta-pdf"><b>Нужен персональный разбор?</b> Запишитесь на полную консультацию '+
      'к астрологу Светлане Кройцер: goroskop1008.ru/uslugi</p>'+
      '<p class="foot-cr">© 2026 Индийская астрология со Светланой Кройцер · goroskop1008.ru</p></div>';

    var css=''+
      /* поля + нижний колонтитул и номера страниц (рендерит paged.js) */
      '@page{size:A4;margin:0;}'+   /* колонтитулы браузера выключены (нет github-URL) */
      '*{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}'+
      'html,body{margin:0;font-family:Arial,sans-serif;color:#2a2326;font-size:14.5px;}'+
      '.pdfwrap,.pdfwrap *{box-sizing:border-box;}'+
      /* поля + повторяющийся нижний колонтитул на каждой странице (thead/tfoot) */
      '.pageframe{width:100%;border-collapse:collapse;}'+
      'thead{display:table-header-group;} tfoot{display:table-footer-group;}'+
      '.pf-top{height:15mm;}'+
      '.pf-foot{height:16mm;padding:0 13mm;}'+
      '.pf-foot-inner{border-top:1px solid #e6dfd4;padding-top:5px;display:flex;justify-content:space-between;font-size:9px;color:#9a9094;}'+
      '.pdfwrap{max-width:790px;margin:0 auto;padding:0 13mm;}'+
      '.rep-head{border-bottom:3px solid #df2227;padding-bottom:12px;margin-bottom:16px;}'+
      '.rep-title{font-family:Jaipur,Georgia,serif;font-size:26px;color:#df2227;font-weight:bold;}'+
      '.rep-sub{font-size:12.5px;color:#6b6166;margin-top:2px;}'+
      '.rep-name{font-size:15px;margin-top:6px;color:#df2227;}'+
      '.rep-birth{font-size:13.5px;margin-top:4px;}'+
      '.rep-map{width:100%;max-height:120mm;object-fit:contain;border:1px solid #eee;border-radius:8px;display:block;}'+
      '.pdf-sec{margin-bottom:6px;}'+
      '.pdf-sec.pb{page-break-before:always;break-before:page;}'+
      '.pdf-sec.keep{break-inside:avoid;page-break-inside:avoid;}'+
      '.card{box-shadow:none!important;break-inside:avoid;page-break-inside:avoid;border:1px solid #eee;margin-bottom:10px;}'+
      /* карточки 2-в-ряд через inline-block — не разрываются между страницами (grid в печати рвёт) */
      '.grid-cards{display:block;font-size:0;}'+
      '.rec-card{display:inline-block;width:47.5%;margin:0 1% 12px;vertical-align:top;break-inside:avoid;page-break-inside:avoid;box-shadow:none!important;border:1px solid #eee;}'+
      'table.rep{break-inside:auto;} table.rep tr{break-inside:avoid;} table.rep th{break-inside:avoid;}'+
      'p,li,.bar,.suit,.pillrow{break-inside:avoid;page-break-inside:avoid;}'+
      'ol,ul{break-inside:auto;}'+
      'h2.section-title{break-after:avoid;page-break-after:avoid;font-size:20px;}'+
      'h3,h4{break-after:avoid;page-break-after:avoid;}'+
      'img{break-inside:avoid;}'+
      '.rep-foot{border-top:2px solid #df2227;margin-top:14px;padding-top:12px;}'+
      '.foot-disc{font-size:11px;color:#6b6166;line-height:1.55;margin:0 0 8px;}'+
      '.foot-disc b{color:#2a2326;}'+
      '.foot-cta-pdf{font-size:12.5px;color:#fff;background:linear-gradient(135deg,#df2227,#ef5024);padding:12px 16px;border-radius:10px;margin:0 0 10px;}'+
      '.foot-cta-pdf b{color:#fff;}'+
      '.foot-osm{font-size:11px;color:#9a9094;margin:0 0 8px;}'+
      '.foot-cr{font-size:13.5px;color:#df2227;font-weight:bold;margin:0;}'+
      /* --- крупнее для читаемости PDF --- */
      '.pdfwrap p,.pdfwrap li{font-size:14.5px!important;line-height:1.6!important;}'+
      '.pdfwrap li{margin-bottom:7px;}'+
      '.section-sub{font-size:13.5px!important;}'+
      '.pdf-newpage{break-before:page;page-break-before:always;}'+
      '.rec-cat{break-inside:avoid;page-break-inside:avoid;}'+
      '.rec-card .ct{font-size:18px!important;} .rec-card .ex{font-size:13.5px!important;line-height:1.55!important;} .rec-card .co{font-size:13px!important;}'+
      'table.rep{font-size:14px!important;} table.rep th{font-size:12.5px!important;} table.rep td,table.rep th{padding:8px 10px;}'+
      '.rep-birth{font-size:15px;} .rep-sub{font-size:13px;} .foot-disc{font-size:12.5px!important;line-height:1.6!important;}'+
      '.legend-pdf,.lg-row,.lg-row .nm{font-size:13.5px!important;}';
    return '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">'+
      '<title>Джйотиш Астрокартография — отчёт</title>'+
      '<link rel="stylesheet" href="'+base+'css/styles.css">'+
      '<style>'+css+'</style></head><body>'+
      '<table class="pageframe">'+
      '<thead><tr><td><div class="pf-top"></div></td></tr></thead>'+
      '<tfoot><tr><td><div class="pf-foot"><div class="pf-foot-inner">'+
        '<span>© 2026 Индийская астрология со Светланой Кройцер</span><span>goroskop1008.ru</span>'+
      '</div></div></td></tr></tfoot>'+
      '<tbody><tr><td><div class="pdfwrap">'+head+s1+s2+s3+s4+s5+s6+s7+s8+'</div></td></tr></tbody>'+
      '</table>'+
      '<script>window.onload=function(){setTimeout(function(){try{window.focus();}catch(e){}window.print();},500);};<\/script>'+
      '</body></html>';
  }

  function generatePDF(){
    if(!state.bodies){ alert('Сначала рассчитайте карту мира.'); return; }
    var html=buildReportHTML();
    // скрытый iframe — печатаем его содержимое (без всплывающих окон, работает в Tilda)
    var old=document.getElementById('__pdfframe'); if(old) old.remove();
    var ifr=document.createElement('iframe');
    ifr.id='__pdfframe';
    ifr.style.cssText='position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
    document.body.appendChild(ifr);
    var doc=ifr.contentWindow.document;
    doc.open(); doc.write(html); doc.close();
    // подчистим iframe спустя время (после закрытия диалога печати)
    setTimeout(function(){ try{ifr.remove();}catch(e){} }, 120000);
  }

  // Собрать ссылку на текущий расчёт (данные + фильтры + города в hash)
  function buildShareURL(){
    var p={d:$('in-date').value,t:$('in-time').value,tz:$('in-tz').value,o:$('in-outer').value,
      nm:($('in-name').value||''), cl:$('in-climate').value, co:$('in-continent').value};
    p.pl=state.place.label+'|'+state.place.lat+'|'+state.place.lon;
    if(state.analysisCities.length) p.ac=state.analysisCities.map(function(c){return {n:c.name,la:c.lat,lo:c.lon,cn:c.country||'',ct:c.continent||''};});
    return location.origin+location.pathname+'#'+encodeURIComponent(JSON.stringify(p));
  }
  function flashBtn(btn,text){
    var old=btn.textContent; btn.textContent=text; btn.disabled=true;
    setTimeout(function(){ btn.textContent=old; btn.disabled=false; }, 1800);
  }

  function bindAll(sel,handler){ [].forEach.call(document.querySelectorAll(sel),function(b){ b.onclick=handler; }); }

  /* ---------- Кнопки действий (вверху и под расчётом) ---------- */
  function setupHeader(){
    bindAll('.act-pdf', generatePDF);
    bindAll('.act-copy', function(){
      if(!state.place){ alert('Сначала рассчитайте карту.'); return; }
      var btn=this, url=buildShareURL();
      if(navigator.clipboard){ navigator.clipboard.writeText(url).then(function(){ flashBtn(btn,'Ссылка скопирована ✓'); }, function(){ prompt('Скопируйте ссылку:', url); }); }
      else prompt('Скопируйте ссылку:', url);
    });
    bindAll('.act-share', function(){
      if(!state.place){ alert('Сначала рассчитайте карту.'); return; }
      var btn=this, url=buildShareURL();
      if(navigator.share){ navigator.share({title:'Джйотиш Астрокартография', text:'Ваш персональный расчёт', url:url}).catch(function(){}); }
      else if(navigator.clipboard){ navigator.clipboard.writeText(url); flashBtn(btn,'Ссылка скопирована ✓'); }
      else prompt('Скопируйте ссылку:', url);
    });
  }
  function loadFromHash(){
    if(!location.hash)return;
    try{
      var p=JSON.parse(decodeURIComponent(location.hash.slice(1)));
      if(p.d)$('in-date').value=p.d; if(p.t)$('in-time').value=p.t;
      if(p.tz)$('in-tz').value=p.tz; if(p.o)$('in-outer').value=p.o;
      if(p.nm)$('in-name').value=p.nm;
      if(p.cl!==undefined)$('in-climate').value=p.cl;
      if(p.co!==undefined)$('in-continent').value=p.co;
      if(p.ac&&p.ac.length){
        state.analysisCities=p.ac.map(function(c){return {name:c.n,lat:c.la,lon:c.lo,country:c.cn||'',continent:c.ct||''};});
        renderChips();
      }
      if(p.pl){var a=p.pl.split('|');state.place={label:a[0],lat:+a[1],lon:+a[2]};$('in-place').value=a[0];$('place-coords').textContent='Координаты: '+(+a[1]).toFixed(2)+', '+(+a[2]).toFixed(2);
        state.tzid=(window.tzlookup)?(function(){try{return window.tzlookup(+a[1],+a[2]);}catch(e){return null;}})():null; updateTzInfo();
        // авто-расчёт: клиент сразу видит готовую карту по ссылке + прокрутка к его данным
        state.fromShare=true;
        setTimeout(compute, 60);
      }
    }catch(e){}
  }

  /* ---------- Доступ: просмотр по ссылке vs калькулятор за кодом ---------- */
  // Коды доступа (SHA-256). 1008 — бессрочно; year — 1 год; free — 1 месяц.
  var HASH_PERM ='9aaf689fbcdfe9f64a071f9cbe28ae44193fa218e72af24456f44bed64583b4d'; // 1008
  var HASH_YEAR ='4cb4ea25583c25647247ae96fc90225d99ad7a6fabc3e2c2fd13c502e323cd9e'; // year
  var HASH_MONTH='ad95d5fa651ba86d8923fe1238d24a4f1988a752acfe426ac72ac7c04471bc17'; // free
  var DAY=86400000;
  function isUnlocked(){
    try{
      if(localStorage.getItem('acg_ok')==='1') return true;   // бессрочно
      var u=+localStorage.getItem('acg_until')||0;
      if(u && Date.now()<u) return true;                      // срок ещё не истёк
      if(u) localStorage.removeItem('acg_until');              // истёк — снять
    }catch(e){}
    return false;
  }
  function sha256(s){
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)).then(function(buf){
      return [].map.call(new Uint8Array(buf),function(b){return ('0'+b.toString(16)).slice(-2);}).join('');
    });
  }
  function hasShareData(){
    try{ if(location.hash){ var p=JSON.parse(decodeURIComponent(location.hash.slice(1))); return !!(p&&p.pl); } }catch(e){}
    return false;
  }
  function setupAccess(){
    if(PREVIEW){ document.body.classList.add('preview');                       // бесплатное превью — открыто, без замка
      var cb=$('btn-calc'); if(cb) cb.textContent='Рассчитать';
      return; }
    if(hasShareData()){ document.body.classList.add('view-only'); return; }   // клиент по ссылке — только результат
    if(isUnlocked()) return;                                                  // уже разблокировано (бессрочно или срок не истёк)
    document.body.classList.add('locked');                                    // прямой заход — код
    var unlock=function(){ document.body.classList.remove('locked'); };
    var submit=function(){
      var code=$('lock-code').value||'';
      sha256(code).then(function(h){
        if(h===HASH_PERM){ try{localStorage.setItem('acg_ok','1');localStorage.removeItem('acg_until');}catch(e){} unlock(); }
        else if(h===HASH_YEAR){ try{localStorage.setItem('acg_until', String(Date.now()+365*DAY));}catch(e){} unlock(); }
        else if(h===HASH_MONTH){ try{localStorage.setItem('acg_until', String(Date.now()+30*DAY));}catch(e){} unlock(); }
        else { $('lock-err').textContent='Неверный код'; $('lock-code').value=''; }
      }).catch(function(){ $('lock-err').textContent='Ошибка проверки'; });
    };
    $('lock-btn').onclick=submit;
    $('lock-code').addEventListener('keydown',function(e){ if(e.key==='Enter')submit(); });
  }

  /* ---------- Инициализация ---------- */
  // Автоподгон высоты при встраивании в iframe (Tilda): сообщаем родителю высоту контента,
  // чтобы блок рос/сжимался под превью (после расчёта высота меняется). Без скролла внутри.
  function setupAutoResize(){
    if(window.parent===window) return;            // не в iframe — ничего не шлём
    var post=function(){
      try{ window.parent.postMessage({type:'acg-resize',
        height: Math.ceil(document.documentElement.getBoundingClientRect().height)}, '*'); }catch(e){}
    };
    post();
    window.addEventListener('load', post);
    window.addEventListener('resize', post);
    if(window.ResizeObserver){ try{ new ResizeObserver(post).observe(document.body); }catch(e){} }
    setTimeout(post, 400); setTimeout(post, 1500);  // после первичной отрисовки и шрифтов
  }

  function init(){
    setupAccess();
    setupAutoResize();
    var yr=$('year'); if(yr) yr.textContent=new Date().getFullYear();
    fillTZ(); fillFilters(); renderChips();
    setupAutocomplete('in-place','ac-place',function(c){
      state.place={label:c.name,lat:c.lat,lon:c.lon};
      var loc=[c.region,c.country].filter(Boolean).join(', ');
      $('place-coords').textContent='Координаты: '+c.lat.toFixed(2)+', '+c.lon.toFixed(2)+(loc?' · '+loc:'');
      state.tzid=(window.tzlookup)?(function(){try{return window.tzlookup(c.lat,c.lon);}catch(e){return null;}})():null;
      $('in-tz').value='auto';
      updateTzInfo();
    });
    $('in-tz').onchange=updateTzInfo;
    $('in-date').addEventListener('change',updateTzInfo);
    $('in-time').addEventListener('change',updateTzInfo);
    setupAutocomplete('in-city','ac-city',function(c){
      if(!state.analysisCities.some(function(x){return x.name===c.name;})) state.analysisCities.push(c);
      $('in-city').value=''; renderChips();
      if(state.lines)refreshAfterCities();
    });
    $('btn-calc').onclick=compute;
    setupTabs(); setupHeader();
    loadWorld().then(function(){ loadFromHash(); });
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
