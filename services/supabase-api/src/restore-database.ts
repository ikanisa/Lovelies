import { MAX_RESTORE_MANIFEST_EVENTS, restoreCapturedRestrictionID } from './restore-transaction.ts';
import { restrictionManifest } from './restore-manifest.ts';
import { applyRestrictionReceipt } from './restore-replay.ts';
import { replayRestrictions } from './restore-restrictive-replay.ts';
import { ApiError, digest, stable } from './types.ts';
import { verifyDownloadDescriptor, verifyDownloadSeal, type DownloadKeyConfiguration } from './download-v2-contract.ts';
import { assertDownloadAbsent, bindDownloadProof, loadDownloadProof, writeDownloadEvidence } from './download-v2-persistence.ts';
import type { DatabaseFence, DatabaseLineage, SqlConnection } from './database.ts';
import {
  RESTORE_PROJECT_ID, validateRestoreMarker, validateRestoreOperationInput, validateRestoreRestrictionEvent,
  type RestoreJournalClient, type RestoreMarker, type RestoreOperationInput, type RestoreOperationRecord, type RestoreEventReceipt,
} from './restore-journal.ts';

type JournalPort=Pick<RestoreJournalClient,'control'|'admission'|'prepare'|'lookup'|'acknowledge'> & Partial<Pick<RestoreJournalClient,'prepareDownload'|'settleDownload'|'acknowledgeRecovery'|'restrictionPage'|'finishPreparation'>>;
export type RestoreTransactionIntent=Omit<RestoreOperationInput,'version'|'project_id'|'expected'>;
export type RestoreControlRow={project_id:string;database_id:string;incarnation_id:string;checkpoint_revision:number;checkpoint_hash:string;
  journal_sequence:number;journal_hash:string;last_operation_id:string|null;last_plan_hash:string|null};
type ControlRow=RestoreControlRow & {last_disposition:'issued'|'not_issued'|null;last_receipt_hash:string|null};
type Admission={row:ControlRow;marker:RestoreMarker};
const unavailable=():never=>{throw new ApiError(503,'restore_reconciliation_required');};
const equal=(a:unknown,b:unknown)=>stable(a)===stable(b);
const columns='project_id,database_id,incarnation_id,checkpoint_revision,checkpoint_hash,journal_sequence,journal_hash,last_operation_id,last_plan_hash,last_disposition,last_receipt_hash';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash=/^[0-9a-f]{64}$/;

export function sameRestoreLineage(left:DatabaseLineage,right:DatabaseLineage):boolean{
  return left.database_id===right.database_id&&left.incarnation_id===right.incarnation_id;
}
export function markerFromRestoreControl(row:RestoreControlRow):RestoreMarker{
  if(row.project_id!==RESTORE_PROJECT_ID||row.checkpoint_revision===0&&(row.last_operation_id!==null||row.last_plan_hash!==null)||
     row.checkpoint_revision>0&&(!uuid.test(row.last_operation_id??'')||!hash.test(row.last_plan_hash??'')))return unavailable();
  return validateRestoreMarker({database_id:row.database_id,incarnation_id:row.incarnation_id,
    checkpoint:{revision:row.checkpoint_revision,hash:row.checkpoint_hash},cursor:{sequence:row.journal_sequence,hash:row.journal_hash}});
}

/** Transaction integration, not a full restore controller. Reconcile exact
 * committed markers or a bounded deny-only replay; never rerun the original
 * callback, bootstrap a binding or fabricate replay/cleanup clearance. */
