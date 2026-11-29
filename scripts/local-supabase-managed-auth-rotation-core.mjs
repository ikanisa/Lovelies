/** Fingerprints retained by existing private deployment lifecycle gates. */
import {createHash} from 'node:crypto';

export const digest = value=>createHash('sha256').update(value).digest('hex');
const fail = code=>{throw Error(code);};
export function decodeKey(value){
 if(typeof value!=='string'||!value||value.length>48||!/^[A-Za-z0-9_+/=-]+$/.test(value))return fail('rotation_key_invalid');
 let bytes;try{bytes=Buffer.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),'binary');}catch{return fail('rotation_key_invalid');}
 if(bytes.length!==32){bytes.fill(0);return fail('rotation_key_invalid');}return bytes;
}
export const keyFingerprint=value=>{const key=decodeKey(value);try{return digest(key);}finally{key.fill(0);}};
