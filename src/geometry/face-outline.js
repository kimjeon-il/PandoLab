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