export class RestoreDatabaseFence implements DatabaseFence{
  private readonly admissions=new WeakSet<object>();
  private readonly lineages=new WeakMap<object,DatabaseLineage>();
  private readonly reservations=new WeakSet<object>();
  constructor(private readonly journal:JournalPort,private readonly downloadKeys:DownloadKeyConfiguration={},readonly productSchema?:19){}
  private requireProductLineage(local:RestoreMarker,remote:RestoreMarker):void{
    // Admission intentionally quarantines mismatches on the hosted protocol.
    // A separate v19 database has no authority to quarantine that journal.
    if(this.productSchema===19&&!sameRestoreLineage(local,remote))unavailable();
  }
  private async admit(marker:RestoreMarker,remote?:RestoreMarker):Promise<void>{
    if(this.productSchema===19)this.requireProductLineage(marker,remote??(await this.journal.control()).marker);
    await this.journal.admission(marker);
  }
  private async local(connection:SqlConnection):Promise<Admission>{
    let rows:ControlRow[];
    try{
      if(this.productSchema===19){
        const [check]=await connection.query<{ok:boolean}>(`SELECT max(version)=19 AND to_regclass('lovelies_private.download_v2_operations') IS NULL
          AND to_regclass('lovelies_private.restore_recovered_operations') IS NOT NULL AS ok FROM lovelies_private.schema_versions`,[]);
        if(!check?.ok)return unavailable();
      }
      const selected=this.productSchema===19 ? columns.replace('last_disposition,last_receipt_hash','NULL::text AS last_disposition,NULL::text AS last_receipt_hash') : columns;
      rows=await connection.query<ControlRow>('SELECT '+selected+' FROM restore_control WHERE singleton=1',[]);
    }catch{return unavailable();}
    if(rows.length!==1)return unavailable();
    const row=rows[0];
    if((row.last_disposition===null)!==(row.last_receipt_hash===null)||row.last_disposition!==null&&!['issued','not_issued'].includes(row.last_disposition)||
      row.last_receipt_hash!==null&&!hash.test(row.last_receipt_hash))return unavailable();
    return {row,marker:markerFromRestoreControl(row)};
  }
  private async recoveryWitness(tx:SqlConnection,id:string){
    const relations=await tx.query<{witness:boolean;replay:boolean}>(`SELECT
      to_regclass('lovelies_private.restore_recovered_operations') IS NOT NULL AS witness,
      to_regclass('lovelies_private.restore_replay_facts') IS NOT NULL AS replay`,[]);
    if(relations.length!==1||relations[0].witness!==relations[0].replay)return unavailable();
    if(!relations[0].witness)return {enabled:false,row:undefined};
    const rows=await tx.query<{input_hash:string;plan_hash:string;outcome:string}>(
      'SELECT input_hash,plan_hash,outcome FROM restore_recovered_operations WHERE operation_id=$1',[id]);
    if(rows.length>1)return unavailable();
    return {enabled:true,row:rows[0]};
  }
  async checkIntent(tx:SqlConnection,rawAdmission:unknown,intent:unknown):Promise<void>{
    if(!rawAdmission||typeof rawAdmission!=='object'||!this.admissions.has(rawAdmission)||!intent||typeof intent!=='object'||Array.isArray(intent))return unavailable();
    // Keep the legacy v15 intent path unchanged when the combined tables are absent.
    const fields=intent as Record<string,unknown>;
    if(typeof fields.operation_id!=='string'||!uuid.test(fields.operation_id)||typeof fields.input_hash!=='string'||!hash.test(fields.input_hash))return;
    await this.refuseRecoveredIntent(tx,fields.operation_id,fields.input_hash);
  }
  private async refuseRecoveredIntent(tx:SqlConnection,id:string,inputHash:string):Promise<void>{
    const {row}=await this.recoveryWitness(tx,id);
    if(!row)return;
    if(row.input_hash!==inputHash)throw new ApiError(409,'operation_key_conflict');
    throw new ApiError(410,'operation_retired_by_recovery');
  }
  private async collectRestrictions(tx:SqlConnection,input:RestoreOperationInput):Promise<RestoreOperationInput>{
    const tables=await tx.query<{present:boolean}>(`SELECT to_regclass('lovelies_private.restore_transaction_facts') IS NOT NULL AS present`,[]);
    if(tables.length!==1)return unavailable();
    if(!tables[0].present)return input;
    const captured=await tx.query<{kind:string;scope_json:string}>(
      `SELECT kind,scope_json FROM restore_transaction_facts WHERE transaction_id=txid_current()::text ORDER BY id LIMIT ${MAX_RESTORE_MANIFEST_EVENTS+1}`,[]);
    if(!captured.length)return input;
    if(input.download||captured.length>MAX_RESTORE_MANIFEST_EVENTS)return unavailable();
    const events=[...input.events], seen=new Set(events.map(event=>stable({kind:event.kind,scope:event.scope})));
    for(const fact of captured){
      let scope:Record<string,string>;
      try{scope=JSON.parse(fact.scope_json);}catch{return unavailable();}
      const key=stable({kind:fact.kind,scope});
      if(seen.has(key))continue;
      const event=validateRestoreRestrictionEvent({version:1,project_id:RESTORE_PROJECT_ID,
        operation_id:await restoreCapturedRestrictionID(input.operation_id,fact.kind,scope),kind:fact.kind,scope});
      events.push(event);seen.add(key);
    }
    if(events.length>MAX_RESTORE_MANIFEST_EVENTS)return unavailable();
    const result=validateRestoreOperationInput({...input,events},{manifest:true});
    await tx.query('DELETE FROM restore_transaction_facts WHERE transaction_id=txid_current()::text',[]);
    return result;
  }
  private async advanceRestrictedAbort(tx:SqlConnection,current:Admission,operation:RestoreOperationRecord):Promise<void>{
    const plan=operation.plan;
    if(plan.download||!this.journal.acknowledgeRecovery)return unavailable();
    const receipts:RestoreEventReceipt[]=plan.version===1?[...plan.receipts]:[];
    if(plan.version===2){
      const count=plan.event_manifest.count;
      if(!this.journal.restrictionPage||count<1||count>MAX_RESTORE_MANIFEST_EVENTS)return unavailable();
      let cursor=plan.expected.cursor;
      while(cursor.sequence<plan.next.cursor.sequence){
        const page=await this.journal.restrictionPage(cursor,plan.next.cursor);
        if(!page.length||page.length>32||receipts.length+page.length>count)return unavailable();
        for(const row of page){
          if(row.sequence!==cursor.sequence+1||row.previous_hash!==cursor.hash||row.recorded_at!==plan.prepared_at)return unavailable();
          receipts.push(row);cursor={sequence:row.sequence,hash:row.hash};
        }
      }
      if(receipts.length!==count||!equal(cursor,plan.next.cursor))return unavailable();
      const base=validateRestoreOperationInput({version:1,project_id:plan.project_id,operation_id:plan.operation_id,
        input_hash:plan.input_hash,expected:plan.expected,allocations:plan.allocations,events:receipts.map(row=>row.event)},{manifest:true});
      if(!equal((await restrictionManifest(base)).header.event_manifest,plan.event_manifest))return unavailable();
    }
    if(this.productSchema===19){
      for(const receipt of receipts)await applyRestrictionReceipt(tx,receipt,plan.prepared_at);
    }else await replayRestrictions(tx,receipts);
    await tx.query(`INSERT INTO restore_recovered_operations(operation_id,input_hash,plan_hash,outcome,recovered_at)
      VALUES($1,$2,$3,'restricted-abort',$4)`,[plan.operation_id,plan.input_hash,operation.plan_hash,plan.prepared_at]);
    const next=plan.next;
    const result=await tx.query<{singleton:number}>(`UPDATE restore_control SET checkpoint_revision=$1,checkpoint_hash=$2,
      journal_sequence=$3,journal_hash=$4,last_operation_id=$5,last_plan_hash=$6${this.productSchema===19?'':',last_disposition=NULL,last_receipt_hash=NULL'}
      WHERE singleton=1 AND database_id=$7 AND incarnation_id=$8 AND checkpoint_revision=$9 AND checkpoint_hash=$10
        AND journal_sequence=$11 AND journal_hash=$12 RETURNING singleton`,[next.checkpoint.revision,next.checkpoint.hash,next.cursor.sequence,
        next.cursor.hash,plan.operation_id,operation.plan_hash,current.marker.database_id,current.marker.incarnation_id,
        current.marker.checkpoint.revision,current.marker.checkpoint.hash,current.marker.cursor.sequence,current.marker.cursor.hash]);
    if(result.length!==1||result[0].singleton!==1)return unavailable();
  }
  private async acknowledgeRecovered(tx:SqlConnection,current:Admission,operation:RestoreOperationRecord):Promise<boolean>{
    if(operation.plan.download)return false;
    const {row}=await this.recoveryWitness(tx,operation.plan.operation_id);
    if(!row)return false;
    if(row.outcome!=='restricted-abort'||row.input_hash!==operation.plan.input_hash||row.plan_hash!==operation.plan_hash||
       current.row.last_disposition!==null||current.row.last_receipt_hash!==null||!this.journal.acknowledgeRecovery)return unavailable();
    await this.journal.acknowledgeRecovery(operation);
    return true;
  }
  private async acknowledge(connection:SqlConnection,current:Admission,operation:RestoreOperationRecord):Promise<void>{
    if(operation.plan.download){
      if(this.productSchema===19)return unavailable();
      const proof=await loadDownloadProof(connection,this.downloadKeys,operation.plan.operation_id);
      if(!proof||current.row.last_disposition!==proof.evidence.disposition||current.row.last_receipt_hash!==proof.seal.receipt_hash||!this.journal.settleDownload)return unavailable();
      await bindDownloadProof(operation,proof);
      await this.journal.settleDownload(operation.plan.operation_id,operation.plan_hash,operation.plan.next,proof.evidence.disposition,proof.seal.receipt_hash);
    }else{
      if(current.row.last_disposition!==null||current.row.last_receipt_hash!==null)return unavailable();
      await this.journal.acknowledge(operation.plan.operation_id,operation.plan_hash,operation.plan.next);
    }
  }
  /** Runs outside the caller transaction BEFORE read-only admission. One SQL
   * lock serializes the original writer, this no-issuance settlement, cleanup
   * and every other pool. Unknown commit/ack is left pending for the next call. */
  async reconcile(connection:SqlConnection):Promise<void>{
    // This preflight is only an optimization. Serving permission and every
    // reconciliation decision are re-read under the PG lock below/in enter.
    if((await this.journal.control()).state!=='pending')return;
    let reserved:RestoreOperationRecord|undefined;
    await connection.begin(async tx=>{
      await tx.query('SELECT pg_advisory_xact_lock(704536419730718193::bigint)',[]);
      await tx.query('SET LOCAL ROLE lovelies_api',[]);
      await tx.query('SET LOCAL search_path TO lovelies_private, pg_catalog',[]);
      const control=await this.journal.control();
      if(control.state!=='pending'||!control.pending_operation_id)return;
      let operation=await this.journal.lookup(control.pending_operation_id);
      if(!operation)return unavailable();
      if(!operation.plan.download){
        const witness=await this.recoveryWitness(tx,operation.plan.operation_id);
        if(!witness.enabled)return;
        if(!equal(control.marker,operation.plan.expected))return unavailable();
        const current=await this.local(tx);
        this.requireProductLineage(current.marker,control.marker);
        if(operation.status==='preparing'){
          if(!equal(current.marker,operation.plan.expected)||witness.row||operation.plan.version!==2||
             operation.plan.event_manifest.count<1||operation.plan.event_manifest.count>MAX_RESTORE_MANIFEST_EVENTS||!this.journal.finishPreparation)return unavailable();
          const next=await this.journal.finishPreparation(operation);
          if(next.plan_hash!==operation.plan_hash||!equal(next.plan,operation.plan))return unavailable();
          operation=next;
        }
        if(operation.status!=='pending')return unavailable();
        if(equal(current.marker,operation.plan.expected)){
          if(witness.row)return unavailable();
          await this.advanceRestrictedAbort(tx,current,operation);
        }else if(!equal(current.marker,operation.plan.next)||current.row.last_operation_id!==operation.plan.operation_id||current.row.last_plan_hash!==operation.plan_hash){
          await this.admit(current.marker,control.marker);return unavailable();
        }
        reserved=operation;
        return;
      }
      if(operation.plan.version!==1)return unavailable();
      if(operation.status!=='pending'||!equal(control.marker,operation.plan.expected))return unavailable();
      if(this.productSchema===19)return unavailable();
      await verifyDownloadDescriptor(operation.plan.download,operation.plan);
      const current=await this.local(tx);
      if(equal(current.marker,operation.plan.expected)){
        await assertDownloadAbsent(tx,operation);
        const seal=operation.plan.download.not_issued,evidence=await verifyDownloadSeal(this.downloadKeys,seal);
        const proof={seal,evidence};await bindDownloadProof(operation,proof);await writeDownloadEvidence(tx,proof);
        const next=operation.plan.next;
        const updated=await tx.query<{singleton:number}>(`UPDATE restore_control SET database_id=$1,incarnation_id=$2,
          checkpoint_revision=$3,checkpoint_hash=$4,journal_sequence=$5,journal_hash=$6,last_operation_id=$7,last_plan_hash=$8,
          last_disposition='not_issued',last_receipt_hash=$9 WHERE singleton=1 AND database_id=$10 AND incarnation_id=$11
          AND checkpoint_revision=$12 AND checkpoint_hash=$13 AND journal_sequence=$14 AND journal_hash=$15 RETURNING singleton`,
          [next.database_id,next.incarnation_id,next.checkpoint.revision,next.checkpoint.hash,next.cursor.sequence,next.cursor.hash,
          operation.plan.operation_id,operation.plan_hash,seal.receipt_hash,current.marker.database_id,current.marker.incarnation_id,
          current.marker.checkpoint.revision,current.marker.checkpoint.hash,current.marker.cursor.sequence,current.marker.cursor.hash]);
        if(updated.length!==1||updated[0].singleton!==1)return unavailable();
      }else if(!equal(current.marker,operation.plan.next)||current.row.last_operation_id!==operation.plan.operation_id||current.row.last_plan_hash!==operation.plan_hash){
        await this.admit(current.marker,control.marker);return unavailable();
      }else{
        const proof=await loadDownloadProof(tx,this.downloadKeys,operation.plan.operation_id);if(!proof)return unavailable();
        await bindDownloadProof(operation,proof);
        if(current.row.last_disposition!==proof.evidence.disposition||current.row.last_receipt_hash!==proof.seal.receipt_hash)return unavailable();
      }
      reserved=operation;
    });
    if(!reserved)return;
    await connection.begin(async tx=>{
      await tx.query('SET TRANSACTION READ ONLY',[]);
      await tx.query('SELECT pg_advisory_xact_lock(704536419730718193::bigint)',[]);
      await tx.query('SET LOCAL ROLE lovelies_api',[]);await tx.query('SET LOCAL search_path TO lovelies_private, pg_catalog',[]);
      const current=await this.local(tx),op=reserved!;
      this.requireProductLineage(current.marker,op.plan.next);
      if(equal(current.marker,op.plan.next)&&current.row.last_operation_id===op.plan.operation_id&&current.row.last_plan_hash===op.plan_hash){
        if(!await this.acknowledgeRecovered(tx,current,op))await this.acknowledge(tx,current,op);return;
      }
      const prior=await this.journal.lookup(op.plan.operation_id);
      if((prior?.status==='committed'||!op.plan.download&&prior?.status==='recovered')&&equal(prior.plan,op.plan)&&prior.plan_hash===op.plan_hash&&
        current.marker.database_id===op.plan.next.database_id&&current.marker.incarnation_id===op.plan.next.incarnation_id&&
        current.marker.checkpoint.revision>op.plan.next.checkpoint.revision){await this.admit(current.marker);return;}
      await this.admit(current.marker);return unavailable();
    });
  }
  async enter(connection:SqlConnection):Promise<unknown>{
    // Caller already holds the shared PG advisory lock; no snapshot is loaded
    // before it. This includes automatic READ ONLY and direct jobs/controls.
    const admission=await this.local(connection),control=await this.journal.control();
    this.requireProductLineage(admission.marker,control.marker);
    if(control.state==='pending'&&control.pending_operation_id!==null&&control.pending_operation_id===admission.row.last_operation_id){
      const prior=await this.journal.lookup(control.pending_operation_id);
      if(prior?.status==='pending'&&prior.plan_hash===admission.row.last_plan_hash&&equal(prior.plan.next,admission.marker)){
        // COMMIT may have succeeded before its result/ack was lost. Only the
        // exact atomic PG marker + operation/hash can reconcile that commit.
        if(!await this.acknowledgeRecovered(connection,admission,prior))await this.acknowledge(connection,admission,prior);
      }
    }
    await this.admit(admission.marker,control.marker);
    this.admissions.add(admission);
    this.lineages.set(admission,Object.freeze({database_id:admission.marker.database_id,incarnation_id:admission.marker.incarnation_id}));
    return admission;
  }
  lineage(rawAdmission:unknown):DatabaseLineage {
    if(!rawAdmission||typeof rawAdmission!=='object'||!this.admissions.has(rawAdmission))return unavailable();
    const lineage=this.lineages.get(rawAdmission);
    if(!lineage)return unavailable();
    return lineage;
  }
  /** A committed record must belong to the currently admitted lineage and
   * cannot be ahead of its checkpoint. Re-admit before returning it. */
  async lookupCommitted(connection:SqlConnection,rawAdmission:unknown,operationID:string):Promise<RestoreOperationRecord|null>{
    if(!rawAdmission||typeof rawAdmission!=='object'||!this.admissions.has(rawAdmission)||!uuid.test(operationID))return unavailable();
    const admission=rawAdmission as Admission,current=await this.local(connection);
    if(!equal(current,admission))return unavailable();
    const prior=await this.journal.lookup(operationID);
    if(!prior||prior.status!=='committed')return null;
    const next=prior.plan.next;
    if(next.database_id!==current.marker.database_id||next.incarnation_id!==current.marker.incarnation_id||
      next.checkpoint.revision>current.marker.checkpoint.revision||next.cursor.sequence>current.marker.cursor.sequence)return unavailable();
    if(next.checkpoint.revision===current.marker.checkpoint.revision&&!equal(next,current.marker))return unavailable();
    await this.admit(current.marker);
    return prior;
  }
  async prepare(connection:SqlConnection,rawAdmission:unknown,rawIntent?:unknown):Promise<unknown>{
    if(!rawAdmission||typeof rawAdmission!=='object'||!this.admissions.has(rawAdmission))return unavailable();
    this.admissions.delete(rawAdmission);
    const admission=rawAdmission as Admission;
    const current=await this.local(connection);
    if(!equal(current,admission))return unavailable();
    // Default execution IDs bind one concrete transaction attempt. A domain
    // operation requiring stable allocated IDs/restriction replay supplies its
    // original explicit intent. No SQL/bindings or business body is replicated.
    const operationId=crypto.randomUUID();
    const intent=rawIntent===undefined?{operation_id:operationId,input_hash:await digest('lovelies-database-mutation-v1:'+operationId),allocations:{},events:[]}:rawIntent;
    if(!intent||typeof intent!=='object'||Array.isArray(intent)||!['allocations,events,input_hash,operation_id','allocations,download,events,input_hash,operation_id'].includes(Object.keys(intent).sort().join(',')))return unavailable();
    const events=(intent as Record<string,unknown>).events;
    if(this.productSchema===19&&(!Array.isArray(events)||events.length>MAX_RESTORE_MANIFEST_EVENTS||Object.hasOwn(intent,'download')))return unavailable();
    const input=await this.collectRestrictions(connection,validateRestoreOperationInput({version:1,project_id:RESTORE_PROJECT_ID,...intent,expected:admission.marker},{manifest:this.productSchema===19}));
    if(rawIntent!==undefined)await this.refuseRecoveredIntent(connection,input.operation_id,input.input_hash);
    if(input.download)await verifyDownloadDescriptor(input.download,input);
    const operation=input.download ? await this.journal.prepareDownload?.(input) : await this.journal.prepare(input);
    if(!operation)return unavailable();
    // A historical receipt is never permission to rerun this SQL callback.
    if(operation.status!=='pending'||!equal(operation.plan.expected,admission.marker))return unavailable();
    const next=operation.plan.next;
    const values:(string|number|null)[]=[next.database_id,next.incarnation_id,next.checkpoint.revision,next.checkpoint.hash,next.cursor.sequence,next.cursor.hash,operation.plan.operation_id,operation.plan_hash];
    const typedColumns=this.productSchema===19 ? '' : ',last_disposition=$9,last_receipt_hash=$10';
    if(this.productSchema!==19)values.push(input.download?'issued':null,input.download?.issued_receipt_hash??null);
    const predicates=['database_id','incarnation_id','checkpoint_revision','checkpoint_hash','journal_sequence','journal_hash']
      .map((column,index)=>column+'=$'+(values.length+index+1)).join(' AND ');
    values.push(admission.marker.database_id,admission.marker.incarnation_id,admission.marker.checkpoint.revision,admission.marker.checkpoint.hash,admission.marker.cursor.sequence,admission.marker.cursor.hash);
    const updated=await connection.query<{singleton:number}>(`UPDATE restore_control SET
      database_id=$1,incarnation_id=$2,checkpoint_revision=$3,checkpoint_hash=$4,journal_sequence=$5,journal_hash=$6,last_operation_id=$7,last_plan_hash=$8${typedColumns}
      WHERE singleton=1 AND ${predicates} RETURNING singleton`,values);
    if(updated.length!==1||updated[0].singleton!==1)return unavailable();
    if(operation.plan.download){const proof=await loadDownloadProof(connection,this.downloadKeys,operation.plan.operation_id);if(!proof)return unavailable();await bindDownloadProof(operation,proof);if(proof.evidence.disposition!=='issued')return unavailable();}
    this.reservations.add(operation);return operation;
  }
  async committed(connection:SqlConnection,raw:unknown):Promise<void>{
    if(!raw||typeof raw!=='object'||!this.reservations.has(raw))return unavailable();
    this.reservations.delete(raw);const operation=raw as RestoreOperationRecord;
    const current=await this.local(connection),next=operation.plan.next;
    this.requireProductLineage(current.marker,next);
    if(equal(current.marker,next)&&current.row.last_operation_id===operation.plan.operation_id&&current.row.last_plan_hash===operation.plan_hash){
      if(!operation.plan.download&&(await this.recoveryWitness(connection,operation.plan.operation_id)).row)return unavailable();
      await this.acknowledge(connection,current,operation);return;
    }
    // Another pool can reconcile this exact commit and advance before the
    // originating pool resumes. That is not permission to rerun the callback or
    // rewind an acknowledgement to the old marker. Verify its committed receipt
    // and the independently current local checkpoint while still holding lock.
    if(current.marker.database_id===next.database_id&&current.marker.incarnation_id===next.incarnation_id&&
      current.marker.checkpoint.revision>next.checkpoint.revision){
      const prior=await this.journal.lookup(operation.plan.operation_id);
      if(prior?.status==='committed'&&prior.plan_hash===operation.plan_hash&&equal(prior.plan,operation.plan)){
        await this.enter(connection);return;
      }
    }
    // A restored predecessor must reach independent admission to retain the
    // mismatch quarantine, but must never acknowledge the cached successor.
    await this.admit(current.marker);return unavailable();
  }
}
