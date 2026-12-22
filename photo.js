// Photo clean-up before a portrait goes on a licence. Runs entirely in the browser: the photo is never sent anywhere.
// Only the existing pixels are cleaned (noise, light, sharpness, size, background). Nothing here generates facial
// detail, because these are identity photos.
(function(){
const BASE=new URL('rasm/',document.currentScript.src).href;
const mk=(w,h)=>{const c=document.createElement('canvas');c.width=Math.max(1,Math.round(w));c.height=Math.max(1,Math.round(h));return c};
const ctx=c=>c.getContext('2d',{willReadFrequently:true});
const clamp=(v,a,b)=>v<a?a:v>b?b:v;
const smooth=(a,b,v)=>{v=clamp((v-a)/(b-a),0,1);return v*v*(3-2*v)};
const tick=()=>new Promise(r=>setTimeout(r));

let engine=null;
function load(){return engine??=(async()=>{
  const V=await import(BASE+'vision_bundle.mjs');const files=await V.FilesetResolver.forVisionTasks(BASE.replace(/\/$/,''));
  const [seg,face]=await Promise.all([
    V.ImageSegmenter.createFromOptions(files,{baseOptions:{modelAssetPath:BASE+'odam.tflite',delegate:'CPU'},runningMode:'IMAGE',outputConfidenceMasks:true,outputCategoryMask:false}),
    V.FaceDetector.createFromOptions(files,{baseOptions:{modelAssetPath:BASE+'yuz.tflite',delegate:'CPU'},runningMode:'IMAGE',minDetectionConfidence:.5})]);
  return{seg,face}})().catch(e=>{engine=null;throw e})}

function sub(src,x,y,w,h,W=w,H=h){const c=mk(W,H),g=ctx(c);g.imageSmoothingQuality='high';g.drawImage(src,x,y,w,h,0,0,c.width,c.height);return c}

// the detector is short-range: when nothing is found, retry on a padded copy, where a tight close-up looks smaller
function findFace(E,c){
  const get=(im,ox,oy)=>E.face.detect(im).detections.map(d=>({x:d.boundingBox.originX-ox,y:d.boundingBox.originY-oy,w:d.boundingBox.width,h:d.boundingBox.height})).filter(b=>b.w>8).sort((a,b)=>b.w*b.h-a.w*a.h);
  let f=get(c,0,0);
  if(!f.length){const s=Math.max(c.width,c.height)*1.5,p=mk(s,s),g=ctx(p),ox=(s-c.width)/2,oy=(s-c.height)/2;g.fillStyle='#fff';g.fillRect(0,0,s,s);g.drawImage(c,ox,oy);f=get(p,ox,oy)}
  return f}

// person probability (0..1) for each pixel of c, and face-skin probability
function personMask(E,c){const r=E.seg.segment(c);const m=r.confidenceMasks,bg=m[0].getAsFloat32Array(),sk=m[3].getAsFloat32Array();const W=m[0].width,H=m[0].height;
  const a=new Float32Array(bg.length);for(let i=0;i<a.length;i++)a[i]=1-bg[i];const skin=Float32Array.from(sk);r.close();return{a,skin,W,H}}

// box mean with radius r, edges handled by normalising
function box(s,W,H,r){const t=new Float32Array(s.length),o=new Float32Array(s.length);
  for(let y=0;y<H;y++){const k=y*W;let q=0,n=0;for(let x=0;x<Math.min(r,W);x++){q+=s[k+x];n++}
    for(let x=0;x<W;x++){if(x+r<W){q+=s[k+x+r];n++}if(x-r-1>=0){q-=s[k+x-r-1];n--}t[k+x]=q/n}}
  const q=new Float64Array(W);let n=0;for(let y=0;y<Math.min(r,H);y++){n++;for(let x=0;x<W;x++)q[x]+=t[y*W+x]}
  for(let y=0;y<H;y++){if(y+r<H){n++;const k=(y+r)*W;for(let x=0;x<W;x++)q[x]+=t[k+x]}if(y-r-1>=0){n--;const k=(y-r-1)*W;for(let x=0;x<W;x++)q[x]-=t[k+x]}
    const k=y*W;for(let x=0;x<W;x++)o[k+x]=q[x]/n}
  return o}
const mul=(a,b)=>{const o=new Float32Array(a.length);for(let i=0;i<o.length;i++)o[i]=a[i]*b[i];return o};

// colour guided filter (He et al.): snaps the coarse mask p to the real edges of the photo
function guided(R,G,B,p,W,H,r,eps){const m=a=>box(a,W,H,r);
  const mr=m(R),mg=m(G),mb=m(B),mp=m(p),rp=m(mul(R,p)),gp=m(mul(G,p)),bp=m(mul(B,p)),rr=m(mul(R,R)),rg=m(mul(R,G)),rb=m(mul(R,B)),gg=m(mul(G,G)),gb=m(mul(G,B)),bb=m(mul(B,B));
  const n=p.length,ar=new Float32Array(n),ag=new Float32Array(n),ab=new Float32Array(n),b=new Float32Array(n);
  for(let i=0;i<n;i++){const cr=rp[i]-mr[i]*mp[i],cg=gp[i]-mg[i]*mp[i],cb=bp[i]-mb[i]*mp[i];
    const a=rr[i]-mr[i]*mr[i]+eps,d=gg[i]-mg[i]*mg[i]+eps,f=bb[i]-mb[i]*mb[i]+eps,x=rg[i]-mr[i]*mg[i],y=rb[i]-mr[i]*mb[i],z=gb[i]-mg[i]*mb[i];
    const A=d*f-z*z,Bx=y*z-x*f,C=x*z-y*d,det=a*A+x*Bx+y*C;
    ar[i]=(A*cr+Bx*cg+C*cb)/det;ag[i]=(Bx*cr+(a*f-y*y)*cg+(x*y-a*z)*cb)/det;ab[i]=(C*cr+(x*y-a*z)*cg+(a*d-x*x)*cb)/det;
    b[i]=mp[i]-ar[i]*mr[i]-ag[i]*mg[i]-ab[i]*mb[i]}
  const Ar=m(ar),Ag=m(ag),Ab=m(ab),Bm=m(b),o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=clamp(Ar[i]*R[i]+Ag[i]*G[i]+Ab[i]*B[i]+Bm[i],0,1);return o}

// keep only the person whose face was found; stray blobs and other people that do not touch them go away
function mainBlob(a,W,H,f){const lab=new Uint8Array(a.length),st=new Int32Array(a.length);let n=0;
  for(let y=Math.max(0,f.y|0);y<Math.min(H,f.y+f.h);y++)for(let x=Math.max(0,f.x|0);x<Math.min(W,f.x+f.w);x++){const i=y*W+x;if(a[i]>.3&&!lab[i]){lab[i]=1;st[n++]=i}}
  while(n){const i=st[--n],x=i%W;for(const j of[x?i-1:-1,x<W-1?i+1:-1,i-W,i+W])if(j>=0&&j<a.length&&!lab[j]&&a[j]>.3){lab[j]=1;st[n++]=j}}
  const L=box(Float32Array.from(lab),W,H,3);for(let i=0;i<a.length;i++)if(L[i]===0)a[i]=0;return a}

function planes(c){const W=c.width,H=c.height,d=ctx(c).getImageData(0,0,W,H).data,n=W*H,R=new Float32Array(n),G=new Float32Array(n),B=new Float32Array(n);
  for(let i=0,j=0;i<n;i++,j+=4){R[i]=d[j]/255;G[i]=d[j+1]/255;B[i]=d[j+2]/255}return{R,G,B,W,H,n}}

// is what lies behind the person already clean white? checked everywhere, so a shadow beside the neck counts too
function whiteShare(p,a){const{R,G,B,n}=p;let w=0,m=0;for(let i=0;i<n;i++)if(a[i]<.2){m++;if(Math.min(R[i],G[i],B[i])>.965)w++}return m?w/m:1}

function cut(E,c,p,f,m){const{W,H,n,R,G,B}=p;const a=m.a;
  // second look at the head alone: the model works at 256 px, so hair and ears get about twice the detail
  const s=Math.min(f.w*2.3,W,H),hx=Math.round(clamp(f.x+f.w/2-s/2,0,W-s)),hy=Math.round(clamp(f.y+f.h/2-s*.56,0,H-s)),S=Math.floor(s);
  if(S>40&&S<Math.max(W,H)*.9){const h=personMask(E,sub(c,hx,hy,S,S));const e=S*.12;
    for(let y=0;y<S;y++)for(let x=0;x<S;x++){const l=hx?x:e,r=hx+S<W?S-1-x:e,t=hy?y:e,b=hy+S<H?S-1-y:e;const w=smooth(0,e,Math.min(l,r,t,b))*(1-smooth(f.y+f.h*.9,f.y+f.h*1.2,hy+y)),i=(hy+y)*W+hx+x;a[i]=a[i]*(1-w)+h.a[y*S+x]*w}}
  mainBlob(a,W,H,f);
  // from the chest down a body has no holes: once a column has entered the shoulder it stays person to the bottom edge
  const y0=Math.min(H,Math.round(f.y+f.h*1.3)),run=Math.max(3,Math.round(f.h*.06));
  for(let x=0;x<W;x++){let q=0;for(let y=y0;y<H;y++){const i=y*W+x;if(q>=run)a[i]=Math.max(a[i],.99);else q=a[i]>.6?q+1:0}}
  const raw=Float32Array.from(a),r=Math.max(3,Math.round(f.w*.035));
  let g=guided(R,G,B,a,W,H,r,2e-4);
  // trust the model away from the edge, the photo's own edges near it
  const near=box(raw.map(v=>v>.5?1:0),W,H,Math.max(3,Math.round(f.w*.06)));
  for(let i=0;i<n;i++){let v=smooth(.12,.88,g[i]);if(near[i]>.999)v=1;else if(near[i]<.001)v=0;g[i]=v}
  g=box(g,W,H,1);for(let i=0;i<n;i++)a[i]=g[i];
  // local background colour, spread under the edge, so its tint can be taken out of hair and shoulders
  const w=new Float32Array(n);for(let i=0;i<n;i++)w[i]=a[i]<.03?1:0;
  const rad=Math.max(4,Math.round(f.w*.12)),bw=box(w,W,H,rad);const bgc=[R,G,B].map(ch=>box(mul(ch,w),W,H,rad));
  let tot=0;const av=[0,0,0];for(let i=0;i<n;i++)if(w[i]){tot++;av[0]+=R[i];av[1]+=G[i];av[2]+=B[i]}if(tot)for(let k=0;k<3;k++)av[k]/=tot;
  [R,G,B].forEach((ch,k)=>{for(let i=0;i<n;i++){const q=1-a[i];if(q>0){const b=bw[i]>.01?bgc[k][i]/bw[i]:av[k];ch[i]=q>=1?1:clamp(ch[i]+q*(1-b),0,1)}}});
  return a}

// how sharp the face is: share of fine detail in all detail, with the face at a fixed size so photos of any size compare
function measure(src,f){const N=256,c=sub(src,f.x,f.y,f.w,f.h,N,N),d=ctx(c).getImageData(0,0,N,N).data,L=new Float32Array(N*N);
  for(let i=0;i<L.length;i++)L[i]=.299*d[i*4]+.587*d[i*4+1]+.114*d[i*4+2];
  const b=r=>box(box(L,N,N,r),N,N,r),b1=b(1),b2=b(3),b3=b(8);let e1=0,e2=0;
  for(let i=0;i<L.length;i++){e1+=(L[i]-b1[i])**2;e2+=(b2[i]-b3[i])**2}
  return{sharp:Math.sqrt(e1/(e2+1))}}
// Immerkaer noise estimate on the subject's flat areas
function noise(Y,W,H,a){const v=[];for(let y=1;y<H-1;y+=2)for(let x=1;x<W-1;x+=2){const i=y*W+x;if(a&&a[i]<.99)continue;v.push(Math.abs(Y[i-W-1]-2*Y[i-W]+Y[i-W+1]-2*Y[i-1]+4*Y[i]-2*Y[i+1]+Y[i+W-1]-2*Y[i+W]+Y[i+W+1]))}
  if(!v.length)return 0;v.sort((x,y)=>x-y);return v[v.length*.4|0]/.524/6}

function selfGuided(Y,W,H,r,eps){const m=box(Y,W,H,r),q=box(mul(Y,Y),W,H,r),A=new Float32Array(Y.length),b=new Float32Array(Y.length);
  for(let i=0;i<Y.length;i++){const v=Math.max(0,q[i]-m[i]*m[i]);A[i]=v/(v+eps);b[i]=m[i]*(1-A[i])}
  const ma=box(A,W,H,r),mb=box(b,W,H,r),o=new Float32Array(Y.length);for(let i=0;i<Y.length;i++)o[i]=ma[i]*Y[i]+mb[i];return o}

// Lanczos-3 enlargement, clamped to the neighbouring pixels so it cannot ring
function lanczos(s,W,H,w,h){
  const pass=(src,sw,sh,dw)=>{const o=new Float32Array(dw*sh),k=sw/dw;for(let x=0;x<dw;x++){const c=(x+.5)*k-.5,i0=Math.floor(c)-2,ws=[],id=[];let t=0;
      for(let j=0;j<6;j++){const z=c-(i0+j),pz=Math.PI*z,q=z===0?1:Math.abs(z)<3?3*Math.sin(pz)*Math.sin(pz/3)/(pz*pz):0;ws.push(q);id.push(clamp(i0+j,0,sw-1));t+=q}
      for(let y=0;y<sh;y++){let v=0;const r=y*sw;for(let j=0;j<6;j++)v+=src[r+id[j]]*ws[j];const p=src[r+id[2]],q=src[r+id[3]];const lo=Math.min(p,q),hi=Math.max(p,q),m=.25*(hi-lo)+.004;o[y*dw+x]=clamp(v/t,lo-m,hi+m)}}return o};
  const T=(a,aw,ah)=>{const o=new Float32Array(a.length);for(let y=0;y<ah;y++)for(let x=0;x<aw;x++)o[x*ah+y]=a[y*aw+x];return o};
  const a=pass(s,W,H,w);return T(pass(T(a,w,H),H,w,h),h,w)}

const median=v=>{v.sort((a,b)=>a-b);return v[v.length>>1]};

// src: canvas or image. Returns {canvas, level:'good'|'fixed'|'poor'|'noface', notes:[...], metrics}
async function improve(src){
  const E=await load();const sw=src.naturalWidth||src.width,sh=src.naturalHeight||src.height;const notes=[];
  // find the face on a moderate copy
  const k0=Math.min(1,1000/Math.max(sw,sh)),small=sub(src,0,0,sw,sh,sw*k0,sh*k0);
  const faces=findFace(E,small);await tick();
  if(!faces.length)return{canvas:sub(src,0,0,sw,sh),level:'noface',notes:['Rasmda yuz topilmadi, rasm o\'zgartirilmadi']};
  if(faces[1]&&faces[1].w>faces[0].w*.5)notes.push('Rasmda bir nechta odam bor, tekshiring');
  let f={x:faces[0].x/k0,y:faces[0].y/k0,w:faces[0].w/k0,h:faces[0].h/k0};
  // a wide or full-length shot is cut to a portrait: head, shoulders and chest
  const cx=f.x+f.w/2;let x0=0,x1=sw,y0=0,y1=sh;
  if(sw>f.w*4.6){x0=Math.max(0,cx-f.w*2.1);x1=Math.min(sw,cx+f.w*2.1)}
  if(sh-(f.y+f.h)>f.h*2.2)y1=f.y+f.h*2.75;
  if(f.y>f.h*2)y0=f.y-f.h*1.3;
  // drop an empty strip or a scanner-app caption under the chest
  {const t=planes(sub(small,x0*k0,y0*k0,(x1-x0)*k0,(y1-y0)*k0)),ink=y=>{let c=0;for(let x=0;x<t.W;x++){const i=y*t.W+x;if(Math.min(t.R[i],t.G[i],t.B[i])<.93)c++}return c/t.W};
    let e=t.H-1;const lim=Math.max(t.H*.75,(f.y+f.h-y0)*k0);while(e>lim&&ink(e)<.25)e--;if(e<t.H-1&&e>lim&&ink(Math.max(0,e-4))>.5)y1=y0+Math.max(1,e-2)/k0}
  x0=Math.round(x0);y0=Math.round(y0);const cw=Math.round(x1-x0),ch=Math.round(y1-y0);f={...f,x:f.x-x0,y:f.y-y0};
  const M=measure(src,{x:f.x+x0,y:f.y+y0,w:f.w,h:f.h}),facePx=f.w;
  const k=Math.min(1,1300/Math.max(cw,ch)),c=sub(src,x0,y0,cw,ch,cw*k,ch*k);f={x:f.x*k,y:f.y*k,w:f.w*k,h:f.h*k};
  const p=planes(c);let{R,G,B,W,H,n}=p;
  const pm=personMask(E,c),white=whiteShare(p,pm.a),skin=pm.skin;let a=null;
  if(white<.985){a=cut(E,c,p,f,pm);notes.push('Orqa fon oqartirildi')}
  await tick();
  // luma + chroma
  const Y=new Float32Array(n),U=new Float32Array(n),V=new Float32Array(n);for(let i=0;i<n;i++){Y[i]=.299*R[i]+.587*G[i]+.114*B[i];U[i]=B[i]-Y[i];V[i]=R[i]-Y[i]}
  // compressed photos hide their noise at the finest scale, so the smooth skin is also checked at half size
  const w2=W>>1,h2=H>>1,Yh=new Float32Array(w2*h2),Sh=new Float32Array(w2*h2);for(let j=0;j<h2;j++)for(let i=0;i<w2;i++){const q=2*j*W+2*i;Yh[j*w2+i]=(Y[q]+Y[q+1]+Y[q+W]+Y[q+W+1])/4;Sh[j*w2+i]=skin[q]>.8?1:0}
  const sig=Math.max(noise(Y,W,H,a),noise(Yh,w2,h2,Sh));let y=Y,u=U,v=V;
  if(sig>.006){const s=Math.min(sig,.05),r=2;y=selfGuided(Y,W,H,r,(2.2*s)**2);const cr=Math.max(2,Math.round(f.w*.012));u=selfGuided(U,W,H,cr,(3*s)**2);v=selfGuided(V,W,H,cr,(3*s)**2);if(sig>.008)notes.push('Shovqin kamaytirildi')}
  await tick();
  // light: only a face that is clearly too dark or washed out is moved, and only part of the way, so skin tone stays the person's own
  const fy=[];for(let i=0;i<n;i+=3)if(skin[i]>.7)fy.push(y[i]);
  if(fy.length>50){const m=median(fy);let g=1;if(m<.4)g=Math.max(.6,Math.log(m+(.48-m)*.7)/Math.log(m));else if(m>.84)g=Math.min(1.4,Math.log(.8)/Math.log(m));
    if(Math.abs(g-1)>.04){for(let i=0;i<n;i++){const o=y[i],t=Math.pow(clamp(o,0,1),g);const w=a?a[i]:1;y[i]=o+(t-o)*w;const s=1+((o>.02?t/o:1)-1)*.6*w;u[i]*=s;v[i]*=s}notes.push(g<1?'Yorug\'lik oshirildi':'Yorug\'lik pasaytirildi')}}
  // size
  const up=clamp(1200/Math.max(W,H),1,3);if(up>1.15){const w=Math.round(W*up),h=Math.round(H*up);y=lanczos(y,W,H,w,h);u=lanczos(u,W,H,w,h);v=lanczos(v,W,H,w,h);if(a)a=lanczos(a,W,H,w,h);W=w;H=h;n=W*H;if(up>1.4)notes.push('O\'lchami kattalashtirildi')}
  await tick();
  // sharpness: unsharp mask held inside the local range, so no halos or invented texture
  const soft=clamp((.30-M.sharp)/.16,0,1)*(sig>.03?.6:1);
  if(soft>.05){const r=Math.max(1,Math.round(f.w*(up>1.15?up:1)*.009)),b1=box(box(y,W,H,r),W,H,r),amt=.5+1.1*soft,o=new Float32Array(n);
    for(let Y0=0;Y0<H;Y0++)for(let X=0;X<W;X++){const i=Y0*W+X;let lo=1,hi=0;for(let q=-r;q<=r;q+=r)for(let z=-r;z<=r;z+=r){const j=clamp(Y0+q,0,H-1)*W+clamp(X+z,0,W-1);if(y[j]<lo)lo=y[j];if(y[j]>hi)hi=y[j]}
      const d=y[i]-b1[i],e=Math.abs(d)<.004?0:d;o[i]=clamp(y[i]+amt*e,lo-.02,hi+.02)}
    y=o;notes.push('Tiniqligi oshirildi')}
  const out=mk(W,H),g=ctx(out),im=g.createImageData(W,H),d=im.data;
  for(let i=0,j=0;i<n;i++,j+=4){const L=y[i],r=L+v[i],b=L+u[i],gr=(L-.299*r-.114*b)/.587;let q=a&&a[i]<.004;d[j]=q?255:r*255;d[j+1]=q?255:gr*255;d[j+2]=q?255:b*255;d[j+3]=255}
  g.putImageData(im,0,0);
  const poor=facePx<85||M.sharp<.175;
  return{canvas:out,level:poor?'poor':notes.length?'fixed':'good',notes,metrics:{facePx:Math.round(facePx),sharp:+M.sharp.toFixed(3),noise:+sig.toFixed(4),white:+white.toFixed(2)}}}

window.Rasm={improve,load};
})();
