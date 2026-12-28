import {readPages} from '../analytic-role-snapshot.js';

// Structured cloning of a typed array drops its custom properties.
self.onmessage=async({data})=>{
 const saved=await readPages(null,null,data);
 const rows=saved?.world?.rows??saved?.previous?.rows;
 const strokes=rows?.strokes;
 const buffers=rows?[rows.buffer]:[];
 if(strokes)for(const cell of strokes.cells)buffers.push(cell.rows.buffer);
 self.postMessage({saved,strokes},buffers);
};
