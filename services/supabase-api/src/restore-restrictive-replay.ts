import type { SqlConnection } from './database.ts';
import type { RestoreEventReceipt } from './restore-journal.ts';
import { ApiError, stable } from './types.ts';

const supported = new Set(['session-retired','account-authority-retired','consent-withdrawn','profile-retired','device-retired','guardian-approval-retired','sharing-request-retired','media-grant-retired','privacy-hold-started','global-retention-hold-started','asset-retention-hold-started','privacy-export-grant-retired','privacy-export-publication-retired','store-entitlement-retired','operator-capability-retired']);
const unavailable = (): never => { throw new ApiError(503, 'restore_reconciliation_required'); };

/** Intentionally narrow: a plan containing any unsupported restriction leaves
 * the whole transaction pending. No provider calls or positive mutations. */
export async function replayRestrictions(tx: SqlConnection, receipts: readonly RestoreEventReceipt[]): Promise<void> {
  if (receipts.some(({event}) => !supported.has(event.kind))) return unavailable();
  await tx.query("SELECT set_config('lovelies.restore_replay','on',true)", []);
  for (const receipt of receipts) {
    const {event, recorded_at, sequence, hash} = receipt;
    const s = event.scope;
    const scope = stable(s);
    // Existing facts with a predecessor marker are inconsistent: facts and
    // their resulting marker are written in the same PostgreSQL transaction.
    await tx.query('INSERT INTO restore_replay_facts(sequence,hash,operation_id,kind,scope_json,applied_at) VALUES($1,$2,$3,$4,$5,$6)',
      [sequence, hash, event.operation_id, event.kind, scope, recorded_at]);
    if (event.kind === 'session-retired') {
      await tx.query('UPDATE sessions SET revoked_at=coalesce(revoked_at,$1),refresh_consumed_at=coalesce(refresh_consumed_at,$1) WHERE id=$2 AND account_id=$3', [recorded_at,s.session_id,s.account_id]);
      await tx.query('DELETE FROM media_tickets WHERE session_id=$1 AND account_id=$2', [s.session_id,s.account_id]);
      await tx.query('DELETE FROM download_tickets WHERE session_id=$1 AND account_id=$2', [s.session_id,s.account_id]);
      await tx.query('UPDATE privacy_export_grants SET consumed_at=coalesce(consumed_at,$1) WHERE session_id=$2 AND subject_id=$3', [recorded_at,s.session_id,s.account_id]);
    } else if (event.kind === 'consent-withdrawn') {
      const rows = await tx.query<{account_id:string;purpose:string}>('SELECT account_id,purpose FROM consents WHERE id=$1',[s.consent_id]);
      if (rows.length && (rows[0].account_id !== s.account_id || rows[0].purpose !== s.purpose)) return unavailable();
      await tx.query("UPDATE consents SET status='revoked',revoked_at=coalesce(revoked_at,$1) WHERE id=$2 AND account_id=$3 AND purpose=$4",[recorded_at,s.consent_id,s.account_id,s.purpose]);
      if (s.purpose === 'face_authentication') {
        await tx.query('UPDATE face_profiles SET auth_enabled=0 WHERE auth_consent_id=$1 AND account_id=$2',[s.consent_id,s.account_id]);
        await tx.query('UPDATE sessions SET revoked_at=coalesce(revoked_at,$1),refresh_consumed_at=coalesce(refresh_consumed_at,$1) WHERE face_consent_id=$2 AND account_id=$3',[recorded_at,s.consent_id,s.account_id]);
      }
      await tx.query("UPDATE face_profile_operations SET state='cancelled' WHERE consent_id=$1 AND account_id=$2 AND state='pending'",[s.consent_id,s.account_id]);
      await tx.query("UPDATE auth_challenges SET status='cancelled',used_at=coalesce(used_at,$1) WHERE consent_id=$2 AND account_id=$3 AND used_at IS NULL",[recorded_at,s.consent_id,s.account_id]);
    } else if (event.kind === 'profile-retired') {
      const matches=await tx.query<{id:string}>('SELECT id FROM face_profiles WHERE account_id=$1 AND revision=$2',[s.account_id,s.profile_revision]);
      if(matches.length&&matches[0].id!==s.profile_id)return unavailable();
      await tx.query("UPDATE face_profiles SET status='revoked',auth_enabled=0 WHERE id=$1 AND account_id=$2 AND revision=$3",[s.profile_id,s.account_id,s.profile_revision]);
      await tx.query('UPDATE sessions SET revoked_at=coalesce(revoked_at,$1),refresh_consumed_at=coalesce(refresh_consumed_at,$1) WHERE account_id=$2 AND face_profile_revision=$3',[recorded_at,s.account_id,s.profile_revision]);
      await tx.query("UPDATE auth_challenges SET status='cancelled',used_at=coalesce(used_at,$1) WHERE account_id=$2 AND profile_id=$3 AND profile_revision=$4 AND used_at IS NULL",[recorded_at,s.account_id,s.profile_id,s.profile_revision]);
    } else if (event.kind === 'device-retired') {
      const rows=await tx.query<{account_id:string}>('SELECT account_id FROM auth_devices WHERE id=$1',[s.device_id]);
      if(rows.length&&rows[0].account_id!==s.account_id)return unavailable();
      await tx.query("UPDATE auth_devices SET status='revoked',face_handle=NULL WHERE id=$1 AND account_id=$2 AND revision=$3",[s.device_id,s.account_id,s.device_revision]);
      await tx.query('UPDATE sessions SET revoked_at=coalesce(revoked_at,$1),refresh_consumed_at=coalesce(refresh_consumed_at,$1) WHERE device_id=$2 AND account_id=$3 AND device_revision=$4',[recorded_at,s.device_id,s.account_id,s.device_revision]);
    } else if (event.kind === 'guardian-approval-retired') {
      const rows=await tx.query<{request_id:string;child_account_id:string;purpose:string}>(
        'SELECT request_id,child_account_id,purpose FROM guardian_purpose_approvals WHERE id=$1',[s.guardian_approval_id]);
      if(rows.length&&(rows[0].request_id!==s.guardian_request_id||rows[0].child_account_id!==s.child_account_id||rows[0].purpose!==s.purpose))return unavailable();
      await tx.query("UPDATE guardian_purpose_approvals SET status='revoked',revoked_at=coalesce(revoked_at,$1) WHERE id=$2 AND request_id=$3 AND child_account_id=$4 AND purpose=$5",
        [recorded_at,s.guardian_approval_id,s.guardian_request_id,s.child_account_id,s.purpose]);
    } else if (event.kind === 'sharing-request-retired') {
      const rows=await tx.query<{sender_id:string;recipient_id:string}>('SELECT sender_id,recipient_id FROM sharing_requests WHERE id=$1',[s.request_id]);
      if(rows.length&&(rows[0].sender_id!==s.sender_id||rows[0].recipient_id!==s.recipient_id))return unavailable();
      const conflicting=await tx.query('SELECT id FROM media_grants WHERE request_id=$1 AND (owner_id<>$2 OR recipient_id<>$3) LIMIT 1',
        [s.request_id,s.sender_id,s.recipient_id]);
      if(conflicting.length)return unavailable();
      await tx.query("UPDATE sharing_requests SET status='revoked',updated_at=greatest(updated_at,$1) WHERE id=$2 AND sender_id=$3 AND recipient_id=$4 AND status IN('requested','accepted')",
        [recorded_at,s.request_id,s.sender_id,s.recipient_id]);
      await tx.query('UPDATE media_grants SET active=0,revoked_at=coalesce(revoked_at,$1) WHERE request_id=$2 AND owner_id=$3 AND recipient_id=$4',
        [recorded_at,s.request_id,s.sender_id,s.recipient_id]);
    } else if (event.kind === 'media-grant-retired') {
      const rows=await tx.query<{request_id:string;owner_id:string;recipient_id:string;asset_id:string}>(
        'SELECT request_id,owner_id,recipient_id,asset_id FROM media_grants WHERE id=$1',[s.grant_id]);
      if(rows.length&&(rows[0].request_id!==s.request_id||rows[0].owner_id!==s.owner_id||rows[0].recipient_id!==s.recipient_id||rows[0].asset_id!==s.asset_id))return unavailable();
      await tx.query('UPDATE media_grants SET active=0,revoked_at=coalesce(revoked_at,$1) WHERE id=$2 AND request_id=$3 AND owner_id=$4 AND recipient_id=$5 AND asset_id=$6',
        [recorded_at,s.grant_id,s.request_id,s.owner_id,s.recipient_id,s.asset_id]);
    } else if (event.kind === 'store-entitlement-retired') {
      const [row]=await tx.query<{account_id:string}>('SELECT account_id FROM store_subscriptions WHERE id=$1',[s.subscription_id]);
      if(row&&row.account_id!==s.account_id)return unavailable();
      const version=Number(s.subscription_version);
      await tx.query('UPDATE store_subscriptions SET active=0 WHERE id=$1 AND account_id=$2 AND version=$3',
        [s.subscription_id,s.account_id,version]);
      await tx.query('DELETE FROM download_tickets WHERE subscription_id=$1 AND account_id=$2 AND subscription_version=$3',
        [s.subscription_id,s.account_id,version]);
      // Keep the typed v2 issuance receipts as settlement evidence. Serving
      // them still requires the current, active subscription and exact version.
    } else if (event.kind === 'operator-capability-retired') {
      const [row]=await tx.query<{account_id:string;capability:string}>(
        'SELECT account_id,capability FROM operator_capability_grants WHERE id=$1',[s.grant_id]);
      if(row&&(row.account_id!==s.account_id||row.capability!==s.capability))return unavailable();
      await tx.query(`WITH retired AS(
        UPDATE operator_capability_grants SET revoked_at=greatest(created_at,$1)
        WHERE id=$2 AND account_id=$3 AND capability=$4 AND revoked_at IS NULL RETURNING account_id
      ) INSERT INTO operator_access_versions(account_id,version)
        SELECT account_id,1 FROM retired ON CONFLICT(account_id) DO UPDATE SET version=operator_access_versions.version+1`,
        [recorded_at,s.grant_id,s.account_id,s.capability]);
    } else if (event.kind === 'privacy-export-grant-retired') {
      const [row]=await tx.query<{subject_id:string;request_id:string;session_id:string}>(
        'SELECT subject_id,request_id,session_id FROM privacy_export_grants WHERE id=$1',[s.grant_id]);
      if(row&&(row.subject_id!==s.account_id||row.request_id!==s.request_id||row.session_id!==s.session_id))return unavailable();
      await tx.query('UPDATE privacy_export_grants SET consumed_at=coalesce(consumed_at,$1) WHERE id=$2 AND subject_id=$3 AND request_id=$4 AND session_id=$5',
        [recorded_at,s.grant_id,s.account_id,s.request_id,s.session_id]);
    } else if (event.kind === 'privacy-export-publication-retired') {
      const [request]=await tx.query<{subject_id:string;request_type:string;export_key:string|null}>(
        'SELECT subject_id,request_type,export_key FROM privacy_requests WHERE id=$1',[s.request_id]);
      if(request&&(request.subject_id!==s.account_id||request.request_type!=='export'))return unavailable();
      const [publication]=await tx.query<{subject_id:string;request_id:string;object_key:string}>(
        'SELECT subject_id,request_id,object_key FROM privacy_exports WHERE id=$1',[s.publication_id]);
      if(publication){
        if(!request||publication.subject_id!==s.account_id||publication.request_id!==s.request_id)return unavailable();
        const [snapshot]=await tx.query<{subject_id:string;request_id:string}>(
          'SELECT subject_id,request_id FROM privacy_export_snapshots WHERE id=$1',[s.publication_id]);
        if(snapshot&&(snapshot.subject_id!==s.account_id||snapshot.request_id!==s.request_id))return unavailable();
        await tx.query("UPDATE privacy_exports SET status='retired' WHERE id=$1",[s.publication_id]);
        await tx.query("UPDATE privacy_export_snapshots SET status='retired' WHERE id=$1",[s.publication_id]);
        // The flat export path also reads the request directly. Remove only
        // the pointer to this publication; preserve a replacement and all
        // evidence about physical objects, which replay never deletes.
        await tx.query('UPDATE privacy_requests SET export_expires_at=NULL WHERE id=$1 AND export_key=$2',[s.request_id,publication.object_key]);
      }else if(request?.export_key){
        // A dangling or legacy-only pointer cannot be attributed to the
        // retired publication without its row. Do not reopen access.
        const [replacement]=await tx.query('SELECT id FROM privacy_exports WHERE object_key=$1 AND subject_id=$2 AND request_id=$3',
          [request.export_key,s.account_id,s.request_id]);
        if(!replacement)return unavailable();
      }
    } else if (event.kind === 'privacy-hold-started') {
      const rows=await tx.query<{subject_id:string;legal_hold:number;restore_hold_episode_id:string|null}>(
        'SELECT subject_id,legal_hold,restore_hold_episode_id FROM privacy_requests WHERE id=$1',[s.request_id]);
      if(rows.length){
        const row=rows[0];
        if(row.subject_id!==s.account_id||row.legal_hold===1&&row.restore_hold_episode_id!==s.hold_id)return unavailable();
        await tx.query('UPDATE privacy_requests SET legal_hold=1,restore_hold_episode_id=$1 WHERE id=$2 AND subject_id=$3',
          [s.hold_id,s.request_id,s.account_id]);
      }
    } else if (event.kind === 'global-retention-hold-started') {
      const [row]=await tx.query<{legal_hold:number;restore_hold_episode_id:string|null}>(
        "SELECT legal_hold,restore_hold_episode_id FROM retention_settings WHERE id='default'",[]);
      if(!row||row.legal_hold===1&&row.restore_hold_episode_id!==s.hold_id)return unavailable();
      if(row.legal_hold===0)await tx.query(`UPDATE retention_settings SET legal_hold=1,restore_hold_episode_id=$1,
        version=version+1,updated_at=greatest(updated_at,$2) WHERE id='default'`,[s.hold_id,recorded_at]);
    } else if (event.kind === 'asset-retention-hold-started') {
      const [row]=await tx.query<{owner_id:string;legal_hold:number|null;restore_hold_episode_id:string|null}>(
        'SELECT a.owner_id,r.legal_hold,r.restore_hold_episode_id FROM assets a LEFT JOIN asset_retention r ON r.asset_id=a.id WHERE a.id=$1',[s.asset_id]);
      if(row){
        if(row.owner_id!==s.owner_id||row.legal_hold===null||row.legal_hold===1&&row.restore_hold_episode_id!==s.hold_id)return unavailable();
        if(row.legal_hold===0)await tx.query(`UPDATE asset_retention SET legal_hold=1,restore_hold_episode_id=$1,
          version=version+1,updated_at=greatest(updated_at,$2) WHERE asset_id=$3`,[s.hold_id,recorded_at,s.asset_id]);
      }
    } else {
      await tx.query('UPDATE accounts SET disabled_at=coalesce(disabled_at,$1) WHERE id=$2 AND auth_epoch=$3', [recorded_at,s.account_id,Number(s.auth_epoch)]);
    }
  }
}
