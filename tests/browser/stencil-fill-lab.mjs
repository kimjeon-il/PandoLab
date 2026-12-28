// Playwright-only experiment. No application import, persisted map or build step.
export function instrumentViewer(code) {
  const hook = (anchor, replacement) => {
    if (code.split(anchor).length !== 2) throw Error('Unexpected Viewer bundle at '+anchor);
    code=code.replace(anchor,()=>replacement);
  };
  const plan='entry.strokePlan=createVectorStrokeGpuPlan(THREE,source2,uniforms,strokeResources,strokeResidentBytes,a.pagedRows?.arenaId);';
  hook(plan,plan+'window.fillLab.register(entry.strokePlan,THREE,source2);');
  const frame='renderer.setRenderTarget(target);renderer.render(scene,camera);if(c.moving)markStage("fill-labels",drawStarted)';
  hook(frame,'renderer.setRenderTarget(target);window.fillLab.render(renderer,scene,camera,worldAtlas,c,cacheBudget.totalRenderBytes,projected);if(c.moving)markStage("fill-labels",drawStarted)');
  hook('if(canStroke)drawnDirect=', 'window.fillLab.startFrame(renderer,c);if(canStroke)drawnDirect=');
  hook('noteFlight(c,drawStarted,','window.fillLab.endFrame(renderer);noteFlight(c,drawStarted,');
  hook('cadence.gestureFrames++;','window.fillLab.completed(lastFencePoll,cadence.lastInputToGpuMs);cadence.gestureFrames++;');
  return code;
}

