export function writeWordPlanes(bytes, length, i, word) {
  bytes[i] = word;
  bytes[i + length] = word >>> 8;
  bytes[i + length * 2] = word >>> 16;
  bytes[i + length * 3] = word >>> 24;
}

export function readWordPlanes(bytes, length, i) {
  return bytes[i] | (bytes[i + length] << 8) | (bytes[i + length * 2] << 16) | (bytes[i + length * 3] << 24);
}

// Signed index differences, split into byte planes before gzip.
export function writeMeshIndices(indexBytes,indices) {
  const indexCount = indices.length;
  let previous = 0;
  for (let i = 0; i < indexCount; i++) {
    const delta = (indices[i] - previous) | 0;
    writeWordPlanes(indexBytes, indexCount, i, (delta << 1) ^ (delta >> 31));
    previous = indices[i];
  }
}

export function readMeshIndices(indexBytes,indices,count) {
  const indexCount = indices.length;
  let previous = 0;
  for (let i = 0; i < indexCount; i++) {
    const word = readWordPlanes(indexBytes, indexCount, i);
    previous = (previous + ((word >>> 1) ^ -(word & 1))) >>> 0;
    if (previous >= count) throw Error('Invalid globe mesh');
    indices[i] = previous;
  }
}
