import type { ManagedAuthProvider, ManagedTokens } from './managed-auth-provider.ts';
import type { RestoreJournalClient } from './restore-journal.ts';
import { claimManagedSignup } from './managed-auth-signup-fence.ts';
import { ApiError, digest, stable, uuid, type Database } from './types.ts';

type Scope = { id: string; account_id: string; incarnation_id: string; auth_user_id: string; auth_session_id: string };
type Row = {
  id: string; account_id: string; incarnation_id: string; local_session_id: string|null;
  auth_user_id: string|null; auth_session_id: string|null; state: string; ciphertext: string|null; iv: string|null;
  tokens_expires_at: number|null; retire_after: number; operation: string;
};
type Config = Readonly<{
  environment: 'test'; db: Database; now: () => number;
  provider: Pick<ManagedAuthProvider,'signUp'>; journal: RestoreJournalClient; key: string; signingSecrets?: readonly string[];
}>;
const fail = (code = 'managed_auth_custody_unavailable'): never => { throw new ApiError(503,code); };
const encoder = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
function bytes(value: string, size: number): Uint8Array<ArrayBuffer> {
  if(!value||value.length>Math.ceil(size*4/3)||!/^[A-Za-z0-9_-]+$/.test(value))return fail('managed_auth_credential_invalid');
  let result: Uint8Array<ArrayBuffer>;
  try{result=Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}
  catch{return fail('managed_auth_credential_invalid');}
  if(result.length>size||b64(result)!==value){result.fill(0);return fail('managed_auth_credential_invalid');}
  return result;
}
const aad = (scope: Scope) => encoder.encode(stable({ protocol:'lovelies-managed-auth-custody-v1',
  id:scope.id,account_id:scope.account_id,incarnation_id:scope.incarnation_id,auth_user_id:scope.auth_user_id,auth_session_id:scope.auth_session_id }));
async function importKey(raw: string, signing: readonly string[]): Promise<CryptoKey> {
  if(signing.includes(raw))return fail('managed_auth_encryption_configuration');
  const key=bytes(raw,32);
  try{
    if(key.length!==32)return fail('managed_auth_encryption_configuration');
    for(const alternative of signing){
      const compared=encoder.encode(alternative);
      try {
        if(compared.length===32&&key.every((byte,index)=>byte===compared[index]))return fail('managed_auth_encryption_configuration');
      } finally {compared.fill(0);}
    }
    return await crypto.subtle.importKey('raw',key,'AES-GCM',false,['encrypt','decrypt']);
  }finally{key.fill(0);}
}
function validated(tokens: ManagedTokens): ManagedTokens {
  uuid(tokens.user_id);uuid(tokens.session_id);
  if(typeof tokens.access_token!=='string'||!tokens.access_token.length||tokens.access_token.length>16_384||
    typeof tokens.refresh_token!=='string'||tokens.refresh_token.length<12||tokens.refresh_token.length>4096||
    !Number.isSafeInteger(tokens.expires_at)||tokens.expires_at<=0)return fail('managed_auth_credential_invalid');
  return { user_id:tokens.user_id,session_id:tokens.session_id,access_token:tokens.access_token,
    refresh_token:tokens.refresh_token,expires_at:tokens.expires_at };
}
async function seal(key: CryptoKey, scope: Scope, input: ManagedTokens): Promise<{ciphertext:string;iv:string}> {
  const tokens=validated(input),iv=crypto.getRandomValues(new Uint8Array(12)),plain=encoder.encode(JSON.stringify(tokens));
  if(plain.length>24560){plain.fill(0);return fail('managed_auth_credential_invalid');}
  try{return {ciphertext:b64(new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(scope)},key,plain))),iv:b64(iv)};}
  finally{plain.fill(0);iv.fill(0);}
}
async function verifySeal(key: CryptoKey, row: Row): Promise<void> {
  if(!row.auth_user_id||!row.auth_session_id||!row.ciphertext||!row.iv)return fail('managed_auth_credential_invalid');
  const iv=bytes(row.iv,12),cipher=bytes(row.ciphertext,24576);
  let plain:Uint8Array|undefined;
  try{
    if(iv.length!==12)return fail('managed_auth_credential_invalid');
    plain=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad({
      ...row,auth_user_id:row.auth_user_id,auth_session_id:row.auth_session_id})},key,cipher));
    const tokens=validated(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain)));
    if(tokens.user_id!==row.auth_user_id||tokens.session_id!==row.auth_session_id||tokens.expires_at!==row.tokens_expires_at)
      return fail('managed_auth_credential_invalid');
  }catch{return fail('managed_auth_credential_invalid');}
  finally{plain?.fill(0);cipher.fill(0);iv.fill(0);}
}
async function databaseLineage(db: Database) {
  return await db.one<{database_id:string;incarnation_id:string}>('SELECT database_id,incarnation_id FROM restore_control WHERE singleton=1')??fail();
}
const lineage=async (db:Database)=>(await databaseLineage(db)).incarnation_id;
async function present(db: Database,row: Row,instant: number): Promise<boolean> {
  return !!row.auth_user_id&&!!row.auth_session_id&&
    (await db.one<{current:boolean}>('SELECT managed_auth_session_current(?,?,?) AS current',row.auth_user_id,row.auth_session_id,instant))?.current===true;
}

