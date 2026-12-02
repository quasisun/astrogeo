/* ============================================================
   map.js — Интерактивная карта астрокартографии (canvas, равнопромежуточная проекция)
   Панорама/зум, мировые контуры, планетные линии, тепловая карта, хит-тест.
   ============================================================ */
(function (global) {
  'use strict';

  function MapView(canvas, opts) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.world = null;          // geojson
    this.lines = [];            // линии астрокартографии
    this.cities = [];           // маркеры
    this.birth = null;          // {lat,lon}
    this.selected = null;       // {lat,lon}
    this.heat = null;           // {step, grid}
    this.showHeat = false;
    this.cityScores = [];       // [{name,lat,lon,score}] — города с оценкой
    this.refCities = [];        // [name,lat,lon,popK] — плотный справочник (LOD при зуме)
    this.geo = null;            // детальная география (суша/реки/озёра) с рамками для отбраковки
    this.showCities = false;
    this.visPlanet = {};        // planet -> bool
    this.visType = {MC:true,IC:true,ASC:true,DSC:true};
    this.z = 1; this.panX = 0; this.panY = 0;
    this.onClickPoint = opts && opts.onClickPoint;
    this.onHoverLine = opts && opts.onHoverLine;
    this.onClickLine = opts && opts.onClickLine;
    this._init();
  }

  MapView.prototype._init = function(){
    var self = this;
    this.resize();
    window.addEventListener('resize', function(){ self.resize(); self.draw(); });
    var dragging=false, lastX, lastY, moved=0;
    this.cv.addEventListener('mousedown', function(e){ dragging=true; moved=0; lastX=e.clientX; lastY=e.clientY; });
    window.addEventListener('mouseup', function(e){
      if (dragging && moved < 5) self._handleClick(e);
      dragging=false;
    });
    this.cv.addEventListener('mousemove', function(e){
      if (dragging){
        var dx=e.clientX-lastX, dy=e.clientY-lastY; moved+=Math.abs(dx)+Math.abs(dy);
        self.panX+=dx; self.panY+=dy; lastX=e.clientX; lastY=e.clientY; self.clampPan(); self.draw();
      } else {
        self._handleHover(e);
      }
    });
    this.cv.addEventListener('wheel', function(e){
      e.preventDefault();
      var r=self.cv.getBoundingClientRect();
      self.zoomAt(e.clientX-r.left, e.clientY-r.top, e.deltaY<0?1.15:1/1.15);
    }, {passive:false});
    // touch
    var pinch=0;
    this.cv.addEventListener('touchstart',function(e){
      if(e.touches.length===1){dragging=true;moved=0;lastX=e.touches[0].clientX;lastY=e.touches[0].clientY;}
      else if(e.touches.length===2){pinch=dist2(e.touches);}
    });
    this.cv.addEventListener('touchmove',function(e){
      e.preventDefault();
      if(e.touches.length===1&&dragging){
        var dx=e.touches[0].clientX-lastX,dy=e.touches[0].clientY-lastY;moved+=Math.abs(dx)+Math.abs(dy);
        self.panX+=dx;self.panY+=dy;lastX=e.touches[0].clientX;lastY=e.touches[0].clientY;self.clampPan();self.draw();
      } else if(e.touches.length===2){
        var d=dist2(e.touches);if(pinch){var r=self.cv.getBoundingClientRect();var c=midpt(e.touches);self.zoomAt(c.x-r.left,c.y-r.top,d/pinch);}pinch=d;
      }
    },{passive:false});
    this.cv.addEventListener('touchend',function(e){if(e.touches.length===0){dragging=false;pinch=0;}});
    function dist2(t){var dx=t[0].clientX-t[1].clientX,dy=t[0].clientY-t[1].clientY;return Math.sqrt(dx*dx+dy*dy);}
    function midpt(t){return {x:(t[0].clientX+t[1].clientX)/2,y:(t[0].clientY+t[1].clientY)/2};}
  };

  MapView.prototype.resize = function(){
    var r=this.cv.parentNode.getBoundingClientRect();
    var dpr=window.devicePixelRatio||1;
    this.W=r.width; this.H=r.height;
    this.cv.width=r.width*dpr; this.cv.height=r.height*dpr;
    this.cv.style.width=r.width+'px'; this.cv.style.height=r.height+'px';
    this.ctx.setTransform(dpr,0,0,dpr,0,0);
    this.baseScale = this.W/360;
    this.clampPan();
  };

  MapView.prototype.worldHeight=function(){return this.baseScale*this.z*180;};
  MapView.prototype.clampPan=function(){
    // не давать уезжать карте далеко по вертикали
    var wh=this.worldHeight();
    if(wh<=this.H){ this.panY=(this.H-wh)/2; }
    else { this.panY=Math.min(0,Math.max(this.H-wh,this.panY)); }
  };

  MapView.prototype.zoomAt=function(px,py,factor){
    var g=this.toGeo(px,py);
    this.z=Math.max(1,Math.min(18,this.z*factor));
    // удержать точку под курсором
    var s=this.baseScale*this.z;
    this.panX=px-(g.lon+180)*s;
    this.panY=py-(90-g.lat)*s;
    this.wrapPanX();
    this.clampPan();
    this.draw();
  };
  MapView.prototype.wrapPanX=function(){
    var s=this.baseScale*this.z, ww=s*360;
    // горизонтальная цикличность
    this.panX = ((this.panX % ww) + ww) % ww;
    if (this.panX>0) this.panX-=ww;
  };

  MapView.prototype.toScreen=function(lon,lat){
    var s=this.baseScale*this.z;
    return { x:(lon+180)*s+this.panX, y:(90-lat)*s+this.panY };
  };
  MapView.prototype.toGeo=function(px,py){
    var s=this.baseScale*this.z;
    var lon=(px-this.panX)/s-180;
    var lat=90-(py-this.panY)/s;
    lon=((lon+180)%360+360)%360-180;
    return { lon:lon, lat:Math.max(-90,Math.min(90,lat)) };
  };

  /* ---------- Рисование ---------- */
  MapView.prototype.draw=function(){
    var c=this.ctx, W=this.W, H=this.H;
    c.clearRect(0,0,W,H);
    // океан / моря (фон)
    c.fillStyle = this.geo ? '#dcebf7' : '#f3f9ff'; c.fillRect(0,0,W,H);
    var s=this.baseScale*this.z, ww=s*360;
    // рисуем мир и слои с горизонтальным повтором (для бесшовной прокрутки)
    for(var rep=-1;rep<=1;rep++){
      c.save(); c.translate(rep*ww,0);
      if(this.geo) this._drawDetail(c,rep*ww); else this._drawWorld(c,s);
      c.restore();
    }
    if(this.showHeat&&this.heat) this._drawHeat(c,s,ww);
    this._drawGraticule(c,s);
    for(var rp=-1;rp<=1;rp++){
      c.save(); c.translate(rp*ww,0);
      this._drawLines(c);
      c.restore();
    }
    if(this.showCities) this._drawCities(c);
    this._drawMarkers(c);
  };

  // Слой городов: оценённые (цветные, приоритет) + плотный серый справочник с LOD.
  // Чем сильнее зум — тем больше мелких городов проявляется. Антиналожение по сетке.
  MapView.prototype._drawCities=function(c){
    var self=this, W=this.W, H=this.H, z=this.z;
    // Антиналожение по РЕАЛЬНЫМ рамкам подписей: занятые прямоугольники копятся в placed,
    // подпись рисуется только если её рамка ни с чем не пересекается. Точка всегда «застолбляет»
    // своё место, поэтому даже при максимальном приближении названия не налезают друг на друга.
    var placed=[]; // {x,y,w,h}
    function hit(x,y,w,h){
      for(var i=0;i<placed.length;i++){ var r=placed[i];
        if(x<r.x+r.w && x+w>r.x && y<r.y+r.h && y+h>r.y) return true; }
      return false;
    }
    function reserve(x,y,w,h){ placed.push({x:x,y:y,w:w,h:h}); }
    c.textBaseline='middle';

    // 1) оценённые города: цветная точка всегда; подпись — если помещается
    var lo=(this.cityLo!=null)?this.cityLo:45, hi=(this.cityHi!=null)?this.cityHi:80, rng=(hi-lo)||1;
    var labelScores=z>=2.2;
    (this.cityScores||[]).forEach(function(ct){
      var p=self.toScreen(ct.lon,ct.lat);
      if(p.x<-30||p.x>W+30||p.y<-14||p.y>H+14) return;
      c.beginPath(); c.arc(p.x,p.y,4.5,0,7); c.fillStyle=heatRamp((ct.score-lo)/rng); c.fill();
      c.strokeStyle='#fff'; c.lineWidth=1.6; c.stroke();
      reserve(p.x-5,p.y-5,10,10);
      if(labelScores){
        c.font='bold 11px Arial';
        var txt=ct.name+' ('+ct.score+')', w=c.measureText(txt).width, lx=p.x+7, ly=p.y;
        if(!hit(lx,ly-7,w,14)){ c.fillStyle='#2a2326'; c.fillText(txt,lx,ly); reserve(lx,ly-7,w+2,14); }
      }
    });

    // 2) справочные города (серые): крупнейшие сначала; число растёт с зумом (мелкие проявляются).
    //    Если точка попадает на уже занятое место — город пропускаем целиком (нет мешанины).
    var ref=this.refCities;
    if(ref && ref.length){
      var K=Math.max(600, Math.min(ref.length, Math.round(260*Math.pow(z,1.9))));
      var labelRefs=z>=2.0;
      c.font='11px Arial';
      for(var i=0;i<K;i++){
        var r=ref[i];                             // [name, lat, lon, popK]
        var p=self.toScreen(r[2], r[1]);
        if(p.x<-30||p.x>W+30||p.y<-14||p.y>H+14) continue;
        if(hit(p.x-3,p.y-3,6,6)) continue;        // точка налезает — не рисуем этот город
        c.beginPath(); c.arc(p.x,p.y,2.3,0,7); c.fillStyle='#7b8794'; c.fill();
        reserve(p.x-3,p.y-3,6,6);
        if(labelRefs){
          var w2=c.measureText(r[0]).width, lx2=p.x+5, ly2=p.y;
          if(!hit(lx2,ly2-6,w2,13)){ c.fillStyle='#54606b'; c.fillText(r[0],lx2,ly2); reserve(lx2,ly2-6,w2+2,13); }
        }
      }
    }
    c.textBaseline='alphabetic';
  };

  // Подготовка детальной географии: считаем геонрамку каждого объекта (для быстрой отбраковки).
  // raw = window.ACG_GEO: {land:[[ring,...],...], lakes:[[sr,ring],...], rivers:[[sr,line],...]}
  MapView.prototype.setGeo=function(raw){
    if(!raw){ this.geo=null; return; }
    function bbox(pts,b){ for(var i=0;i<pts.length;i++){var x=pts[i][0],y=pts[i][1];
      if(x<b[0])b[0]=x; if(y<b[1])b[1]=y; if(x>b[2])b[2]=x; if(y>b[3])b[3]=y; } }
    var land=[], lakes=[], rivers=[], i;
    for(i=0;i<(raw.land||[]).length;i++){ var rings=raw.land[i]; var b=[180,90,-180,-90];
      for(var r=0;r<rings.length;r++) bbox(rings[r],b); land.push({b:b,rings:rings}); }
    for(i=0;i<(raw.lakes||[]).length;i++){ var lk=raw.lakes[i]; var rg=lk[1]; var bl=[180,90,-180,-90];
      bbox(rg,bl); lakes.push({b:bl,ring:rg}); }
    for(i=0;i<(raw.rivers||[]).length;i++){ var rv=raw.rivers[i]; var ln=rv[1]; var br=[180,90,-180,-90];
      bbox(ln,br); rivers.push({b:br,sr:rv[0],c:ln}); }
    this.geo={land:land,lakes:lakes,rivers:rivers};
  };

  // Детальный слой: суша+границы (чёткий контур), озёра и реки (вода) с отбраковкой по видимой рамке.
  // xoff — горизонтальное смещение текущего повтора мира (для корректной отбраковки при бесшовной прокрутке).
  MapView.prototype._drawDetail=function(c,xoff){
    var G=this.geo, W=this.W, H=this.H, self=this, z=this.z;
    // виден ли объект (экранная рамка пересекается с полотном); крошечные при отдалении пропускаем
    function vis(b){
      var a=self.toScreen(b[0],b[3]), d=self.toScreen(b[2],b[1]);
      var x0=Math.min(a.x,d.x)+xoff, x1=Math.max(a.x,d.x)+xoff;
      var y0=Math.min(a.y,d.y), y1=Math.max(a.y,d.y);
      if(x1<0||x0>W||y1<0||y0>H) return false;
      if((x1-x0)<1.3 && (y1-y0)<1.3) return false;   // субпиксельные объекты — не рисуем
      return true;
    }
    function path(pts){ for(var k=0;k<pts.length;k++){var p=self.toScreen(pts[k][0],pts[k][1]);
      if(k===0)c.moveTo(p.x,p.y);else c.lineTo(p.x,p.y);} }

    // суша + границы стран (одним слоем, заливка с чётной-нечётной для внутренних водоёмов)
    c.fillStyle='#f4efe3'; c.strokeStyle='#c2b48f'; c.lineWidth=0.7;
    for(var i=0;i<G.land.length;i++){ var L=G.land[i]; if(!vis(L.b))continue;
      c.beginPath();
      for(var rr=0;rr<L.rings.length;rr++){ path(L.rings[rr]); c.closePath(); }
      c.fill('evenodd'); c.stroke();
    }
    // озёра (вода)
    c.fillStyle='#cfe3f2'; c.strokeStyle='#b4d2e8'; c.lineWidth=0.5;
    for(var j=0;j<G.lakes.length;j++){ var K=G.lakes[j]; if(!vis(K.b))continue;
      c.beginPath(); path(K.ring); c.closePath(); c.fill(); c.stroke();
    }
    // реки (LOD по зуму: при отдалении — только крупные)
    var rmax = z<1.6 ? 3 : (z<3 ? 5 : (z<6 ? 8 : 99));
    c.strokeStyle='#9cc4e2'; c.lineCap='round'; c.lineJoin='round';
    for(var t=0;t<G.rivers.length;t++){ var R=G.rivers[t]; if(R.sr>rmax)continue; if(!vis(R.b))continue;
      c.lineWidth=Math.max(0.5,(6-Math.min(R.sr,6))*0.35);
      c.beginPath(); path(R.c); c.stroke();
    }
    c.lineCap='butt'; c.lineJoin='miter';
  };

  MapView.prototype._drawWorld=function(c,s){
    if(!this.world) return;
    c.fillStyle='#eef0ec'; c.strokeStyle='#d9ddd6'; c.lineWidth=0.6;
    var feats=this.world.features, self=this;
    function ring(coords){
      c.beginPath();
      for(var i=0;i<coords.length;i++){
        var p=self.toScreen(coords[i][0],coords[i][1]);
        if(i===0)c.moveTo(p.x,p.y);else c.lineTo(p.x,p.y);
      }
      c.closePath(); c.fill(); c.stroke();
    }
    for(var f=0;f<feats.length;f++){
      var g=feats[f].geometry; if(!g)continue;
      if(g.type==='Polygon'){ for(var r=0;r<g.coordinates.length;r++) ring(g.coordinates[r]); }
      else if(g.type==='MultiPolygon'){ for(var pp=0;pp<g.coordinates.length;pp++) for(var rr=0;rr<g.coordinates[pp].length;rr++) ring(g.coordinates[pp][rr]); }
    }
  };

  MapView.prototype._drawGraticule=function(c,s){
    c.strokeStyle='rgba(120,120,140,.12)'; c.lineWidth=1; c.fillStyle='rgba(90,90,110,.45)';
    c.font='10px Arial';
    for(var lon=-180;lon<=180;lon+=30){
      var a=this.toScreen(lon,85), b=this.toScreen(lon,-85);
      c.beginPath();c.moveTo(a.x,0);c.lineTo(a.x,this.H);c.stroke();
    }
    for(var lat=-60;lat<=60;lat+=30){
      var p=this.toScreen(-180,lat), q=this.toScreen(180,lat);
      c.beginPath();c.moveTo(0,p.y);c.lineTo(this.W,p.y);c.stroke();
      c.fillText((lat>0?lat+'°N':lat<0?(-lat)+'°S':'Экватор'),6,p.y-3);
    }
    // экватор ярче
    var eq=this.toScreen(0,0); c.strokeStyle='rgba(120,120,140,.22)';c.beginPath();c.moveTo(0,eq.y);c.lineTo(this.W,eq.y);c.stroke();
  };

  MapView.prototype._lineVisible=function(line){
    if(this.visPlanet[line.planet]===false) return false;
    if(this.visType[line.type]===false) return false;
    return true;
  };

  MapView.prototype._drawLines=function(c){
    for(var i=0;i<this.lines.length;i++){
      var L=this.lines[i]; if(!this._lineVisible(L))continue;
      var dashed=(L.type==='IC'||L.type==='DSC');
      c.strokeStyle=L.color; c.lineWidth=(L.type==='MC'||L.type==='ASC')?2.4:1.8;
      c.globalAlpha=0.92;
      c.setLineDash(dashed?[7,5]:[]);
      for(var sgi=0;sgi<L.segments.length;sgi++){
        var seg=L.segments[sgi]; if(seg.length<2)continue;
        c.beginPath();
        for(var k=0;k<seg.length;k++){
          var p=this.toScreen(seg[k][0],seg[k][1]);
          if(k===0)c.moveTo(p.x,p.y);else c.lineTo(p.x,p.y);
        }
        c.stroke();
      }
      c.setLineDash([]); c.globalAlpha=1;
      this._labelLine(c,L);
    }
  };

  MapView.prototype._labelLine=function(c,L){
    // подпись у верхнего пересечения с видимой областью
    var ACG=global.ACG;
    var anchorLon, anchorLat=70;
    if(L.type==='MC'||L.type==='IC') anchorLon=L.meridian;
    else { // взять точку сегмента около верхней трети
      var seg=L.segments[Math.floor(L.segments.length/2)]||L.segments[0]; if(!seg)return;
      var pt=seg[Math.floor(seg.length*0.3)]||seg[0]; anchorLon=pt[0]; anchorLat=pt[1];
    }
    var p=this.toScreen(anchorLon,anchorLat);
    if(p.x<-20||p.x>this.W+20) return;
    var y=Math.max(16,Math.min(this.H-6,p.y));
    var label=ACG.GLYPH[L.planet]+' '+L.type;
    c.font='bold 12px Arial';
    var w=c.measureText(label).width+12;
    c.fillStyle='rgba(255,255,255,.86)';
    roundRect(c,p.x-w/2,y-9,w,18,9); c.fill();
    c.fillStyle=L.color; c.textAlign='center'; c.textBaseline='middle';
    c.fillText(label,p.x,y);
    c.textAlign='left';c.textBaseline='alphabetic';
  };

  MapView.prototype._drawHeat=function(c,s,ww){
    var H=this.heat, step=H.step;
    var lo=(H.lo!=null)?H.lo:40, hi=(H.hi!=null)?H.hi:90, rng=(hi-lo)||1;
    c.globalAlpha=0.46;
    for(var i=0;i<H.grid.length;i++){
      var cell=H.grid[i];
      var col=heatRamp((cell.v-lo)/rng);
      for(var rep=-1;rep<=1;rep++){
        var a=this.toScreen(cell.lon-step/2,cell.lat+step/2);
        a.x+=rep*ww;
        var px=s*step+1;
        if(a.x+px<0||a.x>this.W)continue;
        c.fillStyle=col; c.fillRect(a.x,a.y,px,s*step+1);
      }
    }
    c.globalAlpha=1;
  };

  MapView.prototype._drawMarkers=function(c){
    var self=this;
    function dot(loc,color,r,ring){
      var p=self.toScreen(loc.lon,loc.lat);
      if(ring){c.beginPath();c.arc(p.x,p.y,r+5,0,7);c.strokeStyle=color;c.lineWidth=2;c.globalAlpha=.4;c.stroke();c.globalAlpha=1;}
      c.beginPath();c.arc(p.x,p.y,r,0,7);c.fillStyle=color;c.fill();c.strokeStyle='#fff';c.lineWidth=2;c.stroke();
      return p;
    }
    this.cities.forEach(function(ct){
      var p=dot(ct,'#ef5024',4);
      c.fillStyle='#2a2326';c.font='11px Arial';c.fillText(ct.name,p.x+7,p.y+3);
    });
    if(this.birth){ var p=dot(this.birth,'#df2227',6,true);
      c.fillStyle='#df2227';c.font='bold 11px Arial';c.fillText('★ '+(this.birth.label||'Место рождения'),p.x+9,p.y+3);}
    if(this.selected){ dot(this.selected,'#1F3A93',6,true); }
  };

  /* ---------- Хит-тест линий ---------- */
  MapView.prototype._nearestLine=function(px,py){
    var best=null,bestD=14; // px
    for(var i=0;i<this.lines.length;i++){
      var L=this.lines[i]; if(!this._lineVisible(L))continue;
      var s=this.baseScale*this.z, ww=s*360;
      for(var rep=-1;rep<=1;rep++){
        for(var sgi=0;sgi<L.segments.length;sgi++){
          var seg=L.segments[sgi];
          for(var k=0;k<seg.length-1;k++){
            var a=this.toScreen(seg[k][0],seg[k][1]); a.x+=rep*ww;
            var b=this.toScreen(seg[k+1][0],seg[k+1][1]); b.x+=rep*ww;
            var d=ptSeg(px,py,a.x,a.y,b.x,b.y);
            if(d<bestD){bestD=d;best=L;}
          }
        }
      }
    }
    return best;
  };

  MapView.prototype._handleHover=function(e){
    var r=this.cv.getBoundingClientRect();
    var px=e.clientX-r.left, py=e.clientY-r.top;
    var L=this._nearestLine(px,py);
    this.cv.style.cursor=L?'pointer':'grab';
    if(this.onHoverLine) this.onHoverLine(L, e, this.toGeo(px,py));
  };
  MapView.prototype._handleClick=function(e){
    var r=this.cv.getBoundingClientRect();
    var px=e.clientX-r.left, py=e.clientY-r.top;
    var L=this._nearestLine(px,py);
    var geo=this.toGeo(px,py);
    if(L && this.onClickLine) this.onClickLine(L, geo);
    else if(this.onClickPoint) this.onClickPoint(geo);
  };

  // утилиты
  function ptSeg(px,py,x1,y1,x2,y2){
    var dx=x2-x1,dy=y2-y1; if(dx===0&&dy===0)return Math.hypot(px-x1,py-y1);
    var t=((px-x1)*dx+(py-y1)*dy)/(dx*dx+dy*dy); t=Math.max(0,Math.min(1,t));
    return Math.hypot(px-(x1+t*dx),py-(y1+t*dy));
  }
  function roundRect(c,x,y,w,h,r){c.beginPath();c.moveTo(x+r,y);c.arcTo(x+w,y,x+w,y+h,r);c.arcTo(x+w,y+h,x,y+h,r);c.arcTo(x,y+h,x,y,r);c.arcTo(x,y,x+w,y,r);c.closePath();}
  // диверг. шкала t∈[0,1]: 0 красный → 0.5 жёлтый → 1 зелёный
  function heatRamp(t){
    t=Math.max(0,Math.min(1,t));
    if(t<0.5){ var u=t/0.5;
      return 'rgb('+Math.round(214+(236-214)*u)+','+Math.round(56+(190-56)*u)+','+Math.round(50+(72-50)*u)+')';
    }
    var w=(t-0.5)/0.5;
    return 'rgb('+Math.round(236-(236-40)*w)+','+Math.round(190-(190-168)*w)+','+Math.round(72+(78-72)*w)+')';
  }

  global.MapView = MapView;
  global._heatRamp = heatRamp;
})(typeof window !== 'undefined' ? window : globalThis);
