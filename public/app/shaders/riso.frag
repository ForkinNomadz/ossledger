// Riso print: two ink layers (blue, pink) and a little yellow, each a drifting field printed through a 4x4 Bayer screen on chunky pixels, slightly out of register. Pointer inks a halo; a click stamps a ring.
float B2(vec2 a){a=floor(a);return fract(a.x/2.+a.y*a.y*.75);}
float B4(vec2 a){return B2(.5*a)*.25+B2(a);}
void main(){vec2 px=floor(gl_FragCoord.xy);vec2 uv=px/uRes;vec2 asp=vec2(uRes.x/uRes.y,1.);vec2 p=uv*asp;float t=uTime;
  float md=length((uv-uMouse)*asp);float cd=length((uv-uClick.xy)*asp);
  float ring=exp(-pow((cd-uClick.z*.5)*12.,2.))*exp(-uClick.z*1.3);
  float f1=fbm(p*1.25+vec2(t*.02,uScroll*.25));float v1=smoothstep(.38,.8,f1)*.5+exp(-md*md*16.)*.45;
  vec2 p2=p+vec2(.012,-.009);float f2=fbm(p2*1.05-vec2(t*.016,t*.01)+5.3);float v2=smoothstep(.46,.82,f2)*.46+ring*.8;
  float f3=fbm(p*2.1+vec2(-t*.01,t*.02)+11.);float v3=smoothstep(.62,.85,f3)*.4;
  float b=B4(px)+.03;float i1=step(b,v1),i2=step(B4(px+vec2(2.,1.))+.03,v2),i3=step(B4(px+vec2(1.,3.))+.03,v3);
  vec3 paper=vec3(.949,.918,.847),blue=vec3(.0,.47,.75),pink=vec3(1.,.28,.69),yel=vec3(1.,.91,.0);
  vec3 light=paper;light*=mix(vec3(1.),yel,i3*.6);light*=mix(vec3(1.),blue,i1*.4);light*=mix(vec3(1.),pink,i2*.36);
  vec3 night=vec3(.082,.071,.122);vec3 dark=night+vec3(.1,.42,.75)*i1*.34+vec3(.95,.25,.62)*i2*.3+vec3(.9,.8,.1)*i3*.14*(1.-i1)*(1.-i2);
  gl_FragColor=vec4(mix(dark,light,uTheme),1.);}