/** Internal opt-in qualification lane. An independent journal remembers
 * non-idempotent dispatch even if the SQL reservation row is later lost. */
export async function createSyntheticManagedAuthCustody(config: Config) {
  if(config.environment!=='test')return fail('managed_auth_qualification_only');
  const {db,now,provider}=config,key=await importKey(config.key,config.signingSecrets??[]);
  const read = (id:string) => db.one<Row>('SELECT * FROM managed_auth_bindings WHERE id=?',id);
  const prepareRow = async (row:Row|null,account:string):Promise<string> => {
    if(!row||row.account_id!==account||row.operation!=='signup'||row.state!=='prepared'||
      row.retire_after<=now()||(row.tokens_expires_at??0)<=now()||row.incarnation_id!==await lineage(db)||!await present(db,row,now()))
      return fail('managed_auth_preparation_unavailable');
    await verifySeal(key,row);
    return row.id;
  };
  return Object.freeze({
    async prepareAnonymousSignup(account:string,attempt:string):Promise<string> {
      db.requireTransactionBoundary();uuid(account);uuid(attempt);
      const marker=await digest(stable({protocol:'managed-auth-signup-v1',account,attempt}));
      const selection=await db.transaction(async()=>{
        const prior=await db.one<Row>('SELECT * FROM managed_auth_bindings WHERE creation_marker=?',marker);
        if(prior)return {existing:prior};
        // A fresh key is not a safe way past a pending, uncertain or already
        // bound first signup. Refresh and retirement are distinct operations.
        if(await db.one(`SELECT id FROM managed_auth_bindings WHERE account_id=? AND operation='signup'
          AND state<>'retired' LIMIT 1`,account))return fail('managed_auth_signup_already_reserved');
        const owner=await db.one<{identity_state:string;disabled_at:number|null}>('SELECT identity_state,disabled_at FROM accounts WHERE id=?',account);
        if(owner&&(owner.identity_state!=='anonymous'||owner.disabled_at!==null))return fail('managed_auth_account_unavailable');
        const id=crypto.randomUUID(),{database_id,incarnation_id}=await databaseLineage(db),at=now();
        await db.run(`INSERT INTO managed_auth_bindings(id,account_id,incarnation_id,operation,state,
          creation_marker,created_at,updated_at,retire_after) VALUES(?,?,?,'signup','creating',?,?,?,?)`,id,account,incarnation_id,marker,at,at,at+60000);
        return {id,database_id,incarnation_id};
      });
      if(selection.existing)return db.read(()=>prepareRow(selection.existing,account));
      const {id,database_id,incarnation_id}=selection;
      try{
        // The reservation has committed before the provider can receive anything.
        db.requireTransactionBoundary();
        await claimManagedSignup(config.journal,{database_id,incarnation_id},account,marker);
        await db.read(async()=>{
          const current=await read(id);
          const live=await databaseLineage(db);
          if(!current||current.state!=='creating'||current.retire_after<=now()||
            live.database_id!==database_id||live.incarnation_id!==incarnation_id)
            return fail('managed_auth_preparation_unavailable');
        });
        const tokens=validated(await provider.signUp(marker));
        const encrypted=await seal(key,{id,account_id:account,incarnation_id,auth_user_id:tokens.user_id,auth_session_id:tokens.session_id},tokens);
        await db.transaction(async()=>{
          const row=await read(id),instant=now();
          if(!row||row.state!=='creating'||row.retire_after<=instant||row.incarnation_id!==await lineage(db)||tokens.expires_at<=instant)
            return fail('managed_auth_preparation_unavailable');
          if(await db.one('SELECT id FROM managed_auth_bindings WHERE auth_user_id=? AND id<>? LIMIT 1',tokens.user_id,id))
            return fail('managed_auth_identity_mapping_conflict');
          if(!await present(db,{...row,auth_user_id:tokens.user_id,auth_session_id:tokens.session_id},instant))
            return fail('managed_auth_preparation_unavailable');
          await db.run(`UPDATE managed_auth_bindings SET state='prepared',auth_user_id=?,auth_session_id=?,ciphertext=?,iv=?,
            tokens_expires_at=?,updated_at=? WHERE id=? AND state='creating'`,tokens.user_id,tokens.session_id,encrypted.ciphertext,encrypted.iv,tokens.expires_at,instant,id);
        });
      }catch{
        // A committed preparation survives a lost SQL acknowledgement.
        // A creating or ambiguous row is not an invitation to dispatch again.
        await db.transaction(()=>db.run(`UPDATE managed_auth_bindings SET state='ambiguous',failure_code='managed_auth_result_unresolved',
          updated_at=? WHERE id=? AND state='creating'`,now(),id));
        return fail('managed_auth_result_unresolved');
      }
      return db.read(async()=>prepareRow(await read(id),account));
    },
    async bindAnonymousSession(binding:string,account:string,session:string):Promise<void> {
      // This throws outside a writable transaction, before touching the row.
      db.beforeCommit(async()=>{await checkBound(account,session,binding);});
      const row=await read(binding);
      if(!row||await prepareRow(row,account)!==binding)return fail();
      const local=await activeLocal(account,session);
      if(!local||local.expires_at>(row.tokens_expires_at??0))return fail('managed_auth_local_binding_invalid');
      await db.run(`UPDATE managed_auth_bindings SET state='bound',local_session_id=?,retire_after=?,updated_at=?
        WHERE id=? AND state='prepared'`,session,local.refresh_expires_at,now(),binding);
    },
    assertAnonymousSession(account:string,session:string):Promise<void> {return db.read(()=>checkBound(account,session));}
  });

  function activeLocal(account:string,session:string) {
    return db.one<{expires_at:number;refresh_expires_at:number}>(`SELECT s.expires_at,s.refresh_expires_at FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.id=? AND s.account_id=? AND s.revoked_at IS NULL AND s.refresh_consumed_at IS NULL AND s.expires_at>?
      AND s.auth_method='anonymous' AND a.identity_state=s.auth_method AND a.auth_epoch=s.auth_epoch AND a.disabled_at IS NULL`,session,account,now());
  }
  async function checkBound(account:string,session:string,binding?:string):Promise<void> {
    const row=await db.one<Row>("SELECT * FROM managed_auth_bindings WHERE local_session_id=? AND account_id=? AND state='bound'",session,account);
    const local=await activeLocal(account,session);
    if(!row||binding&&binding!==row.id||!local||local.expires_at>(row.tokens_expires_at??0)||
      row.incarnation_id!==await lineage(db)||!await present(db,row,now()))throw new ApiError(401,'managed_auth_session_invalid');
    await verifySeal(key,row);
  }
}
