// The startup appearance changes only the canonical country color.
export const INITIAL_GLOBE_PULSE_MS=2600;
export function initialGlobeLandColor(elapsedMs,reducedMotion=false){
  const light=reducedMotion ? .5 : (1-Math.cos(2*Math.PI*elapsedMs/INITIAL_GLOBE_PULSE_MS))/2;
  const gray=Math.round(224+17*light).toString(16).padStart(2,'0');
  return '#'+gray.repeat(3);
}

export const neutralGlobeLandColor=initialGlobeLandColor(0,true);

// The steepest part of the cosine moves 17π levels per cycle of time.
// Bound one submitted step to one gray level and discard any missed time.
const maxStepMs=INITIAL_GLOBE_PULSE_MS/(17*Math.PI);
export function nextInitialGlobePulse(previous,now,reducedMotion=false){
  const step=previous?Math.min(maxStepMs,Math.max(0,now-previous.time)):0;
  const phase=reducedMotion?INITIAL_GLOBE_PULSE_MS/4:
    ((previous?.phase??0)+step)%INITIAL_GLOBE_PULSE_MS;
  return {time:now,phase,color:initialGlobeLandColor(phase,reducedMotion)};
}
