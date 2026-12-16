// Hybrid: an aurora curtain (rays from above, a bright wavy crest, a rust ribbon under it) that wakes hex cells as it passes. The pointer warms nearby cells; a click sends a ring.
vec4 hexCell(vec2 p){const vec2 s=vec2(1.,1.7320508);vec4 hc=floor(vec4(p,p-vec2(.5,1.))/s.xyxy)+.5;vec4 h=vec4(p-hc.xy*s,p-(hc.zw+.5)*s);return dot(h.xy,h.xy)<dot(h.zw,h.zw)?vec4(h.xy,hc.xy):vec4(h.zw,hc.zw+.5);}
float hexEdge(vec2 p){p=abs(p);return .5-max(dot(p,vec2(.5,.8660254)),p.x);}
vec2 aurora(vec2 q,float t){float x=q.x,y=q.y;
  float crest=.60+.11*sin(x*2.1+t*.33+1.3)+.05*sin(x*4.3-t*.26)+.09*(fbm(vec2(x*1.4,t*.07))-.5)+uScroll*.12;
  float rays=smoothstep(.34,.78,fbm(vec2(x*8.5+t*.04,t*.06)))*smoothstep(crest-.02,crest+.22,y);
  float gold=exp(-abs(y-crest)*24.)+.42*exp(-abs(y-crest)*6.5)+rays*.5;
  float c2=crest-.08+.05*sin(x*3.4-t*.29+2.2);
  return vec2(gold,exp(-abs(y-c2)*20.)*.6);}
void main(){vec2 asp=vec2(uRes.x/uRes.y,1.);float t=uTime;float cell=42.*uPx;
  vec4 h=hexCell(gl_FragCoord.xy/cell);vec2 cc=h.zw*vec2(1.,1.7320508)*cell/uRes;float edge=hexEdge(h.xy);
  vec2 q=cc*asp;vec2 a=aurora(q,t);
  float md=length((cc-uMouse)*asp);float warm=exp(-md*md*22.)*.85;
  float cd=length((cc-uClick.xy)*asp);float ring=exp(-pow((cd-uClick.z*.55)*11.,2.))*exp(-uClick.z*1.4)*1.1;
  float n=noise(h.zw*.9+t*.22);float speck=.4+.95*smoothstep(.22,.8,n);
  float lit=clamp((a.x+warm+ring)*speck,0.,1.35);float rust=a.y*speck*(1.-clamp(a.x,0.,1.));
  float core=smoothstep(0.,.42,edge);float seam=smoothstep(.05,.0,edge);
  vec2 ap=aurora(gl_FragCoord.xy/uRes*asp,t);
  vec3 c0=vec3(.29,.118,.031),c1=vec3(.753,.416,.118),c2=vec3(.941,.635,.298),c3=vec3(1.,.863,.659);
  vec3 ramp=mix(c0,c1,smoothstep(.05,.45,lit));ramp=mix(ramp,c2,smoothstep(.4,.8,lit));ramp=mix(ramp,c3,smoothstep(.8,1.25,lit));
  vec3 dark=vec3(.043,.02,.008)+vec3(.035,.016,.006)*core;
  dark+=ramp*lit*(.35+.65*core)*.62;dark+=vec3(.576,.188,.051)*rust*(.3+.7*core)*.55;
  dark=mix(dark,vec3(.11,.055,.024)+vec3(.48,.255,.094)*lit*.45,seam);
  dark+=vec3(.78,.42,.14)*ap.x*.07+vec3(.5,.16,.05)*ap.y*.05;
  vec2 uv=gl_FragCoord.xy/uRes;dark*=1.-.38*dot(uv-.5,uv-.5)*2.;
  vec3 paper=vec3(.953,.922,.878);
  vec3 light=mix(paper,vec3(.93,.56,.2),clamp(lit,0.,1.)*(.28+.42*core));light=mix(light,vec3(.72,.3,.14),rust*.22*core);light=mix(light,paper*.9,seam*.85);
  dark*=.8;vec3 col=mix(dark,light,uTheme);col+=(hash(gl_FragCoord.xy+fract(t)*91.)-.5)*.022;
  gl_FragColor=vec4(col,1.);}
