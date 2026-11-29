import { retireCurrentAppSession } from './auth.ts';
import type { ManagedAuthProvider, ManagedTokens } from './managed-auth-provider.ts';
import type { RestoreJournalClient } from './restore-journal.ts';
import { assertNoManagedRefreshDispatch, claimManagedLocalLogout, claimManagedRefresh, claimManagedSignup } from './managed-auth-signup-fence.ts';
import { restoreOperationID, type RestoreTransactionScope } from './restore-transaction.ts';
import { ApiError, digest, stable, uuid, type Database, type Actor, type AppContext } from './types.ts';

type Scope = { id: string; account_id: string; incarnation_id: string; auth_user_id: string; auth_session_id: string };
type Row = {
  id: string; account_id: string; incarnation_id: string; local_session_id: string|null; predecessor_session_id: string|null;
  auth_user_id: string|null; auth_session_id: string|null; state: string; ciphertext: string|null; iv: string|null;
  tokens_expires_at: number|null; retire_after: number; operation: string;
};
type Config = Readonly<{
  environment: 'test'; db: Database; now: () => number;
  provider: Pick<ManagedAuthProvider,'signUp'|'refresh'|'signOut'>; journal: RestoreJournalClient; key: string; signingSecrets?: readonly string[];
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
export async function importManagedAuthCustodyKey(raw: string, signing: readonly string[]): Promise<CryptoKey> {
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
export async function decryptManagedAuthBinding(key: CryptoKey, row: Row): Promise<ManagedTokens> {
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
    return tokens;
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
  const {db,now,provider}=config,key=await importManagedAuthCustodyKey(config.key,config.signingSecrets??[]);
  const read = (id:string) => db.one<Row>('SELECT * FROM managed_auth_bindings WHERE id=?',id);
  const prepareRow = async (row:Row|null,account:string,operation:'signup'|'refresh'='signup'):Promise<string> => {
    if(!row||row.account_id!==account||row.operation!==operation||row.state!=='prepared'||
      row.retire_after<=now()||(row.tokens_expires_at??0)<=now()||row.incarnation_id!==await lineage(db)||!await present(db,row,now()))
      return fail('managed_auth_preparation_unavailable');
    await decryptManagedAuthBinding(key,row);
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
    prepareAnonymousRefresh:(account:string,predecessor:string,attempt:string)=>prepareRefresh(account,predecessor,attempt,'anonymous'),
    bindAnonymousRefresh:(binding:string,account:string,predecessor:string,successor:string)=>bindRefresh(binding,account,predecessor,successor,'anonymous'),
    prepareRegisteredRefresh:(account:string,predecessor:string,attempt:string,authorize:()=>Promise<void>)=>prepareRefresh(account,predecessor,attempt,'registered_face',authorize),
    bindRegisteredRefresh:(binding:string,account:string,predecessor:string,successor:string)=>bindRefresh(binding,account,predecessor,successor,'registered_face'),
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
    async retireAnonymousSession(account:string,session:string,operationID:string):Promise<void> {
      return retireManagedSession(account,session,operationID,'anonymous');
    },
    async retireRegisteredSession(actor:Actor,ctx:AppContext,operationID:string):Promise<void> {
      if(actor.authMethod!=='registered_face'||ctx.db!==db||ctx.env.APP_ENV!=='test')return fail('combined_route_unqualified');
      return retireManagedSession(actor.accountId,actor.sessionId,operationID,'registered_face',{actor,ctx});
    },
    async stageManagedEnrollment(input:Readonly<{account:string;session:string;challenge:string;successor:string;manifestHash:string}>,restore:RestoreTransactionScope):Promise<void> {
      const {account,session,challenge,successor,manifestHash}=input;
      if(account!==uuid(account)||session!==uuid(session)||challenge!==uuid(challenge)||successor!==uuid(successor)||
        session===successor||!/^[0-9a-f]{64}$/.test(manifestHash))return fail();
      await checkBound(account,session);
      await assertNoManagedRefreshDispatch(config.journal,await databaseLineage(db),account,session);
      const liveSessions=await db.all<{id:string}>('SELECT id FROM sessions WHERE account_id=? AND revoked_at IS NULL ORDER BY id LIMIT 2',account);
      if(liveSessions.length!==1||liveSessions[0].id!==session)return fail('managed_auth_enrollment_scope_changed');
      restore.operation({operation_id:await restoreOperationID(account,'managed-initial-enrollment-v1',challenge),
        input_hash:await digest(stable({protocol:'managed-initial-enrollment-v1',account,session,challenge,manifestHash})),allocations:{id_0:successor}});
      await restore.restrict('session-retired',{account_id:account,session_id:session});
    },
    async bindManagedEnrollment(account:string,predecessor:string,successor:string):Promise<void> {
      await transferRegisteredBinding(account,predecessor,successor,'anonymous');
    },
    async managedReturningPredecessor(account:string,device:string):Promise<string>{
      return db.read(async()=>{
        const row=await returningBinding(account,device);
        return row.local_session_id!;
      });
    },
    async stageManagedReturning(input:Readonly<{account:string;session:string;challenge:string;successor:string;manifestHash:string;device:string}>,restore:RestoreTransactionScope):Promise<void>{
      const {account,session,challenge,successor,manifestHash,device}=input;
      const row=await returningBinding(account,device);
      if(row.local_session_id!==session||session===successor||!/^[0-9a-f]{64}$/.test(manifestHash))return fail('managed_returning_authority_changed');
      restore.operation({operation_id:await restoreOperationID(account,'managed-same-device-returning-v1',challenge),
        input_hash:await digest(stable({protocol:'managed-same-device-returning-v1',account,session,device,challenge,manifestHash})),allocations:{id_0:successor}});
      await restore.restrict('session-retired',{account_id:account,session_id:session});
      const at=now();
      await db.run('UPDATE sessions SET revoked_at=?,refresh_consumed_at=? WHERE id=? AND account_id=? AND device_id=? AND revoked_at IS NULL',
        at,at,session,account,device);
    },
    async bindManagedReturning(account:string,predecessor:string,successor:string,device:string):Promise<void>{
      await transferRegisteredBinding(account,predecessor,successor,'registered_face',device);
    },
    async assertManagedEnrollmentStatus(account:string,registered:boolean):Promise<void>{
      await db.read(async()=>{
        const active=await db.one<Row>(`SELECT b.* FROM managed_auth_bindings b JOIN sessions s ON s.id=b.local_session_id
          JOIN accounts a ON a.id=s.account_id WHERE b.account_id=? AND s.account_id=b.account_id AND b.state='bound'
          AND s.revoked_at IS NULL AND s.refresh_consumed_at IS NULL AND s.auth_method=? AND s.auth_epoch=a.auth_epoch
          AND a.identity_state=s.auth_method AND a.disabled_at IS NULL`,account,registered?'registered_face':'anonymous');
        if(!active||!active.local_session_id||active.incarnation_id!==await lineage(db)||!await present(db,active,now()))
          throw new ApiError(404,'enrollment_recovery_unavailable');
        await decryptManagedAuthBinding(key,active);
        if(!registered)await assertNoManagedRefreshDispatch(config.journal,await databaseLineage(db),account,active.local_session_id);
      });
    },
    async assertManagedRegisteredSession(account:string,session:string):Promise<void>{
      const live=await db.read(async()=>{await checkBound(account,session,undefined,'registered_face');return databaseLineage(db);});
      await assertNoManagedRefreshDispatch(config.journal,live,account,session);
    },
    async assertAnonymousSession(account:string,session:string):Promise<void> {
      const live=await db.read(async()=>{await checkBound(account,session);return databaseLineage(db);});
      // Even if a restore lost the local reservation record, the separately
      // retained dispatch proof must block the old app session before retry.
      await assertNoManagedRefreshDispatch(config.journal,live,account,session);
    }
  });

  type SessionMethod = 'anonymous'|'registered_face';
  async function prepareRefresh(account:string,predecessor:string,attempt:string,method:SessionMethod,authorize?:()=>Promise<void>):Promise<string> {
      db.requireTransactionBoundary();uuid(account);uuid(predecessor);uuid(attempt);
      const marker=await digest(stable({protocol:'managed-auth-refresh-v1',account,predecessor,attempt}));
      const selected=await db.transaction(async()=>{
        await authorize?.();
        const old=await currentPredecessor(account,predecessor,method);
        const prior=await db.one<Row&{creation_marker:string}>('SELECT * FROM managed_auth_bindings WHERE predecessor_session_id=?',predecessor);
        if(prior){
          if(prior.account_id!==account||prior.creation_marker!==marker)return fail('managed_auth_refresh_already_reserved');
          return {existing:prior};
        }
        const id=crypto.randomUUID(),{database_id,incarnation_id}=await databaseLineage(db),at=now();
        await db.run(`INSERT INTO managed_auth_bindings(id,account_id,predecessor_session_id,incarnation_id,operation,state,
          creation_marker,created_at,updated_at,retire_after) VALUES(?,?,?,?,'refresh','creating',?,?,?,?)`,
          id,account,predecessor,incarnation_id,marker,at,at,at+60000);
        return {id,database_id,incarnation_id,oldID:old.id};
      });
      if(selected.existing)return db.read(()=>prepareRow(selected.existing,account,'refresh'));
      const {id,database_id,incarnation_id,oldID}=selected;
      try{
        await claimManagedRefresh(config.journal,{database_id,incarnation_id},account,predecessor,marker);
        const old=await db.read(async()=>{
          await authorize?.();
          const current=await read(id),live=await databaseLineage(db),parent=await currentPredecessor(account,predecessor,method);
          if(!current||current.state!=='creating'||current.retire_after<=now()||parent.id!==oldID||
            live.database_id!==database_id||live.incarnation_id!==incarnation_id)return fail('managed_auth_preparation_unavailable');
          return parent;
        });
        db.requireTransactionBoundary();
        const tokens=validated(await provider.refresh((await decryptManagedAuthBinding(key,old)).refresh_token));
        if(tokens.user_id!==old.auth_user_id||tokens.session_id!==old.auth_session_id)return fail('managed_auth_refresh_identity_changed');
        const encrypted=await seal(key,{id,account_id:account,incarnation_id,auth_user_id:tokens.user_id,auth_session_id:tokens.session_id},tokens);
        await db.transaction(async()=>{
          await authorize?.();
          const row=await read(id),parent=await currentPredecessor(account,predecessor,method),at=now();
          if(!row||row.state!=='creating'||row.retire_after<=at||tokens.expires_at<=at||
            row.incarnation_id!==await lineage(db)||parent.id!==oldID||parent.auth_user_id!==tokens.user_id||parent.auth_session_id!==tokens.session_id)
            return fail('managed_auth_preparation_unavailable');
          await db.run(`UPDATE managed_auth_bindings SET state='prepared',auth_user_id=?,auth_session_id=?,ciphertext=?,iv=?,
            tokens_expires_at=?,updated_at=? WHERE id=? AND state='creating'`,tokens.user_id,tokens.session_id,encrypted.ciphertext,encrypted.iv,tokens.expires_at,at,id);
        });
      }catch{
        await db.transaction(()=>db.run(`UPDATE managed_auth_bindings SET state='ambiguous',failure_code='managed_auth_result_unresolved',
          updated_at=? WHERE id=? AND state='creating'`,now(),id));
        return fail('managed_auth_result_unresolved');
      }
      return db.read(async()=>prepareRow(await read(id),account,'refresh'));
    }
  async function bindRefresh(binding:string,account:string,predecessor:string,successor:string,method:SessionMethod):Promise<void> {
      // Retiring a predecessor is an independent restrictive fact. Caller
      // must provide a real restore operation envelope to the outer write.
      db.beforeCommit(async()=>{await checkBound(account,successor,binding,method);});
      if(predecessor===successor)return fail('managed_auth_local_binding_invalid');
      const row=await read(binding);
      if(!row||row.predecessor_session_id!==predecessor||await prepareRow(row,account,'refresh')!==binding)return fail();
      const old=await currentPredecessor(account,predecessor,method),next=await activeLocal(account,successor,false,method);
      if(!next||next.expires_at>(row.tokens_expires_at??0)||old.auth_user_id!==row.auth_user_id||old.auth_session_id!==row.auth_session_id)
        return fail('managed_auth_local_binding_invalid');
      const at=now();
      await db.run('UPDATE sessions SET revoked_at=?,refresh_consumed_at=? WHERE id=? AND account_id=? AND revoked_at IS NULL AND refresh_consumed_at IS NULL',
        at,at,predecessor,account);
      await db.run("UPDATE managed_auth_bindings SET state='superseded',ciphertext=NULL,iv=NULL,updated_at=? WHERE id=? AND state='bound'",at,old.id);
      await db.run("UPDATE managed_auth_bindings SET state='bound',local_session_id=?,retire_after=?,updated_at=? WHERE id=? AND state='prepared'",
        successor,next.refresh_expires_at,at,binding);
    }
  async function returningBinding(account:string,device:string):Promise<Row>{
    uuid(account);uuid(device);
    const rows=await db.all<Row>(`SELECT b.* FROM managed_auth_bindings b JOIN sessions s ON s.id=b.local_session_id
      JOIN accounts a ON a.id=s.account_id JOIN auth_devices d ON d.id=s.device_id AND d.account_id=a.id
      WHERE b.account_id=? AND s.account_id=b.account_id AND b.state='bound' AND a.identity_state='registered_face'
      AND a.disabled_at IS NULL AND s.auth_method='registered_face' AND s.auth_epoch=a.auth_epoch
      AND s.revoked_at IS NULL AND s.refresh_consumed_at IS NULL AND s.device_id=? AND d.status='active'
      AND s.device_revision=d.revision ORDER BY b.id LIMIT 2`,account,device);
    if(rows.length!==1)return fail('managed_returning_predecessor_unavailable');
    const [row]=rows;
    // Do not spend a face comparison when the still-current provider session
    // cannot cover the next app access lease. The final bind checks exact expiry.
    if(!row.local_session_id||(row.tokens_expires_at??0)<(Math.floor(now()/1000)+900)*1000||row.incarnation_id!==await lineage(db)||!await present(db,row,now())||
      await db.one("SELECT id FROM managed_auth_bindings WHERE predecessor_session_id=? AND state IN ('creating','prepared','ambiguous','retiring')",row.local_session_id))
      return fail('managed_returning_predecessor_unavailable');
    await assertNoManagedRefreshDispatch(config.journal,await databaseLineage(db),account,row.local_session_id);
    await decryptManagedAuthBinding(key,row);
    return row;
  }
  async function transferRegisteredBinding(account:string,predecessor:string,successor:string,method:'anonymous'|'registered_face',device?:string):Promise<void>{
    db.beforeCommit(()=>checkBound(account,successor,undefined,'registered_face'));
    const row=await db.one<Row>("SELECT * FROM managed_auth_bindings WHERE local_session_id=? AND account_id=? AND state='bound'",predecessor,account);
    const local=await activeLocal(account,successor,false,'registered_face');
    if(!row||!local||successor===predecessor||row.incarnation_id!==await lineage(db)||!await present(db,row,now())||
      local.expires_at>(row.tokens_expires_at??0)||!await db.one('SELECT 1 FROM sessions WHERE id=? AND account_id=? AND revoked_at IS NOT NULL AND auth_method=?',predecessor,account,method)||
      device&&!(await db.one('SELECT 1 FROM sessions WHERE id=? AND account_id=? AND device_id=? INTERSECT SELECT 1 FROM sessions WHERE id=? AND account_id=? AND device_id=?',predecessor,account,device,successor,account,device)))
      return fail('managed_auth_local_binding_invalid');
    await decryptManagedAuthBinding(key,row);
    // The provider identity is unchanged. AES-GCM stays bound to the same
    // binding, account, database incarnation, provider user and session.
    await db.run("UPDATE managed_auth_bindings SET local_session_id=?,retire_after=?,updated_at=? WHERE id=? AND local_session_id=? AND state='bound'",
      successor,local.refresh_expires_at,now(),row.id,predecessor);
  }
  function activeLocal(account:string,session:string,forRefresh=false,method:'anonymous'|'registered_face'='anonymous') {
    return db.one<{expires_at:number;refresh_expires_at:number}>(`SELECT s.expires_at,s.refresh_expires_at FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.id=? AND s.account_id=? AND s.revoked_at IS NULL AND s.refresh_consumed_at IS NULL AND s.${forRefresh?'refresh_expires_at':'expires_at'}>?
      AND s.auth_method=? AND a.identity_state=s.auth_method AND a.auth_epoch=s.auth_epoch AND a.disabled_at IS NULL`,session,account,now(),method);
  }
  async function retireManagedSession(account:string,session:string,operationID:string,method:SessionMethod,
    registered?:Readonly<{actor:Actor;ctx:AppContext}>):Promise<void> {
    db.requireTransactionBoundary();uuid(account);uuid(session);uuid(operationID);
    const commitment=await digest(stable({protocol:'managed-local-logout-v1',account,session,operationID}));
    const observed=await db.read(async()=>{await checkBound(account,session,undefined,method);return databaseLineage(db);});
    await assertNoManagedRefreshDispatch(config.journal,observed,account,session);
    const selected=await db.transaction(async restore=>{
      // Do not start external retirement with an unresolved rotation.
      await checkBound(account,session,undefined,method);
      const live=await databaseLineage(db);
      const row=await currentPredecessor(account,session,method);
      const at=now();
      if(registered)await retireCurrentAppSession(registered.actor,registered.ctx,restore);
      else await db.run('UPDATE sessions SET revoked_at=?,refresh_consumed_at=? WHERE id=? AND account_id=?',at,at,session,account);
      await db.run("UPDATE managed_auth_bindings SET state='retiring',updated_at=? WHERE id=? AND account_id=? AND local_session_id=? AND state='bound'",
        at,row.id,account,session);
      return {row,live};
    },registered?undefined:{operation_id:operationID,input_hash:commitment,allocations:{id_0:session},events:[]});
    try{
      // The app session is already retired. An uncertain provider reply
      // cannot reinstate it; the encrypted binding stays for reconciliation.
      await claimManagedLocalLogout(config.journal,selected.live,account,session,commitment);
      const pending=await db.read(async()=>{
        const row=await read(selected.row.id),live=await databaseLineage(db);
        if(!row||row.state!=='retiring'||row.account_id!==account||row.local_session_id!==session||
          row.auth_user_id!==selected.row.auth_user_id||row.auth_session_id!==selected.row.auth_session_id||
          live.database_id!==selected.live.database_id||live.incarnation_id!==selected.live.incarnation_id||
          (row.tokens_expires_at??0)<=now()||!await present(db,row,now()))return fail('managed_auth_logout_unresolved');
        return row;
      });
      db.requireTransactionBoundary();
      await provider.signOut((await decryptManagedAuthBinding(key,pending)).access_token);
      await db.transaction(async()=>{
        const row=await read(pending.id);
        if(!row||row.state!=='retiring'||row.account_id!==account||row.local_session_id!==session||
          row.auth_user_id!==pending.auth_user_id||row.auth_session_id!==pending.auth_session_id||
          row.incarnation_id!==await lineage(db)||await present(db,row,now()))return fail('managed_auth_logout_unresolved');
        await db.run(`UPDATE managed_auth_bindings SET state='retired',ciphertext=NULL,iv=NULL,logout_verified_at=?,updated_at=?
          WHERE id=? AND state='retiring'`,now(),now(),row.id);
      });
    }catch{return fail('managed_auth_logout_unresolved');}
  }
  async function currentPredecessor(account:string,session:string,method:SessionMethod='anonymous'):Promise<Row> {
    const row=await db.one<Row>("SELECT * FROM managed_auth_bindings WHERE local_session_id=? AND account_id=? AND state='bound'",session,account);
    if(!row||!await activeLocal(account,session,true,method)||row.incarnation_id!==await lineage(db)||!await present(db,row,now()))return fail('managed_auth_predecessor_unavailable');
    await decryptManagedAuthBinding(key,row);
    return row;
  }
  async function checkBound(account:string,session:string,binding?:string,method:'anonymous'|'registered_face'='anonymous'):Promise<void> {
    const row=await db.one<Row>("SELECT * FROM managed_auth_bindings WHERE local_session_id=? AND account_id=? AND state='bound'",session,account);
    const local=await activeLocal(account,session,false,method);
    if(!row||binding&&binding!==row.id||!local||local.expires_at>(row.tokens_expires_at??0)||
      row.incarnation_id!==await lineage(db)||!await present(db,row,now()))throw new ApiError(401,'managed_auth_session_invalid');
    if(await db.one(`SELECT id FROM managed_auth_bindings WHERE predecessor_session_id=?
      AND state IN ('creating','prepared','ambiguous','retiring')`,session))return fail('managed_auth_refresh_unresolved');
    await decryptManagedAuthBinding(key,row);
  }
}
