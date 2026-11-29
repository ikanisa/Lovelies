import { AuthenticatedService } from './service-fetcher.ts';
import { ApiError } from './types.ts';

const CONTRACT = 'openface-app-identification-v1';
const APP = 'lovelies';
const PATH = '/internal/app-identification/v1';
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const MAX_REFERENCES = 256;
const limits = Object.freeze({requestBytes:1_048_576,responseBytes:4096});

export type IdentificationReference = Readonly<{ subjectId:string; embedding:readonly number[] }>;
export type IdentificationDecision =
  | Readonly<{status:'match'; subjectId:string}>
  | Readonly<{status:'no_match'|'ambiguous'}>;

const validVector = (value: readonly number[]):boolean =>
  Array.isArray(value)&&value.length===128&&Array.from(value).every(
    coordinate=>typeof coordinate==='number'&&Number.isFinite(coordinate)&&coordinate>=-2&&coordinate<=2,
  );

export class LoveliesIdentificationClient {
  private readonly transport:AuthenticatedService;
  private readonly origin:URL;

  constructor(origin:string, secret:string, fetcher:typeof fetch=fetch, timeoutMs=8_000) {
    this.origin=new URL(origin);
    if(this.origin.protocol!=='https:'||this.origin.pathname!=='/'||!/^[-_a-zA-Z0-9]{43,128}$/.test(secret))
      throw new Error('An approved private OpenFace HTTPS origin and dedicated server credential are required');
    this.transport=new AuthenticatedService(this.origin.href,secret,fetcher,timeoutMs,limits);
  }

  /** Only a backend caller may assemble the complete, currently eligible app population.
   * The returned ID is not a session, and the caller must recheck profile authorization. */
  async identify({fingerprint,query,references,signal}:Readonly<{
    fingerprint:string;query:readonly number[];references:readonly IdentificationReference[];signal?:AbortSignal;
  }>):Promise<IdentificationDecision> {
    if(!FINGERPRINT.test(fingerprint)||!validVector(query)||!Array.isArray(references)||references.length>MAX_REFERENCES||
       Array.from(references).some(ref=>!ref||!IDENTIFIER.test(ref.subjectId)||!validVector(ref.embedding)))
      throw new ApiError(503,'identification_inputs_not_ready');
    const requestId=crypto.randomUUID();
    const eligible=new Set(references.map(ref=>ref.subjectId));
    const body=JSON.stringify({contract:CONTRACT,app_id:APP,request_id:requestId,processing_fingerprint:fingerprint,query,
      references:references.map(ref=>({app_id:APP,subject_id:ref.subjectId,processing_fingerprint:fingerprint,embedding:ref.embedding}))});
    let response:Response|undefined;
    try {
      response=await this.transport.fetch(new URL(PATH,this.origin),{
        method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body,signal,
      });
      if(response.status!==200||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??''))
        throw new Error('unavailable');
      const match=await response.json();
      if(!match||typeof match!=='object'||Array.isArray(match)||match.contract!==CONTRACT||match.app_id!==APP||match.request_id!==requestId)
        throw new Error('invalid_binding');
      const keys=Object.keys(match).sort().join(',');
      if(match.status==='match'&&keys==='app_id,contract,request_id,status,subject_id'&&typeof match.subject_id==='string'&&eligible.has(match.subject_id))
        return {status:'match',subjectId:match.subject_id};
      if((match.status==='no_match'||match.status==='ambiguous')&&keys==='app_id,contract,request_id,status')
        return {status:match.status};
      throw new Error('invalid_result');
    } catch {
      throw new ApiError(503,'identification_unavailable');
    } finally {
      if(response?.body&&!response.body.locked)void response.body.cancel().catch(()=>{});
    }
  }
}