export function installLab(mode) {
  const plans=new WeakMap(),samples=[],pending=[],stats={};
  let current,latest,variant=mode,enabled=false,gesture=null,frame=null;
  window.addEventListener('webglcontextlost',()=>{
    current?.dispose();current=null;latest=null;pending.length=0;
    enabled=false;gesture=null;frame=null;
  },true);
  const now=()=>performance.now();
  function measure(gl,name,work){
    const ext=enabled&&gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const q=ext&&gl.createQuery();
    if(q)gl.beginQuery(ext.TIME_ELAPSED_EXT,q);
    const start=now();
    try {work();}
    finally{
      const row={name,cpu:now()-start};
      samples.push(row);
      if(q){gl.endQuery(ext.TIME_ELAPSED_EXT);pending.push({q,row});}
    }
  }
  function poll(gl){
    const ext=gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if(!ext)return;
    const disjoint=gl.getParameter(ext.GPU_DISJOINT_EXT);
    for(let i=pending.length-1;i>=0;i--){
      const {q,row}=pending[i];
      if(!disjoint&&!gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE))continue;
      if(!disjoint)row.gpu=gl.getQueryParameter(q,gl.QUERY_RESULT)/1e6;
      gl.deleteQuery(q);pending.splice(i,1);
    }
  }

  // Group the unfiltered slot pairs, before owner/selection-dependent hiding.
  // Closed chains have even endpoint multiplicity. The XOR is only a rejection
  // test. The benchmark also checks the output against the exact source shader.
  function group(source){
    const faces=new Map();
    for(const {rows,hydro} of source.cells)if(!hydro){
      for(let i=0;i<rows.length;i+=9)if(rows[i+8]===0){
        for(let j=i+6;j<=i+7;j++){
          const id=rows[j];
          if(!id)continue;
          let f=faces.get(id);
          if(!f){f={id,n:0,offset:0,b:[1,1,1,-1,-1,-1],xor:[0,0,0]};faces.set(id,f);}
          f.n++;
        }
      }
    }
    for(const f of faces.values())f.edges=new Float32Array(f.n*6);
    for(const {rows,hydro} of source.cells)if(!hydro){
      const bits=new Uint32Array(rows.buffer,rows.byteOffset,rows.length);
      for(let i=0;i<rows.length;i+=9)if(rows[i+8]===0){
        for(let j=i+6;j<=i+7;j++){
          const f=faces.get(rows[j]);if(!f)continue;
          for(let k=0;k<6;k++){
            const v=rows[i+k],d=k%3;
            f.edges[f.offset++]=v;f.xor[d]^=bits[i+k];
            f.b[d]=Math.min(f.b[d],v);f.b[d+3]=Math.max(f.b[d+3],v);
          }
        }
      }
    }
    return [...faces.values()];
  }
  function build(T,source,mesh,c,budget,projected) {
    const start=now(),faces=group(source);
    const bytes=faces.reduce((sum,f)=>sum+f.edges.byteLength,0);
    const area=c.width*c.height;
    if(projected+area*12+bytes>budget)throw Error('Stencil exceeds target budget');
    const rt=new T.WebGLRenderTarget(c.width,c.height,{stencilBuffer:true,depthBuffer:true,
      minFilter:T.NearestFilter,magFilter:T.NearestFilter,generateMipmaps:false});
    const maskScene=new T.Scene(),base=mesh.material,u=base.uniforms;
    const projection=`
      uniform vec3 eye,right,up,forward;
      uniform vec2 viewportSize,screenCenter;
      uniform float focal,dpr;
      attribute vec3 a,b;
      vec2 projectPoint(vec3 p){
        vec3 r=p-eye;
        return screenCenter+vec2(dot(r,right),-dot(r,up))*focal/dot(r,forward);
      }
      vec4 clipPoint(vec2 p){return vec4(p/viewportSize*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);}
    `;
    const opts={depthTest:false,depthWrite:false,side:T.DoubleSide,blending:T.NoBlending,toneMapped:false};
    const zero='void main(){gl_FragColor=vec4(0.);}';
    const fan=new T.ShaderMaterial({...opts,uniforms:u,colorWrite:false,stencilWrite:true,
      stencilFunc:T.AlwaysStencilFunc,stencilZPass:T.InvertStencilOp,stencilWriteMask:1,
      vertexShader:projection+`void main(){
        vec2 p=position.x==0.?projectPoint(a):position.x==1.?projectPoint(b):position.yz;
        gl_Position=clipPoint(p);
      }`,fragmentShader:zero});
    const cover=new T.ShaderMaterial({...opts,stencilWrite:true,stencilFunc:T.NotEqualStencilFunc,
      stencilFuncMask:1,stencilRef:0,stencilZPass:T.ZeroStencilOp,
      vertexShader:`attribute float slot;varying float face;
        void main(){face=slot;gl_Position=vec4(position.xy,0.,1.);}`,
      fragmentShader:`varying float face;void main(){
        gl_FragColor=vec4(mod(face,256.),mod(floor(face/256.),256.),floor(face/65536.),255.)/255.;}`});
    // Erase a conservative strip to force the exact classifier for edge pixels,
    // including the extra settled AA samples and narrow holes.
    const guard=new T.ShaderMaterial({...opts,uniforms:u,vertexShader:projection+`
      void main(){
        vec2 p=projectPoint(a),q=projectPoint(b),v=q-p;
        vec2 axis=length(v)>0.000001?normalize(v):vec2(1.,0.);
        vec2 pixel=mix(p,q,position.x)+(axis*(position.x*2.-1.)+vec2(-axis.y,axis.x)*position.y)*2./dpr;
        gl_Position=clipPoint(pixel);
      }`,fragmentShader:zero});
    function add(g,m){
      const obj=new T.Mesh(g,m);obj.frustumCulled=false;maskScene.add(obj);return obj;
    }
    function createMeshes(f){
      const buf=new T.InstancedInterleavedBuffer(f.edges,6,1);
      function shape(pos,mat){
        const g=new T.InstancedBufferGeometry();
        g.setAttribute('position',new T.BufferAttribute(Float32Array.from(pos),3));
        g.setAttribute('a',new T.InterleavedBufferAttribute(buf,3,0));
        g.setAttribute('b',new T.InterleavedBufferAttribute(buf,3,3));
        g.instanceCount=f.n;return add(g,mat);
      }
      f.tri=shape([0,0,0,1,0,0,2,0,0],fan);
      f.strip=shape([0,-1,0,1,-1,0,0,1,0,1,-1,0,1,1,0,0,1,0],guard);
      f.strip.renderOrder=1e7;
    }
    const mat=new T.ShaderMaterial({vertexShader:base.vertexShader,fragmentShader:base.fragmentShader,
      uniforms:{...u,trialId:{value:rt.texture}},defines:base.defines,depthWrite:base.depthWrite,depthTest:base.depthTest,
      side:base.side,blending:base.blending,transparent:base.transparent,toneMapped:base.toneMapped});
    mat.fragmentShader=base.fragmentShader.replace('vec4 vectorLookRoot(vec4 p){',
      'uniform sampler2D trialId;vec4 vectorLookRoot(vec4 p){').replace('if(k>=vectorLayers)break;',`
      if(k>=vectorLayers)break;
      if(k==0){
        vec4 saved=texelFetch(trialId,ivec2(gl_FragCoord.xy),0);
        if(saved.a>.5){ids.x=dot(round(saved.rgb*255.),vec3(1.,256.,65536.));continue;}
      }`);
    if(!mat.fragmentShader.includes('saved.a'))throw Error('Unexpected shader');
    // Verify slot identity, independently of country color, stripes or labels.
    const check=new T.ShaderMaterial({...opts,uniforms:mat.uniforms,vertexShader:mat.vertexShader,
      fragmentShader:mat.fragmentShader.replace('gl_FragColor=vec4(background,1.0);','gl_FragColor=vec4(0.);').replace('vec4 ids=vectorLookRoot(center);',`
        vec4 ids=vectorLookRoot(center);
        if(center.x<0.){gl_FragColor=vec4(0.);return;}
        vec4 originalRoots=rootRow(int(center.y)*90+int(center.x));
        float exactId=originalRoots.x==-1.?-1.:float(queryProgram(addressOf(originalRoots[0]),center.zw,center.xy));
        gl_FragColor=vec4(1.,abs(exactId-ids.x)>.5?1.:0.,exactId>0.?1.:0.,1.);return;`)});
    const batches=[];
    Object.assign(stats,{buildMs:now()-start,bytes,faces:faces.length,open:faces.filter(f=>f.xor.some(Boolean)).length,
      extraTargetBytes:8*area,budget,projected});
    const dot=(x,y,z,v)=>x*v[0]+y*v[1]+z*v[2];
    function prepare(ctx){
      const {eye,right,up,forward,center,focal}=ctx.camera.frame,w=ctx.viewportWidth,h=ctx.viewportHeight;
      const groups=[];
      let drawn=0,edges=0;
      for(const f of faces){
        if(f.tri)f.tri.visible=f.strip.visible=false;
        if(f.xor.some(Boolean)||f.n<3)continue;
        let l=w,t=h,r=0,b=0,safe=true;
        for(let i=0;i<8;i++){
          const x=f.b[(i&1)*3],y=f.b[1+((i>>1)&1)*3],z=f.b[2+((i>>2)&1)*3];
          if(dot(x,y,z,eye)<1.00001){safe=false;break;}
          const dx=x-eye[0],dy=y-eye[1],dz=z-eye[2],d=dot(dx,dy,dz,forward);
          if(d<=0){safe=false;break;}
          const u=center[0]+dot(dx,dy,dz,right)*focal/d,v=center[1]-dot(dx,dy,dz,up)*focal/d;
          l=Math.min(l,u);r=Math.max(r,u);t=Math.min(t,v);b=Math.max(b,v);
        }
        if(!safe||l>=w||t>=h||r<=0||b<=0)continue;
        // Avoid spending two draws on regions smaller than a 32x32 device tile.
        // Their coverage still goes through the exact vector classifier.
        if((r-l)*(b-t)*ctx.dpr*ctx.dpr<1024||Math.min(r-l,b-t)*ctx.dpr<6)continue;
        if(!f.tri)createMeshes(f);
        l=Math.max(0,l-1);t=Math.max(0,t-1);r=Math.min(w,r+1);b=Math.min(h,b+1);
        let j=groups.findIndex(g=>g.every(o=>o.r<l||o.l>r||o.b<t||o.t>b));
        if(j<0){j=groups.length;groups.push([]);}
        groups[j].push({l,t,r,b,id:f.id});
        f.tri.visible=f.strip.visible=true;f.tri.renderOrder=2*j;
        const attr=f.tri.geometry.attributes.position;
        attr.setXYZ(2,2,(l+r)/2,(t+b)/2);attr.needsUpdate=true;
        drawn++;edges+=f.n;
      }
      for(const batch of batches)batch.visible=false;
      groups.forEach((g,j)=>{
        if(!batches[j]||batches[j].geometry.attributes.position.count<g.length*6){
          if(batches[j]){maskScene.remove(batches[j]);batches[j].geometry.dispose();}
          const geom=new T.BufferGeometry(),n=Math.max(16,2*g.length)*6;
          geom.setAttribute('position',new T.BufferAttribute(new Float32Array(n*3),3));
          geom.setAttribute('slot',new T.BufferAttribute(new Float32Array(n),1));
          batches[j]=add(geom,cover);
        }
        const obj=batches[j],geom=obj.geometry,{position,slot}=geom.attributes;
        obj.visible=true;obj.renderOrder=2*j+1;let at=0;
        for(const {l,t,r,b,id} of g)for(const k of [0,1,2,2,1,3]){
          position.setXYZ(at,2*(k&1?r:l)/w-1,1-2*(k&2?b:t)/h,0);
          slot.setX(at++,id);
        }
        position.needsUpdate=slot.needsUpdate=true;geom.setDrawRange(0,at);
      });
      Object.assign(stats,{drawn,edges,calls:drawn*2+groups.length,groups:groups.length,extraTargetBytes:8*ctx.width*ctx.height});
    }
    return {base,rt,mat,check,prepare,maskScene,dispose(){
      for(const child of maskScene.children)child.geometry.dispose();
      for(const m of [mat,check,cover,guard,fan,rt])m.dispose();
    }};
  }
  function render(renderer,scene,camera,atlas,c,budget,projected){
    const target=renderer.getRenderTarget(),plan=atlas?.directStrokeIdentity(),info=plans.get(plan);
    const gl=renderer.getContext();
    if(!info){renderer.render(scene,camera);return;}
    if(enabled)poll(gl);
    const mesh=atlas.mesh,base=mesh.material;
    const draw=which=>{
      const run=()=>{if(which==='B'){
        if(current?.plan!==plan){
          current?.dispose();
          current={plan,...build(info.T,info.source,mesh,c,budget,projected)};
        }
        const {rt,mat,maskScene,prepare}=current;
        rt.setSize(c.width,c.height);prepare(c);
        const clear=renderer.getClearColor(new info.T.Color()),alpha=renderer.getClearAlpha();
        const auto=renderer.autoClear;
        try{
          renderer.autoClear=false;renderer.setRenderTarget(rt);renderer.setClearColor(0,0);
          renderer.clear(true,true,true);renderer.render(maskScene,camera);
        }finally{
          renderer.setRenderTarget(target);renderer.setClearColor(clear,alpha);renderer.autoClear=auto;
        }
        mesh.material=mat;
      }
      try{renderer.render(scene,camera);}finally{mesh.material=base;}};
      run();
    };
    draw(variant);
    latest={draw,renderer,gl,target,c,mesh,info,camera};
  }
  function compare(save){
    const {draw,renderer,target,c,info,mesh,camera}=latest;
    const t=renderer.getRenderTarget(),n=c.width*c.height;
    const read=rt=>{
      const data=rt.texture.type===info.T.HalfFloatType?new Uint16Array(n*4):new Uint8Array(n*4);
      renderer.readRenderTargetPixels(rt,0,0,c.width,c.height,data);return data;
    };
    renderer.setRenderTarget(target);
    try{
      draw('A');const a=read(target);draw('B');const b=read(target),ids=read(current.rt);
      let changed=0,fast=0,nonzero=0;
      for(let i=0;i<a.length;i+=4){
        if(a[i]||a[i+1]||a[i+2])nonzero++;
        if(ids[i+3])fast++;
        if(a[i]!==b[i]||a[i+1]!==b[i+1]||a[i+2]!==b[i+2]||a[i+3]!==b[i+3])changed++;
      }
      const out={...stats,changed,fast,n,nonzero,w:c.width,h:c.height,view:c.camera.view};
      const inspection=new info.T.Scene();
      const obj=new info.T.Mesh(mesh.geometry,current.check);obj.frustumCulled=false;
      inspection.add(obj);renderer.render(inspection,camera);
      const verify=read(target);
      out.badIds=out.disk=out.land=0;
      const wrong=new Map();
      for(let i=0;i<verify.length;i+=4){
        if(verify[i])out.disk++;if(verify[i+1]){
          out.badIds++;
          const slot=ids[i]+256*ids[i+1]+65536*ids[i+2];
          wrong.set(slot,1+(wrong.get(slot)??0));
        }if(verify[i+2])out.land++;
      }
      if(wrong.size)out.mismatchSlots=[...wrong].sort((a,b)=>b[1]-a[1]).slice(0,6);
      if(!out.disk)throw Error('No verification pixels');
      if(save){
        const canvas=document.createElement('canvas');canvas.width=c.width;canvas.height=c.height;
        const ctx=canvas.getContext('2d'),im=ctx.createImageData(c.width,c.height);
        const rgb=x=>Math.round(255*(x<=.0031308?12.92*x:1.055*Math.pow(x,1/2.4)-.055));
        const linear=a instanceof Uint16Array?x=>info.T.DataUtils.fromHalfFloat(x):x=>x/255;
        for(const [name,data] of [['A',a],['B',b],['diff',null],['mask',ids]]){
          for(let i=0;i<n;i++){
            const j=((c.height-1-Math.floor(i/c.width))*c.width+i%c.width)*4;
            const k=i*4;
            for(let d=0;d<3;d++)im.data[j+d]=!data?(a[k+d]!==b[k+d]?255:0):
              data===ids?(ids[k+3]?[16,220,148][d]:[20,30,40][d]):rgb(linear(data[k+d]));
            im.data[j+3]=255;
          }
          ctx.putImageData(im,0,0);out[name]=canvas.toDataURL().split(',')[1];
        }
      }
      return out;
    }finally{draw(variant);renderer.setRenderTarget(t);}
  }
  window.fillLab={register:(p,T,source)=>plans.set(p,{T,source}),render,compare,stats,
    startFrame(renderer,c){
      if(!gesture||!c.moving)return;
      const gl=renderer.getContext(),ext=gl.getExtension('EXT_disjoint_timer_query_webgl2');
      if(!ext)return;
      poll(gl);
      frame={q:gl.createQuery(),row:{name:variant},start:now()};
      gl.beginQuery(ext.TIME_ELAPSED_EXT,frame.q);
    },
    endFrame(renderer){
      if(!frame)return;
      const gl=renderer.getContext();
      gl.endQuery(gl.getExtension('EXT_disjoint_timer_query_webgl2').TIME_ELAPSED_EXT);
      frame.row.cpu=now()-frame.start;
      samples.push(frame.row);pending.push(frame);frame=null;
    },
    completed(t,lag){if(gesture){gesture.times.push(t);gesture.lag??=lag;}},
    motion(v){variant=v;gesture={times:[]};samples.length=0;enabled=true;},
    async finish(){const data=gesture;gesture=null;data.rows=await this.stop();return data;},
    setMode(v){variant=v;},begin(){samples.length=0;enabled=true;},
    async stop(){
      enabled=false;
      for(let i=0;pending.length&&i<100;i++){poll(latest.gl);if(pending.length)await new Promise(r=>setTimeout(r,16));}
      return samples;
    },
    async bench(reps){
      const {renderer,draw,target,gl}=latest;
      const t=renderer.getRenderTarget();renderer.setRenderTarget(target);
      try{
        for(let i=0;i<reps;i++){
          for(const v of i%2?['B','A']:['A','B']){
            measure(gl,v,()=>draw(v));
            gl.flush();
          }
        }
      }finally{draw(variant);renderer.setRenderTarget(t);}
    }
  };
}
