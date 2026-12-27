// Above the consecutive integer range, use successive IEEE-754 bit
// patterns. Coordinates remain ordinary floats. No NaNs or subnormals.
const addressBits=new Uint32Array(1),addressValue=new Float32Array(addressBits.buffer);
export function encodeVectorAddress(n){
 if(n<16777216)return n;
 addressBits[0]=0x4b800000+n-16777216;
 return addressValue[0];
}
export function decodeVectorAddress(v){
 if(v<16777216)return v;
 addressValue[0]=v;
 return addressBits[0]-0x4b800000+16777216;
}
