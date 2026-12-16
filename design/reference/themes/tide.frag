// Silk: a slowly folding colour field. The pointer pulls the folds toward it; a click sends a soft swell.
void main(){vec2 uv=gl_FragCoord.xy/uRes;vec2 p=(gl_FragCoord.xy-.5*uRes)/uRes.y;float t=uTime*.055;vec2 asp=vec2(uRes.x/uRes.y,1.);
  vec2 m=(uMouse-.5)*asp;float md=length(p-m);vec2 ck=(uClick.xy-.5)*asp;float cd=length(p-ck);
  vec2 q=p*1.15+vec2(0.,uScroll*.18);q+=.28*vec2(fbm(q*1.3+t),fbm(q*1.3-t+4.));q-=(p-m)*exp(-md*md*5.)*.3;
  q+=normalize(p-ck+1e-4)*sin(cd*14.-uClick.z*6.)*exp(-cd*2.5)*exp(-uClick.z*1.2)*.05;
  float f=fbm(q*1.6+vec2(t*.7,-t));float g=fbm(q*2.3-vec2(t,t*.5)+7.);
  vec3 c1=vec3(.045,.04,.14),c2=vec3(.33,.25,.85),c3=vec3(.1,.62,.6),c4=vec3(.78,.3,.6);
  vec3 col=mix(c1,c2,smoothstep(.3,.72,f));col=mix(col,c3,smoothstep(.45,.8,g)*.7);col=mix(col,c4,smoothstep(.2,.42,f*g)*.45);
  float sheen=smoothstep(.93,1.,sin((f*9.+g*4.)*3.14159));
  vec3 dark=col*.7+sheen*.04;dark*=1.-.35*dot(uv-.5,uv-.5)*2.;
  vec3 light=mix(vec3(.945,.95,.99),col*1.15+.42,.38)+sheen*.03;
  vec3 o=mix(dark,light,uTheme);o+=(hash(gl_FragCoord.xy+fract(uTime)*37.)-.5)*.02;
  gl_FragColor=vec4(o,1.);}
