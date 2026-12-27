
export function faceCoordinate(value){
  if(typeof value==='number')return value;
  const [n,d='1']=value.split('/');
  // Round a rational intersection once. Dividing two already rounded
  // Numbers can put a shared junction on the opposite side of a line.
  const x=BigInt(n),y=BigInt(d);
  if(!x)return 0;
  const a=x<0n?-x:x;
  const shift=BigInt(53+y.toString(2).length-a.toString(2).length);
  const scale=(a<<shift)>=y*(1n<<53n)?shift-1n:shift;
  const scaled=a<<scale;
  let q=scaled/y;
  const rest=(scaled%y)*2n;
  if(rest>y||(rest===y&&q%2n))q++;
  return Number(x<0n?-q:q)*2**-Number(scale);
}

export function inspectionPageLookup(pages){
  let page;
  return i=>{
    if(!page||i<page.start||i>=page.start+page.rowCount){
      let lo=0,hi=pages.length;
      while(lo+1<hi){
        const mid=(lo+hi)>>1;
        if(pages[mid].start<=i)lo=mid;
        else hi=mid;
      }
      page=pages[lo];
    }
    return page&&i>=page.start&&i<page.start+page.rowCount?page:undefined;
  };
}

export function inspectionVertex(pages){
  const find=inspectionPageLookup(pages.map(({start,rows})=>({start,rows,rowCount:rows.length})));
  return i=>{
    const page=find(i);
    return page?.rows[i-page.start];
  };
}

// Nonnegative offsets address the shared vertex array. Negative offsets are
// limited to explicitly reviewed display-only junctions.
export function indexedCoordinates(shape,vertex){
  return shape.rings.map(polygon=>polygon.map(ring=>{
    if(ring.length<3)throw Error('Short stored inspection ring');
    const path=ring.map(i=>{
      const point=i<0?shape.repairs[-1-i]:vertex(i);
      if(!Number.isSafeInteger(i)||!Array.isArray(point)||point.length!==2)throw Error('Unknown inspection vertex');
      return point.map(faceCoordinate);
    });
    path.push(path[0]);
    return path;
  }));
}

// Signed, one-based arc references keep shared vertices in a single table.
export function outlineCoordinates(polygons,arcs){
  return polygons.map(polygon=>polygon.map(ring=>{
    const points=[];
    for(const ref of ring){
      const path=arcs[Math.abs(ref)-1];
      for(let i=0;i<path.length-1;i++)points.push(path[ref>0?i:path.length-1-i]);
    }
    points.push(points[0]);
    return points;
  }));
}
