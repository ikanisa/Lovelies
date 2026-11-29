package com.lovelies.frontend.preview

import android.content.Context
import android.net.Uri
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Audience eligibility is separate from identity, subject consent and photo access. */
internal object AudienceProtocol {
    const val PROTOCOL="lovelies-audience-v2"
    const val LEGACY_PROTOCOL="lovelies-audience-v1"
    const val POLICY="audience-2026-10-24-v1"
    val purposes=setOf("face_authentication","photo_matching","photo_processing")
    val gateErrors=setOf("audience_required","age_not_supported","guardian_approval_required","audience_policy_changed","audience_age_review_required","audience_review_required","audience_restricted")
    fun date(value: Any?): Long? = if(value==null)null else try { java.time.Instant.parse(NativeProtocol.text(value)).toEpochMilli() } catch(problem: Exception) { throw LiveFailure("audience_response_invalid") }
    fun flags(value: Any?): Map<String,Boolean> {
        val raw=NativeProtocol.obj(value)
        if(raw.keys!=purposes || raw.values.any { it !is Boolean })throw LiveFailure("audience_response_invalid")
        return raw.mapValues { it.value as Boolean }
    }
    fun captureAuthority(challenge: WireObject,now: Long=System.currentTimeMillis()) {
        val held=NativeProtocol.obj(challenge["audience_authority"])
        if(held["protocol"]!="lovelies-audience-challenge-v1" || held["policy_version"]!=POLICY ||
            NativeProtocol.id(held["account_id"])!=NativeProtocol.id(challenge["account_id"]) ||
            NativeProtocol.id(held["device_id"])!=NativeProtocol.id(challenge["device_id"]) ||
            NativeProtocol.id(held["challenge_id"])!=NativeProtocol.id(challenge["challenge_id"]) ||
            NativeProtocol.text(held["purpose"])!=NativeProtocol.text(challenge["purpose"]))throw LiveFailure("audience_response_invalid")
        NativeProtocol.integer(held["audience_version"],1)
        val expiry=date(held["expires_at"]) ?: throw LiveFailure("audience_response_invalid")
        val challengeExpiry=date(challenge["expires_at"]) ?: throw LiveFailure("audience_response_invalid")
        if(expiry<=now || expiry>challengeExpiry)throw LiveFailure("audience_authority_expired")
    }
    fun decision(band: String): WireObject {
        if(band !in setOf("under13","13_17","18_plus"))throw LiveFailure("audience_choice_required")
        return mapOf("at_least_13" to (band!="under13"),"guardian_required" to (band=="13_17"))
    }
    fun renewalConsent(policy: String): WireObject {
        if(policy.isBlank() || policy.length>128)throw LiveFailure("face_policy_required")
        return mapOf("purpose" to "face_authentication","policy_version" to policy,"granted" to true)
    }
    fun renewalReceipt(value: Any?,body: WireObject,currentVersion: Long): String {
        val receipt=NativeProtocol.obj(value);val from=NativeProtocol.integer(body["expected_version"],1)
        val minor=body["guardian_required"]==true
        val fields=setOf("operation_key","from_version","to_version","next_step")+(if(minor)setOf("guardian_request_id") else emptySet())
        if(receipt.keys!=fields || receipt["operation_key"]!=body["operation_key"] || NativeProtocol.integer(receipt["from_version"],1)!=from || NativeProtocol.integer(receipt["to_version"],1)!=from+1 || currentVersion<from+1 || receipt["next_step"] !in if(minor)setOf("guardian_review") else setOf("face_login","profile_recovery"))throw LiveFailure("audience_response_invalid")
        if(minor)NativeProtocol.id(receipt["guardian_request_id"])
        return receipt["next_step"] as String
    }
    fun validateDeviceReviewBody(body: WireObject) {
        val minor=body["guardian_required"]==true
        validateDecisionBody(body,!minor)
        if(body["at_least_13"]!=true || NativeProtocol.integer(body["expected_version"],1)<1)throw LiveFailure("audience_operation_scope_changed")
    }
    fun validateDecisionBody(body: WireObject,renewal: Boolean=false) {
        val fields=setOf("at_least_13","guardian_required","expected_version","policy_version","operation_key")+(if(renewal)setOf("consent") else emptySet())
        if(body.keys!=fields || body["at_least_13"] !is Boolean || body["guardian_required"] !is Boolean || body["at_least_13"]==false && body["guardian_required"]==true || renewal && (body["at_least_13"]!=true || body["guardian_required"]!=false))throw LiveFailure("audience_operation_scope_changed")
        NativeProtocol.integer(body["expected_version"],if(renewal)1 else 0);operationKey(body["operation_key"])
        if(body["policy_version"]!=POLICY)throw LiveFailure("audience_policy_changed")
        if(renewal) {
            val consent=NativeProtocol.obj(body["consent"])
            if(consent!=renewalConsent(NativeProtocol.text(consent["policy_version"],128)))throw LiveFailure("audience_operation_scope_changed")
        }
    }
    fun operationKey(value: Any?): String=NativeProtocol.text(value,128).takeIf { Regex("[A-Za-z0-9._:-]{16,128}").matches(it) } ?: throw LiveFailure("audience_response_invalid")
}
data class GuardianRequest(val id: String,val child: String,val state: String,val revision: Long,val expires: Long,val purposes: Map<String,Boolean>) {
    companion object {
        fun parse(value: Any?,expectedChild: String?=null): GuardianRequest {
            val row=NativeProtocol.obj(value);val child=NativeProtocol.id(row["child_account_id"])
            val state=NativeProtocol.text(row["state"])
            if(expectedChild!=null && child!=expectedChild || row["policy_version"]!=AudienceProtocol.POLICY || state !in setOf("pending","under_review","approved","rejected","withdrawn","expired"))throw LiveFailure("audience_response_invalid")
            AudienceProtocol.date(row["created_at"]) ?: throw LiveFailure("audience_response_invalid")
            val flags=AudienceProtocol.flags(row["purposes"])
            if(state!="approved" && flags.values.any { it })throw LiveFailure("audience_response_invalid")
            return GuardianRequest(NativeProtocol.id(row["id"]),child,state,NativeProtocol.integer(row["revision"],1),AudienceProtocol.date(row["expires_at"]) ?: throw LiveFailure("audience_response_invalid"),flags)
        }
    }
}
/** Eligibility attributes are retained; the age-range label is derived only in memory. */
data class AudienceDecision(val atLeast13: Boolean?,val guardianRequired: Boolean?,val status: String,val version: Long,
    val nextReview: Long?,val reviewRequired: Boolean,val source: String?,val ruleVersion: String?,val territory: String?,val declaredAt: Long?,val legacyReceipt: Boolean=false) {
    val band: String get()=when { atLeast13==null->"unknown";!atLeast13->"under13";guardianRequired==true->"13_17";else->"18_plus" }
    fun needsReview(now: Long=System.currentTimeMillis()): Boolean=reviewRequired || nextReview?.let { it<=now }==true
    companion object {
        private val fields=setOf("at_least_13","guardian_required","status","version","policy_version","source","rule_version","territory","declared_at","next_review_at","review_required")
        fun parse(value: Any?,legacyReceipt: Boolean=false,signedLegacyDevice: Boolean=false): AudienceDecision {
            val row=NativeProtocol.obj(value)
            val oldFields=setOf("age_band","status","version","policy_version","next_review_at")
            if(row.keys!=if(legacyReceipt)oldFields else fields)throw LiveFailure("audience_response_invalid")
            val oldBand=if(legacyReceipt)NativeProtocol.text(row["age_band"]).also { if(it !in setOf("unknown","under13","13_17","18_plus"))throw LiveFailure("audience_response_invalid") } else null
            val atLeast=if(legacyReceipt)oldBand.takeUnless { it=="unknown" }?.let { it!="under13" } else row["at_least_13"] as? Boolean
            val guardian=if(legacyReceipt)oldBand.takeUnless { it=="unknown" }?.let { it=="13_17" } else row["guardian_required"] as? Boolean
            if(!legacyReceipt && (row["at_least_13"]!=null && row["at_least_13"] !is Boolean || row["guardian_required"]!=null && row["guardian_required"] !is Boolean))throw LiveFailure("audience_response_invalid")
            if((atLeast==null)!=(guardian==null) || atLeast==false && guardian==true)throw LiveFailure("audience_response_invalid")
            val status=NativeProtocol.text(row["status"]);val version=NativeProtocol.integer(row["version"])
            val next=AudienceProtocol.date(row["next_review_at"])
            val required=if(legacyReceipt)false else row["review_required"] as? Boolean ?: throw LiveFailure("audience_response_invalid")
            val source=if(legacyReceipt)null else row["source"]?.let { NativeProtocol.text(it) }
            val rule=if(legacyReceipt)null else row["rule_version"]?.let { NativeProtocol.text(it) }
            val territory=if(legacyReceipt)null else row["territory"]?.let { NativeProtocol.text(it) }
            val declared=if(legacyReceipt)null else AudienceProtocol.date(row["declared_at"])
            if(status !in setOf("unknown","blocked","guardian_pending","eligible","suspended"))throw LiveFailure("audience_response_invalid")
            if(atLeast==null) {
                if(version!=0L || status!="unknown" || row["policy_version"]!=null || next!=null || required || source!=null || rule!=null || territory!=null || declared!=null)throw LiveFailure("audience_response_invalid")
            } else {
                if(version<1 || row["policy_version"]!=AudienceProtocol.POLICY || status=="unknown" || atLeast==false && status!="blocked" || atLeast==true && guardian==false && status !in setOf("eligible","suspended"))throw LiveFailure("audience_response_invalid")
                if(!legacyReceipt) {
                    if(source !in setOf("self_declaration","independent_review","legacy_declaration") || rule!="audience-13-plus-guardian-v1" || territory!="global" || declared==null)throw LiveFailure("audience_response_invalid")
                    if(signedLegacyDevice) {
                        if(source!="legacy_declaration" || declared<0 || next!=null && next<=declared || required!=(next!=null && next<=System.currentTimeMillis()))throw LiveFailure("audience_response_invalid")
                    } else if(next==null || next<=declared || next-declared>365L*24*60*60*1000)throw LiveFailure("audience_response_invalid")
                }
                if(required && atLeast==true && guardian==false && status!="suspended")throw LiveFailure("audience_response_invalid")
            }
            return AudienceDecision(atLeast,guardian,status,version,next,required,source,rule,territory,declared,legacyReceipt)
        }
    }
}
data class AudienceState(val account: String,val decision: AudienceDecision,val capabilities: Map<String,Boolean>,val request: GuardianRequest?,val authorityExpires: Long?,val currentV1: Boolean=false) {
    val band get()=decision.band
    val status get()=decision.status
    val version get()=decision.version
    val nextReview get()=decision.nextReview
    val reviewRequired get()=decision.needsReview()
    fun allows(purpose: String,now: Long=System.currentTimeMillis()): Boolean {
        if(decision.legacyReceipt && currentV1) {
            if(purpose !in AudienceProtocol.purposes || decision.needsReview(now) || status!="eligible" || decision.atLeast13!=true || capabilities[purpose]!=true)return false
            return decision.guardianRequired==false || request?.let { it.state=="approved" && it.expires>now && it.purposes[purpose]==true }==true
        }
        if(decision.legacyReceipt || purpose !in AudienceProtocol.purposes || status!="eligible" || decision.atLeast13!=true || capabilities[purpose]!=true || decision.needsReview(now) || nextReview==null || authorityExpires==null || authorityExpires<=now)return false
        return decision.guardianRequired==false || request?.let { it.state=="approved" && it.expires>now && it.purposes[purpose]==true }==true
    }
    companion object {
        /** Only a fresh authenticated projection can grant the v15 capability set. A replayed receipt cannot. */
        fun current(value: WireObject,expectedAccount: String): AudienceState {
            val state=parse(value,expectedAccount,allowLegacyReceipt=true)
            return if(state.decision.legacyReceipt)state.copy(currentV1=true) else state
        }
        fun parse(value: Any?,expectedAccount: String,allowLegacyReceipt: Boolean=false): AudienceState {
            val root=NativeProtocol.obj(value)
            val legacy=allowLegacyReceipt && root["protocol"]==AudienceProtocol.LEGACY_PROTOCOL
            val fields=setOf("protocol","policy_version","account_id","audience","guardian_request","capabilities")+(if(legacy)emptySet() else setOf("authority_expires_at"))
            if(root.keys!=fields || !legacy && root["protocol"]!=AudienceProtocol.PROTOCOL || root["policy_version"]!=AudienceProtocol.POLICY || NativeProtocol.id(root["account_id"])!=expectedAccount)throw LiveFailure("audience_response_invalid")
            val decision=AudienceDecision.parse(root["audience"],legacy);val flags=AudienceProtocol.flags(root["capabilities"])
            val authority=if(legacy)null else AudienceProtocol.date(root["authority_expires_at"])
            if(!legacy && (flags.values.any { it }!=(authority!=null) || authority!=null && (decision.nextReview==null || authority>decision.nextReview)))throw LiveFailure("audience_response_invalid")
            if(decision.atLeast13==null && flags.values.any { it } || decision.status!="eligible" && flags.values.any { it } || decision.reviewRequired && flags.values.any { it })throw LiveFailure("audience_response_invalid")
            val request=root["guardian_request"]?.let { GuardianRequest.parse(it,expectedAccount) }
            if(decision.atLeast13==null && request!=null)throw LiveFailure("audience_response_invalid")
            if(decision.guardianRequired==true && decision.status=="eligible" && (request==null || request.state!="approved" || authority!=null && authority>request.expires || flags.any { (purpose,allowed)->allowed && request.purposes[purpose]!=true }))throw LiveFailure("audience_response_invalid")
            return AudienceState(expectedAccount,decision,flags,request,authority)
        }
    }
}
data class AudienceDeviceGuardianRequest(val id: String,val state: String,val revision: Long,val expires: Long) {
    companion object {
        fun parse(value: Any?): AudienceDeviceGuardianRequest {
            val row=NativeProtocol.obj(value)
            if(row.keys!=setOf("id","state","revision","policy_version","expires_at") || row["policy_version"]!=AudienceProtocol.POLICY || row["state"] !in setOf("pending","under_review","approved","rejected","withdrawn","expired"))throw LiveFailure("audience_response_invalid")
            return AudienceDeviceGuardianRequest(NativeProtocol.id(row["id"]),row["state"] as String,NativeProtocol.integer(row["revision"],1),AudienceProtocol.date(row["expires_at"]) ?: throw LiveFailure("audience_response_invalid"))
        }
    }
}
data class AudienceDeviceStatus(val account: String,val device: String,val decision: AudienceDecision,val renewalAvailable: Boolean,val guardianReviewAvailable: Boolean,val nextStep: String,val request: AudienceDeviceGuardianRequest?,val renewalNextStep: String?,val authorityExpires: Long?) {
    companion object {
        fun parse(value: WireObject,account: String,device: String,nonce: String,operation: WireObject?=null): AudienceDeviceStatus {
            val fields=setOf("protocol","account_id","device_id","request_nonce","audience","renewal_available","guardian_review_available","next_step","guardian_request","authority_expires_at")+(if(operation==null)emptySet() else setOf("renewal"))
            val legacy=value["protocol"]=="lovelies-audience-device-legacy-v1"
            if(value.keys!=fields || !legacy && value["protocol"]!="lovelies-audience-device-v1" || value["account_id"]!=account || value["device_id"]!=device || value["request_nonce"]!=nonce || value["renewal_available"] !is Boolean || value["guardian_review_available"] !is Boolean || value["next_step"] !in setOf("face_login","profile_recovery","guardian_review","audience_review"))throw LiveFailure("audience_response_invalid")
            val decision=AudienceDecision.parse(value["audience"],signedLegacyDevice=legacy)
            val authority=AudienceProtocol.date(value["authority_expires_at"])
            if(authority!=null && (decision.status!="eligible" || decision.reviewRequired || !legacy && decision.nextReview==null || decision.nextReview!=null && authority>decision.nextReview))throw LiveFailure("audience_response_invalid")
            if(value["renewal_available"]==true && (decision.atLeast13!=true || decision.guardianRequired!=false) || value["guardian_review_available"]==true && (decision.atLeast13!=true || decision.guardianRequired!=true))throw LiveFailure("audience_response_invalid")
            val request=value["guardian_request"]?.let(AudienceDeviceGuardianRequest::parse)
            if(decision.guardianRequired!=true && request!=null)throw LiveFailure("audience_response_invalid")
            if(authority!=null && decision.guardianRequired==true && (request==null || request.state!="approved" || authority>request.expires))throw LiveFailure("audience_response_invalid")
            if(legacy) {
                if(operation!=null || value["renewal_available"]==true || value["guardian_review_available"]==true || value["next_step"]=="audience_review")throw LiveFailure("audience_response_invalid")
                if(value["next_step"]=="face_login") {
                    val current=authority?.let { it>System.currentTimeMillis() } ?: (decision.guardianRequired==false && decision.nextReview==null)
                    if(decision.atLeast13!=true || decision.status!="eligible" || decision.needsReview() || !current)throw LiveFailure("audience_response_invalid")
                } else if(authority!=null)throw LiveFailure("audience_response_invalid")
                if(decision.status=="eligible" && decision.guardianRequired==true && (request?.state!="approved" || request.expires<=System.currentTimeMillis()))throw LiveFailure("audience_response_invalid")
            }
            val next=operation?.let { AudienceProtocol.renewalReceipt(value["renewal"],it,decision.version) }
            if(operation?.get("guardian_required")==true && decision.version==NativeProtocol.integer(operation["expected_version"],1)+1 && request?.id!=NativeProtocol.obj(value["renewal"])["guardian_request_id"])throw LiveFailure("audience_response_invalid")
            return AudienceDeviceStatus(account,device,decision,value["renewal_available"] as Boolean,value["guardian_review_available"] as Boolean,value["next_step"] as String,request,next,authority)
        }
    }
}
data class AudienceChange(val audience: AudienceState?,val request: GuardianRequest?,val nextStep: String?=null)

/** Narrow own-account controls remain usable while product/biometric permission is held. */
internal object OwnAccountControls {
    fun registeredSession(account: String?,sessionAccount: String?,method: String?): Boolean =
        account!=null && account==sessionAccount && method=="registered_face"
    fun weakRead(path: String): Boolean=path in setOf("/privacy/center","/me/sessions","/me/devices") || Regex("/privacy/operations/[A-Za-z0-9._:-]{16,128}").matches(path)
    fun weakPost(path: String): Boolean=path in setOf("/auth/session/revoke","/auth/device/revoke") || Regex("/privacy-exports/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/grant").matches(path)
    fun retainAudienceFailure(problem: LiveFailure): Boolean=problem.ambiguous || problem.status !in 400..499 || problem.code in setOf("operation_key_conflict","explicit_auth_consent_required","face_policy_changed","consent_policy_changed","audience_policy_changed")
    fun exportIntent(value: Any?,account: String): PendingIntent {
        val row=NativeProtocol.obj(value);val payload=NativeProtocol.obj(row["payload"])
        val key=AudienceProtocol.operationKey(row["key"])
        if(row["account"]!=account || row["source"]!="privacy" || row["action"]!="privacy.request.export" || row["path"]!="/privacy/export" || row["method"]!="POST" || payload["operation_key"]!=key || payload.keys.any { it !in setOf("reason","operation_key") })throw LiveFailure("privacy_operation_scope_changed")
        payload["reason"]?.let { NativeProtocol.text(it,2000) }
        return PendingIntent(account,"privacy","privacy.request.export",key,payload,"/privacy/export","POST")
    }
    fun exportReceipt(value: WireObject,account: String) {
        val row=NativeProtocol.obj(value["privacy_request"])
        if(row["request_type"]!="export" || NativeProtocol.id(row["subject_user_id"])!=account || NativeProtocol.id(row["requested_by"])!=account)throw LiveFailure("privacy_operation_scope_changed")
        NativeProtocol.id(row["id"])
    }
    fun withdrawalBlocksOwn(value: Any?,origin: String,account: String): Boolean {
        val row=NativeProtocol.obj(value)
        if(row["origin"]!=origin || row["account"]!=account)return false
        // A damaged own-account safety record cannot silently reopen the camera.
        val child=runCatching { NativeProtocol.id(row["child"]) }.getOrNull() ?: return true
        return child==account
    }
    fun guardianReference(origin: String,account: String,request: String): WireObject=mapOf("origin" to origin,"account" to NativeProtocol.id(account),"request" to NativeProtocol.id(request))
    fun referenceRequest(value: Any?,origin: String,account: String): String {
        val row=NativeProtocol.obj(value)
        if(row.keys!=setOf("origin","account","request") || row["origin"]!=origin || row["account"]!=account)throw LiveFailure("guardian_reference_scope_changed")
        return NativeProtocol.id(row["request"])
    }
}

/** A fresh strong profile read authorizes only the next bound local photo collection step. */
internal class LocalCollectionAuthority private constructor(val scope: SessionScope,val account: String,val audience: AudienceState,private val token: String) {
    override fun toString()="LocalCollectionAuthority(scope_bound=true)"
    fun assertCurrent(current: SessionScope,actor: LiveCredentials?,now: Long=System.currentTimeMillis()) {
        if(current!=scope || current.accountId!=account || actor?.account!=account || actor.method!="registered_face" || actor.token!=token || actor.expires<=now || !audience.allows("face_authentication",now) || !audience.allows("photo_processing",now))throw LiveFailure("capture_context_changed")
    }
    companion object {
        fun parse(profile: WireObject,audience: AudienceState,scope: SessionScope,actor: LiveCredentials,now: Long=System.currentTimeMillis()): LocalCollectionAuthority {
            if(profile.keys!=setOf("user_id","name","profile_scope") || profile["profile_scope"]!="registered_face_profile" || NativeProtocol.id(profile["user_id"])!=actor.account || audience.account!=actor.account)throw LiveFailure("face_profile_requires_status")
            NativeProtocol.text(profile["name"])
            return LocalCollectionAuthority(scope,actor.account,audience,actor.token).also { it.assertCurrent(scope,actor,now) }
        }
    }
}

data class LiveCredentials(val account: String,val token: String,val refresh: String,val method: String,val expires: Long,val wire: WireObject)
data class PendingIntent(val account: String,val source: String,val action: String,val key: String,val payload: WireObject,val path: String?=null,val method: String="POST") {
    fun wire(): WireObject = mapOf("account" to account,"source" to source,"action" to action,"key" to key,"payload" to payload,"path" to path,"method" to method)
}
class CloudflareTransport(private val endpoint: String,private val fence: SessionFence,
    private val openConnection: (String)->HttpURLConnection={ URL(it).openConnection() as HttpURLConnection }) {
    private val connections=ConcurrentHashMap.newKeySet<HttpURLConnection>()
    fun pendingCancellation(): ()->Unit {
        val pending=connections.toList()
        return { pending.forEach { if(connections.remove(it))it.disconnect() } }
    }
    fun cancel()=pendingCancellation().invoke()
    fun action(action: String,payload: WireObject,scope: SessionScope,token: String?): ByteArray {
        NativeProtocol.validateActionPayload(action,payload)
        val bytes=NativeProtocol.canonical(mapOf("action" to action,"payload" to payload)).toByteArray(Charsets.UTF_8)
        return try { request("/community/action",scope,token,"POST",bytes) } finally { bytes.fill(0) }
    }
    fun request(path: String,scope: SessionScope,token: String?,method: String="GET",body: ByteArray?=null,
        type: String="application/json",headers: Map<String,String> = emptyMap(),binary: Boolean=false,binaryLimit: Int=4*1024*1024,documentLimit: Int?=null,expectedStatus: Int?=null,
        beforeWrite: (()->Unit)?=null,onWriteAttempt: (()->Unit)?=null,responseHeaders: ((Map<String,String>)->Unit)?=null,octets: Boolean=false): ByteArray {
        if(!path.startsWith('/') || path.startsWith("//") || path.contains('\\'))throw LiveFailure("invalid_api_path")
        if(endpoint.isBlank())throw LiveFailure("api_endpoint_unconfigured")
        fence.assert(scope)
        val connection=openConnection(endpoint+path)
        connections.add(connection)
        try {
            connection.connectTimeout=10000;connection.readTimeout=45000;connection.instanceFollowRedirects=false
            connection.requestMethod=method;connection.setRequestProperty("Accept",if(octets)"application/octet-stream" else if(binary)"image/*" else "application/json")
            if(token!=null)connection.setRequestProperty("Authorization","Bearer $token")
            headers.forEach { (key,value) -> connection.setRequestProperty(key,value) }
            if(body!=null) {
                connection.doOutput=true;connection.setRequestProperty("Content-Type",type);connection.setFixedLengthStreamingMode(body.size)
                fence.assert(scope);connection.outputStream.use { stream ->
                    // Acquiring a stream can suspend on connection setup. Check
                    // product permission again at the actual body-write port.
                    fence.assert(scope);beforeWrite?.invoke();fence.assert(scope)
                    onWriteAttempt?.invoke();stream.write(body)
                }
            }
            val status=connection.responseCode;fence.assert(scope)
            if(expectedStatus!=null && status in 200..299 && status!=expectedStatus)throw LiveFailure("response_invalid",status)
            if(status in 300..399)throw LiveFailure("unsafe_redirect",status,method!="GET")
            val input=if(status in 200..299)connection.inputStream else connection.errorStream
            val maximum=if(octets && status in 200..299)binaryLimit.coerceIn(1,1024*1024) else if(binary && status in 200..299)binaryLimit.coerceIn(1,25*1024*1024) else documentLimit?.coerceIn(1,20*1024*1024) ?: (2*1024*1024)
            val bytes=input?.use { stream ->
                val output=java.io.ByteArrayOutputStream();val buffer=ByteArray(8192)
                try { while(true) { val n=stream.read(buffer);fence.assert(scope);if(n<0)break
                    if(output.size()+n>maximum)throw LiveFailure("response_too_large");output.write(buffer,0,n) };output.toByteArray() }
                finally { buffer.fill(0);output.reset() }
            } ?: ByteArray(0)
            fence.assert(scope)
            if(status !in 200..299) {
                val code=runCatching { JSONObject(bytes.toString(Charsets.UTF_8)).optJSONObject("error")?.optString("code") }.getOrNull()?.takeIf { it.isNotEmpty() } ?: "server_unavailable"
                bytes.fill(0);throw LiveFailure(code,status,method!="GET" && status>=500)
            }
            if(binary && !Regex("image/(jpeg|png|webp|gif)(;.*)?").matches(connection.contentType.orEmpty())) { bytes.fill(0);throw LiveFailure("preview_invalid") }
            if(octets && connection.contentType.orEmpty().substringBefore(';').trim()!="application/octet-stream") { bytes.fill(0);throw LiveFailure("response_invalid") }
            if(!binary && !octets && !connection.contentType.orEmpty().startsWith("application/json")) { bytes.fill(0);throw LiveFailure("response_invalid") }
            try { responseHeaders?.invoke(listOf("content-type","content-length","x-lovelies-source-version","x-lovelies-content-sha256").mapNotNull { key ->
                connection.getHeaderField(key)?.let { key to it }
            }.toMap()) } catch(problem: Exception) { bytes.fill(0);throw problem }
            return bytes
        } catch(error: LiveFailure) { throw error }
        catch(error: Exception) { fence.assert(scope);throw LiveFailure("connection_unavailable",ambiguous=method!="GET") }
        finally { connections.remove(connection);connection.disconnect() }
    }
}

class CloudflareRepository private constructor(suppliedContext: Context?,endpoint: String,private val boundary: RepositoryBoundary?,private val managedAnonymousSignup: Boolean,private val managedSessionRefresh: Boolean) {
    constructor(context: Context,endpoint: String=BuildConfig.API_BASE_URL):this(context,endpoint,null,false,false)
    internal constructor(context: Context,endpoint: String,managedAnonymousSignup: Boolean,managedSessionRefresh: Boolean=false):this(context,endpoint,null,managedAnonymousSignup,managedSessionRefresh)
    internal constructor(endpoint: String,boundary: RepositoryBoundary,managedAnonymousSignup: Boolean=false,managedSessionRefresh: Boolean=false):this(null,endpoint,boundary,managedAnonymousSignup,managedSessionRefresh)
    private val applicationContext: Context?=suppliedContext?.applicationContext
    private val context: Context get()=applicationContext ?: throw LiveFailure("android_context_unavailable")
    val baseUrl=if(endpoint.isBlank())"" else if(BuildConfig.DEBUG)NativeProtocol.baseUrl(endpoint,true) else NativeProtocol.productionBaseUrl(endpoint)
    // The vault copies storage paths without retaining Context; preserve an
    // explicitly scoped namespace without retaining an Activity or wrapper.
    private val vault: RepositoryVault=boundary?.vault ?: AndroidRepositoryVault(suppliedContext ?: throw LiveFailure("android_context_unavailable"),baseUrl)
    private val coordinator=SessionStorageCoordinator.forVault(vault.authorityKey)
    val fence=SessionFence(coordinator.generation)
    private val storageLock=coordinator.snapshots
    private val authorityStorage=SessionAuthorityStorage(vault,baseUrl,coordinator,fence)
    private val transport=CloudflareTransport(baseUrl,fence)
    private val mutex=Mutex()
    private val photoUploadMutex=Mutex()
    private val downloadMutex=Mutex()
    private val exportMutex=Mutex()
    private val storage = ConcurrentHashMap<String,Any?>()
    private data class PublishedCredential(val value: LiveCredentials,val generation: Long)
    private val publishedCredential=java.util.concurrent.atomic.AtomicReference<PublishedCredential?>(null)
    val credentials: LiveCredentials? get() {
        val held=publishedCredential.get() ?: return null
        val current=fence.scope()
        return held.value.takeIf { held.generation==current.authorityGeneration && it.account==current.accountId }
    }
    private fun publishCredential(value: LiveCredentials,expected: SessionScope): SessionScope {
        authorityStorage.assertPublication(expected)
        authorityStorage.assertCredential(value.wire)
        val next=fence.publish(expected,value.account)
        publishedCredential.set(PublishedCredential(value,next.authorityGeneration))
        fence.assert(next);return next
    }
    private fun clearCredential() { publishedCredential.set(null) }
    private data class Retirement(val scope: SessionScope,val actor: LiveCredentials?,val snapshot: WireObject)
    private val retirement=java.util.concurrent.atomic.AtomicReference<Retirement?>(null)
    private val cleanupScope=CoroutineScope(SupervisorJob()+Dispatchers.IO)
    @Volatile var retirementFailure: LiveFailure?=null;private set
    val retirementPending get()=retirement.get()!=null
    /** Close publication before touching storage, media, keys, transports or a coroutine mutex. */
    fun retireSessionAuthority(expected: SessionScope=currentScope()): SessionScope {
        retirement.get()?.let { if(it.scope==currentScope())return it.scope }
        val actor=credentials
        val held=storage.toMap()+(actor?.wire?.let { mapOf("credentials" to it) } ?: emptyMap())
        val cancelPending=transport.pendingCancellation()
        val next=fence.retire(expected)
        clearCredential();retirementFailure=null
        retirement.set(Retirement(next,actor,held))
        cleanupScope.launch { cancelPending() }
        return next
    }
    private fun retireForRestriction(expected: SessionScope): SessionScope {
        var next=retireSessionAuthority(expected)
        var held=retirement.get() ?: throw LiveFailure("session_retirement_unconfirmed",503,true)
        try {
            next=authorityStorage.persistRetirement(next,held.snapshot)
            if(next!=held.scope) { val updated=held.copy(scope=next);if(!retirement.compareAndSet(held,updated))throw LiveFailure("session_changed");held=updated }
            val latest=authorityStorage.reloadRetired(next)
            storage.clear();storage.putAll(latest)
            retirement.compareAndSet(held,null)
            return next
        } catch(problem: Exception) {
            retirementFailure=LiveFailure("session_retirement_unconfirmed",503,true)
            throw retirementFailure!!
        }
    }
    var identity: DeviceIdentity?=null;private set
    var pending: PendingIntent?=null;private set
    @Volatile var accountDeletion: GuestDeletionRecord?=null;private set
    @Volatile var guestDeletion: GuestDeletionRecord?=null;private set
    @Volatile var enrollment: EnrollmentJournal?=null;private set
    @Volatile var accountRecovery: AccountRecoveryJournal?=null;private set
    @Volatile var recoveryKeyIntent: RecoveryKeyIntent?=null;private set
    @Volatile var faceLifecycle: FaceLifecycleJournal?=null;private set
    private var storageBlocked=false
    val faceCaptureCount get()=if(faceLifecycle?.loginKey!=null)faceLifecycle?.accepted?.size ?: 0
        else if(faceLifecycle?.intent?.capture==true && faceLifecycle?.state !in setOf("registered","credentials_pending"))faceLifecycle?.accepted?.size ?: 0
        else if(accountRecovery!=null && accountRecovery?.state !in setOf("registered","credentials_pending")) { if(accountRecovery?.accepted==true)1 else 0 }
        else if(challenge?.get("purpose")=="registration")enrollment?.accepted?.size ?: captures.size else captures.size
    private var challenge: WireObject?=null
    private var signingAlias: String?=null
    private var pendingDevice: DeviceIdentity?=null
    private val captures=mutableListOf<WireObject>()
    init {
        boundary?.let { injected ->
            storage.putAll(injected.initialStorage);pending=injected.initialPending
            injected.initialPending?.let { storage["pending"]=it.wire() }
            injected.initialSession?.let { publishCredential(it,fence.scope()) }
        }
    }
    fun currentScope()=fence.scope()
    // Publication is atomic and never waits for this storage lock. All snapshot writers share
    // this independent per-vault lock and the exact disk baseline owned by authorityStorage.
    private fun saveCandidate(candidate: WireObject,scope: SessionScope=currentScope(),adopting: Boolean=false) =
        authorityStorage.save(candidate,scope,adopting)
    private fun save() = synchronized(storageLock) { saveCandidate(storage.toMap()) }
    fun saved(key: String): Any? = storage[key]
    fun remember(key: String,value: Any?,expectedScope: SessionScope=currentScope()) = synchronized(storageLock) {
        fence.assert(expectedScope)
        val candidate=storage.toMap().filterKeys { it!=key }+(value?.let { mapOf(key to it) } ?: emptyMap())
        saveCandidate(candidate,expectedScope);storage.clear();storage.putAll(candidate)
    }
    private fun cameraLogin(): CameraLoginJournal?=storage["camera_login"]?.let { CameraLoginJournal.restore(it,baseUrl) }
    val cameraLoginHeld get()=storage.containsKey("camera_login")
    private fun cameraLoginOwner(record: CameraLoginJournal): CameraLoginOwner {
        val life=faceLifecycle;val recovery=accountRecovery;val setup=enrollment
        val active=when {
            life?.blocksPrivate==true->CameraLoginOwner(life.account,life.alias,life.device,life.jwk)
            recovery!=null->CameraLoginOwner(recovery.account,recovery.alias,recovery.device ?: throw LiveFailure("face_login_scope_changed"),recovery.jwk)
            setup!=null->CameraLoginOwner(setup.account,setup.alias,setup.device ?: throw LiveFailure("face_login_scope_changed"),setup.jwk)
            else->null
        }
        val stable=identity?.let { CameraLoginOwner(it.account,it.alias,it.device) }
            ?: life?.let { CameraLoginOwner(it.account,it.alias,it.device,it.jwk) }
        return selectCameraLoginOwner(record,active,stable).also { it.assertKey(vault.existingDevice(it.alias)) }
    }
    private fun saveCameraLogin(value: CameraLoginJournal?,scope: SessionScope)=synchronized(storageLock) {
        fence.assert(scope)
        val candidate=storage.toMap().filterKeys { it!="camera_login" }+(value?.let { mapOf("camera_login" to it.wire()) } ?: emptyMap())
        synchronized(storageLock) { saveCandidate(candidate,scope);storage.clear();storage.putAll(candidate) }
    }
    private fun clearPrivateScope() {
        retireOriginalStaging(all=true);transport.cancel();retireExportBytes();challenge=null;captures.clear()
        listOfNotNull(signingAlias,pendingDevice?.alias).filter { it!=identity?.alias && it!=enrollment?.alias && it!=accountRecovery?.alias && it!=faceLifecycle?.alias }.distinct().forEach(vault::deleteDevice)
        signingAlias=null;pendingDevice=null
    }
    fun invalidateReads(expected: SessionScope?=null): SessionScope {
        val before=expected ?: currentScope();val account=credentials?.account
        val cancelPending=transport.pendingCancellation()
        val staging=originalStagingRows()
        val next=fence.publish(before,account)
        cleanupScope.launch {
            cancelPending()
            synchronized(storageLock) { retireStagingRows(staging,System.currentTimeMillis(),all=true) }
        }
        return next
    }
    fun cancelFace(expected: SessionScope?=null): SessionScope {
        val next=invalidateReads(expected)
        cleanupScope.launch {
            runCatching { synchronized(storageLock) {
                fence.assert(next);clearPrivateScope()
                if(cameraLogin()?.state in setOf("ready","rejected"))saveCameraLogin(null,next)
            } }
        }
        return next
    }
    fun authenticationLost(): kotlinx.coroutines.Job {
        val next=retireSessionAuthority()
        return cleanupScope.launch { try { logout(expectedScope=next) } catch(problem: LiveFailure) { retirementFailure=problem } }
    }
    fun abandonReadReview() = synchronized(storageLock) {
        if(pending?.action in listOf("sharing.snapshot","sharing.preview") && !StoreRecoveryRetention.isStore(pending?.wire()) && !StoreRecoveryRetention.isStore(storage["pending"])) { pending=null;storage.remove("pending");save() }
    }
    private fun parseCredentials(value: WireObject,expected: String? = null): LiveCredentials {
        authorityStorage.assertCredential(value)
        val token=NativeProtocol.text(value["access_token"],8192);val parts=token.split('.')
        if(parts.size!=3)throw LiveFailure("credentials_invalid")
        val claims=runCatching { jsonMap(JSONObject(Base64.getUrlDecoder().decode(parts[1]).toString(Charsets.UTF_8))) }.getOrElse { throw LiveFailure("credentials_invalid") }
        val account=NativeProtocol.id(claims["sub"])
        if(expected!=null && account!=expected || value["account_id"]!=null && NativeProtocol.id(value["account_id"])!=account
            || claims["iss"]!=BuildConfig.FACE_TOKEN_ISSUER || claims["aud"]!="lovelies-clients")throw LiveFailure("credentials_invalid")
        val method=NativeProtocol.text(value["auth_method"])
        if(method !in listOf("anonymous","registered_face") || method!=claims["auth_method"])throw LiveFailure("credentials_invalid")
        NativeProtocol.credentialRoles(claims["roles"])
        val expires=NativeProtocol.integer(claims["exp"],1,9007199254740991)*1000
        val refresh=NativeProtocol.text(value["refresh_token"],200)
        if(!Regex("lvs_[A-Za-z0-9_-]{43}").matches(refresh))throw LiveFailure("credentials_invalid")
        return LiveCredentials(account,token,refresh,method,expires,value)
    }
    private fun refreshJournal()=storage["refresh_delivery"]?.let { RefreshDeliveryJournal.restore(it,baseUrl) }
    private fun hasPendingRefresh()=storage.containsKey("refresh_delivery")
    private fun needsRefresh(actor: LiveCredentials)=hasPendingRefresh() || actor.expires<=System.currentTimeMillis()+30000
    private fun retiredRefreshes(value: WireObject=storage.toMap()): List<RefreshDeliveryJournal> =
        value["retired_refresh_deliveries"]?.let { NativeProtocol.rows(it,16).map { row->RefreshDeliveryJournal.restore(row,baseUrl) } } ?: emptyList()
    private fun retireRefreshCandidate(candidate: WireObject): WireObject {
        val journal=refreshJournal()
        val held=(retiredRefreshes()+retiredRefreshes(candidate)+listOfNotNull(journal?.retired())).distinctBy { it.rotationKey }
        if(held.isEmpty())return candidate
        val retained=if(held.size<=16)held else held.filter { it.state!="cancelled" }
        if(retained.size>16)throw LiveFailure("secure_storage_full")
        return candidate.filterKeys { it!="refresh_delivery" }+mapOf("retired_refresh_deliveries" to retained.map(RefreshDeliveryJournal::wire))
    }
    /** Only already validated face verification may supersede an unresolved refresh attempt. */
    private fun credentialCandidate(candidate: WireObject): WireObject {
        if(!hasPendingRefresh())return candidate
        val value=candidate["credentials"]?.let(NativeProtocol::obj) ?: return candidate
        val journal=refreshJournal()!!
        val stored=storage["credentials"]?.let(NativeProtocol::obj)
        // Phase records retain their face-auth envelope. Keep the delivery proof in the credential slot
        // until the separate journal-clear write succeeds, including a restart between those writes.
        if(stored!=null && journal.isSuccessor(stored) && stored["access_token"]==value["access_token"] && stored["refresh_token"]==value["refresh_token"])
            return candidate+mapOf("credentials" to stored)
        if(value["protocol"]=="lovelies-face-auth-v1" && value["status"]=="authenticated" && value["auth_method"]=="registered_face") {
            if(stored?.get("access_token")!=value["access_token"] && !journal.isSuccessor(value))return retireRefreshCandidate(candidate)
        }
        return candidate
    }
    private fun currentManagedRefresh(actor: LiveCredentials): List<ManagedSessionRefresh> {
        val held=vault.managedRefresh(managedSessionRefresh)
        if(held.any { it.matches(actor) })throw LiveFailure("managed_refresh_requires_reconciliation")
        return held
    }
    private fun refreshManagedActor(actor: LiveCredentials,scope: SessionScope,
        publish: (WireObject,LiveCredentials,SessionScope)->SessionScope): Pair<LiveCredentials,SessionScope> {
        val (original,reservation)=synchronized(storageLock) {
            fence.assert(scope)
            val held=currentManagedRefresh(actor)
            if(hasPendingRefresh() || guestDeletion!=null || accountDeletion!=null || enrollment!=null ||
                accountRecovery!=null || faceLifecycle!=null || cameraLoginHeld || audienceOperationPending || guardianWithdrawalOperationPending)
                throw LiveFailure("managed_refresh_lifecycle_requires_reconciliation")
            if(held.size>=ManagedSessionRefresh.LIMIT)throw LiveFailure("managed_refresh_journal_full")
            val durable=vault.load()["credentials"]?.let(NativeProtocol::obj)
            if(credentials?.token!=actor.token || credentials?.refresh!=actor.refresh ||
                durable?.get("access_token")!=actor.token || durable?.get("refresh_token")!=actor.refresh)
                throw LiveFailure("session_changed")
            val next=ManagedSessionRefresh.create(baseUrl,actor)
            if(!vault.changeManagedRefresh(held,held+next))throw LiveFailure("managed_refresh_requires_reconciliation")
            held to next
        }
        try {
            val value=json("/auth/session/refresh",scope,null,"POST",reservation.request(actor))
            val next=parseCredentials(value,actor.account)
            reservation.assertSuccessor(next)
            synchronized(storageLock) {
                fence.assert(scope)
                val durable=vault.load()["credentials"]?.let(NativeProtocol::obj)
                if(durable?.get("access_token")!=actor.token || durable?.get("refresh_token")!=actor.refresh)
                    throw LiveFailure("session_changed")
                val nextScope=publish(value,next,scope)
                // The successor is already durable. If cleanup fails the hold
                // remains for the old token and never resends it.
                runCatching { vault.changeManagedRefresh(original+reservation,original) }
                return next to nextScope
            }
        } catch(error: Exception) {
            synchronized(storageLock) {
                if(currentScope()==scope && credentials?.token==actor.token && credentials?.refresh==actor.refresh) {
                    runCatching {
                        val durable=vault.load()
                        val previous=durable["credentials"]?.let(NativeProtocol::obj)
                        if(previous?.get("access_token")==actor.token && previous?.get("refresh_token")==actor.refresh) {
                            val candidate=durable-"credentials"
                            saveCandidate(candidate);storage.clear();storage.putAll(candidate)
                        }
                    }
                    clearCredential();fence.switch(null);clearPrivateScope()
                }
            }
            throw error
        }
    }
    private fun refreshActor(initial: LiveCredentials,initialScope: SessionScope,
        publish: (WireObject,LiveCredentials,SessionScope)->SessionScope): Pair<LiveCredentials,SessionScope> {
        currentManagedRefresh(initial)
        if(managedSessionRefresh) {
            if(!needsRefresh(initial))return initial to initialScope
            return refreshManagedActor(initial,initialScope,publish)
        }
        var actor=initial;var scope=initialScope;var rotations=0
        while(needsRefresh(actor)) {
            if(rotations++>=3)throw LiveFailure("refresh_delivery_requires_status")
            val owner=identity?.takeIf { it.account==actor.account }
            val journal=synchronized(storageLock) {
                fence.assert(scope)
                (refreshJournal() ?: RefreshDeliveryJournal.create(baseUrl,actor.account,actor.method,actor.refresh,owner?.device,owner?.alias)).also {
                    it.assertOwner(baseUrl,actor.account,actor.method,owner?.device,owner?.alias)
                }
            }
            val restored=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),actor.account) }
                ?.takeIf { journal.isSuccessor(it.wire) }
            val adopted=deliverRefresh(
                writeIntent={ synchronized(storageLock) {
                    fence.assert(scope)
                    val held=refreshJournal()
                    if(held!=null)journal.assertIntent(held)
                    val saved=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),actor.account) }
                        ?: throw LiveFailure("refresh_delivery_scope_changed")
                    if(restored==null) { journal.assertOriginal(actor.refresh);journal.assertOriginal(saved.refresh) }
                    else if(saved.token!=restored.token || saved.refresh!=restored.refresh)throw LiveFailure("refresh_delivery_scope_changed")
                    synchronized(storageLock) {
                        val candidate=storage.toMap()+mapOf("refresh_delivery" to journal.wire())
                        saveCandidate(candidate);storage.clear();storage.putAll(candidate)
                    }
                } },
                dispatch={ restored?.wire ?: json("/auth/session/refresh",scope,null,"POST",journal.request()) },
                adoptDurably={ value->
                    val next=parseCredentials(value,actor.account)
                    journal.assertSuccessor(value,next.account,next.method,next.refresh,next.expires)
                    synchronized(storageLock) { fence.assert(scope);journal.assertIntent(refreshJournal()) }
                    val nextScope=publish(value,next,scope)
                    next to nextScope
                },
                retireAfterAdoption={ (next,nextScope)-> synchronized(storageLock) {
                    fence.assert(nextScope);journal.assertIntent(refreshJournal())
                    val saved=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),next.account) }
                        ?: throw LiveFailure("refresh_delivery_storage_unavailable")
                    if(saved.token!=next.token || saved.refresh!=next.refresh)throw LiveFailure("refresh_delivery_scope_changed")
                    synchronized(storageLock) {
                        val candidate=storage.toMap()-"refresh_delivery"
                        saveCandidate(candidate);storage.clear();storage.putAll(candidate)
                    }
                } })
            actor=adopted.first;scope=adopted.second
        }
        return actor to scope
    }
    /** Local retirement precedes network work; an ambiguous cancellation never restores credentials. */
    private fun cancelRetiredRefresh() {
        val journal=retiredRefreshes().firstOrNull { it.state=="retired" } ?: return
        runCatching {
            val localFence=SessionFence();val scope=localFence.switch(journal.account)
            val body=NativeProtocol.canonical(journal.cancellationBody()).toByteArray()
            val response=try { CloudflareTransport(baseUrl,localFence).request("/auth/session/refresh/cancel",scope,null,"POST",body) } finally { body.fill(0) }
            val next=try { journal.cancelled(jsonMap(JSONObject(response.toString(Charsets.UTF_8)))) } finally { response.fill(0) }
            synchronized(storageLock) { run {
                val held=retiredRefreshes();val current=held.firstOrNull { it.rotationKey==journal.rotationKey } ?: return@runCatching
                journal.assertIntent(current)
                val candidate=storage.toMap()+mapOf("retired_refresh_deliveries" to held.map { if(it.rotationKey==journal.rotationKey)next.wire() else it.wire() })
                saveCandidate(candidate);storage.clear();storage.putAll(candidate)
            } }
        }
    }
    private fun install(value: WireObject,expected: String?=null,expectedScope: SessionScope=currentScope()): SessionScope = synchronized(storageLock) {
        fence.assert(expectedScope)
        val next=parseCredentials(value,expected)
        val candidate=credentialCandidate(storage.toMap()+mapOf("credentials" to value))
        saveCandidate(candidate,expectedScope,adopting=true)
        clearPrivateScope();val scope=publishCredential(next,expectedScope)
        storage.clear();storage.putAll(candidate);scope
    }
    private fun json(path: String,scope: SessionScope=currentScope(),token: String?=credentials?.token,method: String="GET",body: WireObject?=null,expectedStatus: Int?=null,
        beforeWrite: (()->Unit)?=null,onWriteAttempt: (()->Unit)?=null,headers: Map<String,String> = emptyMap(), accept: String?=null): WireObject {
        val requestHeaders=if(accept==null)headers else headers+mapOf("Accept" to accept)
        boundary?.takeUnless { it.useNetwork }?.let { injected ->
            fence.assert(scope)
            if(body!=null) {
                if(beforeWrite!=null)injected.beforeJsonWrite?.invoke()
                beforeWrite?.invoke();fence.assert(scope);onWriteAttempt?.invoke()
            }
            val response=when {
                requestHeaders.isNotEmpty() && injected.headerJson!=null -> injected.headerJson.invoke(path,scope,token,method,body,expectedStatus,requestHeaders)
                headers.isEmpty() -> injected.json(path,scope,token,method,body,expectedStatus)
                else -> throw LiveFailure("download_header_boundary_unavailable")
            }
            return response.also { fence.assert(scope);if(it["access_token"]!=null)authorityStorage.assertResponse(body,it,scope) }
        }
        val bytes=body?.let { NativeProtocol.canonical(it).toByteArray(Charsets.UTF_8) }
        val response=try { transport.request(path,scope,token,method,bytes,headers=requestHeaders,expectedStatus=expectedStatus,beforeWrite=beforeWrite,onWriteAttempt=onWriteAttempt) } finally { bytes?.fill(0) }
        try { fence.assert(scope);return jsonMap(JSONObject(response.toString(Charsets.UTF_8))).also { if(it["access_token"]!=null)authorityStorage.assertResponse(body,it,scope) } }
        catch(error: LiveFailure) { throw error } catch(error: Exception) { throw LiveFailure("response_invalid") }
        finally { response.fill(0) }
    }
    fun canRestoreBackground(account: String,device: String,batch: String): Boolean {
        val held=authorityStorage.load()
        if(held.keys.any { it in setOf("registered_deletion","guest_deletion","enrollment","account_recovery","camera_login") })return false
        val lifecycle=held["face_lifecycle"]?.let { FaceLifecycleJournal.restore(it,baseUrl) }
        if(lifecycle?.blocksPrivate==true)return false
        val credentials=(held["credentials"] as? Map<*,*>)?.let(NativeProtocol::obj)?.let { parseCredentials(it,account) } ?: return false
        if(runCatching { currentManagedRefresh(credentials) }.isFailure)return false
        val identity=held["device"] as? Map<*,*> ?: return false
        return credentials.method=="registered_face" && identity["account"]==account && identity["device"]==device
            && BackgroundTransfers.permitted(held["background_upload"],account,device,batch)
    }
    private fun bootstrapAnonymous(scope: SessionScope) {
        val body=synchronized(storageLock) {
            fence.assert(scope)
            if(scope.accountId!=null || credentials!=null || storageBlocked)throw LiveFailure("anonymous_signup_scope_changed")
            if(vault.managedRefresh(managedSessionRefresh).isNotEmpty())throw LiveFailure("managed_refresh_requires_reconciliation")
            val key=vault.managedSignupKey(managedAnonymousSignup)
            if(managedAnonymousSignup) {
                if(key==null || !Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}").matches(key))
                    throw LiveFailure("managed_signup_requires_reconciliation")
                mapOf("operation_key" to key)
            } else {
                if(key!=null)throw LiveFailure("managed_signup_requires_reconciliation")
                emptyMap()
            }
        }
        val value=json("/auth/anonymous",scope,null,"POST",body)
        if(managedAnonymousSignup && value["auth_method"]!="anonymous")throw LiveFailure("credentials_invalid")
        install(value,expectedScope=scope)
    }
    suspend fun bootstrap(): WireObject = withContext(Dispatchers.IO) { mutex.withLock {
        val restoreScope=currentScope()
        val managedHolds=synchronized(storageLock) {
        fence.assert(restoreScope)
        val loaded=try { authorityStorage.load() } catch(problem: Exception) { storageBlocked=true;throw problem }
        authorityStorage.assertLoaded(currentScope())
        val holds=vault.managedRefresh(managedSessionRefresh)
        if(managedSessionRefresh && loaded["refresh_delivery"]!=null)throw LiveFailure("legacy_refresh_requires_reconciliation")
        if(loaded.isEmpty() && vault.hasEnrollmentKeys()) { storageBlocked=true;throw LiveFailure("enrollment_storage_unavailable") }
        storageBlocked=false;storage.clear();storage.putAll(loaded.filterValues { it!=null })
        faceLifecycle=try { storage["face_lifecycle"]?.let { FaceLifecycleJournal.restore(it,baseUrl) } } catch(problem: Exception) { storageBlocked=true;throw problem }
        accountRecovery=try { storage["account_recovery"]?.let { AccountRecoveryJournal.restore(it,baseUrl) } } catch(problem: Exception) { storageBlocked=true;throw problem }
        recoveryKeyIntent=storage["recovery_key_intent"]?.let { RecoveryKeyIntent.restore(it,baseUrl) }
        enrollment=try { storage["enrollment"]?.let { EnrollmentJournal.restore(it,baseUrl) } } catch(problem: Exception) { storageBlocked=true;throw problem }
        storage["photo_uploads"]?.let { raw -> val held=PhotoUploadBatch.restore(raw,baseUrl);storage["photo_uploads"]=held.copy(paused=true).wire();save() }
        identity=(storage["device"] as? Map<*, *>)?.let { NativeProtocol.obj(it) }?.let { DeviceIdentity(NativeProtocol.id(it["account"]),NativeProtocol.text(it["alias"]),NativeProtocol.text(it["handle"]),NativeProtocol.id(it["device"])) }
        cameraLogin()?.let { held->
            cameraLoginOwner(held)
        }
        pending=StoreRecoveryRetention.restorePending(storage["pending"])
        adoptLegacyDownload()
        (storage["credentials"] as? Map<*, *>)?.let { publishCredential(parseCredentials(NativeProtocol.obj(it)),currentScope()) }
        pruneExportDelivery()
        refreshJournal()?.let { if(it.state!="pending")throw LiveFailure("refresh_delivery_storage_unavailable") }
        retiredRefreshes().forEach { if(it.state=="pending")throw LiveFailure("refresh_delivery_storage_unavailable") }
        guestDeletion=storage["guest_deletion"]?.let { GuestDeletionRecord.restore(it,baseUrl,credentials?.account,credentials?.method) }
        accountDeletion=StoreRecoveryRetention.registeredDeletion(storage.toMap(),baseUrl)
        if(accountDeletion!=null) {
            if(credentials!=null && credentials?.account!=accountDeletion!!.account)throw LiveFailure("deletion_account_changed")
            return@withLock emptyMap()
        }
        // A deletion receipt must be recovered before /me or a replacement anonymous account.
        if(guestDeletion!=null) {
            clearCredential();fence.switch(null)
            if(guestDeletion?.receipt?.completed==true) { storage.remove("credentials");save() }
            return@withLock emptyMap()
        }
        if(vault.hasUnreferencedEnrollmentKeys((listOfNotNull(enrollment?.alias,identity?.alias,accountRecovery?.alias,faceLifecycle?.alias)+retiredAliases().map { NativeProtocol.text(it["alias"]) }+archivedRecoveries().map { it.alias }+retiredLifecycles().map { it.alias }).toSet())) {
            storageBlocked=true;throw LiveFailure("enrollment_storage_unavailable")
        }
        faceLifecycle?.let {
            val stagedRecovery=!it.blocksPrivate && accountRecovery?.account==it.account && identity?.alias==accountRecovery?.alias && identity?.device==accountRecovery?.device
            if(!stagedRecovery && (identity?.account!=it.account || identity?.device!=it.device || identity?.alias!=it.alias))throw LiveFailure("face_profile_scope_changed")
            if(it.blocksPrivate)return@withLock emptyMap()
        }
        accountRecovery?.let {
            if(credentials!=null && credentials!!.account !in listOfNotNull(it.sourceAccount,it.account))throw LiveFailure("account_recovery_scope_changed")
            return@withLock emptyMap()
        }
        enrollment?.let {
            if(credentials!=null && credentials!!.account!=it.account)throw LiveFailure("enrollment_scope_changed")
            return@withLock emptyMap()
        }
        holds
        }
        if(!managedSessionRefresh)cancelRetiredRefresh()
        if(cameraLoginHeld)return@withLock emptyMap()
        val predecessor=credentials
        if(predecessor!=null && managedHolds.any { it.matches(predecessor) }) {
            synchronized(storageLock) { clearCredential();fence.switch(null);clearPrivateScope() }
            if(predecessor.method=="registered_face" && identity?.account==predecessor.account)return@withLock emptyMap()
            throw LiveFailure("managed_refresh_requires_reconciliation")
        }
        if(credentials!=null) {
            try { ensureFresh();return@withLock json("/me") }
            catch(error: LiveFailure) {
                if(error.status !in listOf(401,403) || error.code in AudienceProtocol.gateErrors || hasPendingRefresh())throw error
                synchronized(storageLock) {
                    val retired=retireForRestriction(currentScope())
                    val candidate=SessionAuthorityStorage.retiredSnapshot(storage.toMap())
                    saveCandidate(candidate,retired);storage.clear();storage.putAll(candidate)
                    pending=StoreRecoveryRetention.restorePending(candidate["pending"])
                }
            }
        }
        if(faceLifecycle!=null || identity!=null)return@withLock emptyMap()
        if(hasPendingRefresh())throw LiveFailure("refresh_delivery_requires_status")
        bootstrapAnonymous(currentScope())
        json("/me")
    } }
    private fun publishGuestStorage(candidate: WireObject,record: GuestDeletionRecord?,scope: SessionScope=currentScope(),adopting: Boolean=false,afterDurableWrite: ()->Unit = {}) {
        record?.assertOrigin(baseUrl)
        var retained=candidate+(storage["retired_refresh_deliveries"]?.let { mapOf("retired_refresh_deliveries" to it) } ?: emptyMap())
        val refresh=refreshJournal()
        if(refresh!=null)retained=if(record?.receipt?.completed==true || retained["credentials"]==null)retireRefreshCandidate(retained)
            else retained+mapOf("refresh_delivery" to refresh.wire())
        persistGuestDeletionState(retained,{ saveCandidate(it,scope,adopting) }) { saved ->
            afterDurableWrite()
            storage.clear();storage.putAll(saved.filterValues { it!=null })
            // Publish the exact durable slot with the same transition, even when cleanup retired private state.
            pending=StoreRecoveryRetention.restorePending(saved["pending"])
            guestDeletion=record
        }
    }
    private fun saveGuestDeletion(record: GuestDeletionRecord) = synchronized(storageLock) {
        publishGuestStorage(storage.toMap()+mapOf("guest_deletion" to record.wire()),record)
    }
    private fun assertGuestDeletion(record: GuestDeletionRecord,scope: SessionScope) {
        fence.assert(scope);record.assertOrigin(baseUrl);record.assertSameIntent(guestDeletion)
        credentials?.let { record.assertOriginalAnonymous(it.account,it.method) }
    }
    private class GuestPhase(var scope: SessionScope)
    private data class GuestPhaseResult(val record: GuestDeletionRecord,val scope: SessionScope)
    private fun acceptGuestDeletion(record: GuestDeletionRecord,response: WireObject,phase: GuestPhase): GuestDeletionRecord =
        withGuestDeletionPhase(fence,phase.scope,record,{guestDeletion}) {
        assertGuestDeletion(record,phase.scope)
        val next=record.copy(receipt=GuestDeletionReceipt.parse(response,record),statusUnavailable=false)
        synchronized(storageLock) {
            val retiredForAccount=if(next.receipt?.completed==true)retiredAliases().filter { it["account"]==record.account } else emptyList()
            val retiredRecoveries=if(next.receipt?.completed==true)archivedRecoveries().filter { it.account==record.account } else emptyList()
            val previous=storage.toMap()+(identity?.wire()?.let { mapOf("device" to it) } ?: emptyMap())
            val candidate=next.acceptedStorage(previous)
            publishGuestStorage(candidate,next) {
                // A failed vault write must leave the prior receipt, credentials and device refs intact.
                clearPrivateScope()
                if(identity?.account==record.account) { vault.deleteDevice(identity?.alias);identity=null }
                retiredForAccount.forEach { vault.deleteDevice(NativeProtocol.text(it["alias"])) }
                retiredRecoveries.forEach { vault.deleteDevice(it.alias) }
                if(next.receipt?.completed==true && enrollment?.account==record.account) { vault.deleteDevice(enrollment?.alias);enrollment=null }
                if(next.receipt?.completed==true && accountRecovery?.account==record.account) { vault.deleteDevice(accountRecovery?.alias);accountRecovery=null }
                clearCredential();pending=StoreRecoveryRetention.pending(pending);phase.scope=fence.publish(phase.scope,null)
            }
            recoveryKeyIntent=storage["recovery_key_intent"]?.let { RecoveryKeyIntent.restore(it,baseUrl) }
        }
        next
    }
    private fun thawOriginalGuest(record: GuestDeletionRecord,phase: GuestPhase): Pair<LiveCredentials,SessionScope> {
        val original=withGuestDeletionPhase(fence,phase.scope,record,{guestDeletion}) {
            assertGuestDeletion(record,phase.scope)
            val stored=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),record.account) }
                ?: throw LiveFailure("deletion_account_unavailable")
            record.assertOriginalAnonymous(stored.account,stored.method)
            phase.scope=publishCredential(stored,phase.scope)
            stored
        }
        try {
            if(needsRefresh(original)) {
                refreshActor(original,phase.scope) { result,refreshed,refreshScope->
                withGuestDeletionPhase(fence,refreshScope,record,{guestDeletion}) {
                    assertGuestDeletion(record,refreshScope)
                    record.assertOriginalAnonymous(refreshed.account,refreshed.method)
                    synchronized(storageLock) {
                        publishGuestStorage(storage.toMap()+mapOf("credentials" to result),guestDeletion,phase.scope,adopting=true) {
                            clearPrivateScope();phase.scope=publishCredential(refreshed,phase.scope)
                        }
                    }
                    phase.scope
                }
                }
            }
            return withGuestDeletionPhase(fence,phase.scope,record,{guestDeletion}) {
                assertGuestDeletion(record,phase.scope)
                (credentials ?: throw LiveFailure("deletion_account_unavailable")) to phase.scope
            }
        } catch(problem: Throwable) {
            freezeGuest(record,phase)
            throw problem
        }
    }
    private fun freezeGuest(record: GuestDeletionRecord,phase: GuestPhase) {
        try {
            withGuestDeletionPhase(fence,phase.scope,record,{guestDeletion}) {
                credentials?.let {
                    record.assertOriginalAnonymous(it.account,it.method)
                    clearPrivateScope();clearCredential();phase.scope=fence.publish(phase.scope,null)
                }
            }
        } catch(problem: LiveFailure) {
            // A cancelled phase cannot clean up or reinstate a newer session.
            if(problem.code!="session_changed")throw problem
        }
    }
    private fun dispatchGuestDeletion(record: GuestDeletionRecord,phase: GuestPhase): GuestDeletionRecord {
        try {
            val (original,scope)=thawOriginalGuest(record,phase)
            assertGuestDeletion(record,scope)
            return acceptGuestDeletion(record,json("/privacy/account-deletion",scope,original.token,"POST",record.requestBody()),phase)
        } finally { if(guestDeletion!=null)freezeGuest(record,phase) }
    }
    private fun checkGuestDeletionLocked(): GuestPhaseResult {
        val record=guestDeletion ?: throw LiveFailure("deletion_record_unavailable")
        val phase=GuestPhase(currentScope());val scope=phase.scope;assertGuestDeletion(record,scope)
        try {
            // The receipt is read-only and independent of revoked enrollment credentials.
            val result=json("/privacy/account-deletion/status",scope,null,"POST",mapOf("status_token" to record.statusToken))
            return GuestPhaseResult(acceptGuestDeletion(record,result,phase),phase.scope)
        } catch(problem: LiveFailure) {
            if(problem.status!=404 || problem.code!="deletion_status_unavailable")throw problem
            val unavailable=synchronized(storageLock) {
                assertGuestDeletion(record,scope)
                record.copy(statusUnavailable=true).also(::saveGuestDeletion)
            }
            val original=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),record.account) }
            if(!unavailable.mayRetry(original?.account,original?.method))return GuestPhaseResult(unavailable,phase.scope)
            try { return GuestPhaseResult(dispatchGuestDeletion(unavailable,phase),phase.scope) }
            catch(expired: LiveFailure) {
                if(expired.status !in listOf(401,403) || hasPendingRefresh())throw expired
                // Expired/revoked credentials cannot recreate the old account or redirect this receipt.
                return withGuestDeletionPhase(fence,phase.scope,unavailable,{guestDeletion}) {
                    assertGuestDeletion(unavailable,phase.scope)
                    synchronized(storageLock) {
                        publishGuestStorage(storage.toMap().filterKeys { it!="credentials" },unavailable) {
                            clearPrivateScope();clearCredential();phase.scope=fence.publish(phase.scope,null)
                        }
                    }
                    GuestPhaseResult(unavailable,phase.scope)
                }
            }
        }
    }
    private fun exportSession(actor: LiveCredentials): String {
        val parts=actor.token.split('.')
        if(parts.size!=3)throw LiveFailure("privacy_export_session_changed")
        return runCatching { NativeProtocol.id(jsonMap(JSONObject(Base64.getUrlDecoder().decode(parts[1]).toString(Charsets.UTF_8)))["jti"]) }
            .getOrElse { throw LiveFailure("privacy_export_session_changed") }
    }
    private fun exportIntent(): PrivacyExportIntent?=storage["privacy_export_delivery"]?.let { PrivacyExportIntent.restore(it,baseUrl) }
    private fun exportOwned(record: PrivacyExportIntent,actor: LiveCredentials?): Boolean = actor!=null && actor.method=="registered_face"
        && record.owns(baseUrl,actor.account,runCatching { exportSession(actor) }.getOrNull(),NativeProtocol.sha256(actor.token.toByteArray(Charsets.UTF_8)))
    private fun saveExportIntent(record: PrivacyExportIntent,scope: SessionScope) = synchronized(storageLock) {
        fence.assert(scope)
        if(!exportOwned(record,credentials))throw LiveFailure("privacy_export_session_changed")
        val candidate=storage.toMap()+mapOf("privacy_export_delivery" to record.wire())
        try { saveCandidate(candidate) }
        catch(problem: Exception) {
            // A later unrelated edit cannot erase an operation key or durable staging proof whose write acknowledgement was lost.
            storage["privacy_export_delivery"]=record.wire()
            if(problem is kotlinx.coroutines.CancellationException)throw problem
            throw LiveFailure("privacy_export_storage_unavailable")
        }
        storage.clear();storage.putAll(candidate)
    }
    private fun discardLegacyExport() {
        val raw=storage["staged_export"] ?: return
        // Legacy staging has no session/expiry proof. It is never eligible for a new document write.
        runCatching {
            val record=NativeProtocol.obj(raw)
            val account=NativeProtocol.id(record["account"]);val request=NativeProtocol.id(record["request"]);val file=NativeProtocol.id(record["file"])
            val bytes=vault.stagedPhoto(account,request,file)
            try { if(NativeProtocol.sha256(bytes)==record["sha256"])vault.removeStagedPhoto(file) } finally { bytes.fill(0) }
        }
        remember("staged_export",null)
    }
    /** Startup, session changes and the foreground deadline task share the same owner-bound cleanup. */
    fun pruneExportDelivery(now: Long=System.currentTimeMillis(),elapsed: Long?=null): Long? = synchronized(storageLock) {
        discardLegacyExport()
        val record=exportIntent() ?: return@synchronized null
        if(!record.completed && exportOwned(record,credentials)) {
            // Empty or already-retired staging needs no platform-clock read. Active delivery
            // still uses Android's sleep-inclusive monotonic time for its lifetime bound.
            val monotonic=elapsed ?: android.os.SystemClock.elapsedRealtime()
            if(record.live(now,monotonic))return@synchronized minOf(record.deadline-now,PrivacyExportIntent.MAX_AGE-(monotonic-record.elapsed))
        }
        removeExportFiles(record)
        remember("hosted_export_stage",null)
        remember("privacy_export_delivery",null)
        null
    }
    private fun removeExportFiles(record: PrivacyExportIntent) {
        fun remove(id: String) {
            if(!vault.hasStagedPhoto(id))return
            // Authentication of the encrypted AAD proves this is still the exact account/request/file.
            val bytes=vault.stagedPhoto(record.account,record.request,id)
            try { vault.removeStagedPhoto(id) } finally { bytes.fill(0) }
        }
        if(record.delivery?.chunked==true)ExportChunkFiles.each(record,::remove) else remove(record.file)
    }
    private fun retireExportBytes() {
        // Some authority transitions have already prepared a vault snapshot. Delete the exact encrypted payload now;
        // any retained old metadata still fails its token/session binding and is pruned on the next lifecycle pass.
        runCatching { exportIntent()?.let(::removeExportFiles) }
    }
    fun stagedExport(): WireObject? = synchronized(storageLock) {
        val record=runCatching { exportIntent() }.getOrNull() ?: return@synchronized null
        record.takeIf { it.staged && !it.completed && exportOwned(it,credentials) && it.live(System.currentTimeMillis(),android.os.SystemClock.elapsedRealtime()) }
            ?.let { mapOf("account" to it.account,"request" to it.request) }
    }
    fun retainedExportRequests(): Set<String> = synchronized(storageLock) {
        val record=runCatching { exportIntent() }.getOrNull() ?: return@synchronized emptySet()
        if(!record.completed && exportOwned(record,credentials) && record.live(System.currentTimeMillis(),android.os.SystemClock.elapsedRealtime()))setOf(record.request) else emptySet()
    }
    suspend fun saveExport(requestId: String,destination: Uri,expectedTokenHash: String)=withContext(Dispatchers.IO) { mutex.withLock {
        ownRegistered();val actor=credentials ?: throw LiveFailure("authentication_required");val scope=currentScope();NativeProtocol.id(requestId)
        val tokenHash=NativeProtocol.sha256(actor.token.toByteArray(Charsets.UTF_8))
        if(tokenHash!=expectedTokenHash)throw LiveFailure("privacy_export_session_changed")
        pruneExportDelivery()
        val held=exportIntent()
        if(held!=null && held.request!=requestId)throw LiveFailure("privacy_export_delivery_pending")
        val record=held ?: PrivacyExportIntent.create(baseUrl,actor.account,exportSession(actor),tokenHash,actor.expires,requestId,System.currentTimeMillis(),android.os.SystemClock.elapsedRealtime())
        fun current(value: PrivacyExportIntent) {
            fence.assert(scope)
            if(!exportOwned(value,credentials) || credentials?.token!=actor.token)throw LiveFailure("privacy_export_session_changed")
            if(!value.live(System.currentTimeMillis(),android.os.SystemClock.elapsedRealtime()))throw LiveFailure("privacy_export_delivery_expired")
        }
        suspend fun writeHostedGrant() {
            current(record);saveExportIntent(record,scope)
            val grantHeld=(saved("hosted_export_stage") as? Map<*,*>)?.let(NativeProtocol::obj)?.takeIf {
                it["file"]==record.file && it["account"]==actor.account && it["session"]==record.session && it["request"]==requestId
            }
            val proof=grantHeld ?: run {
                val grant=json("/privacy-exports/$requestId/grant",scope,actor.token,"POST",mapOf("operation_key" to record.createKey))
                current(record)
                if(NativeProtocol.id(grant["request_id"])!=requestId)throw LiveFailure("privacy_export_unverified")
                val expires=NativeProtocol.expiry(grant["expires_at"],System.currentTimeMillis());val path=NativeProtocol.text(grant["grant_path"],500)
                if(!Regex("^/privacy-exports/retrieve\\?grant=[A-Za-z0-9%._~-]{1,200}$").matches(path))throw LiveFailure("privacy_export_unverified")
                val data=transport.request(path,scope,actor.token,documentLimit=20*1024*1024)
                try {
                    current(record);jsonMap(JSONObject(data.toString(Charsets.UTF_8)))
                    vault.stagePhoto(actor.account,requestId,record.file,data)
                    mapOf("file" to record.file,"account" to actor.account,"session" to record.session,"request" to requestId,
                        "sha256" to NativeProtocol.sha256(data),"expires" to expires).also { remember("hosted_export_stage",it,scope) }
                } finally { data.fill(0) }
            }
            val data=vault.stagedPhoto(actor.account,requestId,record.file)
            fun ready() {
                current(record)
                if(NativeProtocol.integer(proof["expires"],1)<=System.currentTimeMillis())throw LiveFailure("privacy_export_delivery_expired")
            }
            try {
                ready()
                if(NativeProtocol.sha256(data)!=proof["sha256"])throw LiveFailure("privacy_export_unverified")
                context.contentResolver.openOutputStream(destination,"wt")?.use { out->
                    var offset=0
                    while(offset<data.size) { ready();val count=minOf(64*1024,data.size-offset);out.write(data,offset,count);offset+=count }
                    out.flush();ready()
                } ?: throw LiveFailure("export_write_failed")
                vault.removeStagedPhoto(record.file);remember("hosted_export_stage",null,scope);remember("privacy_export_delivery",null,scope)
            } finally { data.fill(0) }
        }
        var legacyEndpoint=false
        if(saved("hosted_export_stage")!=null) { writeHostedGrant();return@withLock }
        try { PrivacyExportRecovery(
            persist={ next->saveExportIntent(next,scope) },assertCurrent=::current,
            create={ intent->
                try { json("/privacy-exports/${intent.request}/deliveries",scope,actor.token,"POST",mapOf("operation_key" to intent.createKey)) }
                catch(problem: LiveFailure) {
                    legacyEndpoint=intent.delivery==null && problem.status in setOf(404,405) && problem.code in setOf("route_not_found","not_found","method_not_allowed")
                    throw problem
                }
            },
            retrieve={ proof->transport.request(proof.retrievePath,scope,actor.token,documentLimit=20*1024*1024) },
            readStage={ intent->if(vault.hasStagedPhoto(intent.file))vault.stagedPhoto(intent.account,intent.request,intent.file) else null },
            writeStage={ intent,bytes->current(intent);vault.stagePhoto(intent.account,intent.request,intent.file,bytes) },
            validateDocument={ bytes->jsonMap(JSONObject(bytes.toString(Charsets.UTF_8)));Unit },
            ack={ intent->json(intent.delivery!!.ackPath,scope,actor.token,"POST",mapOf("operation_key" to intent.ackKey,"sha256" to intent.delivery.hash)) },
            publish={ bytes,assertCurrent->
                try {
                    assertCurrent()
                    context.contentResolver.openOutputStream(destination,"wt")?.use { output->
                        var offset=0
                        while(offset<bytes.size) { assertCurrent();val count=minOf(64*1024,bytes.size-offset);output.write(bytes,offset,count);offset+=count }
                        output.flush();assertCurrent()
                    } ?: throw LiveFailure("export_write_failed")
                } catch(problem: java.io.IOException) { throw LiveFailure("export_write_failed") }
            },
            chunkedRun={ held->ChunkedPrivacyExportRecovery(
                persist={ next->saveExportIntent(next,scope) },assertCurrent=::current,
                read={ intent,id->current(intent);if(vault.hasStagedPhoto(id))vault.stagedPhoto(intent.account,intent.request,id) else null },
                write={ intent,id,bytes->current(intent);vault.stagePhoto(intent.account,intent.request,id,bytes);current(intent) },
                decode={ bytes->jsonMap(JSONObject(bytes.toString(Charsets.UTF_8))) },
                fetchManifest={ path->json(path,scope,actor.token) },
                fetchChunk={ path->transport.request(path,scope,actor.token,binaryLimit=1024*1024,octets=true) },
                ack={ intent->json(intent.delivery!!.ackPath,scope,actor.token,"POST",mapOf("operation_key" to intent.ackKey,"sha256" to intent.delivery.hash)) },
                publish={ pump->
                    try {
                        current(held)
                        context.contentResolver.openOutputStream(destination,"wt")?.use { output->
                            pump { bytes->output.write(bytes) };output.flush();current(held)
                        } ?: throw LiveFailure("export_write_failed")
                    } catch(problem: java.io.IOException) { throw LiveFailure("export_write_failed") }
                }
            ).run(held) }
        ).run(record) } catch(problem: LiveFailure) {
            if(!legacyEndpoint)throw problem
            writeHostedGrant()
        }
        pruneExportDelivery()
    } }
    private fun saveAccountDeletion(record: GuestDeletionRecord): SessionScope = synchronized(storageLock) {
        record.assertOrigin(baseUrl)
        if(record.receipt?.completed==true && credentials?.account==record.account)retireForRestriction(currentScope())
        val candidate=storage.toMap()+mapOf("registered_deletion" to record.wire())
        try { saveCandidate(candidate) }
        catch(problem: Exception) {
            val existing=StoreRecoveryRetention.registeredDeletion(storage.toMap(),baseUrl)
            if(existing!=null)record.assertSameIntent(existing)
            val retained=if(existing?.receipt?.completed==true)existing else record
            storage["registered_deletion_write_uncertainty"]=retained.wire()
            if(problem is kotlinx.coroutines.CancellationException)throw problem
            throw LiveFailure("deletion_storage_unavailable")
        }
        storage.clear();storage.putAll(candidate);accountDeletion=record
        currentScope()
    }
    suspend fun requestAccountDeletion(): GuestDeletionRecord=withContext(Dispatchers.IO) { mutex.withLock {
        synchronized(storageLock) { StoreRecoveryRetention.registeredDeletion(storage.toMap(),baseUrl)?.let { accountDeletion=it } }
        if(accountDeletion!=null)return@withLock checkAccountDeletionLocked()
        ownRegistered()
        val record=GuestDeletionRecord.create(baseUrl,credentials!!.account)
        saveAccountDeletion(record)
        val scope=currentScope()
        val response=json("/privacy/account-deletion",scope,credentials!!.token,"POST",record.requestBody())
        val next=record.copy(receipt=GuestDeletionReceipt.parse(response,record));saveAccountDeletion(next);next
    } }
    private fun checkAccountDeletionLocked(): GuestDeletionRecord {
        val record=synchronized(storageLock) { StoreRecoveryRetention.registeredDeletion(storage.toMap(),baseUrl) ?: accountDeletion } ?: throw LiveFailure("deletion_requires_status")
        var scope=currentScope()
        val response=try { json("/privacy/account-deletion/status",scope,null,"POST",mapOf("status_token" to record.statusToken)) }
        catch(problem: LiveFailure) {
            if(record.receipt==null && problem.status==404 && credentials?.account==record.account && credentials?.method=="registered_face")
                json("/privacy/account-deletion",scope,credentials!!.token,"POST",record.requestBody())
            else throw problem
        }
        val next=record.copy(receipt=GuestDeletionReceipt.parse(response,record),statusUnavailable=false)
        scope=saveAccountDeletion(next)
        if(next.receipt?.completed==true)synchronized(storageLock) {
            fence.assert(scope)
            val keys=listOfNotNull(identity?.takeIf { it.account==record.account }?.alias,enrollment?.takeIf { it.account==record.account }?.alias,
                accountRecovery?.takeIf { it.account==record.account }?.alias,faceLifecycle?.takeIf { it.account==record.account }?.alias)+
                retiredAliases().filter { it["account"]==record.account }.map { NativeProtocol.text(it["alias"]) }+
                archivedRecoveries().filter { it.account==record.account }.map { it.alias }+retiredLifecycles().filter { it.account==record.account }.map { it.alias }
            (saved("staged_export") as? Map<*,*>)?.takeIf { it["account"]==record.account }?.get("file")?.let { vault.removeStagedPhoto(NativeProtocol.id(it)) }
            retireExportBytes()
            photoUploads()?.takeIf { it.account==record.account }?.files?.forEach { vault.removeStagedPhoto(it.localId) }
            val candidate=retireRefreshCandidate(StoreRecoveryRetention.completedRegistered(next,storage.toMap(),keepActive=true)).filterKeys { it!="registered_deletion_write_uncertainty" }
            saveCandidate(candidate);clearPrivateScope();clearCredential();identity=null;enrollment=null;accountRecovery=null;faceLifecycle=null;recoveryKeyIntent=null;pending=StoreRecoveryRetention.heldPending(candidate,pending)
            storage.clear();storage.putAll(candidate);fence.switch(null);keys.distinct().forEach(vault::deleteDevice)
        }
        return next
    }
    suspend fun checkAccountDeletion(): GuestDeletionRecord=withContext(Dispatchers.IO) { mutex.withLock { checkAccountDeletionLocked() } }
    suspend fun resumeAfterAccountDeletion(): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val record=checkAccountDeletionLocked();record.assertResumeAllowed()
        synchronized(storageLock) {
            val candidate=storage.toMap()-"registered_deletion";saveCandidate(candidate);storage.clear();storage.putAll(candidate);accountDeletion=null
        }
        if(credentials!=null) { ensureFresh();json("/me") } else emptyMap()
    } }
    suspend fun restartAfterAccountDeletion()=withContext(Dispatchers.IO) { mutex.withLock {
        val record=checkAccountDeletionLocked();record.assertRestartAllowed()
        synchronized(storageLock) {
            val candidate=retireRefreshCandidate(StoreRecoveryRetention.completedRegistered(record,storage.toMap(),keepActive=false))
            saveCandidate(candidate);storage.clear();storage.putAll(candidate);accountDeletion=null;pending=StoreRecoveryRetention.heldPending(candidate,pending)
        }
    } }
    suspend fun requestGuestDeletion(): GuestDeletionRecord=withContext(Dispatchers.IO) { mutex.withLock {
        if(guestDeletion!=null)return@withLock checkGuestDeletionLocked().record
        if(faceLifecycle!=null)throw LiveFailure("face_profile_requires_status")
        val actor=credentials ?: throw LiveFailure("authentication_required")
        if(actor.method!="anonymous")throw LiveFailure("anonymous_account_required",403)
        if(pending!=null)throw LiveFailure("pending_operation_requires_reconciliation")
        if(accountRecovery!=null)throw LiveFailure("account_recovery_requires_status")
        enrollment?.let { prior ->
            val recovery=reconcileEnrollment(prior,EnrollmentPhase(currentScope()),retryAbsentStart=false)
            if(recovery.waiting)throw LiveFailure("enrollment_in_flight")
            if(recovery.state in setOf("registered","credentials_pending"))throw LiveFailure("enrollment_requires_recovery")
        }
        val phase=GuestPhase(currentScope());val scope=phase.scope
        val record=synchronized(storageLock) {
            fence.assert(scope)
            if(credentials?.account!=actor.account || credentials?.method!="anonymous")throw LiveFailure("deletion_account_changed")
            GuestDeletionRecord.create(baseUrl,actor.account).also {
                saveGuestDeletion(it) // Write the original key and secure status proof before any deletion dispatch.
                clearPrivateScope()
            }
        }
        dispatchGuestDeletion(record,phase)
    } }
    suspend fun checkGuestDeletion(): GuestDeletionRecord=withContext(Dispatchers.IO) { mutex.withLock { checkGuestDeletionLocked().record } }
    suspend fun resumeGuestSetup(): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val found=checkGuestDeletionLocked();val record=found.record;val phase=GuestPhase(found.scope)
        record.assertResumeAllowed()
        try {
            val (original,scope)=thawOriginalGuest(record,phase)
            val me=json("/me",scope,original.token)
            enrollment?.let { prior ->
                if(prior.account!=record.account)throw LiveFailure("enrollment_scope_changed")
                val recovery=reconcileEnrollment(prior,EnrollmentPhase(scope),allowGuest=true,retryAbsentStart=false)
                if(recovery.waiting)throw LiveFailure("enrollment_in_flight")
            }
            withGuestDeletionPhase(fence,scope,record,{guestDeletion}) {
                assertGuestDeletion(record,scope)
                record.assertResumedAccount(me)
                synchronized(storageLock) {
                    publishGuestStorage(storage.toMap().filterKeys { it!="guest_deletion" },null)
                }
            }
            me
        } finally { if(guestDeletion!=null)freezeGuest(record,phase) }
    } }
    suspend fun restartAfterGuestDeletion()=withContext(Dispatchers.IO) { mutex.withLock {
        val record=guestDeletion ?: throw LiveFailure("deletion_record_unavailable")
        val scope=currentScope()
        withGuestDeletionPhase(fence,scope,record,{guestDeletion}) {
            record.assertOrigin(baseUrl);record.assertRestartAllowed()
            credentials?.let { record.assertOriginalAnonymous(it.account,it.method) }
            synchronized(storageLock) {
                publishGuestStorage(record.restartStorage(storage.toMap()),null) {
                    clearPrivateScope();clearCredential();pending=StoreRecoveryRetention.heldPending(storage.toMap(),pending);fence.switch(null)
                }
            }
        }
    } }
    private fun ensureFresh() {
        val current=credentials ?: throw LiveFailure("authentication_required")
        refreshActor(current,currentScope()) { value,_,scope->install(value,current.account,scope) }
    }
    private fun registered() { if(accountDeletion!=null)throw LiveFailure("deletion_requires_status");if(faceLifecycle?.blocksPrivate==true)throw LiveFailure("face_profile_requires_status");if(cameraLoginHeld)throw LiveFailure("face_login_requires_status");if(accountRecovery!=null)throw LiveFailure("account_recovery_requires_status");if(enrollment!=null)throw LiveFailure("enrollment_requires_recovery");ensureFresh();if(credentials?.method!="registered_face")throw LiveFailure("registered_face_required",403) }
    private fun ownRegistered() {
        ensureFresh()
        if(!OwnAccountControls.registeredSession(credentials?.account,currentScope().accountId,credentials?.method))throw LiveFailure("registered_face_required",403)
    }
    private suspend fun readyOwnControls(): Pair<SessionScope,LiveCredentials> = mutex.withLock {
        ownRegistered();currentScope() to (credentials ?: throw LiveFailure("authentication_required"))
    }
    private suspend fun ready(requireRegistered: Boolean=true): Pair<SessionScope,LiveCredentials> = mutex.withLock {
        if(requireRegistered)registered() else ensureFresh()
        currentScope() to (credentials ?: throw LiveFailure("authentication_required"))
    }
    suspend fun get(path: String,protected: Boolean=true): WireObject=withContext(Dispatchers.IO) {
        val weak=OwnAccountControls.weakRead(path)
        if(!protected && path!="/me" && !weak)throw LiveFailure("weak_route_not_allowed")
        val (scope,actor)=if(weak)readyOwnControls() else ready(protected)
        json(path,scope,actor.token)
    }
    suspend fun post(path: String,payload: WireObject): WireObject=withContext(Dispatchers.IO) {
        val (scope,actor)=if(OwnAccountControls.weakPost(path))readyOwnControls() else ready()
        json(path,scope,actor.token,"POST",payload)
    }
    internal suspend fun localCollectionAuthority(expectedScope: SessionScope): LocalCollectionAuthority=withContext(Dispatchers.IO) { mutex.withLock {
        fence.assert(expectedScope);registered();fence.assert(expectedScope)
        val actor=credentials ?: throw LiveFailure("authentication_required")
        if(ownGuardianWithdrawalPending)throw LiveFailure("guardian_withdrawal_pending",403)
        val audience=AudienceState.current(json("/me/audience",expectedScope,actor.token,expectedStatus=200),actor.account)
        if(!audience.allows("photo_processing"))throw LiveFailure(when(audience.band) { "under13"->"age_not_supported";"unknown"->"audience_required";else->"guardian_approval_required" },403)
        val profile=try { json("/me/profile",expectedScope,actor.token,expectedStatus=200) }
        catch(problem: LiveFailure) {
            // A retired face reference can leave this credential valid for own privacy controls.
            // Do not discard that weak session merely because strong collection was denied.
            if(problem.code=="registered_face_session_invalid")throw LiveFailure("face_profile_requires_status").also { it.initCause(problem) }
            throw problem
        }
        LocalCollectionAuthority.parse(profile,audience,expectedScope,actor).also(::assertLocalCollection)
    } }
    internal fun assertLocalCollection(authority: LocalCollectionAuthority) = synchronized(storageLock) {
        fence.assert(authority.scope);authority.assertCurrent(currentScope(),credentials)
        if(ownGuardianWithdrawalPending)throw LiveFailure("guardian_withdrawal_pending",403)
        if(accountDeletion!=null || faceLifecycle?.blocksPrivate==true || cameraLoginHeld || accountRecovery!=null || enrollment!=null)throw LiveFailure("face_profile_requires_status")
    }
    val privacyExportOperationPending get()=saved("privacy_export_operation")!=null || pending?.let { it.action=="privacy.request.export" && it.source=="privacy" }==true
    private fun savePrivacyExport(intent: PendingIntent?,scope: SessionScope,adoptLegacy: Boolean=false) = synchronized(storageLock) {
        fence.assert(scope)
        val candidate=storage.toMap().filterKeys { it!="privacy_export_operation" && !(adoptLegacy && it=="pending") }+(intent?.let { mapOf("privacy_export_operation" to (it.wire()+mapOf("origin" to baseUrl))) } ?: emptyMap())
        synchronized(storageLock) { saveCandidate(candidate);storage.clear();storage.putAll(candidate);if(adoptLegacy)pending=null }
    }
    suspend fun requestPrivacyExport(): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        ownRegistered();val actor=credentials ?: throw LiveFailure("authentication_required");val scope=currentScope()
        val separate=saved("privacy_export_operation")?.let { raw ->
            val row=NativeProtocol.obj(raw);if(row["origin"]!=baseUrl)throw LiveFailure("privacy_operation_scope_changed")
            OwnAccountControls.exportIntent(row,actor.account)
        }
        val legacy=if(separate==null && pending?.action=="privacy.request.export")OwnAccountControls.exportIntent(pending!!.wire(),actor.account) else null
        val intent=separate ?: legacy ?: "android-privacy-${UUID.randomUUID()}".let { key -> PendingIntent(actor.account,"privacy","privacy.request.export",key,mapOf("operation_key" to key),"/privacy/export","POST") }
        savePrivacyExport(intent,scope,adoptLegacy=legacy!=null)
        // Only this actor's privacy receipts can be reconciled under weaker authority.
        val result=try {
            val receipt=if(separate!=null || legacy!=null)json("/privacy/operations/${intent.key}",scope,actor.token) else null
            if(receipt!=null && receipt["status"]!="unknown")receipt else json("/privacy/export",scope,actor.token,"POST",intent.payload)
        } catch(problem:LiveFailure) {
            if(OperationRetirement.isTerminal(problem)) {
                retirePendingWithoutResult(intent,scope,problem,"privacy_export_operation")
                throw LiveFailure("operation_recovered_without_result",409)
            }
            throw problem
        }
        OwnAccountControls.exportReceipt(result,actor.account)
        savePrivacyExport(null,scope);result
    } }
    fun guardianReference(): String? {
        val account=credentials?.account ?: return null
        val held=saved("guardian_request_reference") ?: return null
        val row=NativeProtocol.obj(held)
        if(row["account"]!=account || row["origin"]!=baseUrl)return null
        return OwnAccountControls.referenceRequest(row,baseUrl,account)
    }
    suspend fun restoreGuardianReference(): GuardianRequest?=guardianReference()?.let { guardianStatus(it) }
    private fun rememberGuardianReference(request: GuardianRequest,account: String,scope: SessionScope) = synchronized(storageLock) {
        fence.assert(scope)
        val reference=OwnAccountControls.guardianReference(baseUrl,account,request.id)
        val candidate=storage.toMap()+mapOf("guardian_request_reference" to reference)
        synchronized(storageLock) { saveCandidate(candidate);storage.clear();storage.putAll(candidate) }
    }
    private fun audienceDeviceOwner(scope: SessionScope): DeviceIdentity = synchronized(storageLock) {
        fence.assert(scope)
        if(storageBlocked || guestDeletion!=null || accountDeletion!=null)throw LiveFailure("audience_operation_scope_changed")
        val stored=NativeProtocol.obj(storage["device"] ?: throw LiveFailure("device_key_unavailable"))
        val owner=DeviceIdentity(NativeProtocol.id(stored["account"]),NativeProtocol.text(stored["alias"]),NativeProtocol.text(stored["handle"]),NativeProtocol.id(stored["device"]))
        if(stored!=owner.wire() || identity!=null && identity!=owner || credentials?.account?.let { it!=owner.account }==true ||
            listOfNotNull(enrollment?.account,accountRecovery?.account,faceLifecycle?.account).any { it!=owner.account })throw LiveFailure("audience_operation_scope_changed")
        owner
    }
    private fun audienceDeviceRenewals(): List<WireObject> = saved("audience_device_renewals")?.let { NativeProtocol.rows(it,32) } ?: emptyList()
    private fun audienceTerminalRows(held:WireObject,problem:LiveFailure,archive:String="audience_terminal_operations"):List<WireObject> {
        if(!OperationRetirement.isTerminal(problem))throw problem
        val body=NativeProtocol.obj(held["body"])
        val row=mapOf("origin" to baseUrl,"account" to NativeProtocol.id(held["account"]),"device" to held["device"],
            "operation_key" to AudienceProtocol.operationKey(body["operation_key"]),"action" to NativeProtocol.text(held["action"]),
            "path" to NativeProtocol.text(held["path"]),"method" to NativeProtocol.text(held["method"]),
            "input_sha256" to NativeProtocol.sha256(NativeProtocol.canonical(body).toByteArray(Charsets.UTF_8)),
            "status" to "operation_recovered_without_result","source_status" to problem.status,"source_code" to problem.code)
        val rows=NativeProtocol.rows(saved(archive) ?: emptyList<WireObject>(),128)
        val previous=rows.singleOrNull { it["operation_key"]==row["operation_key"] && it["account"]==row["account"] }
        if(previous!=null) {
            if(previous.filterKeys { it!="observed_at" }!=row)throw LiveFailure("audience_operation_scope_changed")
            return rows
        }
        if(rows.size>=128)throw LiveFailure("secure_storage_full")
        return rows+(row+mapOf("observed_at" to System.currentTimeMillis()))
    }
    private fun retireAudienceWithoutResult(held:WireObject,scope:SessionScope,journal:String,problem:LiveFailure) = synchronized(storageLock) {
        fence.assert(scope)
        if(saved(journal)!=held)throw LiveFailure("audience_operation_scope_changed")
        val candidate=(storage.toMap()-journal)+mapOf("audience_terminal_operations" to audienceTerminalRows(held,problem))
        saveCandidate(candidate);storage.clear();storage.putAll(candidate)
    }
    private fun retirePendingWithoutResult(intent:PendingIntent,scope:SessionScope,problem:LiveFailure,journal:String="pending") = synchronized(storageLock) {
        fence.assert(scope)
        val expected=intent.wire()+(if(journal=="privacy_export_operation")mapOf("origin" to baseUrl) else emptyMap())
        if(saved(journal)!=expected || journal=="pending" && pending?.wire()!=intent.wire())throw LiveFailure("operation_scope_changed")
        val held=mapOf("origin" to baseUrl,"account" to intent.account,"action" to intent.action,
            "path" to (intent.path ?: "/community/action"),"method" to intent.method,"body" to intent.payload)
        val candidate=(storage.toMap()-journal)+mapOf("operation_terminal_operations" to audienceTerminalRows(held,problem,"operation_terminal_operations"))
        saveCandidate(candidate);storage.clear();storage.putAll(candidate);if(journal=="pending")pending=null
    }
    private fun validateAudienceDeviceRenewal(row: WireObject,owner: DeviceIdentity): WireObject {
        if(row.keys!=setOf("origin","account","device","alias","face_handle","body") || row["origin"]!=baseUrl || row["account"]!=owner.account || row["device"]!=owner.device || row["alias"]!=owner.alias || row["face_handle"]!=owner.handle)throw LiveFailure("audience_operation_scope_changed")
        return NativeProtocol.obj(row["body"]).also { AudienceProtocol.validateDeviceReviewBody(it) }
    }
    val audienceDeviceRenewalPending: Boolean get() {
        val account=credentials?.account ?: identity?.account ?: (saved("device") as? Map<*,*>)?.get("account") ?: return false
        return audienceDeviceRenewals().any { it["account"]==account }
    }
    val audienceOperationPending get()=saved("audience_operation")!=null || audienceDeviceRenewalPending
    private fun signedAudienceDevice(owner: DeviceIdentity,scope: SessionScope,step: String,operation: WireObject?=null): AudienceDeviceStatus {
        if(audienceDeviceOwner(scope)!=owner)throw LiveFailure("audience_operation_scope_changed")
        vault.existingDevice(owner.alias)
        val nonce=UUID.randomUUID().toString()
        val fields=mapOf("account_id" to owner.account,"device_id" to owner.device,"face_handle" to owner.handle,
            "request_nonce" to nonce,"request_expires_at" to System.currentTimeMillis()+55_000)+(operation ?: emptyMap())
        val envelope=mapOf("protocol" to "lovelies-audience-device-v1","step" to step)+fields
        val signature=vault.sign(owner.alias,envelope)
        if(audienceDeviceOwner(scope)!=owner)throw LiveFailure("audience_operation_scope_changed")
        val accept=if(step=="status")"application/vnd.lovelies.audience-device-legacy-v1+json, application/json" else null
        val response=json("/auth/face/audience/$step",scope,null,"POST",fields+mapOf("device_signature" to signature),200,accept=accept)
        if(audienceDeviceOwner(scope)!=owner)throw LiveFailure("audience_operation_scope_changed")
        return AudienceDeviceStatus.parse(response,owner.account,owner.device,nonce,operation)
    }
    suspend fun audienceReviewPolicy(): String=withContext(Dispatchers.IO) {
        val scope=currentScope();val value=json("/auth/face/policy",scope,null)
        if(value["protocol"]!="lovelies-face-auth-v1" || value["available"]!=true)throw LiveFailure("face_authentication_unavailable",503)
        NativeProtocol.text(value["policy_version"],128).also { if(it.isBlank())throw LiveFailure("face_policy_required");fence.assert(scope) }
    }
    suspend fun audienceDeviceStatus(): AudienceDeviceStatus=withContext(Dispatchers.IO) { mutex.withLock {
        val scope=currentScope();signedAudienceDevice(audienceDeviceOwner(scope),scope,"status")
    } }
    suspend fun renewDeviceAudience(version: Long,consentPolicy: String?,guardianRequired: Boolean=false,retryOriginal: Boolean=false): AudienceDeviceStatus=withContext(Dispatchers.IO) { mutex.withLock {
        val scope=currentScope();val owner=audienceDeviceOwner(scope)
        if(saved("audience_operation")!=null)throw LiveFailure("audience_operation_pending")
        val before=audienceDeviceRenewals();val matching=before.filter { it["account"]==owner.account }
        if(matching.size>1)throw LiveFailure("audience_operation_scope_changed")
        val record=matching.singleOrNull()?.also { if(!retryOriginal)throw LiveFailure("audience_operation_pending");validateAudienceDeviceRenewal(it,owner) } ?: run {
            if(retryOriginal || before.size>=32)throw LiveFailure("audience_operation_scope_changed")
            val body=AudienceProtocol.decision(if(guardianRequired)"13_17" else "18_plus")+mapOf("policy_version" to AudienceProtocol.POLICY,"expected_version" to version,
                "operation_key" to "android-audience-renew-${UUID.randomUUID()}")+(if(guardianRequired)emptyMap() else mapOf("consent" to AudienceProtocol.renewalConsent(consentPolicy ?: throw LiveFailure("face_policy_required"))))
            if(guardianRequired && consentPolicy!=null)throw LiveFailure("audience_operation_scope_changed")
            AudienceProtocol.validateDeviceReviewBody(body)
            mapOf("origin" to baseUrl,"account" to owner.account,"device" to owner.device,"alias" to owner.alias,"face_handle" to owner.handle,"body" to body).also { next ->
                synchronized(storageLock) {
                    if(audienceDeviceOwner(scope)!=owner || audienceDeviceRenewals()!=before)throw LiveFailure("audience_operation_scope_changed")
                    remember("audience_device_renewals",before+next)
                }
            }
        }
        val body=validateAudienceDeviceRenewal(record,owner)
        // The original immutable body survives every transport/authority error.
        // A new nonce authenticates a retry; it does not replace the operation key.
        val step=if(body["guardian_required"]==true)"guardian-review" else "renew"
        val response=try { signedAudienceDevice(owner,scope,step,body) }
        catch(problem:LiveFailure) {
            if(!OperationRetirement.isTerminal(problem))throw problem
            synchronized(storageLock) {
                if(audienceDeviceOwner(scope)!=owner)throw LiveFailure("audience_operation_scope_changed")
                val retained=audienceDeviceRenewals();if(retained.count { it==record }!=1)throw LiveFailure("audience_operation_scope_changed")
                val archive=audienceTerminalRows(record+mapOf("action" to "audience.device.$step","path" to "/auth/face/audience/$step","method" to "POST"),problem)
                val remaining=retained.filter { it!=record }
                val candidate=(storage.toMap()-"audience_device_renewals")+mapOf("audience_terminal_operations" to archive)+(if(remaining.isEmpty())emptyMap() else mapOf("audience_device_renewals" to remaining))
                saveCandidate(candidate);storage.clear();storage.putAll(candidate)
            }
            throw LiveFailure("audience_operation_recovered_without_result",409)
        }
        synchronized(storageLock) {
            if(audienceDeviceOwner(scope)!=owner)throw LiveFailure("audience_operation_scope_changed")
            val retained=audienceDeviceRenewals();if(retained.count { it==record }!=1)throw LiveFailure("audience_operation_scope_changed")
            val remaining=retained.filter { it!=record };remember("audience_device_renewals",remaining.takeIf { it.isNotEmpty() })
        }
        response
    } }

    suspend fun audienceStatus(): AudienceState=withContext(Dispatchers.IO) {
        val (scope,actor)=ready(false)
        AudienceState.current(json("/me/audience",scope,actor.token),actor.account).also { fence.assert(scope) }
    }
    suspend fun declareAudience(band: String,version: Long,current: AudienceState?=null): AudienceChange {
        if(band !in setOf("under13","13_17","18_plus") || version<0)throw LiveFailure("audience_choice_required")
        val owner=currentScope()
        if(current!=null && (current.account!=owner.accountId || current.version!=version))throw LiveFailure("audience_status_required")
        val hostedV1=current?.currentV1 ?: (baseUrl=="https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-api")
        val decision=if(hostedV1)mapOf("age_band" to band) else AudienceProtocol.decision(band)
        return audienceMutation("declare","/me/audience","PUT",decision+mapOf("expected_version" to version,"policy_version" to AudienceProtocol.POLICY),owner)
    }
    suspend fun renewAudience(version: Long,consentPolicy: String): AudienceChange {
        if(version<1)throw LiveFailure("audience_status_required")
        return audienceMutation("renew","/me/audience/renew","POST",AudienceProtocol.decision("18_plus")+mapOf("expected_version" to version,"policy_version" to AudienceProtocol.POLICY,"consent" to AudienceProtocol.renewalConsent(consentPolicy)))
    }
    suspend fun createGuardianRequest(version: Long): AudienceChange = audienceMutation("create","/me/guardian-requests","POST",mapOf("expected_version" to version,"policy_version" to AudienceProtocol.POLICY))
    suspend fun guardianStatus(id: String): GuardianRequest=withContext(Dispatchers.IO) {
        val request=NativeProtocol.id(id);val (scope,actor)=ready(false)
        GuardianRequest.parse(json("/me/guardian-requests/$request",scope,actor.token)["guardian_request"]).also {
            if(it.id!=request)throw LiveFailure("audience_response_invalid");fence.assert(scope)
            if(it.child!=actor.account)rememberGuardianReference(it,actor.account,scope)
        }
    }
    suspend fun claimGuardianRequest(id: String,revision: Long,purposes: Set<String>): AudienceChange {
        if(revision<1 || purposes.isEmpty() || !AudienceProtocol.purposes.containsAll(purposes))throw LiveFailure("audience_choice_required")
        return audienceMutation("claim","/guardian-requests/${NativeProtocol.id(id)}/claim","POST",mapOf("expected_revision" to revision,"policy_version" to AudienceProtocol.POLICY,"relationship_attested" to true,"purposes" to purposes.sorted()))
    }
    val guardianWithdrawalOperationPending get()=saved("guardian_withdrawal_operation")!=null
    val ownGuardianWithdrawalPending: Boolean get() {
        val raw=saved("guardian_withdrawal_operation") ?: return false
        val held=runCatching { NativeProtocol.obj(raw) }.getOrNull() ?: return true
        val account=credentials?.account ?: identity?.account ?: enrollment?.account ?: accountRecovery?.account ?: faceLifecycle?.account ?: return false
        return OwnAccountControls.withdrawalBlocksOwn(held,baseUrl,account)
    }
    suspend fun withdrawGuardianRequest(request: GuardianRequest): AudienceChange=withContext(Dispatchers.IO) { mutex.withLock {
        ensureFresh();val account=credentials?.account ?: throw LiveFailure("authentication_required")
        val body=mapOf("expected_revision" to request.revision)
        val held=saved("guardian_withdrawal_operation")?.let(NativeProtocol::obj) ?: mapOf("origin" to baseUrl,"account" to account,"child" to request.child,"action" to "withdraw","path" to "/guardian-requests/${request.id}/withdraw","method" to "POST","body" to (body+mapOf("operation_key" to "android-withdraw-${UUID.randomUUID()}")))
        audienceMutationLocked("withdraw","/guardian-requests/${request.id}/withdraw","POST",body,held,"guardian_withdrawal_operation")
    } }
    suspend fun retryGuardianWithdrawal(): AudienceChange=withContext(Dispatchers.IO) { mutex.withLock {
        val held=NativeProtocol.obj(saved("guardian_withdrawal_operation"))
        audienceMutationLocked(null,null,null,null,held,"guardian_withdrawal_operation")
    } }
    suspend fun retryAudienceOperation(): AudienceChange=withContext(Dispatchers.IO) { mutex.withLock {
        val held=NativeProtocol.obj(saved("audience_operation"));audienceMutationLocked(null,null,null,null,held)
    } }
    private suspend fun audienceMutation(action: String,path: String,method: String,payload: WireObject,owner: SessionScope?=null): AudienceChange=withContext(Dispatchers.IO) { mutex.withLock {
        owner?.let(fence::assert)
        if(audienceDeviceRenewalPending)throw LiveFailure("audience_operation_pending")
        if(guardianWithdrawalOperationPending && action in setOf("create","claim"))throw LiveFailure("guardian_withdrawal_pending")
        audienceMutationLocked(action,path,method,payload,saved("audience_operation")?.let(NativeProtocol::obj))
    } }
    private fun saveAudienceOperation(value: WireObject?,scope: SessionScope,guardian: WireObject?=null,journal: String="audience_operation") = synchronized(storageLock) {
        fence.assert(scope)
        if(journal !in setOf("audience_operation","guardian_withdrawal_operation"))throw LiveFailure("audience_operation_scope_changed")
        val candidate=storage.toMap().filterKeys { it!=journal }+(value?.let { mapOf(journal to it) } ?: emptyMap())+(guardian?.let { mapOf("guardian_request_reference" to it) } ?: emptyMap())
        synchronized(storageLock) { saveCandidate(candidate);storage.clear();storage.putAll(candidate) }
    }
    private fun audienceMutationLocked(action: String?,path: String?,method: String?,payload: WireObject?,previous: WireObject?,journal: String="audience_operation"): AudienceChange {
        ensureFresh();val actor=credentials ?: throw LiveFailure("authentication_required");val scope=currentScope()
        val held=previous ?: mapOf("origin" to baseUrl,"account" to actor.account,"action" to action,"path" to path,"method" to method,"body" to (payload!!+mapOf("operation_key" to "android-audience-${UUID.randomUUID()}")))
        if(held["origin"]!=baseUrl || held["account"]!=actor.account)throw LiveFailure("audience_operation_scope_changed")
        val savedAction=NativeProtocol.text(held["action"]);val savedPath=NativeProtocol.text(held["path"]);val savedMethod=NativeProtocol.text(held["method"])
        val body=NativeProtocol.obj(held["body"]);AudienceProtocol.operationKey(body["operation_key"])
        if(journal=="guardian_withdrawal_operation") { if(savedAction!="withdraw")throw LiveFailure("audience_operation_scope_changed");NativeProtocol.id(held["child"]) }
        val requestId=when(savedAction) {
            "declare" -> {
                if(savedPath!="/me/audience" || savedMethod!="PUT")throw LiveFailure("audience_operation_scope_changed")
                if("age_band" in body) {
                    if(body.keys!=setOf("age_band","expected_version","policy_version","operation_key") || body["age_band"] !in setOf("under13","13_17","18_plus"))throw LiveFailure("audience_operation_scope_changed")
                    NativeProtocol.integer(body["expected_version"])
                } else AudienceProtocol.validateDecisionBody(body)
                null
            }
            "renew" -> { if(savedPath!="/me/audience/renew" || savedMethod!="POST")throw LiveFailure("audience_operation_scope_changed");AudienceProtocol.validateDecisionBody(body,true);null }
            "create" -> { if(savedPath!="/me/guardian-requests" || savedMethod!="POST" || body.keys!=setOf("expected_version","policy_version","operation_key"))throw LiveFailure("audience_operation_scope_changed");NativeProtocol.integer(body["expected_version"]);null }
            "claim","withdraw" -> {
                val id=NativeProtocol.id(savedPath.removePrefix("/guardian-requests/").substringBefore('/'))
                if(savedPath!="/guardian-requests/$id/$savedAction" || savedMethod!="POST")throw LiveFailure("audience_operation_scope_changed")
                NativeProtocol.integer(body["expected_revision"],1)
                if(savedAction=="claim") {
                    val choices=body["purposes"] as? List<*> ?: throw LiveFailure("audience_operation_scope_changed")
                    if(body.keys!=setOf("expected_revision","policy_version","relationship_attested","purposes","operation_key") || body["relationship_attested"]!=true || choices.isEmpty() || choices.toSet().size!=choices.size || choices.any { it !in AudienceProtocol.purposes })throw LiveFailure("audience_operation_scope_changed")
                } else if(body.keys!=setOf("expected_revision","operation_key"))throw LiveFailure("audience_operation_scope_changed")
                id
            }
            else -> throw LiveFailure("audience_operation_scope_changed")
        }
        if(savedAction!="withdraw" && body["policy_version"]!=AudienceProtocol.POLICY)throw LiveFailure("audience_policy_changed")
        if(previous!=null && action!=null && (savedAction!=action || savedPath!=path || savedMethod!=method || NativeProtocol.canonical(body.filterKeys { it!="operation_key" })!=NativeProtocol.canonical(payload)))throw LiveFailure("audience_operation_pending")
        saveAudienceOperation(held,scope,journal=journal)
        try {
            val result=json(savedPath,scope,actor.token,savedMethod,body)
            val projection=if(savedAction=="renew")result.filterKeys { it!="renewal" } else result
            val legacy="age_band" in body
            val audience=when { projection["protocol"] in setOf(AudienceProtocol.PROTOCOL,AudienceProtocol.LEGACY_PROTOCOL)->AudienceState.parse(projection,actor.account,legacy || projection["protocol"]==AudienceProtocol.LEGACY_PROTOCOL);projection["audience"] is Map<*,*>->AudienceState.parse(projection["audience"],actor.account,allowLegacyReceipt=true);else->null }
            val nextStep=if(savedAction=="renew")AudienceProtocol.renewalReceipt(result["renewal"],body,audience?.version ?: throw LiveFailure("audience_response_invalid")) else null
            val request=result["guardian_request"]?.let { GuardianRequest.parse(it,if(savedAction=="create")actor.account else null) }
            if(savedAction in setOf("declare","renew") && audience==null || savedAction !in setOf("declare","renew") && request==null || requestId!=null && request?.id!=requestId || savedAction=="create" && audience?.request?.id!=request?.id)throw LiveFailure("audience_response_invalid")
            if(savedAction=="claim" && request?.child==actor.account)throw LiveFailure("audience_response_invalid")
            val guardian=if(savedAction in setOf("claim","withdraw") && request!=null && request.child!=actor.account)OwnAccountControls.guardianReference(baseUrl,actor.account,request.id) else null
            saveAudienceOperation(null,scope,guardian,journal)
            return AudienceChange(audience,request,nextStep)
        } catch(problem: LiveFailure) {
            if(OperationRetirement.isTerminal(problem)) {
                retireAudienceWithoutResult(held,scope,journal,problem)
                throw LiveFailure("audience_operation_recovered_without_result",409)
            }
            if(!OwnAccountControls.retainAudienceFailure(problem))saveAudienceOperation(null,scope,journal=journal)
            throw problem
        }
    }
    private class EnrollmentPhase(var scope: SessionScope)
    private fun assertEnrollment(record: EnrollmentJournal,scope: SessionScope,allowGuest: Boolean=false) {
        fence.assert(scope);record.assertIntent(enrollment)
        if(record.origin!=baseUrl || credentials?.account?.let { it!=record.account }==true)throw LiveFailure("enrollment_scope_changed")
        if(!allowGuest && guestDeletion!=null)throw LiveFailure("deletion_requires_status")
    }
    private fun enrollmentKey(record: EnrollmentJournal): String {
        record.assertKey(vault.existingDevice(record.alias));return record.alias
    }
    private fun saveEnrollment(record: EnrollmentJournal,phase: EnrollmentPhase,allowGuest: Boolean=false,extra: WireObject=emptyMap(),afterWrite: ()->Unit = {}) {
        val previous=enrollment ?: throw LiveFailure("enrollment_requires_recovery")
        withEnrollmentPhase(fence,phase.scope,previous,{enrollment}) {
            assertEnrollment(previous,phase.scope,allowGuest)
            synchronized(storageLock) {
                persistEnrollmentState(credentialCandidate(storage.toMap()+extra+mapOf("enrollment" to record.wire())),{ saveCandidate(it,phase.scope,adopting=extra.containsKey("credentials")) }) { saved ->
                    afterWrite();storage.clear();storage.putAll(saved.filterValues { it!=null });enrollment=record
                }
            }
        }
    }
    private fun originalAnonymous(record: EnrollmentJournal,phase: EnrollmentPhase,allowGuest: Boolean=false): LiveCredentials {
        var current=withEnrollmentPhase(fence,phase.scope,record,{enrollment}) {
            assertEnrollment(record,phase.scope,allowGuest)
            val stored=credentials ?: storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),record.account) }
                ?: throw LiveFailure("enrollment_account_unavailable")
            if(stored.account!=record.account || stored.method!="anonymous")throw LiveFailure("enrollment_account_unavailable")
            if(credentials==null) { phase.scope=publishCredential(stored,phase.scope) }
            stored
        }
        if(needsRefresh(current)) {
            current=refreshActor(current,phase.scope) { result,refreshed,scope->
            withEnrollmentPhase(fence,scope,record,{enrollment}) {
                assertEnrollment(record,scope,allowGuest)
                if(refreshed.method!="anonymous")throw LiveFailure("enrollment_account_unavailable")
                saveEnrollment(record,phase,allowGuest,mapOf("credentials" to result)) {
                    phase.scope=publishCredential(refreshed,phase.scope)
                }
                phase.scope
            }
            }.first
        }
        withEnrollmentPhase(fence,phase.scope,record,{enrollment}) { assertEnrollment(record,phase.scope,allowGuest) }
        return current
    }
    private fun startEnrollment(record: EnrollmentJournal,phase: EnrollmentPhase): EnrollmentJournal {
        val actor=originalAnonymous(record,phase);val scope=phase.scope
        val body=record.startBody(vault.sign(enrollmentKey(record),record.startEnvelope()))
        val result=json("/auth/face/registration/challenge",scope,actor.token,"POST",body)
        val next=record.withChallenge(result)
        saveEnrollment(next,phase);return next
    }
    private fun reconcileEnrollment(record: EnrollmentJournal,phase: EnrollmentPhase,allowGuest: Boolean=false,retryAbsentStart: Boolean=true): EnrollmentJournal {
        withEnrollmentPhase(fence,phase.scope,record,{enrollment}) { assertEnrollment(record,phase.scope,allowGuest) }
        if(record.generation==0L && credentials?.method=="anonymous" && credentials!!.expires<=System.currentTimeMillis()+30000 && !allowGuest)
            originalAnonymous(record,phase)
        val nonce=UUID.randomUUID().toString();val fields=record.queryFields(nonce,System.currentTimeMillis()+45000)
        val body=fields+mapOf("device_signature" to vault.sign(enrollmentKey(record),record.envelope(fields,"status")))
        // Read-only status may succeed after the old anonymous session was revoked by completion.
        val token=credentials?.takeIf { it.account==record.account && it.method=="anonymous" && it.expires>System.currentTimeMillis() }?.token
        try {
            val result=json("/auth/face/registration/recovery",phase.scope,token,"POST",body)
            val next=record.reconcile(result,nonce,System.currentTimeMillis());saveEnrollment(next,phase,allowGuest);return next
        } catch(problem: LiveFailure) {
            if(record.allowsStartRetry(problem,token!=null)) {
                withEnrollmentPhase(fence,phase.scope,record,{enrollment}) { assertEnrollment(record,phase.scope,allowGuest) }
                if(!retryAbsentStart)return record
                if(!allowGuest)return startEnrollment(record,phase)
            }
            throw problem
        }
    }
    private fun resumeEnrollment(record: EnrollmentJournal,phase: EnrollmentPhase): EnrollmentJournal {
        val actor=originalAnonymous(record,phase)
        val predecessor=record.challengeId ?: throw LiveFailure("enrollment_requires_recovery")
        val resume=record.resume ?: mapOf("resume_key" to UUID.randomUUID().toString(),"expected_generation" to record.generation,
            "expected_challenge_id" to predecessor)
        val saved=record.copy(resume=resume);saveEnrollment(saved,phase)
        val fields=saved.queryFields(UUID.randomUUID().toString(),System.currentTimeMillis()+45000)+resume
        val body=fields+mapOf("device_signature" to vault.sign(enrollmentKey(saved),saved.envelope(fields,"resume")))
        val result=json("/auth/face/registration/resume",phase.scope,actor.token,"POST",body)
        val next=saved.withChallenge(result,successor=true);saveEnrollment(next,phase);return next
    }
    private fun validateFaceCredentials(record: EnrollmentJournal,result: WireObject): EnrollmentJournal {
        val actor=parseCredentials(result,record.account)
        if(actor.method!="registered_face" || result["protocol"]!="lovelies-face-auth-v1" || result["status"]!="authenticated" ||
            NativeProtocol.id(result["device_id"])!=record.device)throw LiveFailure("enrollment_response_changed")
        val profile=mapOf("id" to NativeProtocol.id(result["profile_id"]),"revision" to NativeProtocol.text(result["profile_revision"]),"model_id" to NativeProtocol.text(result["model_id"]))
        if(record.profile!=null && NativeProtocol.canonical(profile)!=NativeProtocol.canonical(record.profile))throw LiveFailure("enrollment_response_changed")
        return record.copy(state="credentials_pending",profile=profile,credentialResult=result)
    }
    private fun promoteEnrollment(record: EnrollmentJournal,phase: EnrollmentPhase): WireObject {
        var promoting=record
        // A surviving same-account registered slot may be newer than the initial completion result.
        val surviving=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),record.account) }
        if(surviving?.method=="registered_face")promoting=record.rotatedCredentials(surviving.wire)
        var result=promoting.credentialResult ?: throw LiveFailure("enrollment_requires_recovery")
        var actor=parseCredentials(result,record.account)
        if(actor.method!="registered_face")throw LiveFailure("enrollment_response_changed")
        val device=DeviceIdentity(record.account,enrollmentKey(record),record.handle,record.device ?: throw LiveFailure("enrollment_response_changed"))
        saveEnrollment(promoting,phase,extra=mapOf("credentials" to result,"device" to device.wire())) {
            clearPrivateScope();identity=device;phase.scope=publishCredential(actor,phase.scope)
        }
        if(needsRefresh(actor)) {
            actor=refreshActor(actor,phase.scope) { refreshed,current,_->
            if(current.method!="registered_face")throw LiveFailure("enrollment_response_changed")
            val rotated=promoting.rotatedCredentials(refreshed)
            saveEnrollment(rotated,phase,extra=mapOf("credentials" to refreshed)) { phase.scope=publishCredential(current,phase.scope) }
            promoting=rotated;result=refreshed;phase.scope
            }.first
        }
        val scope=phase.scope
        val me=json("/me",scope,actor.token)
        val devices=json("/me/devices",scope,actor.token)
        if(NativeProtocol.rows(devices["items"]).singleOrNull { it["current"]==true }?.get("id")!=record.device)throw LiveFailure("enrollment_response_changed")
        return withEnrollmentPhase(fence,scope,promoting,{enrollment}) {
            assertEnrollment(promoting,scope)
            if(me["user_id"]!=record.account || me["authenticated"]!=true || me["auth_method"]!="registered_face" ||
                me["profile_id"]!=record.profile?.get("id") || me["profile_revision"]!=record.profile?.get("revision"))throw LiveFailure("enrollment_response_changed")
            synchronized(storageLock) {
                persistEnrollmentState(storage.toMap().filterKeys { it!="enrollment" },{ saveCandidate(it) }) { saved ->
                    storage.clear();storage.putAll(saved.filterValues { it!=null });enrollment=null
                }
            }
            result
        }
    }
    private fun completeEnrollment(record: EnrollmentJournal,phase: EnrollmentPhase): WireObject {
        if(record.accepted.size!=3 || record.state!="pending")throw LiveFailure("enrollment_requires_recovery")
        val value=record.challenge ?: throw LiveFailure("challenge_unavailable")
        val actor=originalAnonymous(record,phase)
        val complete=record.completion ?: mapOf("challenge_id" to value["challenge_id"],"device_signature" to vault.sign(enrollmentKey(record),
            NativeProtocol.faceEnvelope(value)+mapOf("step" to "complete","capture_manifest" to record.accepted.map(EnrollmentCapture::wire))))
        val saved=record.copy(state="completion_pending",completion=complete);saveEnrollment(saved,phase)
        val result=json("/auth/face/registration/complete",phase.scope,actor.token,"POST",complete)
        val next=validateFaceCredentials(saved,result);saveEnrollment(next,phase)
        return promoteEnrollment(next,phase)
    }
    private fun loginChallenge(account: String,alias: String,handle: String,device: String,scope: SessionScope,profile: WireObject?=null): WireObject {
        vault.existingDevice(alias)
        val ordinary=faceLifecycle?.loginKey==null
        val restored=if(ordinary)cameraLogin() else null
        val held=restored?.takeIf { it.state=="credentials_pending" }?.let { staged->
            val actor=parseCredentials(staged.credentials ?: throw LiveFailure("face_login_requires_status"),account)
            staged.assertCredentialBinding(actor.wire)
            val stripped=staged.withoutExpiredCredentials(actor.expires,System.currentTimeMillis())
            if(stripped!=staged)saveCameraLogin(stripped,scope)
            stripped
        } ?: restored
        held?.assertOwner(baseUrl,account,alias,device)
        if(held?.blocked(System.currentTimeMillis())==true)throw LiveFailure("face_login_in_flight")
        if(held?.state=="credentials_pending") {
            val result=held.credentials ?: throw LiveFailure("face_login_requires_status")
            val actor=parseCredentials(result,account)
            held.assertCredentialBinding(result)
            faceLifecycle?.takeIf { it.intent?.capture==true }?.let { record->
                val phase=LifecyclePhase(scope);val next=record.withCredentials(result);saveLifecycle(next,phase)
                val promoted=promoteLifecycle(next,phase);saveCameraLogin(null,currentScope());return promoted
            }
            enrollment?.let { record->
                val phase=EnrollmentPhase(scope);val next=validateFaceCredentials(record,result);saveEnrollment(next,phase)
                val promoted=promoteEnrollment(next,phase);saveCameraLogin(null,currentScope());return promoted
            }
            accountRecovery?.let { record->
                val phase=AccountPhase(scope);val next=record.withCredentials(result);saveAccountRecovery(next,phase)
                val promoted=promoteAccountRecovery(next,phase);saveCameraLogin(null,currentScope());return promoted
            }
            val promoted=install(result,account,scope)
            val me=json("/me",promoted,actor.token);val devices=json("/me/devices",promoted,actor.token)
            assertCameraLoginSession(held,me,devices)
            faceLifecycle?.let { lifecycleStatusLocked(it,LifecyclePhase(promoted)) }
            saveCameraLogin(null,promoted);return result
        }
        val result=if(held?.state=="ready" && !held.expired(System.currentTimeMillis()))held.challenge
            else json("/auth/face/challenge",scope,null,"POST",mapOf("face_handle" to handle,"device_id" to device))
        NativeProtocol.bindFaceChallenge(result,account,"login",device)
        NativeProtocol.expiry(result["expires_at"],System.currentTimeMillis())
        if(result["protocol"]!="lovelies-face-auth-v1" || NativeProtocol.integer(result["required_captures"],1,3)!=1L ||
            profile!=null && (result["profile_id"]!=profile["id"] || result["profile_revision"]!=profile["revision"] || result["model_id"]!=profile["model_id"]))throw LiveFailure("challenge_invalid")
        if(ordinary)saveCameraLogin(CameraLoginJournal(baseUrl,account,alias,device,result),scope)
        synchronized(storageLock) {
            fence.assert(scope);if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
            signingAlias=alias;challenge=result;captures.clear()
        }
        return result
    }
    suspend fun faceChallenge(): WireObject = withContext(Dispatchers.IO) { mutex.withLock {
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        if(faceLifecycle?.blocksPrivate==true || faceLifecycle!=null && accountRecovery==null && enrollment==null)return@withLock lifecycleChallengeLocked()
        if(storageBlocked || storage.containsKey("account_recovery") && accountRecovery==null)throw LiveFailure("account_recovery_storage_unavailable")
        if(accountRecovery!=null)return@withLock accountRecoveryChallenge()
        if(storageBlocked || storage.containsKey("enrollment") && enrollment==null)throw LiveFailure("enrollment_storage_unavailable")
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        clearPrivateScope()
        enrollment?.let { previous ->
            val phase=EnrollmentPhase(currentScope())
            var recovered=reconcileEnrollment(previous,phase)
            if(recovered.state in setOf("capture_pending","verifying"))throw LiveFailure("enrollment_in_flight")
            if(recovered.state=="credentials_pending") {
                try { return@withLock promoteEnrollment(recovered,phase) }
                catch(problem: LiveFailure) {
                    if(problem.status !in listOf(401,403))throw problem
                    recovered=recovered.copy(state="registered",credentialResult=null);saveEnrollment(recovered,phase)
                }
            }
            if(recovered.state=="registered")return@withLock loginChallenge(recovered.account,enrollmentKey(recovered),recovered.handle,
                recovered.device!!,phase.scope,recovered.profile)
            if(recovered.state=="restart_required")recovered=resumeEnrollment(recovered,phase)
            if(recovered.accepted.size==3)return@withLock completeEnrollment(recovered,phase)
            NativeProtocol.expiry(recovered.challenge?.get("expires_at"),System.currentTimeMillis())
            withEnrollmentPhase(fence,phase.scope,recovered,{enrollment}) {
                assertEnrollment(recovered,phase.scope);challenge=recovered.challenge;signingAlias=enrollmentKey(recovered)
            }
            return@withLock recovered.challenge!!
        }
        identity?.let { old -> return@withLock loginChallenge(old.account,old.alias,old.handle,old.device,currentScope()) }
        if(credentials==null) {
            if(hasPendingRefresh()) {
                val held=storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it)) } ?: throw LiveFailure("refresh_delivery_requires_status")
                synchronized(storageLock) { publishCredential(held,currentScope()) }
            }
        }
        if(credentials==null) {
            if(vault.hasEnrollmentKeys())throw LiveFailure("enrollment_storage_unavailable")
            bootstrapAnonymous(currentScope())
        }
        ensureFresh();val actor=credentials ?: throw LiveFailure("authentication_required")
        if(actor.method!="anonymous")throw LiveFailure("enrollment_scope_changed")
        val before=currentScope();val policy=json("/auth/face/policy",before,null)
        if(policy["protocol"]!="lovelies-face-auth-v1" || policy["available"]!=true || NativeProtocol.integer(policy["required_captures"],1,3)!=3L)throw LiveFailure("face_authentication_unavailable",503)
        val saved=synchronized(storageLock) {
            fence.assert(before);if(credentials?.account!=actor.account || guestDeletion!=null || enrollment!=null)throw LiveFailure("enrollment_scope_changed")
            val alias=vault.enrollmentAlias(actor.account);val jwk=vault.createDevice(alias)
            val record=EnrollmentJournal.create(baseUrl,actor.account,alias,jwk,NativeProtocol.text(policy["policy_version"]))
            synchronized(storageLock) {
                try {
                    persistEnrollmentState(storage.toMap()+mapOf("enrollment" to record.wire()),{ saveCandidate(it) }) { candidate ->
                        storage.clear();storage.putAll(candidate.filterValues { it!=null });enrollment=record
                    }
                } catch(problem: Exception) { storageBlocked=true;throw problem }
            }
            record
        }
        val phase=EnrollmentPhase(before);val result=startEnrollment(saved,phase)
        withEnrollmentPhase(fence,phase.scope,result,{enrollment}) { assertEnrollment(result,phase.scope);challenge=result.challenge;signingAlias=result.alias }
        result.challenge!!
    } }
    private fun assertCurrentFrame(frame: NativeCaptureContext,scope: SessionScope,value: WireObject) {
        val index=if(faceLifecycle?.loginKey!=null)faceLifecycle?.accepted?.size ?: 0
            else if(faceLifecycle?.intent?.capture==true && faceLifecycle?.state !in setOf("registered","credentials_pending"))faceLifecycle?.accepted?.size ?: 0
            else if(value["purpose"]=="registration")enrollment?.accepted?.size ?: 0
            else if(accountRecovery?.state !in setOf("registered","credentials_pending") && accountRecovery!=null) { if(accountRecovery?.accepted==true)1 else 0 }
            else captures.size
        val request=faceLifecycle?.loginKey ?: if(faceLifecycle?.intent?.capture==true)"${faceLifecycle!!.intent!!.key}:${faceLifecycle!!.generation}"
            else accountRecovery?.requestId ?: enrollment?.key ?: NativeProtocol.id(value["challenge_id"])
        assertFaceFrameBinding(frame,scope,baseUrl,value,request,index)
    }
    private fun signCapturedFrame(bytes: ByteArray,frame: NativeCaptureContext?,scope: SessionScope,alias: String,envelope: WireObject): String {
        try { return synchronized(storageLock) {
            fence.assert(scope)
            frame?.let { assertCurrentFrame(it,scope,challenge ?: throw LiveFailure("capture_context_changed")) }
            vault.sign(alias,envelope)
        } } catch(problem: LiveFailure) { bytes.fill(0);throw problem }
    }
    suspend fun faceCapture(bytes: ByteArray,frame: NativeCaptureContext?=null): Pair<Int,WireObject?> = withContext(Dispatchers.IO) { mutex.withLock {
        val scope=frame?.session ?: currentScope()
        val value=try {
            synchronized(storageLock) {
                fence.assert(scope)
                if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
                val current=challenge ?: throw LiveFailure("challenge_unavailable")
                frame?.let { assertCurrentFrame(it,scope,current) }
                current
            }
        } catch(problem: LiveFailure) { if(frame!=null)bytes.fill(0);throw problem }
        AudienceProtocol.captureAuthority(value)
        NativeProtocol.expiry(value["expires_at"],System.currentTimeMillis())
        faceLifecycle?.let { life->
            if(life.loginKey!=null)return@withLock lifecycleLoginCapture(bytes,life,scope,frame)
            if(life.intent?.capture==true && life.state !in setOf("registered","credentials_pending"))return@withLock lifecycleCapture(bytes,life,scope,frame)
        }
        val recovery=accountRecovery
        if(recovery!=null && recovery.state !in setOf("registered","credentials_pending"))return@withLock accountRecoveryCapture(bytes,recovery,scope,frame)
        if(value["purpose"]=="registration") {
            val previous=enrollment ?: throw LiveFailure("enrollment_requires_recovery")
            val phase=EnrollmentPhase(scope);originalAnonymous(previous,phase)
            val planned=previous.plan(bytes);val item=planned.planned.last();saveEnrollment(planned,phase)
            val signed=NativeProtocol.faceEnvelope(value)+mapOf("step" to "capture","capture_index" to item.index,"capture_sha256" to item.hash,"mime" to item.mime,"byte_size" to item.bytes)
            val response=transport.request("/auth/face/proof/${value["challenge_id"]}/${item.index}",phase.scope,credentials!!.token,"PUT",bytes,item.mime,
                mapOf("x-lovelies-capture-sha256" to item.hash,"x-lovelies-capture-bytes" to item.bytes.toString(),"x-lovelies-device-signature" to signCapturedFrame(bytes,frame,phase.scope,enrollmentKey(planned),signed)))
            try { item.assertAcknowledgement(jsonMap(JSONObject(response.toString(Charsets.UTF_8))),NativeProtocol.id(value["challenge_id"])) }
            catch(problem: LiveFailure) { throw problem }
            catch(problem: Exception) { throw LiveFailure("capture_acknowledgement_changed") }
            finally { response.fill(0) }
            val next=planned.copy(state="pending",accepted=planned.planned);saveEnrollment(next,phase)
            if(next.accepted.size<3)return@withLock next.accepted.size to null
            return@withLock 3 to completeEnrollment(next,phase)
        }
        val index=captures.size;val required=NativeProtocol.integer(value["required_captures"],1,3).toInt()
        if(index>=required || bytes.isEmpty() || bytes.size>8*1024*1024)throw LiveFailure("capture_too_large")
        val hash=NativeProtocol.sha256(bytes);val mime="image/jpeg"
        val manifest=mapOf("index" to index,"sha256" to hash,"mime" to mime,"byte_size" to bytes.size)
        val signed=NativeProtocol.faceEnvelope(value)+mapOf("step" to "capture","capture_index" to index,"capture_sha256" to hash,"mime" to mime,"byte_size" to bytes.size)
        val alias=signingAlias ?: throw LiveFailure("device_key_unavailable")
        vault.existingDevice(alias)
        val held=cameraLogin()?.also { it.assertOwner(baseUrl,NativeProtocol.id(value["account_id"]),alias,NativeProtocol.id(value["device_id"])) }
        val planned=held?.plan(bytes);if(planned!=null)saveCameraLogin(planned,scope)
        val response=transport.request("/auth/face/proof/${value["challenge_id"]}/$index",scope,null,"PUT",bytes,mime,
            mapOf("x-lovelies-capture-sha256" to hash,"x-lovelies-capture-bytes" to bytes.size.toString(),"x-lovelies-device-signature" to signCapturedFrame(bytes,frame,scope,alias,signed)))
        try { EnrollmentCapture(index,hash,mime,bytes.size.toLong()).assertAcknowledgement(jsonMap(JSONObject(response.toString(Charsets.UTF_8))),NativeProtocol.id(value["challenge_id"])) }
        catch(problem: LiveFailure) { throw problem }
        catch(problem: Exception) { throw LiveFailure("capture_acknowledgement_changed") }
        finally { response.fill(0) }
        synchronized(storageLock) { fence.assert(scope);captures.add(manifest) }
        val completion=mapOf("challenge_id" to value["challenge_id"],"device_signature" to vault.sign(alias,
            NativeProtocol.faceEnvelope(value)+mapOf("step" to "complete","capture_manifest" to captures.toList())))
        val completing=planned?.complete(completion);if(completing!=null)saveCameraLogin(completing,scope)
        val result=try { json("/auth/face/complete",scope,null,"POST",completion) }
            catch(problem: LiveFailure) {
                if(completing?.terminal(problem)==true)saveCameraLogin(completing.copy(state="rejected",credentials=null),scope)
                throw problem
            }
        if(completing!=null)saveCameraLogin(completing.copy(state="credentials_pending",credentials=result),scope)
        faceLifecycle?.let { record->
            if(record.intent?.capture==true) {
                val phase=LifecyclePhase(scope);val next=record.withCredentials(result);saveLifecycle(next,phase)
                val promoted=promoteLifecycle(next,phase);saveCameraLogin(null,currentScope());return@withLock required to promoted
            }
            if(result["profile_id"]!=record.metadata.profile?.get("id") || result["profile_revision"]!=record.metadata.profile?.get("revision") ||
                result["model_id"]!=record.metadata.profile?.get("model_id"))throw LiveFailure("face_profile_response_changed")
            val nextScope=install(result,record.account,scope)
            lifecycleStatusLocked(record,LifecyclePhase(nextScope));saveCameraLogin(null,currentScope())
            return@withLock required to result
        }
        accountRecovery?.let { record ->
            parseCredentials(result,record.account)
            val phase=AccountPhase(scope);val next=record.withCredentials(result);saveAccountRecovery(next,phase)
            val promoted=promoteAccountRecovery(next,phase);saveCameraLogin(null,currentScope());return@withLock required to promoted
        }
        enrollment?.let { record ->
            val phase=EnrollmentPhase(scope);val next=validateFaceCredentials(record,result);saveEnrollment(next,phase)
            val promoted=promoteEnrollment(next,phase);saveCameraLogin(null,currentScope());return@withLock required to promoted
        }
        val validating=completing ?: throw LiveFailure("face_login_requires_status")
        validating.assertCredentialBinding(result)
        synchronized(storageLock) { fence.assert(scope);install(result,NativeProtocol.id(value["account_id"]),scope) }
        val promoted=currentScope();val me=json("/me",promoted);val devices=json("/me/devices",promoted)
        assertCameraLoginSession(validating,me,devices)
        saveCameraLogin(null,promoted);required to result
    } }
    private class LifecyclePhase(var scope: SessionScope)
    private fun retiredLifecycles(): List<FaceLifecycleJournal> = storage["retired_face_lifecycles"]?.let {
        NativeProtocol.rows(it,16).map { row->FaceLifecycleJournal.restore(row,baseUrl) }
    } ?: emptyList()
    private fun assertLifecycle(record: FaceLifecycleJournal,scope: SessionScope) {
        fence.assert(scope);record.assertIntent(faceLifecycle)
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        if(record.origin!=baseUrl || identity?.account!=record.account || identity?.alias!=record.alias || identity?.device!=record.device ||
            credentials?.let { it.method=="registered_face" && it.account!=record.account }==true)throw LiveFailure("face_profile_scope_changed")
    }
    private fun lifecycleKey(record: FaceLifecycleJournal): String { record.assertKey(vault.existingDevice(record.alias));return record.alias }
    private fun saveLifecycle(record: FaceLifecycleJournal,phase: LifecyclePhase,extra: WireObject=emptyMap(),retire: Boolean=false,after: ()->Unit={}) {
        val previous=faceLifecycle ?: throw LiveFailure("face_profile_requires_status")
        withLifecyclePhase(fence,phase.scope,previous,{faceLifecycle}) {
            assertLifecycle(previous,phase.scope)
            if(retire && credentials!=null)phase.scope=retireForRestriction(phase.scope)
            var candidate=storage.toMap()+extra+mapOf("face_lifecycle" to record.wire())
            if(record.metadata.version!=previous.metadata.version || retire)candidate=candidate.filterKeys { it !in setOf("review","last_outcome") }
            if(retire)candidate=candidate.filterKeys { it !in setOf("credentials","picked_uris","upload_ids","upload_batch","upload_records","favorites") }
            candidate=StoreRecoveryRetention.keep(storage.toMap(),if(retire)retireRefreshCandidate(candidate) else credentialCandidate(candidate))
            synchronized(storageLock) { persistLifecycle(candidate,{ saveCandidate(it,phase.scope,adopting=extra.containsKey("credentials")) }) { saved->
                if(record.metadata.version!=previous.metadata.version)pending=StoreRecoveryRetention.heldPending(saved,pending)
                if(retire) { clearPrivateScope();clearCredential();pending=StoreRecoveryRetention.heldPending(saved,pending);phase.scope=fence.publish(phase.scope,null) }
                after();storage.clear();storage.putAll(saved.filterValues { it!=null });faceLifecycle=record
            } }
        }
    }
    private fun signedLifecycle(record: FaceLifecycleJournal,phase: LifecyclePhase,step: String,path: String,fields: WireObject=emptyMap()): Pair<WireObject,String> {
        val nonce=UUID.randomUUID().toString();val body=record.query(nonce)+fields
        val signature=withLifecyclePhase(fence,phase.scope,record,{faceLifecycle}) {
            assertLifecycle(record,phase.scope);vault.sign(lifecycleKey(record),record.envelope(step,body))
        }
        return json(path,phase.scope,null,"POST",body+mapOf("device_signature" to signature)) to nonce
    }
    private fun dispatchLifecycleControl(record: FaceLifecycleJournal,phase: LifecyclePhase): FaceLifecycleJournal {
        val actor=withLifecyclePhase(fence,phase.scope,record,{faceLifecycle}) {
            assertLifecycle(record,phase.scope)
            credentials?.takeIf { it.account==record.account && it.method=="registered_face" && it.expires>System.currentTimeMillis() }
                ?: throw LiveFailure("face_profile_control_requires_login")
        }
        val body=record.controlBody();val signature=withLifecyclePhase(fence,phase.scope,record,{faceLifecycle}) {
            assertLifecycle(record,phase.scope);vault.sign(lifecycleKey(record),record.envelope("control",body))
        }
        val value=json("/auth/face/profile/control",phase.scope,actor.token,"POST",body+mapOf("device_signature" to signature))
        val next=record.reconcile(value);saveLifecycle(next,phase);return next
    }
    private fun ensureLifecycle(expectedScope: SessionScope): Pair<FaceLifecycleJournal,SessionScope> {
        faceLifecycle?.let { record->return withLifecyclePhase(fence,expectedScope,record,{faceLifecycle}) { assertLifecycle(record,expectedScope);record to expectedScope } }
        if(storageBlocked)throw LiveFailure("face_profile_storage_unavailable")
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        if(enrollment!=null || accountRecovery!=null || pending!=null)throw LiveFailure("pending_operation_requires_reconciliation")
        val original=synchronized(storageLock) {
            fence.assert(expectedScope);val scope=expectedScope;val actor=credentials?.takeIf { it.method=="registered_face" } ?: throw LiveFailure("registered_face_required",403)
            scope to actor
        }
        var scope=original.first;var actor=original.second
        if(needsRefresh(actor)) {
            val refreshed=refreshActor(actor,scope) { value,_,expected->install(value,actor.account,expected) }
            actor=refreshed.first;scope=refreshed.second
        }
        val device=synchronized(storageLock) { fence.assert(scope);identity?.takeIf { it.account==actor.account } ?: throw LiveFailure("device_key_unavailable") }
        val jwk=vault.existingDevice(device.alias);val digest=NativeProtocol.sha256(NativeProtocol.canonical(jwk).toByteArray())
        val metadata=FaceLifecycleMetadata.parse(json("/me/face-profile",scope,actor.token),actor.account,device.device,digest)
        val record=FaceLifecycleJournal.create(baseUrl,device,jwk,metadata)
        synchronized(storageLock) {
            fence.assert(scope);if(faceLifecycle!=null || guestDeletion!=null || identity!=device)throw LiveFailure("face_profile_scope_changed")
            synchronized(storageLock) { persistLifecycle(storage.toMap()+mapOf("face_lifecycle" to record.wire()),{ saveCandidate(it) }) { saved->
                storage.clear();storage.putAll(saved.filterValues { it!=null });faceLifecycle=record
            } }
        }
        val phase=LifecyclePhase(scope);return dispatchLifecycleControl(record,phase) to phase.scope
    }
    private fun dispatchLifecycleIntent(record: FaceLifecycleJournal,phase: LifecyclePhase): FaceLifecycleJournal {
        val intent=record.intent ?: throw LiveFailure("face_profile_requires_status")
        val (value,nonce)=signedLifecycle(record,phase,if(intent.capture)"challenge" else "action",
            if(intent.capture)"/auth/face/profile/challenge" else "/auth/face/profile/action",intent.body())
        val next=if(intent.capture)record.withChallenge(value) else record.reconcile(value,nonce)
        saveLifecycle(next,phase,retire=!intent.capture && !next.metadata.authenticationEnabled);return next
    }
    private fun lifecycleStatusLocked(record: FaceLifecycleJournal,phase: LifecyclePhase): FaceLifecycleJournal {
        if(record.controlRecoveryRenewal!=null)throw LiveFailure("face_profile_control_renewal_pending")
        try {
            val (value,nonce)=signedLifecycle(record,phase,"status","/auth/face/profile/status",record.intent?.let { mapOf("operation_key" to it.key) } ?: emptyMap())
            val terminal=value["operation"]?.let(NativeProtocol::obj)?.get("state")
            val next=if(record.intent?.capture==true && (terminal=="cancelled" || record.state=="cancel_pending" && terminal=="completed"))record.cancelAcknowledgement(value,nonce)
                else record.reconcile(value,nonce)
            saveLifecycle(next,phase,retire=!next.metadata.authenticationEnabled && next.state!="credentials_pending");return next
        } catch(problem: LiveFailure) {
            if(!record.acknowledged && problem.status==404 && problem.code=="face_profile_control_not_found")return dispatchLifecycleControl(record,phase)
            val intent=record.intent
            if(problem.status!=404 || problem.code!="face_profile_operation_not_found" || intent==null)throw problem
            val (value,nonce)=signedLifecycle(record,phase,"status","/auth/face/profile/status")
            val resolution=record.resolveAbsentOperation(value,nonce);saveLifecycle(resolution.journal,phase)
            if(!resolution.retryOriginal)throw LiveFailure("face_profile_cancel_pending")
            return dispatchLifecycleIntent(resolution.journal,phase)
        }
    }
    suspend fun lifecycleStatus(expectedScope: SessionScope=currentScope()): FaceLifecycleMetadata=withContext(Dispatchers.IO) { mutex.withLock {
        val (record,scope)=ensureLifecycle(expectedScope)
        if(record.loginKey!=null) {
            if(record.state=="login_credentials_pending")return@withLock promoteLifecycleLogin(record,LifecyclePhase(scope)).let { faceLifecycle!!.metadata }
            throw LiveFailure("face_profile_login_pending")
        }
        lifecycleStatusLocked(record,LifecyclePhase(scope)).metadata
    } }
    /** Reads an expired retained control without manufacturing a replacement secret or session. */
    suspend fun lifecycleControlStatus(expectedScope: SessionScope=currentScope()): FaceLifecycleMetadata=withContext(Dispatchers.IO) { mutex.withLock {
        val record=faceLifecycle ?: throw LiveFailure("face_profile_requires_status");val phase=LifecyclePhase(expectedScope)
        assertLifecycle(record,phase.scope)
        val (value,nonce)=signedLifecycle(record,phase,"control-status","/auth/face/profile/control/status")
        val metadata=FaceLifecycleMetadata.parse(value,record.account,record.device,record.digest,record.metadata.deviceRevision,nonce,record.metadata.version)
        if(metadata.controlRecovery==null || metadata.operation!=null)throw LiveFailure("face_profile_response_changed")
        val next=record.copy(metadata=metadata)
        saveLifecycle(next,phase,retire=!metadata.authenticationEnabled)
        next.metadata
    } }
    /** Explicit renewal extends only this exact secret. The original review/consent is durable before signing. */
    suspend fun lifecycleControlRenew(consentPolicy: String?,retryOriginal: Boolean=false,expectedScope: SessionScope=currentScope()): FaceLifecycleMetadata=withContext(Dispatchers.IO) { mutex.withLock {
        var record=faceLifecycle ?: throw LiveFailure("face_profile_requires_status");val phase=LifecyclePhase(expectedScope)
        assertLifecycle(record,phase.scope)
        val operation=if(retryOriginal)record.controlRecoveryRenewal ?: throw LiveFailure("face_profile_control_review_required") else {
            if(record.controlRecoveryRenewal!=null)throw LiveFailure("face_profile_control_renewal_pending")
            val policy=consentPolicy ?: throw LiveFailure("face_policy_required")
            val fresh=FaceControlRecoveryRenewal.create(record.metadata,policy)
            record=record.copy(controlRecoveryRenewal=fresh);saveLifecycle(record,phase);fresh
        }
        val (value,nonce)=signedLifecycle(record,phase,"control-renew","/auth/face/profile/control/renew",operation.body)
        val metadata=FaceLifecycleMetadata.parse(value,record.account,record.device,record.digest,record.metadata.deviceRevision,nonce,record.metadata.version)
        val recovery=metadata.controlRecovery ?: throw LiveFailure("face_profile_response_changed")
        if(metadata.operation!=null)throw LiveFailure("face_profile_response_changed")
        operation.receipt(value["control_renewal"],recovery)
        val next=record.copy(metadata=metadata,controlRecoveryRenewal=null)
        saveLifecycle(next,phase,retire=!metadata.authenticationEnabled)
        next.metadata
    } }
    /** Explicit same-device sign-in; a control never supplies authentication or consent. */
    suspend fun lifecycleVerify(expectedScope: SessionScope=currentScope()): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val record=faceLifecycle ?: throw LiveFailure("face_profile_requires_status");val phase=LifecyclePhase(expectedScope)
        assertLifecycle(record,phase.scope)
        val saved=if(record.loginKey==null)record.beginStableLogin().also { saveLifecycle(it,phase) } else record
        lifecycleLoginChallenge(saved,phase)
    } }
    private fun currentLifecycleMetadata(record: FaceLifecycleJournal,phase: LifecyclePhase,actor: LiveCredentials,profile: WireObject?=null): FaceLifecycleMetadata {
        if(actor.account!=record.account || actor.method!="registered_face")throw LiveFailure("face_profile_control_requires_login")
        val me=json("/me",phase.scope,actor.token);val devices=json("/me/devices",phase.scope,actor.token)
        val meta=FaceLifecycleMetadata.parse(json("/me/face-profile",phase.scope,actor.token),record.account,record.device,record.digest,
            record.metadata.deviceRevision,minimum=record.metadata.version)
        return withLifecyclePhase(fence,phase.scope,record,{faceLifecycle}) {
            assertLifecycle(record,phase.scope)
            assertLifecycleSession(record,meta,me,devices,profile)
            meta
        }
    }
    /** Renewal is explicit, current-bearer authorized, and journals its new secret before POST. */
    suspend fun lifecycleRenew(expectedScope: SessionScope=currentScope()): FaceLifecycleMetadata=withContext(Dispatchers.IO) { mutex.withLock {
        val prior=faceLifecycle ?: throw LiveFailure("face_profile_requires_status");val phase=LifecyclePhase(expectedScope)
        assertLifecycle(prior,phase.scope)
        if(prior.blocksPrivate || prior.loginKey!=null || enrollment!=null || accountRecovery!=null)throw LiveFailure("face_profile_requires_status")
        var actor=withLifecyclePhase(fence,phase.scope,prior,{faceLifecycle}) {
            credentials?.takeIf { it.account==prior.account && it.method=="registered_face" } ?: throw LiveFailure("face_profile_control_requires_login")
        }
        if(needsRefresh(actor)) {
            actor=refreshActor(actor,phase.scope) { refresh,next,_->
                saveLifecycle(prior,phase,mapOf("credentials" to refresh)) { phase.scope=publishCredential(next,phase.scope) };phase.scope
            }.first
        }
        val meta=currentLifecycleMetadata(prior,phase,actor)
        try { lifecycleStatusLocked(prior,phase);throw LiveFailure("face_profile_control_not_expired") }
        catch(problem: LiveFailure) { if(problem.status!=401 || problem.code!="face_profile_control_unavailable")throw problem }
        val history=(retiredLifecycles()+prior).distinctBy { it.controlOperation }
        if(history.size>16)throw LiveFailure("secure_storage_full")
        val renewed=prior.renew(meta)
        saveLifecycle(renewed,phase,mapOf("retired_face_lifecycles" to history.map(FaceLifecycleJournal::wire))) {
            clearPrivateScope();phase.scope=fence.publish(phase.scope,actor.account)
        }
        dispatchLifecycleControl(renewed,phase).metadata
    } }
    suspend fun lifecycleAction(action: String,reviewedVersion: Long?=faceLifecycle?.metadata?.version,expectedScope: SessionScope=currentScope()): FaceLifecycleMetadata=withContext(Dispatchers.IO) { mutex.withLock {
        val (prior,scope)=ensureLifecycle(expectedScope);val phase=LifecyclePhase(scope)
        val current=lifecycleStatusLocked(prior,phase)
        if(reviewedVersion!=null && current.metadata.version!=reviewedVersion)throw LiveFailure("face_profile_version_changed")
        val next=current.begin(action)
        if(next.intent?.capture==true)throw LiveFailure("face_profile_action_invalid")
        saveLifecycle(next,phase);dispatchLifecycleIntent(next,phase).metadata
    } }
    suspend fun lifecycleBegin(action: String,reviewedVersion: Long?=faceLifecycle?.metadata?.version,expectedScope: SessionScope=currentScope()): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val (prior,scope)=ensureLifecycle(expectedScope);val phase=LifecyclePhase(scope);val current=lifecycleStatusLocked(prior,phase)
        if(reviewedVersion!=null && current.metadata.version!=reviewedVersion)throw LiveFailure("face_profile_version_changed")
        val next=current.begin(action);if(next.intent?.capture!=true)throw LiveFailure("face_profile_action_invalid")
        saveLifecycle(next,phase);val started=dispatchLifecycleIntent(next,phase)
        withLifecyclePhase(fence,phase.scope,started,{faceLifecycle}) { assertLifecycle(started,phase.scope);challenge=started.challenge;signingAlias=started.alias;captures.clear() }
        started.challenge!!
    } }
    private fun cancelLifecycleLocked(record: FaceLifecycleJournal,phase: LifecyclePhase): FaceLifecycleJournal {
        if(record.loginKey!=null) {
            val stopped=record.forExplicitLogout();saveLifecycle(stopped,phase,retire=true);return stopped
        }
        val op=record.intent?.takeIf { it.capture } ?: return record
        val saved=record.copy(state="cancel_pending");saveLifecycle(saved,phase)
        val (value,nonce)=signedLifecycle(saved,phase,"cancel","/auth/face/profile/cancel",mapOf("operation_key" to op.key))
        val next=saved.cancelAcknowledgement(value,nonce);saveLifecycle(next,phase,retire=!next.metadata.authenticationEnabled)
        return next
    }
    suspend fun lifecycleCancel(expectedScope: SessionScope=currentScope()): FaceLifecycleMetadata=withContext(Dispatchers.IO) { mutex.withLock {
        val record=faceLifecycle ?: throw LiveFailure("face_profile_requires_status")
        cancelLifecycleLocked(record,LifecyclePhase(expectedScope)).metadata
    } }
    private fun resumeLifecycle(record: FaceLifecycleJournal,phase: LifecyclePhase): FaceLifecycleJournal {
        if(record.state!="restart_required")throw LiveFailure("face_profile_requires_status")
        val fields=record.resume ?: mapOf("resume_key" to UUID.randomUUID().toString(),"expected_challenge_id" to record.challengeId,"expected_generation" to record.generation)
        val saved=record.copy(resume=fields);saveLifecycle(saved,phase)
        val (value,_)=signedLifecycle(saved,phase,"resume","/auth/face/profile/resume",fields+mapOf("operation_key" to saved.intent!!.key))
        val next=saved.withChallenge(value,true);saveLifecycle(next,phase);return next
    }
    private fun promoteLifecycle(record: FaceLifecycleJournal,phase: LifecyclePhase): WireObject {
        var promoting=lifecycleStatusLocked(record,phase)
        var result=promoting.credentialResult ?: throw LiveFailure("face_profile_requires_status")
        val profile=promoting.metadata.profile ?: throw LiveFailure("face_profile_response_changed")
        if(result["profile_id"]!=profile["id"] || result["profile_revision"]!=profile["revision"] || result["model_id"]!=profile["model_id"] || !promoting.metadata.authenticationEnabled)
            throw LiveFailure("face_profile_response_changed")
        var actor=parseCredentials(result,promoting.account)
        val device=DeviceIdentity(promoting.account,lifecycleKey(promoting),promoting.handle,promoting.device)
        saveLifecycle(promoting,phase,mapOf("credentials" to result,"device" to device.wire())) {
            clearPrivateScope();identity=device;phase.scope=publishCredential(actor,phase.scope)
        }
        if(needsRefresh(actor)) {
            actor=refreshActor(actor,phase.scope) { refreshed,current,_->
            val next=promoting.rotatedCredentials(refreshed)
            saveLifecycle(next,phase,mapOf("credentials" to refreshed)) { phase.scope=publishCredential(current,phase.scope) }
            promoting=next;result=refreshed;phase.scope
            }.first
        }
        val scope=phase.scope;val me=json("/me",scope,actor.token);val devices=json("/me/devices",scope,actor.token)
        if(me["user_id"]!=promoting.account || me["authenticated"]!=true || me["auth_method"]!="registered_face" || me["profile_id"]!=profile["id"] || me["profile_revision"]!=profile["revision"] ||
            NativeProtocol.rows(devices["items"]).singleOrNull { it["current"]==true && it["status"]=="active" }?.get("id")!=promoting.device)throw LiveFailure("face_profile_response_changed")
        val ready=promoting.copy(state="ready",intent=null,challenge=null,challengeId=null,generation=0,planned=emptyList(),accepted=emptyList(),retired=emptyList(),completion=null,resume=null,credentialResult=null)
        saveLifecycle(ready,phase)
        return result
    }
    private fun completeLifecycle(record: FaceLifecycleJournal,phase: LifecyclePhase): WireObject {
        val intent=record.intent?.takeIf { it.capture } ?: throw LiveFailure("face_profile_requires_status")
        if(record.state!="pending" || record.accepted.size!=intent.count || record.challenge==null)throw LiveFailure("face_profile_requires_status")
        val body=record.completion ?: withLifecyclePhase(fence,phase.scope,record,{faceLifecycle}) {
            assertLifecycle(record,phase.scope)
            mapOf("challenge_id" to record.challengeId,"device_signature" to vault.sign(lifecycleKey(record),
                NativeProtocol.faceEnvelope(record.challenge)+mapOf("step" to "complete","capture_manifest" to record.accepted.map(EnrollmentCapture::wire))))
        }
        val saved=record.copy(state="completion_pending",completion=body);saveLifecycle(saved,phase)
        val value=json("/auth/face/profile/complete",phase.scope,null,"POST",body);parseCredentials(value,record.account)
        val next=saved.withCredentials(value);saveLifecycle(next,phase);return promoteLifecycle(next,phase)
    }
    private fun lifecycleChallengeLocked(): WireObject {
        val original=faceLifecycle ?: throw LiveFailure("face_profile_requires_status");val phase=LifecyclePhase(currentScope())
        if(original.loginKey!=null)return lifecycleLoginChallenge(original,phase)
        var current=lifecycleStatusLocked(original,phase)
        if(current.waiting)throw LiveFailure("face_profile_in_flight")
        if(current.state=="cancel_pending")throw LiveFailure("face_profile_cancel_pending")
        if(current.state=="credentials_pending")return promoteLifecycle(current,phase)
        if(current.state=="registered")return loginChallenge(current.account,lifecycleKey(current),current.handle,current.device,phase.scope,current.metadata.profile)
        if(current.state=="restart_required")current=resumeLifecycle(current,phase)
        if(current.intent==null && current.metadata.authenticationEnabled) {
            val saved=current.beginStableLogin();saveLifecycle(saved,phase);return lifecycleLoginChallenge(saved,phase)
        }
        if(current.intent?.capture!=true || current.state!="pending")throw LiveFailure("face_profile_requires_status")
        if(current.accepted.size==current.intent.count)return completeLifecycle(current,phase)
        NativeProtocol.expiry(current.challenge?.get("expires_at"),System.currentTimeMillis())
        withLifecyclePhase(fence,phase.scope,current,{faceLifecycle}) { assertLifecycle(current,phase.scope);challenge=current.challenge;signingAlias=current.alias;captures.clear() }
        return current.challenge!!
    }
    private fun lifecycleLoginChallenge(record: FaceLifecycleJournal,phase: LifecyclePhase): WireObject {
        if(record.loginKey==null || record.intent!=null)throw LiveFailure("face_profile_requires_status")
        assertLifecycle(record,phase.scope);lifecycleKey(record)
        if(record.state=="login_credentials_pending") {
            try { return promoteLifecycleLogin(record,phase) }
            catch(problem: LiveFailure) { if(problem.status !in setOf(401,403))throw problem }
        }
        if(record.state in setOf("login_capture_pending","login_completion_pending") && record.challenge?.let {
            java.time.Instant.parse(NativeProtocol.text(it["expires_at"])).toEpochMilli()>System.currentTimeMillis()
        }==true)throw LiveFailure("face_login_in_flight")
        if(record.state=="login_pending" && record.challenge?.let {
            java.time.Instant.parse(NativeProtocol.text(it["expires_at"])).toEpochMilli()>System.currentTimeMillis()
        }==true) {
            withLifecyclePhase(fence,phase.scope,record,{faceLifecycle}) { assertLifecycle(record,phase.scope);challenge=record.challenge;signingAlias=record.alias;captures.clear() }
            return record.challenge!!
        }
        // Explicit retry follows a known terminal rejection or expiry, never an uncertain one-use write.
        val reset=record.copy(state="login_start",challenge=null,challengeId=null,planned=emptyList(),accepted=emptyList(),completion=null,credentialResult=null)
        saveLifecycle(reset,phase)
        val value=loginChallenge(reset.account,lifecycleKey(reset),reset.handle,reset.device,phase.scope)
        val next=reset.withLoginChallenge(value);saveLifecycle(next,phase)
        return value
    }
    private fun promoteLifecycleLogin(record: FaceLifecycleJournal,phase: LifecyclePhase): WireObject {
        var current=record;var result=current.credentialResult ?: throw LiveFailure("face_profile_requires_status")
        var actor=parseCredentials(result,current.account)
        saveLifecycle(current,phase,mapOf("credentials" to result)) { clearPrivateScope();phase.scope=publishCredential(actor,phase.scope) }
        if(needsRefresh(actor)) {
            actor=refreshActor(actor,phase.scope) { refresh,updated,_->
            val next=current.rotatedCredentials(refresh)
            saveLifecycle(next,phase,mapOf("credentials" to refresh)) { phase.scope=publishCredential(updated,phase.scope) }
            current=next;result=refresh;phase.scope
            }.first
        }
        val proof=current.challenge ?: throw LiveFailure("face_profile_requires_status")
        val profile=mapOf("id" to proof["profile_id"],"revision" to proof["profile_revision"],"model_id" to proof["model_id"])
        val meta=currentLifecycleMetadata(current,phase,actor,profile)
        val ready=current.copy(metadata=meta,state="ready",loginKey=null,challenge=null,challengeId=null,planned=emptyList(),accepted=emptyList(),
            retired=emptyList(),completion=null,resume=null,credentialResult=null)
        saveLifecycle(ready,phase);return result
    }
    private fun lifecycleLoginCapture(bytes: ByteArray,record: FaceLifecycleJournal,scope: SessionScope,frame: NativeCaptureContext?): Pair<Int,WireObject?> {
        val phase=LifecyclePhase(scope);val planned=record.planLogin(bytes);saveLifecycle(planned,phase)
        val item=planned.planned.single();val value=planned.challenge!!
        val envelope=NativeProtocol.faceEnvelope(value)+mapOf("step" to "capture","capture_index" to 0,"capture_sha256" to item.hash,"mime" to item.mime,"byte_size" to item.bytes)
        val response=transport.request("/auth/face/proof/${planned.challengeId}/0",scope,null,"PUT",bytes,item.mime,
            mapOf("x-lovelies-capture-sha256" to item.hash,"x-lovelies-capture-bytes" to item.bytes.toString(),"x-lovelies-device-signature" to signCapturedFrame(bytes,frame,scope,lifecycleKey(planned),envelope)))
        try { item.assertAcknowledgement(jsonMap(JSONObject(response.toString(Charsets.UTF_8))),planned.challengeId!!) } finally { response.fill(0) }
        val accepted=planned.copy(state="login_completion_pending",accepted=planned.planned)
        val body=withLifecyclePhase(fence,phase.scope,planned,{faceLifecycle}) {
            assertLifecycle(planned,phase.scope)
            mapOf("challenge_id" to planned.challengeId,"device_signature" to vault.sign(lifecycleKey(planned),
                NativeProtocol.faceEnvelope(value)+mapOf("step" to "complete","capture_manifest" to accepted.accepted.map(EnrollmentCapture::wire))))
        }
        val completing=accepted.copy(completion=body);saveLifecycle(completing,phase)
        val result=try { json("/auth/face/complete",phase.scope,null,"POST",body) }
            catch(problem: LiveFailure) {
                if(problem.status==422 && isFaceCaptureRejection(problem.code) || problem.status==401 && problem.code=="face_verification_failed")
                    saveLifecycle(completing.copy(state="login_start",challenge=null,challengeId=null,planned=emptyList(),accepted=emptyList(),completion=null,credentialResult=null),phase)
                throw problem
            }
        parseCredentials(result,record.account)
        val staged=completing.withLoginCredentials(result);saveLifecycle(staged,phase)
        return 1 to promoteLifecycleLogin(staged,phase)
    }
    private fun lifecycleCapture(bytes: ByteArray,record: FaceLifecycleJournal,scope: SessionScope,frame: NativeCaptureContext?): Pair<Int,WireObject?> {
        val phase=LifecyclePhase(scope);val planned=record.plan(bytes);saveLifecycle(planned,phase);val item=planned.planned.last()
        val value=planned.challenge!!;val signed=NativeProtocol.faceEnvelope(value)+mapOf("step" to "capture","capture_index" to item.index,"capture_sha256" to item.hash,"mime" to item.mime,"byte_size" to item.bytes)
        val result=transport.request("/auth/face/proof/${planned.challengeId}/${item.index}",scope,null,"PUT",bytes,item.mime,
            mapOf("x-lovelies-capture-sha256" to item.hash,"x-lovelies-capture-bytes" to item.bytes.toString(),"x-lovelies-device-signature" to signCapturedFrame(bytes,frame,scope,lifecycleKey(planned),signed)))
        try { item.assertAcknowledgement(jsonMap(JSONObject(result.toString(Charsets.UTF_8))),planned.challengeId!!) } finally { result.fill(0) }
        val accepted=planned.copy(state="pending",accepted=planned.planned);saveLifecycle(accepted,phase)
        if(accepted.accepted.size<accepted.intent!!.count)return accepted.accepted.size to null
        return accepted.accepted.size to completeLifecycle(accepted,phase)
    }
    private fun archivedRecoveries(): List<AccountRecoveryJournal> = storage["retired_account_recoveries"]?.let { value ->
        NativeProtocol.rows(value,16).map { AccountRecoveryJournal.restore(it,baseUrl) }
    } ?: emptyList()
    private fun retiredAliases(): List<WireObject> = storage["retired_device_aliases"]?.let { value ->
        NativeProtocol.rows(value,100).onEach { row ->
            NativeProtocol.id(row["account"])
            if(!NativeProtocol.text(row["alias"]).startsWith("lovelies.device."))throw LiveFailure("account_recovery_scope_changed")
        }
    } ?: emptyList()
    private fun savedRetiredAliases(record: AccountRecoveryJournal): List<WireObject> = (retiredAliases()+listOfNotNull(
        identity?.let { mapOf("account" to it.account,"alias" to it.alias) },
        enrollment?.let { mapOf("account" to it.account,"alias" to it.alias) }))
        .filter { it["alias"]!=record.alias }.distinctBy { it["alias"] }.also { if(it.size>100)throw LiveFailure("secure_storage_full") }
    private fun publishRecoveryKey(intent: RecoveryKeyIntent?,scope: SessionScope) = synchronized(storageLock) {
        fence.assert(scope)
        synchronized(storageLock) {
            val candidate=storage.toMap().filterKeys { it!="recovery_key_intent" }+(intent?.let { mapOf("recovery_key_intent" to it.wire()) } ?: emptyMap())
            persistAccountRecovery(candidate,{ saveCandidate(it) }) { saved -> storage.clear();storage.putAll(saved.filterValues { it!=null });recoveryKeyIntent=intent }
        }
    }
    private fun keyMetadata(value: WireObject,account: String): RecoveryKeyReceipt? {
        if(value["protocol"]!="lovelies-account-recovery-v1" || value["account_id"]!=account)throw LiveFailure("recovery_key_response_changed")
        return when(value["state"]) { "ready" -> RecoveryKeyReceipt.parse(value,account).also { if(it.expiresAt<=System.currentTimeMillis())throw LiveFailure("recovery_key_unavailable") }
            "unavailable" -> null;else -> throw LiveFailure("recovery_key_response_changed") }
    }
    suspend fun recoveryKey(): RecoveryKeyReceipt?=withContext(Dispatchers.IO) { mutex.withLock {
        registered();val actor=credentials!!.account;val scope=currentScope()
        val receipt=keyMetadata(json("/auth/face/recovery/key",scope),actor)
        val stored=recoveryKeyIntent
        if(receipt!=null && stored?.backup?.account==actor && receipt.operation==stored.operation)publishRecoveryKey(stored.copy(receipt=receipt),scope)
        receipt
    } }
    suspend fun createRecoveryKey(replacePending: Boolean=false): RecoveryKeyReceipt=withContext(Dispatchers.IO) { mutex.withLock {
        registered();val account=credentials!!.account;val scope=currentScope()
        val old=recoveryKeyIntent?.takeIf { it.backup.account==account }
        val intent=if(old!=null && old.receipt==null && !replacePending)old else RecoveryKeyIntent.create(baseUrl,account)
        publishRecoveryKey(intent,scope) // Secret and UUID must exist durably before POST or UI disclosure.
        val receipt=RecoveryKeyReceipt.parse(json("/auth/face/recovery/key",scope,method="POST",body=intent.body()),account,intent.operation)
        val current=keyMetadata(json("/auth/face/recovery/key",scope),account)
        if(current==null || !current.same(receipt))throw LiveFailure("recovery_key_unavailable")
        publishRecoveryKey(intent.copy(receipt=receipt),scope);receipt
    } }
    suspend fun recoveryBackupText(): String=withContext(Dispatchers.IO) { mutex.withLock {
        registered();val actor=credentials!!.account;val scope=currentScope()
        val intent=recoveryKeyIntent ?: throw LiveFailure("recovery_backup_unavailable")
        if(intent.backup.account!=actor || intent.origin!=baseUrl || intent.receipt==null)throw LiveFailure("recovery_backup_unavailable")
        val current=keyMetadata(json("/auth/face/recovery/key",scope),actor)
        if(current==null || !current.same(intent.receipt))throw LiveFailure("recovery_key_unavailable")
        synchronized(storageLock) { fence.assert(scope);intent.backup.text() }
    } }
    suspend fun revokeRecoveryKey()=withContext(Dispatchers.IO) { mutex.withLock {
        registered();val actor=credentials!!.account;val scope=currentScope()
        val result=json("/auth/face/recovery/key",scope,method="DELETE")
        if(result["protocol"]!="lovelies-account-recovery-v1" || result["state"]!="revoked" || result["account_id"]!=actor)throw LiveFailure("recovery_key_response_changed")
        publishRecoveryKey(null,scope)
    } }
    private class AccountPhase(var scope: SessionScope)
    private fun assertAccountRecovery(record: AccountRecoveryJournal,scope: SessionScope) {
        fence.assert(scope);record.assertIntent(accountRecovery)
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        if(record.origin!=baseUrl || credentials?.account?.let { it !in listOfNotNull(record.sourceAccount,record.account) }==true)throw LiveFailure("account_recovery_scope_changed")
    }
    private fun accountRecoveryKey(record: AccountRecoveryJournal): String { record.assertKey(vault.existingDevice(record.alias));return record.alias }
    private fun saveAccountRecovery(record: AccountRecoveryJournal,phase: AccountPhase,extra: WireObject=emptyMap(),after: ()->Unit={}) {
        val previous=accountRecovery ?: throw LiveFailure("account_recovery_requires_status")
        withAccountRecoveryPhase(fence,phase.scope,previous,{accountRecovery}) {
            assertAccountRecovery(previous,phase.scope)
            synchronized(storageLock) { persistAccountRecovery(credentialCandidate(storage.toMap()+extra+mapOf("account_recovery" to record.wire())),{ saveCandidate(it,phase.scope,adopting=extra.containsKey("credentials")) }) { saved ->
                after();storage.clear();storage.putAll(saved.filterValues { it!=null });accountRecovery=record
            } }
        }
    }
    private fun dispatchAccountRecovery(record: AccountRecoveryJournal,phase: AccountPhase): AccountRecoveryJournal {
        val fields=record.base();val result=json("/auth/face/recovery/challenge",phase.scope,null,"POST",fields+
            mapOf("device_signature" to vault.sign(accountRecoveryKey(record),record.envelope("start",fields))))
        val next=record.withChallenge(result);saveAccountRecovery(next,phase);return next
    }
    private fun reconcileAccountRecovery(record: AccountRecoveryJournal,phase: AccountPhase): AccountRecoveryJournal {
        withAccountRecoveryPhase(fence,phase.scope,record,{accountRecovery}) { assertAccountRecovery(record,phase.scope) }
        val nonce=UUID.randomUUID().toString();val fields=record.query(nonce,System.currentTimeMillis()+45000)
        try {
            val result=json("/auth/face/recovery/status",phase.scope,null,"POST",fields+
                mapOf("device_signature" to vault.sign(accountRecoveryKey(record),record.envelope("status",fields))))
            val next=record.reconcile(result,nonce,System.currentTimeMillis());saveAccountRecovery(next,phase);return next
        } catch(problem: LiveFailure) {
            if(!record.allowsStartRetry(problem))throw problem
            withAccountRecoveryPhase(fence,phase.scope,record,{accountRecovery}) { assertAccountRecovery(record,phase.scope) }
            return dispatchAccountRecovery(record,phase)
        }
    }
    private fun resumeAccountRecovery(record: AccountRecoveryJournal,phase: AccountPhase): AccountRecoveryJournal {
        val operation=record.resume ?: mapOf("resume_key" to UUID.randomUUID().toString(),"expected_generation" to record.generation,
            "expected_challenge_id" to (record.challengeId ?: throw LiveFailure("account_recovery_requires_status")))
        val saved=record.copy(resume=operation);saveAccountRecovery(saved,phase)
        val fields=saved.query(UUID.randomUUID().toString(),System.currentTimeMillis()+45000)+operation
        val result=json("/auth/face/recovery/resume",phase.scope,null,"POST",fields+mapOf("device_signature" to vault.sign(accountRecoveryKey(saved),saved.envelope("resume",fields))))
        val next=saved.withChallenge(result,successor=true);saveAccountRecovery(next,phase);return next
    }
    private fun promoteAccountRecovery(record: AccountRecoveryJournal,phase: AccountPhase): WireObject {
        var promoting=record
        val savedDevice=storage["device"]?.let(NativeProtocol::obj)
        val surviving=if(savedDevice?.get("alias")==record.alias && savedDevice["device"]==record.device && savedDevice["account"]==record.account)
            storage["credentials"]?.let { parseCredentials(NativeProtocol.obj(it),record.account) }?.takeIf { it.method=="registered_face" } else null
        if(surviving!=null)promoting=record.rotatedCredentials(surviving.wire)
        var result=promoting.credentialResult ?: throw LiveFailure("account_recovery_requires_status")
        var actor=parseCredentials(result,record.account)
        if(actor.method!="registered_face")throw LiveFailure("account_recovery_response_changed")
        val device=DeviceIdentity(record.account,accountRecoveryKey(record),record.handle,record.device!!)
        val aliases=savedRetiredAliases(record)
        saveAccountRecovery(promoting,phase,mapOf("credentials" to result,"device" to device.wire(),"retired_device_aliases" to aliases)) {
            clearPrivateScope();identity=device;phase.scope=publishCredential(actor,phase.scope)
        }
        if(needsRefresh(actor)) {
            actor=refreshActor(actor,phase.scope) { refreshed,current,_->
            if(current.method!="registered_face")throw LiveFailure("account_recovery_response_changed")
            val rotated=promoting.rotatedCredentials(refreshed)
            saveAccountRecovery(rotated,phase,mapOf("credentials" to refreshed)) { phase.scope=publishCredential(current,phase.scope) }
            promoting=rotated;result=refreshed;phase.scope
            }.first
        }
        val scope=phase.scope;val me=json("/me",scope,actor.token);val devices=json("/me/devices",scope,actor.token)
        if(me["user_id"]!=record.account || me["authenticated"]!=true || me["auth_method"]!="registered_face" ||
            me["profile_id"]!=record.profile?.get("id") || me["profile_revision"]!=record.profile?.get("revision") ||
            NativeProtocol.rows(devices["items"]).singleOrNull { it["current"]==true && it["status"]=="active" }?.get("id")!=record.device)
            throw LiveFailure("account_recovery_response_changed")
        return withAccountRecoveryPhase(fence,scope,promoting,{accountRecovery}) {
            assertAccountRecovery(promoting,scope)
            // Only after current server validation may superseded private state/A01 cease to be active.
            val oldLifecycle=faceLifecycle?.takeIf { it.account==record.account && !it.blocksPrivate }
            val retired=(retiredLifecycles()+listOfNotNull(oldLifecycle)).distinctBy { it.controlOperation }
            if(retired.size>16)throw LiveFailure("secure_storage_full")
            val candidate=storage.toMap().filterKeys { it !in setOf("enrollment","account_recovery","review","ui_context","last_outcome","favorites") }+mapOf("credentials" to credentials!!.wire,"device" to device.wire(),"retired_device_aliases" to aliases,
                "retired_account_recoveries" to archivedRecoveries().map(AccountRecoveryJournal::wire),"retired_face_lifecycles" to retired.map(FaceLifecycleJournal::wire),
                "retired_refresh_deliveries" to retiredRefreshes().map(RefreshDeliveryJournal::wire))
            synchronized(storageLock) { persistAccountRecovery(StoreRecoveryRetention.keep(storage.toMap(),candidate),{ saveCandidate(it) }) { saved ->
                storage.clear();storage.putAll(saved.filterValues { it!=null });accountRecovery=null;enrollment=null;pending=StoreRecoveryRetention.heldPending(saved,pending);recoveryKeyIntent=null
                if(oldLifecycle!=null)faceLifecycle=null
            } }
            result
        }
    }
    private fun completeAccountRecovery(record: AccountRecoveryJournal,phase: AccountPhase): WireObject {
        if(record.state!="pending" || !record.accepted || record.planned==null || record.challenge==null)throw LiveFailure("account_recovery_requires_status")
        val value=record.challenge
        val completion=record.completion ?: mapOf("challenge_id" to record.challengeId,"device_signature" to vault.sign(accountRecoveryKey(record),
            NativeProtocol.faceEnvelope(value)+mapOf("step" to "complete","capture_manifest" to listOf(record.planned.wire()))))
        val saved=record.copy(state="completion_pending",completion=completion);saveAccountRecovery(saved,phase)
        val result=json("/auth/face/complete",phase.scope,null,"POST",completion);parseCredentials(result,record.account)
        val next=saved.withCredentials(result);saveAccountRecovery(next,phase);return promoteAccountRecovery(next,phase)
    }
    private fun accountRecoveryChallenge(expectedScope: SessionScope=currentScope()): WireObject {
        val previous=withAccountRecoveryStartPhase(fence,expectedScope) {
            if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
            val record=accountRecovery ?: throw LiveFailure("account_recovery_requires_status")
            assertAccountRecovery(record,expectedScope);clearPrivateScope();record
        }
        val phase=AccountPhase(expectedScope);var current=reconcileAccountRecovery(previous,phase)
        if(current.state in setOf("capture_pending","verifying"))throw LiveFailure("account_recovery_in_flight")
        if(current.state=="credentials_pending") {
            try { return promoteAccountRecovery(current,phase) }
            catch(problem: LiveFailure) { if(problem.status !in listOf(401,403))throw problem
                current=current.copy(state="registered",credentialResult=null);saveAccountRecovery(current,phase) }
        }
        if(current.state=="registered")return loginChallenge(current.account,accountRecoveryKey(current),current.handle,current.device!!,phase.scope,current.profile)
        if(current.state=="restart_required")current=resumeAccountRecovery(current,phase)
        if(current.accepted)return completeAccountRecovery(current,phase)
        NativeProtocol.expiry(current.challenge?.get("expires_at"),System.currentTimeMillis())
        withAccountRecoveryPhase(fence,phase.scope,current,{accountRecovery}) { assertAccountRecovery(current,phase.scope);challenge=current.challenge;signingAlias=current.alias }
        return current.challenge!!
    }
    suspend fun beginAccountRecovery(backupText: String): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val scope=currentScope()
        if(storageBlocked)throw LiveFailure("account_recovery_storage_unavailable")
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        if(faceLifecycle?.blocksPrivate==true)throw LiveFailure("face_profile_requires_status")
        val backup=RecoveryBackup.parse(backupText)
        if(faceLifecycle?.account?.let { it!=backup.account }==true)throw LiveFailure("account_recovery_account_changed")
        assertRecoveryTarget(backup,identity?.account,enrollment?.account)
        accountRecovery?.let { if(it.backup!=backup)throw LiveFailure("account_recovery_requires_status");return@withLock accountRecoveryChallenge(scope) }
        if(credentials?.method=="registered_face")throw LiveFailure("account_recovery_sign_out_required")
        createAccountRecovery(backup,scope)
    } }
    suspend fun switchAccountRecovery(backupText: String): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val scope=currentScope()
        if(storageBlocked)throw LiveFailure("account_recovery_storage_unavailable")
        if(guestDeletion!=null)throw LiveFailure("deletion_requires_status")
        if(faceLifecycle?.blocksPrivate==true)throw LiveFailure("face_profile_requires_status")
        if(credentials?.method=="registered_face")throw LiveFailure("account_recovery_sign_out_required")
        val backup=RecoveryBackup.parse(backupText)
        if(faceLifecycle?.account?.let { it!=backup.account }==true)throw LiveFailure("account_recovery_account_changed")
        assertRecoveryTarget(backup,identity?.account,enrollment?.account)
        val old=accountRecovery ?: throw LiveFailure("account_recovery_requires_status")
        if(old.backup==backup)return@withLock accountRecoveryChallenge(scope)
        val history=archivedRecoveries()
        if(history.size>=16)throw LiveFailure("account_recovery_history_full")
        val policy=json("/auth/face/policy",scope,null)
        val replacementScope=withAccountRecoveryPhase(fence,scope,old,{accountRecovery}) {
            assertAccountRecovery(old,scope)
            val candidate=archiveRecoveryCandidate(storage.toMap(),old,baseUrl)
            synchronized(storageLock) { persistAccountRecovery(candidate,{ saveCandidate(it) }) { saved ->
                clearPrivateScope();storage.clear();storage.putAll(saved.filterValues { it!=null });accountRecovery=null;fence.switch(credentials?.account)
            } }
        }
        createAccountRecovery(backup,replacementScope,policy)
    } }
    private fun createAccountRecovery(backup: RecoveryBackup,scope: SessionScope,knownPolicy: WireObject?=null): WireObject {
        val policy=knownPolicy ?: json("/auth/face/policy",scope,null)
        if(policy["protocol"]!="lovelies-face-auth-v1" || policy["available"]!=true)throw LiveFailure("face_authentication_unavailable",503)
        val saved=withAccountRecoveryStartPhase(fence,scope) {
            if(guestDeletion!=null || accountRecovery!=null || credentials?.method=="registered_face")throw LiveFailure("account_recovery_scope_changed")
            assertRecoveryTarget(backup,identity?.account,enrollment?.account)
            val alias=vault.recoveryAlias();val jwk=vault.createDevice(alias)
            val record=AccountRecoveryJournal.create(baseUrl,backup,alias,jwk,NativeProtocol.text(policy["policy_version"]),credentials?.account)
            synchronized(storageLock) {
                try { persistAccountRecovery(storage.toMap()+mapOf("account_recovery" to record.wire()),{ saveCandidate(it) }) { candidate ->
                    clearPrivateScope();storage.clear();storage.putAll(candidate.filterValues { it!=null });accountRecovery=record
                } } catch(problem: Exception) { storageBlocked=true;throw problem }
            }
            record
        }
        val phase=AccountPhase(scope)
        try {
            val next=dispatchAccountRecovery(saved,phase)
            withAccountRecoveryPhase(fence,phase.scope,next,{accountRecovery}) { assertAccountRecovery(next,phase.scope);challenge=next.challenge;signingAlias=next.alias }
            return next.challenge!!
        } catch(problem: LiveFailure) { if(problem.code!="account_recovery_registered" || problem.status!=409)throw problem;return accountRecoveryChallenge(phase.scope) }
    }
    private fun accountRecoveryCapture(bytes: ByteArray,previous: AccountRecoveryJournal,scope: SessionScope,frame: NativeCaptureContext?): Pair<Int,WireObject?> {
        val phase=AccountPhase(scope);val planned=previous.plan(bytes);saveAccountRecovery(planned,phase)
        val value=planned.challenge!!;val item=planned.planned!!
        val signed=NativeProtocol.faceEnvelope(value)+mapOf("step" to "capture","capture_index" to 0,"capture_sha256" to item.hash,"mime" to item.mime,"byte_size" to item.bytes)
        val response=transport.request("/auth/face/proof/${planned.challengeId}/0",phase.scope,null,"PUT",bytes,item.mime,
            mapOf("x-lovelies-capture-sha256" to item.hash,"x-lovelies-capture-bytes" to item.bytes.toString(),"x-lovelies-device-signature" to signCapturedFrame(bytes,frame,phase.scope,accountRecoveryKey(planned),signed)))
        try { item.assertAcknowledgement(jsonMap(JSONObject(response.toString(Charsets.UTF_8))),planned.challengeId!!) }
        catch(problem: LiveFailure) { throw problem } catch(problem: Exception) { throw LiveFailure("capture_acknowledgement_changed") }
        finally { response.fill(0) }
        val accepted=planned.copy(state="pending",accepted=true);saveAccountRecovery(accepted,phase)
        return 1 to completeAccountRecovery(accepted,phase)
    }
    suspend fun photoPreferences(): WireObject=get("/me/photo-preferences")
    private fun performAction(action: String,payload: WireObject,scope: SessionScope=currentScope(),token: String?=credentials?.token): WireObject {
        if(boundary!=null) {
            NativeProtocol.validateActionPayload(action,payload)
            return json("/community/action",scope,token,"POST",mapOf("action" to action,"payload" to payload))
        }
        val response=transport.action(action,payload,scope,token)
        try { fence.assert(scope);return jsonMap(JSONObject(response.toString(Charsets.UTF_8))).also { if(it["access_token"]!=null)authorityStorage.assertResponse(payload,it,scope) } }
        catch(error: LiveFailure) { throw error } catch(error: Exception) { throw LiveFailure("response_invalid") }
        finally { response.fill(0) }
    }
    suspend fun communityRead(action: String,payload: WireObject=emptyMap()): WireObject=withContext(Dispatchers.IO) {
        NativeProtocol.validateActionPayload(action,payload)
        val (scope,actor)=ready();val response=performAction(action,payload,scope,actor.token)
        if(action=="receipt")NativeProtocol.mediaSource(response["source"])
        if(action=="inbox")NativeProtocol.rows(response["items"]).forEach { NativeProtocol.mediaSource(it["source"]) }
        response
    }
    private fun assertPushOwner(scope: SessionScope,account: String,device: String) {
        fence.assert(scope)
        if(credentials?.account!=account || credentials?.method!="registered_face" || identity?.account!=account || identity?.device!=device)
            throw LiveFailure("push_operation_account_changed",403,true)
    }
    private fun savePushOperation(record: PushOperation,scope: SessionScope,legacy: WireObject?=null,adoptPending: Boolean=false) = synchronized(storageLock) {
        assertPushOwner(scope,record.account,record.device)
        val held=PushOperation.retained(storage.toMap(),baseUrl)
        if(held!=null && held!=record)throw LiveFailure("push_operation_scope_changed",409,true)
        val candidate=storage.toMap().filterKeys { !adoptPending || it!="pending" }+mapOf("push_operation" to record.wire())+
            (legacy?.let { mapOf("push_operation_legacy" to it) } ?: emptyMap())
        try { saveCandidate(candidate) }
        catch(problem: Exception) {
            // A lost AtomicFile acknowledgement must survive the next unrelated
            // vault save. The generic slot remains occupied until adoption is
            // durably acknowledged; this marker grants no replay authority.
            storage["push_operation_uncertainty"]=record.wire()
            legacy?.let { storage["push_operation_legacy"]=it }
            if(problem is kotlinx.coroutines.CancellationException)throw problem
            throw LiveFailure("push_operation_storage_requires_status",503,true)
        }
        storage.clear();storage.putAll(candidate);if(adoptPending)pending=null
    }
    private fun publishPushReceipt(record: PushOperation,receipt: PushOperationReceipt,scope: SessionScope) = synchronized(storageLock) {
        assertPushOwner(scope,record.account,record.device)
        if(PushOperation.retained(storage.toMap(),baseUrl)!=record)throw LiveFailure("push_operation_scope_changed",409,true)
        var candidate=storage.toMap().filterKeys { it !in PushOperationRetention.fields }
        val previous=(storage["push_registration"] as? Map<*,*>)?.let(NativeProtocol::obj)
        val owned=previous?.get("account")==record.account && previous["device"]==record.device
        if(record.kind=="register" && receipt.active)candidate=candidate+mapOf("push_registration" to mapOf(
            "account" to record.account,"device" to record.device,"id" to receipt.id,"hash" to record.tokenHash))
        else if(!receipt.active && owned && previous?.get("id")==receipt.id)candidate=candidate-"push_registration"
        try { saveCandidate(candidate) }
        catch(problem: Exception) {
            storage["push_operation_uncertainty"]=record.wire()
            if(problem is kotlinx.coroutines.CancellationException)throw problem
            throw LiveFailure("push_operation_storage_requires_status",503,true)
        }
        storage.clear();storage.putAll(candidate)
    }
    private fun recoverPushOperationLocked(device: String,assertCurrent: ()->Unit): PushOperationReceipt? {
        assertCurrent();registered();assertCurrent()
        val actor=credentials ?: throw LiveFailure("authentication_required");val scope=currentScope()
        assertPushOwner(scope,actor.account,device)
        val preserved=storage["push_operation_legacy"]?.let(NativeProtocol::obj)
        val generic=pending?.wire()?.takeIf(PushOperationRetention::isLegacy)
        if(preserved!=null && generic!=null && preserved!=generic)throw LiveFailure("push_operation_scope_changed",409,true)
        val legacy=preserved ?: generic
        val adopted=legacy?.let { PushOperation.legacy(it,baseUrl,device) }
        val held=PushOperation.retained(storage.toMap(),baseUrl)
        if(held!=null && adopted!=null && held!=adopted)throw LiveFailure("push_operation_scope_changed",409,true)
        val record=held ?: adopted ?: return null
        record.assertOwner(baseUrl,actor.account,device)
        // Only after this acknowledged independent hold may unrelated product
        // mutations use the generic slot. The exact old payload is retained.
        savePushOperation(record,scope,legacy,adoptPending=generic!=null)
        assertCurrent();assertPushOwner(scope,actor.account,device)
        val value=json("/me/push-operations",scope,actor.token,"POST",mapOf("operation_key" to record.key))
        assertCurrent();assertPushOwner(scope,actor.account,device)
        val receipt=PushOperationProtocol.receipt(value,record) ?: throw LiveFailure("push_operation_requires_status",503,true)
        publishPushReceipt(record,receipt,scope)
        if(record.kind=="remove" && receipt.active)throw LiveFailure("push_registration_changed",409,true)
        return receipt
    }
    internal suspend fun recoverPushOperation(device: String,assertCurrent: ()->Unit) = withContext(Dispatchers.IO) { mutex.withLock {
        recoverPushOperationLocked(NativeProtocol.id(device),assertCurrent);Unit
    } }
    private fun discardUndispatchedPush(record: PushOperation,scope: SessionScope) = synchronized(storageLock) {
        assertPushOwner(scope,record.account,record.device)
        if(PushOperation.retained(storage.toMap(),baseUrl)!=record || storage["push_operation_legacy"]!=null)
            throw LiveFailure("push_operation_requires_status",503,true)
        val candidate=storage.toMap().filterKeys { it !in PushOperationRetention.fields }
        try { saveCandidate(candidate) }
        catch(problem: Exception) { storage["push_operation_uncertainty"]=record.wire();throw LiveFailure("push_operation_storage_requires_status",503,true) }
        storage.clear();storage.putAll(candidate)
    }
    private fun dispatchPushOperation(record: PushOperation,scope: SessionScope,body: WireObject,path: String,method: String,beforeDispatch: ()->Unit): WireObject {
        try { beforeDispatch();assertPushOwner(scope,record.account,record.device) }
        catch(problem: Exception) {
            // This exact newly reserved operation has not entered the transport.
            // No receipt absence or network error is used as cancellation proof.
            discardUndispatchedPush(record,scope);throw problem
        }
        var writeAttempted=false
        var deniedAtWrite: Exception?=null
        try { json(path,scope,credentials!!.token,method,body+mapOf("operation_key" to record.key),
            beforeWrite={
                try { beforeDispatch();assertPushOwner(scope,record.account,record.device) }
                catch(problem: Exception) { deniedAtWrite=problem;throw problem }
            },onWriteAttempt={writeAttempted=true}) }
        catch(problem: kotlinx.coroutines.CancellationException) { throw problem }
        catch(problem: Exception) {
            // Only the exact final-guard denial proves this reservation never
            // entered write. Setup timeouts and other transport failures retain
            // their marker even if no local write callback was observed.
            if(!writeAttempted && problem===deniedAtWrite) { discardUndispatchedPush(record,scope);throw problem }
            if(!writeAttempted)throw problem
            // Even a rejected/lost response is reconciled only through the exact
            // authenticated receipt. Never resend this marker automatically.
            assertPushOwner(scope,record.account,record.device)
        }
        assertPushOwner(scope,record.account,record.device)
        val value=json("/me/push-operations",scope,credentials!!.token,"POST",mapOf("operation_key" to record.key))
        assertPushOwner(scope,record.account,record.device)
        val receipt=PushOperationProtocol.receipt(value,record) ?: throw LiveFailure("push_operation_requires_status",503,true)
        publishPushReceipt(record,receipt,scope)
        if((record.kind=="remove" && receipt.active) || (record.kind=="register" && !receipt.active))throw LiveFailure("push_registration_changed",409,true)
        return value
    }
    internal suspend fun registerPushToken(token: String,device: String,beforeDispatch: ()->Unit) = withContext(Dispatchers.IO) { mutex.withLock {
        val initialScope=currentScope();recoverPushOperationLocked(device) { fence.assert(initialScope) }
        registered();beforeDispatch()
        val account=credentials!!.account;val scope=currentScope();assertPushOwner(scope,account,device)
        val record=PushOperation.registration(baseUrl,account,device,token)
        savePushOperation(record,scope)
        dispatchPushOperation(record,scope,mapOf("platform" to "android","push_token" to token),"/me/push-devices","POST",beforeDispatch)
    } }
    internal suspend fun removePushRegistration(id: String,device: String,beforeDispatch: ()->Unit) = withContext(Dispatchers.IO) { mutex.withLock {
        val initialScope=currentScope();recoverPushOperationLocked(device) { fence.assert(initialScope) }
        registered();beforeDispatch()
        val account=credentials!!.account;val scope=currentScope();assertPushOwner(scope,account,device)
        val record=PushOperation.removal(baseUrl,account,device,id)
        savePushOperation(record,scope)
        dispatchPushOperation(record,scope,emptyMap(),"/me/push-devices/${record.registrationId}","DELETE",beforeDispatch)
    } }
    private fun isImportedPushJournal(raw: Any?): Boolean {
        val row=raw as? Map<*,*> ?: return false
        return row["protocol"]=="lovelies-android-push-operation-v1" ||
            (row["protocol"]=="lovelies-android-push-intent-v1" && row.containsKey("removal"))
    }
    private fun pushOperations():List<PushOperationJournal> {
        val values=NativeProtocol.rows(saved("push_operations") ?: emptyList<WireObject>(),64).map { PushOperationJournal.restore(it,baseUrl) }+
            listOfNotNull(saved("push_operation")?.takeIf { isImportedPushJournal(it) }?.let { PushOperationJournal.restore(it,baseUrl) })
        val uncertain=NativeProtocol.rows(saved("push_write_uncertainty") ?: emptyList<WireObject>(),64).map { PushOperationJournal.restore(it,baseUrl) }
        val combined=linkedMapOf<String,PushOperationJournal>()
        for(value in values+uncertain) {
            val previous=combined[value.key]
            if(previous!=null && (previous.account!=value.account || previous.device!=value.device || previous.digestInputHash!=value.digestInputHash || previous.legacyInputHash!=value.legacyInputHash))throw LiveFailure("push_operation_storage_changed",503,true)
            if(previous!=null && (previous.receipt!=null && value.retired || previous.retired && value.receipt!=null))throw LiveFailure("push_operation_storage_changed",503,true)
            combined[value.key]=if(previous?.retired==true || previous?.receipt!=null && value.receipt==null)previous else value
        }
        if(combined.size>64)throw LiveFailure("push_operation_storage_full",503,true)
        return combined.values.toList()
    }
    private fun savePushOperations(values:List<PushOperationJournal>,scope:SessionScope) = synchronized(storageLock) {
        fence.assert(scope)
        if(values.size>64)throw LiveFailure("push_operation_storage_full",503,true)
        val rows=values.map(PushOperationJournal::wire)
        val terminals=NativeProtocol.rows(saved("push_terminal_operations") ?: emptyList<WireObject>(),128).map { PushOperationJournal.restore(it,baseUrl) }.associateBy { it.key }.toMutableMap()
        for(terminal in (pushOperations()+values).filter { it.retired }) {
            val previous=terminals[terminal.key]
            if(previous!=null && (previous.account!=terminal.account || previous.device!=terminal.device || previous.digestInputHash!=terminal.digestInputHash || previous.legacyInputHash!=terminal.legacyInputHash))throw LiveFailure("push_operation_storage_changed",503,true)
            terminals[terminal.key]=if(previous?.sourceStatus!=null)previous else terminal
        }
        if(terminals.size>128)throw LiveFailure("push_operation_storage_full",503,true)
        val candidate=storage.toMap().filterKeys { it!="push_write_uncertainty" && !(it=="push_operation" && isImportedPushJournal(storage[it])) }+mapOf("push_operations" to rows,"push_terminal_operations" to terminals.values.map(PushOperationJournal::wire))
        try { saveCandidate(candidate) }
        catch(problem:Exception) {
            // Preserve possibly acknowledged writes across unrelated vault saves.
            // No request follows a failed persistence acknowledgement.
            storage["push_write_uncertainty"]=rows
            throw LiveFailure("push_operation_storage_changed",503,true).also { it.initCause(problem) }
        }
        storage.clear();storage.putAll(candidate)
    }
    private suspend fun recoverPushOperation(record:PushOperationJournal,first:Boolean,scope:SessionScope,actor:LiveCredentials,allowed:()->Boolean):PushOperationJournal {
        record.assertOwner(baseUrl,actor.account,identity?.device ?: throw LiveFailure("push_operation_scope_changed"))
        return PushOperationRecovery(
            persist={ next ->
                val values=pushOperations();if(values.none { it.key==next.key })throw LiveFailure("push_operation_storage_changed",503,true)
                savePushOperations(values.map { if(it.key==next.key)next else it },scope)
            },
            assertCurrent={ fence.assert(scope);if(credentials?.account!=actor.account || credentials?.method!="registered_face" || identity?.device!=record.device)throw LiveFailure("session_changed") },
            dispatch={ held ->
                if(held.kind=="register" && !allowed())throw LiveFailure("push_registration_pending_revocation",503,true)
                json(held.path,scope,actor.token,held.method,held.payload(),beforeWrite={
                    fence.assert(scope)
                    if(held.kind=="register" && !allowed())throw LiveFailure("push_registration_pending_revocation",503,true)
                })
            },
            lookup={ key -> json("/me/push-operations",scope,actor.token,"POST",mapOf("operation_key" to key)) }
        ).run(record,first,allowed)
    }
    suspend fun reconcilePushOperations(allowRegistration:()->Boolean):Unit=withContext(Dispatchers.IO) { mutex.withLock {
        registered();val actor=credentials ?: throw LiveFailure("authentication_required");val scope=currentScope()
        val device=identity?.device ?: throw LiveFailure("push_operation_scope_changed")
        if(saved("push_write_uncertainty")!=null || isImportedPushJournal(saved("push_operation")))savePushOperations(pushOperations(),scope)
        recoverPushOperationLocked(device) { fence.assert(scope) }
        val own=pushOperations().filter { it.account==actor.account && it.device==device && it.receipt==null && !it.retired }
        for(record in own) {
            try { recoverPushOperation(record,false,scope,actor,allowRegistration) }
            catch(problem:LiveFailure) {
                // The engine throws this only after the exact terminal marker
                // was durably saved. It cannot block unrelated recovery rows.
                if(problem.status!=409 || problem.code!="operation_recovered_without_result")throw problem
            }
        }
    } }
    private suspend fun pushOperation(token:String?,target:String?,allowed:()->Boolean,allowNewAfterTerminal:Boolean):WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        registered();val actor=credentials ?: throw LiveFailure("authentication_required");val scope=currentScope()
        val device=identity?.device ?: throw LiveFailure("push_operation_scope_changed")
        val hash=token?.let { NativeProtocol.sha256(it.toByteArray()) }
        val existing=pushOperations().lastOrNull { it.account==actor.account && it.device==device && it.receipt==null && it.tokenHash==hash && it.target==target }
        if(existing!=null) {
            if(!existing.retired)return@withLock recoverPushOperation(existing,false,scope,actor,allowed).receipt ?: throw LiveFailure("push_operation_requires_status",503,true)
            if(!allowNewAfterTerminal)throw LiveFailure("operation_recovered_without_result",409)
            savePushOperations(pushOperations().filterNot { it.key==existing.key },scope)
        }
        recoverPushOperationLocked(device) { fence.assert(scope) }
        val record=if(token!=null)PushOperation.registration(baseUrl,actor.account,device,token) else PushOperation.removal(baseUrl,actor.account,device,NativeProtocol.id(target))
        val guard={
            assertPushOwner(scope,actor.account,device)
            if(token!=null && !allowed())throw LiveFailure("push_permission_changed",409,true)
        }
        guard();savePushOperation(record,scope)
        if(token!=null)dispatchPushOperation(record,scope,mapOf("platform" to "android","push_token" to token),"/me/push-devices","POST",guard)
        else dispatchPushOperation(record,scope,emptyMap(),"/me/push-devices/${record.registrationId}","DELETE",guard)
    } }
    suspend fun registerPushToken(token:String,allowed:()->Boolean,allowNewAfterTerminal:Boolean=false):WireObject=pushOperation(token,null,allowed,allowNewAfterTerminal)
    suspend fun removePushDevice(id:String,allowNewAfterTerminal:Boolean=false):WireObject=pushOperation(null,NativeProtocol.id(id),{ false },allowNewAfterTerminal)

    private fun googleStoreJournal(): StorePurchaseJournal? {
        var current=StorePurchasePersistence.retained(
            saved("google_store_operation")?.let { StorePurchaseJournal.restore(it,baseUrl) },
            saved("google_store_write_uncertainty")?.let { StorePurchaseJournal.restore(it,baseUrl) }) ?: return null
        for(archived in googleStoreHistory().filter { it.key==current.key })current=StorePurchasePersistence.retained(current,archived)!!
        return current
    }
    private fun googleStoreHistory(): List<StorePurchaseJournal> =NativeProtocol.rows(saved("google_store_history") ?: emptyList<WireObject>(),64).map { StorePurchaseJournal.restore(it,baseUrl) }
    /** Retain foreign account work as exact historical intent before selecting
     * this account's slot. Archival neither dispatches nor resolves that work. */
    private fun activateGoogleStoreAccount(account:String,scope:SessionScope) = synchronized(storageLock) {
        fence.assert(scope)
        if(credentials?.account!=account || credentials?.method!="registered_face")throw LiveFailure("store_operation_account_changed",403,true)
        val current=googleStoreJournal()
        val legacy=StoreRecoveryRetention.heldPending(storage.toMap(),pending)?.takeIf { it.action=="store.google" && it.account!=account }
        var history=googleStoreHistory()
        if(history.map { it.key }.distinct().size!=history.size)throw LiveFailure("store_operation_scope_changed",409,true)
        if(current?.account==account && legacy==null)return@synchronized
        if(current==null && legacy==null && history.none { it.account==account })return@synchronized
        fun archive(record:StorePurchaseJournal) {
            val index=history.indexOfFirst { it.key==record.key }
            if(index>=0)history=history.toMutableList().also { it[index]=StorePurchasePersistence.retained(it[index],record)!! }
            else {
                if(history.size>=64)throw LiveFailure("store_operation_evidence_full",503,true)
                history=history+record
            }
        }
        if(current!=null && current.account!=account)archive(current)
        if(legacy!=null)archive(StorePurchaseJournal.legacy(legacy,baseUrl,legacy.account))
        val own=current?.takeIf { it.account==account }
            ?: history.lastOrNull { it.account==account && it.receipt==null && !it.retired }
            ?: history.lastOrNull { it.account==account }
        var candidate=storage.toMap()-setOf("google_store_operation","google_store_write_uncertainty")
        candidate=candidate+mapOf("google_store_history" to history.map(StorePurchaseJournal::wire))
        if(own!=null)candidate=candidate+mapOf("google_store_operation" to own.wire())
        if(legacy!=null)candidate=candidate-"pending"
        // Failed/ambiguous archival stops before any new current-account key.
        // The old in-memory roster still contains every original record.
        saveCandidate(candidate);storage.clear();storage.putAll(candidate)
        if(legacy!=null)pending=null
    }
    private fun saveGoogleStoreJournal(record: StorePurchaseJournal,scope: SessionScope,history: List<StorePurchaseJournal>?=null,receiptAdmitted: Boolean=false,terminalAdmitted:Boolean=false) = synchronized(storageLock) {
        fence.assert(scope)
        if(credentials?.account!=record.account || credentials?.method!="registered_face")throw LiveFailure("store_operation_account_changed",403,true)
        if(receiptAdmitted && record.receipt==null)throw LiveFailure("store_operation_receipt_invalid",503,true)
        if(terminalAdmitted && !record.retired)throw LiveFailure("store_operation_scope_changed",409,true)
        val retainedHistory=history ?: googleStoreHistory()
        var retained=record
        for(archived in retainedHistory.filter { it.key==record.key })retained=StorePurchasePersistence.retained(retained,archived)!!
        val synchronizedHistory=retainedHistory.map { if(it.key==retained.key)retained else it }
        val previous=storage.toMap().filterKeys { !(receiptAdmitted || terminalAdmitted) || it!="google_store_write_uncertainty" }
        // Account activation may select an archived operation into the current
        // slot. Its terminal credential erasure and proof must update both copies.
        val candidate=previous+mapOf("google_store_operation" to retained.wire(),"google_store_history" to synchronizedHistory.map(StorePurchaseJournal::wire))
        // Publish authority only after durable acceptance. On an ambiguous write keep a separate non-authoritative copy:
        // another account edit may save this same vault before a process restart reloads AtomicFile's actual state.
        try { saveCandidate(candidate) }
        catch(problem: Exception) {
            val existing=(storage["google_store_write_uncertainty"] ?: storage["google_store_operation"])?.let { StorePurchaseJournal.restore(it,baseUrl) }
            // Replacing a completed operation is a local portfolio edit, before dispatch. If its write acknowledgement
            // is lost, retain both the archived receipt and the new possibly-persisted marker in subsequent snapshots.
            // The new marker remains status-only: a failed write never admits its first dispatch.
            if(existing!=null && existing.key!=record.key && (existing.receipt!=null || existing.retired)
                && history!=null && StorePurchasePersistence.archived(history,existing)) {
                storage["google_store_operation"]=retained.wire()
                storage["google_store_history"]=synchronizedHistory.map(StorePurchaseJournal::wire)
            }
            storage["google_store_write_uncertainty"]=StorePurchasePersistence.uncertainCopy(existing,retained).wire()
            storage["google_store_history"]=synchronizedHistory.map(StorePurchaseJournal::wire)
            if(problem is kotlinx.coroutines.CancellationException)throw problem
            throw LiveFailure("store_operation_storage_requires_status",503,true)
        }
        storage.clear();storage.putAll(candidate)
    }
    private fun retireGoogleLegacy(legacy:PendingIntent?,scope:SessionScope) = synchronized(storageLock) {
        fence.assert(scope)
        if(legacy!=null) {
            if(StoreRecoveryRetention.heldPending(storage.toMap(),pending)?.wire()!=legacy.wire())throw LiveFailure("store_operation_scope_changed",409,true)
            val candidate=storage.toMap()-"pending";saveCandidate(candidate);storage.clear();storage.putAll(candidate);pending=null
        }
    }
    private fun acknowledgeGoogleTerminal(record:StorePurchaseJournal,scope:SessionScope,legacy:PendingIntent?) {
        if(!record.retired)throw LiveFailure("store_operation_scope_changed",409,true)
        if(legacy!=null) {
            val original=StorePurchaseJournal.legacy(legacy,baseUrl,record.account)
            if(original.key!=record.key || !original.sameSubject(record))throw LiveFailure("store_operation_scope_changed",409,true)
        }
        saveGoogleStoreJournal(record,scope,terminalAdmitted=true)
        retireGoogleLegacy(legacy,scope)
    }
    private suspend fun googleStorePurchaseLocked(product: String,token: String,requestedKey: String?=null,replacingTerminal:String?=null): WireObject {
        registered();val actor=credentials ?: throw LiveFailure("authentication_required")
        val scope=currentScope()
        // Account activation may archive foreign work, but it must never turn
        // that account's retained Play credential into a fresh purchase for the
        // current account. Check every durable slot before any portfolio write;
        // the credential digest binds ownership even if the product is changed.
        val credentialDigest=NativeProtocol.sha256(token.toByteArray(Charsets.UTF_8))
        val retainedOwners=googleStoreHistory()+listOfNotNull(googleStoreJournal(),
            StoreRecoveryRetention.heldPending(storage.toMap(),pending)?.takeIf { it.action=="store.google" }
                ?.let { StorePurchaseJournal.legacy(it,baseUrl,it.account) })
        if(retainedOwners.any { it.account!=actor.account && it.credentialSha256==credentialDigest })
            throw LiveFailure("store_operation_account_changed",403,true)
        activateGoogleStoreAccount(actor.account,scope)
        val heldPending=StoreRecoveryRetention.heldPending(storage.toMap(),pending)
        if(heldPending!=null && heldPending.action!="store.google")throw LiveFailure("store_operation_scope_changed",409,true)
        val legacy=heldPending?.takeIf { it.action=="store.google" }
        val adopted=legacy?.let { StorePurchaseJournal.legacy(it,baseUrl,actor.account) }
        var stored=googleStoreJournal()
        var history=googleStoreHistory()
        if(stored!=null && stored.account!=actor.account) {
            // Completed historical evidence belongs to its original account. It must survive logout without
            // preventing a different account from buying its own product. Unresolved evidence still fails closed.
            if(stored.receipt==null || saved("google_store_write_uncertainty")!=null || adopted!=null
                || stored.matches(product,token))stored.assertOwner(baseUrl,actor.account)
            history=StorePurchasePersistence.archive(history,stored)
            stored=null
        }
        stored?.assertOwner(baseUrl,actor.account)
        if(adopted!=null && stored!=null && (adopted.key!=stored.key || !adopted.sameSubject(stored)))throw LiveFailure("store_operation_scope_changed",409,true)
        var selected=stored ?: adopted
        var firstDispatch=false
        if(selected!=null && !selected.matches(product,token)) {
            if(selected.receipt==null && !selected.retired || adopted!=null)throw LiveFailure("store_operation_requires_status",503,true)
            if(history.none { it.key==selected!!.key }) {
                if(history.size>=64)throw LiveFailure("store_operation_evidence_full",503,true)
                history=history+selected
            }
            selected=null
        }
        if(selected==null)selected=history.lastOrNull { it.account==actor.account && it.matches(product,token) }
        if(replacingTerminal!=null) {
            if(requestedKey!=null || selected?.key!=replacingTerminal || selected?.retired!=true || adopted!=null)throw LiveFailure("store_operation_scope_changed",409,true)
            if(history.none { it.key==selected!!.key }) {
                if(history.size>=64)throw LiveFailure("store_operation_evidence_full",503,true)
                history=history+selected
            }
            selected=null
        }
        if(selected==null) {
            selected=if(requestedKey==null)StorePurchaseJournal.create(baseUrl,actor.account,product,token)
                else StorePurchaseJournal.create(baseUrl,actor.account,product,token,requestedKey)
            firstDispatch=true
        }
        val original=selected ?: throw LiveFailure("store_operation_requires_status",503,true)
        original.assertOwner(baseUrl,actor.account)
        if(!original.matches(product,token) || requestedKey!=null && original.key!=requestedKey)throw LiveFailure("store_operation_scope_changed",409,true)
        if(original.retired) {
            saveGoogleStoreJournal(original,scope,history,terminalAdmitted=true);retireGoogleLegacy(legacy,scope)
            throw LiveFailure("operation_recovered_without_result",409)
        }
        // A legacy intent or any saved marker is potentially dispatched, even when no server receipt is found.
        saveGoogleStoreJournal(original,scope,history)
        val result=try { StorePurchaseRecovery(
            persist={ next -> saveGoogleStoreJournal(next,scope) },
            assertCurrent={ fence.assert(scope);if(credentials?.account!=actor.account || credentials?.method!="registered_face")throw LiveFailure("store_operation_account_changed",403,true) },
            dispatch={ payload -> json("/subscriptions/google/transactions",scope,actor.token,"POST",payload) },
            lookup={ payload -> json("/me/store-operations",scope,actor.token,"POST",payload) }
        ).run(original,firstDispatch) }
        catch(problem:LiveFailure) {
            if(problem.status==409 && problem.code=="operation_recovered_without_result") {
                val terminal=googleStoreJournal() ?: throw LiveFailure("store_operation_storage_requires_status",503,true)
                if(terminal.key!=original.key || !terminal.sameSubject(original))throw LiveFailure("store_operation_scope_changed",409,true)
                acknowledgeGoogleTerminal(terminal,scope,legacy)
            }
            throw problem
        }
        // Only this successful typed readback can retire a write-uncertainty marker. A historical receipt remains evidence.
        saveGoogleStoreJournal(googleStoreJournal() ?: throw LiveFailure("store_operation_requires_status",503,true),scope,receiptAdmitted=true)
        retireGoogleLegacy(legacy,scope)
        return result
    }
    suspend fun verifyGooglePurchase(product: String,purchaseToken: String,allowTerminalReplacement:Boolean=false,expectedScope:SessionScope=currentScope()): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        fence.assert(expectedScope)
        try { googleStorePurchaseLocked(product,purchaseToken) }
        catch(problem:LiveFailure) {
            if(!allowTerminalReplacement || problem.status!=409 || problem.code!="operation_recovered_without_result")throw problem
            fence.assert(expectedScope)
            registered();val account=credentials!!.account
            val ended=googleStoreJournal() ?: throw LiveFailure("store_operation_requires_status",503,true)
            ended.assertOwner(baseUrl,account)
            if(!ended.retired || !ended.matches(product,purchaseToken))throw LiveFailure("store_operation_scope_changed",409,true)
            // Only the explicit Restore purchases caller supplies this permission,
            // after Play independently returned the same purchased token/account.
            googleStorePurchaseLocked(product,purchaseToken,replacingTerminal=ended.key)
        }
    } }
    suspend fun recoverGooglePurchase(expectedScope:SessionScope=currentScope()): WireObject?=withContext(Dispatchers.IO) { mutex.withLock {
        fence.assert(expectedScope)
        credentials?.takeIf { it.method=="registered_face" }?.let { activateGoogleStoreAccount(it.account,currentScope()) }
        val heldPending=StoreRecoveryRetention.heldPending(storage.toMap(),pending)
        if(heldPending!=null && heldPending.action!="store.google")throw LiveFailure("store_operation_scope_changed",409,true)
        val legacy=heldPending?.takeIf { it.action=="store.google" }
        val held=googleStoreJournal()
        if(legacy==null && (held==null || held.receipt!=null && saved("google_store_write_uncertainty")==null))return@withLock null
        registered();val account=credentials!!.account
        val original=legacy?.let { StorePurchaseJournal.legacy(it,baseUrl,account) } ?: held!!
        original.assertOwner(baseUrl,account)
        if(original.retired) { acknowledgeGoogleTerminal(original,currentScope(),legacy);throw LiveFailure("operation_recovered_without_result",409) }
        googleStorePurchaseLocked(original.product,original.token ?: throw LiveFailure("store_operation_scope_changed",409,true),original.key)
    } }
    suspend fun mutate(action: String,payload: WireObject,source: String="personal",path: String?=null,method: String="POST",validate: ((WireObject,String)->Unit)?=null,operationKey: String?=null): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        adoptLegacyDownload()
        if(action.startsWith("download.") || path?.startsWith("/downloads/")==true)throw LiveFailure("download_operation_requires_status",503,true)
        if(action in setOf("notification.push.register","notification.push.remove"))throw LiveFailure("push_operation_requires_status",503,true)
        val storePending=StoreRecoveryRetention.heldPending(storage.toMap(),pending)
        if(storePending!=null && (storePending.action!="store.google" || action!="store.google"))throw LiveFailure("store_operation_scope_changed",409,true)
        NativeProtocol.operationSource(action,source);NativeProtocol.validateActionPayload(action,payload)
        if(action=="store.google") {
            if(source!="store" || path!="/subscriptions/google/transactions" || method!="POST" || payload.keys!=setOf("product_id","purchase_token"))throw LiveFailure("store_operation_scope_changed",409,true)
            val result=googleStorePurchaseLocked(NativeProtocol.text(payload["product_id"],160),NativeProtocol.text(payload["purchase_token"],4096),operationKey)
            validate?.invoke(result,googleStoreJournal()!!.key);return@withLock result
        }
        registered();val actor=credentials!!.account;val scope=currentScope()
        val existing=pending
        if(existing!=null && (operationKey!=null && existing.key!=operationKey || existing.account!=actor || existing.source!=source || existing.action!=action || existing.path!=path || existing.method!=method || NativeProtocol.canonical(existing.payload.filterKeys { it!="operation_key" })!=NativeProtocol.canonical(payload)))throw LiveFailure("pending_operation_requires_reconciliation")
        val intent=existing ?: (operationKey ?: "android-${UUID.randomUUID()}").let { key -> PendingIntent(actor,source,action,key,payload+mapOf("operation_key" to key),path,method) }
        synchronized(storageLock) { fence.assert(scope);pending=intent;storage["pending"]=intent.wire();save() }
        try {
            val looked=if(existing!=null)performAction("operation",mapOf("operation_key" to intent.key)) else null
            val result=if(looked!=null && looked["status"]!="unknown")looked else if(path!=null)json(path,scope,method=method,body=intent.payload) else performAction(action,intent.payload)
            synchronized(storageLock) {
                fence.assert(scope)
                if(intent.action in listOf("sharing.snapshot","sharing.preview","sharing.commit"))NativeProtocol.bindSharingSource(result,intent.action,intent.source)
                if(intent.action=="request.decide")NativeProtocol.mediaSource(result["source"],intent.source)
                validate?.invoke(result,intent.key)
                val candidate=storage.toMap()-"pending";saveCandidate(candidate);storage.clear();storage.putAll(candidate);pending=null
            };result
        } catch(error: LiveFailure) {
            if(OperationRetirement.isTerminal(error)) {
                retirePendingWithoutResult(intent,scope,error)
                throw LiveFailure("operation_recovered_without_result",409)
            }
            if(!error.ambiguous && error.status in 400..499 && error.code!="operation_key_conflict")synchronized(storageLock) {
                fence.assert(scope);if(pending?.key==intent.key) { val candidate=storage.toMap()-"pending";saveCandidate(candidate);storage.clear();storage.putAll(candidate);pending=null }
            }
            throw error
        }
    } }
    suspend fun reconcile(validate: ((WireObject,String)->Unit)?=null): WireObject=withContext(Dispatchers.IO) { mutex.withLock {
        val intent=pending ?: StoreRecoveryRetention.heldPending(storage.toMap(),null) ?: throw LiveFailure("no_pending_operation")
        if(DownloadRecoveryRetention.isLegacy(intent.wire()))throw LiveFailure("download_operation_requires_status",503,true)
        if(PushOperationRetention.isLegacy(intent.wire()))throw LiveFailure("push_operation_requires_status",503,true)
        if(StoreRecoveryRetention.isStore(intent.wire()) && intent.action!="store.google")throw LiveFailure("store_operation_scope_changed",409,true)
        NativeProtocol.operationSource(intent.action,intent.source);NativeProtocol.validateActionPayload(intent.action,intent.payload)
        if(intent.action=="store.google") {
            val original=StorePurchaseJournal.legacy(intent,baseUrl,intent.account)
            val result=googleStorePurchaseLocked(original.product,original.token ?: throw LiveFailure("store_operation_scope_changed",409,true),original.key)
            validate?.invoke(result,original.key);return@withLock result
        }
        registered()
        if(intent.account!=credentials!!.account)throw LiveFailure("operation_account_changed")
        val scope=currentScope()
        val result=try { performAction("operation",mapOf("operation_key" to intent.key)) }
        catch(problem:LiveFailure) {
            if(OperationRetirement.isTerminal(problem)) {
                retirePendingWithoutResult(intent,scope,problem)
                throw LiveFailure("operation_recovered_without_result",409)
            }
            throw problem
        }
        if(result["status"]!="unknown") {
            if(intent.action in listOf("sharing.snapshot","sharing.preview","sharing.commit"))NativeProtocol.bindSharingSource(result,intent.action,intent.source)
            if(intent.action=="request.decide")NativeProtocol.mediaSource(result["source"],intent.source)
            validate?.invoke(result,intent.key)
            synchronized(storageLock) { fence.assert(scope);val candidate=storage.toMap()-"pending";saveCandidate(candidate);storage.clear();storage.putAll(candidate);pending=null }
        };result
    } }
    suspend fun resumePending(): WireObject {
        val intent=pending ?: StoreRecoveryRetention.heldPending(storage.toMap(),null) ?: throw LiveFailure("no_pending_operation")
        if(intent.action=="sharing.commit")throw LiveFailure("review_recovery_required")
        return mutate(intent.action,intent.payload.filterKeys { it!="operation_key" },intent.source,intent.path,intent.method)
    }
    suspend fun photoPage(source: String="all",query: String?=null,cursor: LibraryCursor?=null): LibraryPage {
        val payload=mapOf("source" to source,"limit" to 100)+(query?.takeIf { it.isNotBlank() }?.let { mapOf("query" to it.take(500)) } ?: emptyMap())+(cursor?.wire() ?: emptyMap())
        return LibraryPage.parse(communityRead("photos",payload),cursor)
    }
    suspend fun photos(source: String="all",query: String?=null): List<LivePhoto> = photoPage(source,query).items
    suspend fun preview(photo: LivePhoto): ByteArray=withContext(Dispatchers.IO) {
        NativeProtocol.mediaSource(photo.mediaSource)
        val (scope,actor)=ready()
        val allowed=performAction("photos.validate",mapOf("asset_ids" to listOf(photo.id)),scope,actor.token)
        if(NativeProtocol.idList(allowed["authorized_ids"])!=listOf(photo.id))throw LiveFailure("photo_forbidden",403)
        fence.assert(scope);transport.request("/community/media/${photo.id}/preview",scope,actor.token,binary=true)
    }
    private fun downloadSession(actor: LiveCredentials): String {
        boundary?.decodedClaims?.let { return NativeProtocol.downloadSession(it(actor.token),actor.account) }
        val parts=actor.token.split('.')
        val claims=try { if(parts.size!=3)throw LiveFailure("download_authority_changed");jsonMap(JSONObject(Base64.getUrlDecoder().decode(parts[1]).toString(Charsets.UTF_8))) }
            catch(_: Exception) { throw LiveFailure("download_authority_changed",409,true) }
        return NativeProtocol.downloadSession(claims,actor.account)
    }
    private fun downloadOperation(): DownloadOperation?=synchronized(storageLock) {
        val current=storage["download_operation"]?.let { DownloadOperation.restore(it,baseUrl) }
        val uncertain=storage["download_uncertainty"]?.let { DownloadOperation.restore(it,baseUrl) }
        if(current!=null && uncertain!=null && (!current.sameIntent(uncertain) || current.createdAt!=null && uncertain.createdAt!=null &&
            (current.createdAt!=uncertain.createdAt || current.expiresAt!=uncertain.expiresAt)))DownloadProtocol.invalid()
        uncertain ?: current
    }
    private fun saveDownload(record: DownloadOperation,scope: SessionScope)=synchronized(storageLock) {
        fence.assert(scope)
        val candidate=(storage.toMap()-"download_uncertainty")+mapOf("download_operation" to record.wire())
        try { saveCandidate(candidate);fence.assert(scope);storage.clear();storage.putAll(candidate) }
        catch(_: Exception) {
            // A lost local acknowledgement cannot authorize dispatch or repeat
            // an external effect. Subsequent cleanup preserves this hold too.
            storage["download_uncertainty"]=(if(record.phase=="effect_completed")record.copy(phase="effect_started") else record).wire()
            throw LiveFailure("download_storage_unavailable",503,true)
        }
    }
    private fun adoptLegacyDownload()=synchronized(storageLock) {
        val legacy=storage["pending"]?.takeIf(DownloadRecoveryRetention::isLegacy) ?: pending?.wire()?.takeIf(DownloadRecoveryRetention::isLegacy) ?: return@synchronized
        val previous=storage["download_legacy"]
        if(previous!=null && previous!=legacy)DownloadProtocol.invalid()
        // Commit the independent hold first. A failed/uncertain write never
        // releases the original generic slot.
        val held=storage.toMap()+mapOf("download_legacy" to legacy)
        try { saveCandidate(held) } catch(_: Exception) { storage["download_legacy"]=legacy;throw LiveFailure("download_storage_unavailable",503,true) }
        storage.clear();storage.putAll(held)
        val released=held-"pending"
        try { saveCandidate(released) } catch(_: Exception) { throw LiveFailure("download_storage_unavailable",503,true) }
        storage.clear();storage.putAll(released);if(DownloadRecoveryRetention.isLegacy(pending?.wire()))pending=null
    }
    private fun assertDownloadCurrent(record: DownloadOperation,scope: SessionScope) {
        fence.assert(scope)
        val actor=credentials ?: throw LiveFailure("download_authority_changed",409,true)
        if(accountDeletion!=null || guestDeletion!=null || faceLifecycle?.blocksPrivate==true || accountRecovery!=null || enrollment!=null || cameraLoginHeld ||
            ownGuardianWithdrawalPending || identity?.account!=record.account)throw LiveFailure("download_authority_changed",409,true)
        record.assertCurrent(baseUrl,scope,actor,downloadSession(actor),identity?.device,System.currentTimeMillis())
    }
    private fun downloadStatus(record: DownloadOperation,scope: SessionScope): DownloadOperation {
        // Privacy identity permits historical inspection by a renewed session;
        // this function grants no content/effect authority to that session.
        fence.assert(scope)
        val actor=credentials ?: throw LiveFailure("authentication_required")
        if(actor.account!=record.account || actor.method!="registered_face")throw LiveFailure("download_authority_changed",409,true)
        val result=json("/downloads/v2/status",scope,actor.token,"POST",record.input(),200,headers=record.headers())
        return record.receipt(result).also { saveDownload(it,scope) }
    }
    private fun downloadContent(record: DownloadOperation,scope: SessionScope,current: ()->Unit): DownloadContent {
        val guard={assertDownloadCurrent(record,scope);current()}
        guard()
        boundary?.takeUnless { it.useNetwork }?.let { injected ->
            injected.beforeJsonWrite?.invoke();guard()
            val result=(injected.downloadContent ?: throw LiveFailure("download_content_boundary_unavailable"))("/downloads/v2/content",scope,credentials!!.token,record.input(),record.headers())
            try { guard();return result } catch(problem: Exception) { result.bytes.fill(0);throw problem }
        }
        val body=NativeProtocol.canonical(record.input()).toByteArray(Charsets.UTF_8)
        var headers=emptyMap<String,String>()
        val bytes=try { transport.request("/downloads/v2/content",scope,credentials!!.token,"POST",body,headers=record.headers(),binary=true,
            binaryLimit=DownloadProtocol.MAX_BYTES,expectedStatus=200,beforeWrite=guard,responseHeaders={headers=it}) } finally { body.fill(0) }
        try { guard();return DownloadContent(bytes,headers) } catch(problem: Exception) { bytes.fill(0);throw problem }
    }
    private fun retireDownloadForNewAction(record: DownloadOperation,scope: SessionScope,independent: Boolean=false)=synchronized(storageLock) {
        fence.assert(scope)
        if(record.phase=="effect_started" && !independent)throw LiveFailure("download_external_outcome_unresolved",503,true)
        val history=NativeProtocol.rows(storage["download_history"] ?: emptyList<WireObject>(),64)
        val retained=if(record.phase in setOf("effect_completed","not_issued"))history else {
            if(history.size>=64)throw LiveFailure("secure_storage_full")
            history+record.wire()
        }
        val candidate=(storage.toMap()-setOf("download_operation","download_uncertainty"))+mapOf("download_history" to retained)
        saveCandidate(candidate);storage.clear();storage.putAll(candidate);vault.removeStagedOriginal(record.stage)
    }
    /** Called only by an explicit Save/Share action. A retry first settles the
     * exact issuance; it never creates a new ticket on a lost sign/content reply. */
    internal suspend fun original(photo: LivePhoto,share: Boolean=false,current: ()->Unit={},resumeOnly: Boolean=false): DownloadOperation=withContext(Dispatchers.IO) { downloadMutex.withLock {
        NativeProtocol.mediaSource(photo.mediaSource);current();adoptLegacyDownload()
        val (scope,actor)=ready();current()
        val session=downloadSession(actor);val device=identity?.takeIf { it.account==actor.account }?.device ?: throw LiveFailure("device_key_unavailable")
        val legacy=storage["download_legacy"] as? Map<*,*>
        if(legacy?.get("account")==actor.account && (legacy["payload"] as? Map<*,*>)?.get("asset_id")==photo.id)throw LiveFailure("download_legacy_outcome_unresolved",503,true)
        var record=downloadOperation()
        val history=NativeProtocol.rows(storage["download_history"] ?: emptyList<WireObject>(),64).map { DownloadOperation.restore(it,baseUrl) }
        if(history.any { it.account==actor.account && it.asset==photo.id && it.phase=="effect_started" })throw LiveFailure("download_external_outcome_unresolved",503,true)
        // Returning to an archived, unresolved issuance recovers its original
        // capability. Switching accounts/assets never launders it into a new key.
        val prior=history.lastOrNull { it.account==actor.account && it.asset==photo.id && it.phase in setOf("intent","signing") }
        if(prior!=null) {
            record?.let { retireDownloadForNewAction(it,scope,independent=it.account!=actor.account || it.asset!=photo.id) }
            synchronized(storageLock) {
                fence.assert(scope)
                val retained=NativeProtocol.rows(storage["download_history"] ?: emptyList<WireObject>(),64).filter { it["key"]!=prior.key }
                val candidate=(storage.toMap()-"download_uncertainty")+mapOf("download_operation" to prior.wire(),"download_history" to retained)
                saveCandidate(candidate);storage.clear();storage.putAll(candidate)
            }
            record=prior
        }
        if(resumeOnly && (record==null || record.phase in setOf("effect_completed","not_issued") || record.account!=actor.account || record.session!=session ||
            record.asset!=photo.id || record.version!=photo.version || record.effect!=if(share)"share" else "save"))throw LiveFailure("download_requires_explicit_action",409)
        if(record!=null && record.account==actor.account && record.phase in setOf("intent","signing") &&
            (record.asset!=photo.id || record.version!=photo.version || record.effect!=(if(share)"share" else "save")))record=downloadStatus(record,scope)
        // The same explicit action may inspect historical issuance under a
        // renewed session, but it cannot redeem or silently re-sign it.
        if(record!=null && record.account==actor.account && record.session!=session && record.phase !in setOf("effect_completed","not_issued")) {
            val historical=downloadStatus(record,scope)
            if(historical.phase!="effect_started")retireDownloadForNewAction(historical,scope)
            throw LiveFailure("download_authority_changed",409,true)
        }
        if(record!=null && (record.phase in setOf("effect_completed","not_issued") || record.account!=actor.account || record.session!=session || record.asset!=photo.id || record.version!=photo.version || record.effect!=if(share)"share" else "save")) {
            retireDownloadForNewAction(record,scope,independent=record.account!=actor.account || record.asset!=photo.id);record=null
        }
        if(record?.phase=="effect_started")throw LiveFailure("download_external_outcome_unresolved",503,true)
        var held=record ?: DownloadOperation.create(baseUrl,actor.account,session,device,photo,share,actor.expires).also { saveDownload(it,scope) }
        // A protected intent is durably advanced before any HTTP dispatch. A
        // crash before that transition may safely send this exact intent once;
        // signing and every later phase must recover status instead.
        if(held.phase=="intent") {
            assertDownloadCurrent(held,scope);current();held=held.copy(phase="signing");saveDownload(held,scope)
            held=try {
                val signing=held
                signing.receipt(json("/downloads/v2/sign",scope,actor.token,"POST",signing.input(),200,beforeWrite={assertDownloadCurrent(signing,scope);current()},headers=signing.headers())).also { saveDownload(it,scope) }
            } catch(problem: LiveFailure) {
                fence.assert(scope)
                val settled=downloadStatus(held,scope)
                if(settled.phase=="not_issued" && problem.status in 400..499)throw problem
                settled
            }
        } else held=downloadStatus(held,scope)
        if(held.phase=="not_issued")throw LiveFailure("download_not_issued",409)
        try { assertDownloadCurrent(held,scope);current() }
        catch(problem: LiveFailure) {
            if(problem.code=="download_expired")retireDownloadForNewAction(held,scope)
            throw problem
        }
        held=held.copy(phase="content_started");saveDownload(held,scope)
        val content=downloadContent(held,scope,current)
        try {
            held=held.verified(content);assertDownloadCurrent(held,scope);current();saveDownload(held,scope)
            synchronized(storageLock) { assertDownloadCurrent(held,scope);current();vault.stageOriginal(held.account,held.session,held.stage,content.bytes) }
            held=held.copy(phase="staged");saveDownload(held,scope);held
        } finally { content.bytes.fill(0) }
    } }
    internal fun canResumeOriginal(photo: LivePhoto,share: Boolean): Boolean=runCatching {
        val record=downloadOperation() ?: return@runCatching false
        val actor=credentials ?: return@runCatching false
        record.phase !in setOf("effect_started","effect_completed","not_issued") && record.account==actor.account && record.session==downloadSession(actor) &&
            record.asset==photo.id && record.version==photo.version && record.effect==(if(share)"share" else "save")
    }.getOrDefault(false)
    internal suspend fun recoverOriginalIssuance(): DownloadOperation?=withContext(Dispatchers.IO) { downloadMutex.withLock {
        adoptLegacyDownload()
        val held=downloadOperation() ?: return@withLock null
        val (scope,actor)=readyOwnControls()
        if(actor.account!=held.account)throw LiveFailure("download_authority_changed",409,true)
        downloadStatus(held,scope)
    } }
    /** A chooser/API acknowledgement is the only completed local effect here.
     * It does not assert recipient receipt or a remote/device store outcome. */
    internal suspend fun performOriginalEffect(key: String,current: ()->Unit={},onEffectStarted: (DownloadOperation)->Unit={},effect: suspend (ByteArray)->Unit)=withContext(Dispatchers.IO) { downloadMutex.withLock {
        val scope=currentScope();var held=downloadOperation()?.takeIf { it.key==key } ?: throw LiveFailure("download_operation_outcome_unresolved",503,true)
        if(held.phase=="effect_started")throw LiveFailure("download_external_outcome_unresolved",503,true)
        if(held.phase!="staged")throw LiveFailure("download_staging_unavailable",503,true)
        assertDownloadCurrent(held,scope);current();held=downloadStatus(held,scope)
        assertDownloadCurrent(held,scope);current()
        val bytes=vault.stagedOriginal(held.account,held.session,held.stage)
        try {
            held.verifyStaged(bytes)
            val fresh=downloadContent(held,scope,current)
            try { held.verified(fresh) } finally { fresh.bytes.fill(0) }
            assertDownloadCurrent(held,scope);current();held=held.copy(phase="effect_started");saveDownload(held,scope)
            onEffectStarted(held)
            assertDownloadCurrent(held,scope);current();effect(bytes)
            assertDownloadCurrent(held,scope);current();saveDownload(held.copy(phase="effect_completed"),scope)
            vault.removeStagedOriginal(held.stage)
        } finally { bytes.fill(0) }
    } }
    internal fun assertOriginalEffect(key: String,scope: SessionScope)=synchronized(storageLock) {
        val held=downloadOperation()?.takeIf { it.key==key && it.phase=="effect_started" } ?: throw LiveFailure("download_external_outcome_unresolved",503,true)
        assertDownloadCurrent(held,scope)
    }
    /** Exact known staging only: no directory sweep or deletion of unknown data. */
    private fun originalStagingRows(): List<Any?> =
        listOfNotNull(storage["download_operation"],storage["download_uncertainty"])+((storage["download_history"] as? List<*>) ?: emptyList<Any?>())
    internal fun retireOriginalStaging(now: Long=System.currentTimeMillis(),all: Boolean=false): Long?=synchronized(storageLock) {
        retireStagingRows(originalStagingRows(),now,all)
    }
    private fun retireStagingRows(rows: List<Any?>,now: Long,all: Boolean): Long? {
        var next: Long?=null
        rows.forEach { raw ->
            val held=runCatching { DownloadOperation.restore(raw,baseUrl) }.getOrNull() ?: return@forEach
            val expiry=minOf(held.sessionExpires,held.expiresAt ?: held.sessionExpires)
            if(all || expiry<=now || held.phase in setOf("effect_completed","not_issued"))vault.removeStagedOriginal(held.stage)
            else next=minOf(next ?: (expiry-now),expiry-now)
        }
        return next
    }
    fun photoUploads(): PhotoUploadBatch?=saved("photo_uploads")?.let { PhotoUploadBatch.restore(it,baseUrl) }
    fun clearFinishedPhotoUploads() {
        val record=photoUploads() ?: return
        record.assertOwner(baseUrl,credentials?.account,identity?.device)
        if(!record.finished && !record.cancelled)throw LiveFailure("upload_recovery_required")
        synchronized(storageLock) { record.files.forEach { vault.removeStagedPhoto(it.localId) };remember("photo_uploads",null) }
    }
    fun photoUploadDraft(): WireObject?=(saved("upload_draft") as? Map<*,*>)?.let(NativeProtocol::obj)?.also {
        if(it["account"]!=credentials?.account || it["device"]!=identity?.device)throw LiveFailure("upload_account_changed")
    }
    fun savePhotoUploadDraft(picked: List<Uri>,selected: List<Uri>,caption: String) {
        val scope=currentScope();val account=credentials?.account ?: throw LiveFailure("authentication_required")
        if(credentials?.method!="registered_face" || identity?.account!=account)throw LiveFailure("registered_face_required")
        synchronized(storageLock) { fence.assert(scope);remember("upload_draft",mapOf("account" to account,"device" to identity!!.device,
            "picked" to picked.map(Uri::toString),"selected" to selected.map(Uri::toString),"caption" to caption.take(200))) }
    }
    private fun changePhotoUploads(scope: SessionScope,change: (PhotoUploadBatch)->PhotoUploadBatch): PhotoUploadBatch=synchronized(storageLock) {
        fence.assert(scope);val record=photoUploads() ?: throw LiveFailure("upload_recovery_required")
        record.assertOwner(baseUrl,credentials?.account,identity?.device)
        val next=change(record);next.assertOwner(baseUrl,record.account,record.device)
        remember("photo_uploads",next.wire());next
    }
    fun pausePhotoUploads(): PhotoUploadBatch? {
        val record=photoUploads() ?: return null
        if(record.finished || record.cancelled)return record
        val next=changePhotoUploads(currentScope()) { it.copy(paused=true) };transport.cancel();return next
    }
    fun requestPhotoUploadCancellation(): PhotoUploadBatch {
        val next=changePhotoUploads(currentScope()) { it.copy(paused=true,cancelling=true,error=null) };transport.cancel();return next
    }
    private fun assertPhotoUpload(scope: SessionScope,allowPaused: Boolean=false): PhotoUploadBatch {
        fence.assert(scope);val current=photoUploads() ?: throw LiveFailure("upload_recovery_required")
        current.assertOwner(baseUrl,credentials?.account,identity?.device)
        if(!allowPaused && (current.paused || current.cancelling))throw LiveFailure("upload_paused")
        return current
    }
    /** Resume always retains the original record, even if cancellation needs no remote asset. Only an explicit new selection may replace a terminal batch. */
    suspend fun openPhotoUploadBatch(startNew: Boolean,picked: List<Uri>,selected: List<Uri>,caption: String): PhotoUploadBatch {
        val (_,actor)=ready();val current=photoUploads()
        current?.assertOwner(baseUrl,actor.account,identity?.device)
        if(current!=null && (!startNew || !current.finished && !current.cancelled))return current
        if(!startNew)throw LiveFailure("upload_recovery_required")
        return preparePhotoUploads(picked,selected,caption)
    }
    suspend fun preparePhotoUploads(picked: List<Uri>,selected: List<Uri>,caption: String,batch: String=UUID.randomUUID().toString()): PhotoUploadBatch=withContext(Dispatchers.IO) {
        val (scope,actor)=ready();val device=identity ?: throw LiveFailure("device_key_unavailable")
        photoUploads()?.let { old ->
            old.assertOwner(baseUrl,actor.account,device.device)
            if(!old.finished && !old.cancelled)throw LiveFailure("upload_recovery_required")
            old.files.forEach { vault.removeStagedPhoto(it.localId) }
        }
        val next=PhotoUploadBatch.create(baseUrl,actor.account,device.device,batch,picked.map(Uri::toString),selected.map(Uri::toString),caption)
        synchronized(storageLock) { fence.assert(scope);remember("photo_uploads",next.wire()) };next
    }
    private fun stagedUploadBytes(record: PhotoUploadBatch,file: PhotoUploadFile): ByteArray {
        val bytes=vault.stagedPhoto(record.account,record.batch,file.localId)
        if(file.sha256!=null && (bytes.size.toLong()!=file.byteSize || NativeProtocol.sha256(bytes)!=file.sha256)) { bytes.fill(0);throw LiveFailure("upload_source_changed") }
        return bytes
    }
    private suspend fun stageUploadFile(scope: SessionScope,file: PhotoUploadFile): PhotoUploadFile {
        val record=assertPhotoUpload(scope)
        if(file.sha256!=null)return file
        val collection=localCollectionAuthority(scope)
        assertLocalCollection(collection)
        val type=file.contentType ?: context.contentResolver.getType(Uri.parse(file.uri)) ?: throw LiveFailure("image_required")
        if(type !in PhotoUploadFile.TYPES)throw LiveFailure("image_required")
        // MIME is durable before importing. A completed encrypted import is reused if its journal acknowledgement was interrupted.
        val typed=file.copy(contentType=type);changePhotoUploads(scope) { it.replace(typed) }
        assertLocalCollection(collection)
        val bytes=if(vault.hasStagedPhoto(file.localId))stagedUploadBytes(record,typed) else {
            val imported=try { context.contentResolver.openInputStream(Uri.parse(file.uri))?.use { stream ->
                val out=java.io.ByteArrayOutputStream();val buffer=ByteArray(8192)
                try { while(true) { assertPhotoUpload(scope);assertLocalCollection(collection);val n=stream.read(buffer);if(n<0)break
                    if(out.size().toLong()+n>PhotoUploadFile.MAX_BYTES)throw LiveFailure("image_too_large");out.write(buffer,0,n) };out.toByteArray() }
                finally { buffer.fill(0);out.reset() }
            } ?: throw LiveFailure("upload_source_unavailable") }
            catch(problem: LiveFailure) { throw problem }
            catch(problem: Exception) { throw LiveFailure("upload_source_unavailable") }
            try { synchronized(storageLock) { assertPhotoUpload(scope);assertLocalCollection(collection);vault.stagePhoto(record.account,record.batch,file.localId,imported) };imported }
            catch(problem: Exception) { imported.fill(0);throw problem }
        }
        try {
            if(bytes.isEmpty())throw LiveFailure("image_required")
            val staged=typed.copy(byteSize=bytes.size.toLong(),sha256=NativeProtocol.sha256(bytes),status="staged")
            changePhotoUploads(scope) { it.replace(staged) };return staged
        } finally { bytes.fill(0) }
    }
    private suspend fun reserveUpload(scope: SessionScope,file: PhotoUploadFile): PhotoUploadFile {
        val record=assertPhotoUpload(scope,allowPaused=true)
        // The file-level dispatch intention outlives the shared pending slot, including expiry/re-authentication.
        // Cancellation must recover its original reservation before it can discard a locally nil asset ID.
        changePhotoUploads(scope) { it.replace(file.copy(status="reserving")) }
        val payload=mapOf("content_type" to file.contentType,"byte_size" to file.byteSize,"upload_batch_id" to record.batch,"source" to "personal",
            "title" to file.title,"resumable" to true,"checksum_sha256" to file.sha256)
        var accepted: PhotoUploadFile?=null
        mutate("photo.upload.reserve",payload,path="/uploads/session",operationKey=file.reserveKey,validate={ value,key ->
            if(key!=file.reserveKey || value["source"]!="personal" || value["upload_batch_id"]!=record.batch || value["resumable"]!=true
                || value["byte_size"]!=file.byteSize && (value["byte_size"] as? Number)?.toLong()!=file.byteSize
                || value["content_type"]!=file.contentType || value["checksum_sha256"]!=file.sha256
                || NativeProtocol.integer(value["maximum_chunk_bytes"],262144,262144)!=262144L)throw LiveFailure("upload_scope_changed")
            val next=file.copy(assetId=NativeProtocol.id(value["asset_id"]),version=NativeProtocol.id(value["version"]),status="uploading")
            if(value["chunk_url"]!="/uploads/${next.assetId}/chunks")throw LiveFailure("upload_scope_changed")
            changePhotoUploads(scope) { it.replace(next) };accepted=next
        });return accepted ?: throw LiveFailure("upload_recovery_required")
    }
    private suspend fun currentUploadStatus(scope: SessionScope,file: PhotoUploadFile): PhotoUploadFile {
        val record=assertPhotoUpload(scope,allowPaused=true)
        val next=file.bindStatus(get("/uploads/${file.assetId}/status"),record.batch)
        changePhotoUploads(scope) { it.replace(next) }
        if(next.status in setOf("ready","cancelled"))vault.removeStagedPhoto(next.localId)
        return next
    }
    private suspend fun completePhotoUpload(scope: SessionScope,file: PhotoUploadFile) {
        assertPhotoUpload(scope,allowPaused=true)
        mutate("photo.upload.complete",emptyMap(),path="/uploads/${file.assetId}/complete",operationKey=file.completeKey,validate={ value,key ->
            if(key!=file.completeKey || NativeProtocol.id(value["asset_id"])!=file.assetId || NativeProtocol.id(value["version"])!=file.version
                || value["status"] !in setOf("processing","ready"))throw LiveFailure("upload_scope_changed")
            if(value["status"]=="processing")NativeProtocol.id(value["attempt_id"])
        })
    }
    /** Only current authoritative accepted bytes advance this journal. Sending a chunk never creates a sharing grant. */
    suspend fun resumePhotoUploads(retryFailed: Boolean=false,onProgress: suspend (PhotoUploadBatch)->Unit={}): PhotoUploadBatch=withContext(Dispatchers.IO) { photoUploadMutex.withLock {
        val (scope,_)=ready()
        changePhotoUploads(scope) { it.copy(paused=false,error=null) };onProgress(assertPhotoUpload(scope,allowPaused=true))
        try {
            if(!assertPhotoUpload(scope,allowPaused=true).cancelling) {
                // Stabilize the complete selected subset before the first reservation or network upload.
                for(file in assertPhotoUpload(scope).files.filter { it.assetId==null && it.sha256==null }) {
                    stageUploadFile(scope,file);onProgress(assertPhotoUpload(scope))
                }
            }
            for(original in assertPhotoUpload(scope,allowPaused=true).files) {
                var file=assertPhotoUpload(scope,allowPaused=true).files.single { it.localId==original.localId }
                if(!assertPhotoUpload(scope,allowPaused=true).cancelling) {
                    assertPhotoUpload(scope)
                    if(file.assetId==null) { file=stageUploadFile(scope,file);onProgress(assertPhotoUpload(scope));file=reserveUpload(scope,file) }
                } else if(file.assetId==null && (file.status=="reserving" || pending?.key==file.reserveKey))file=reserveUpload(scope,file)
                if(file.assetId==null) { vault.removeStagedPhoto(file.localId);continue }
                file=currentUploadStatus(scope,file);onProgress(assertPhotoUpload(scope,allowPaused=true))
                if(assertPhotoUpload(scope,allowPaused=true).cancelling) {
                    // A previously dispatched complete must be reconciled before a different cancellation can be sent.
                    if(pending?.key==file.completeKey)completePhotoUpload(scope,file)
                    file=currentUploadStatus(scope,file)
                    if(file.status in setOf("uploading","uploaded") || pending?.key==file.cancelKey) {
                        try { mutate("photo.upload.cancel",emptyMap(),path="/uploads/${file.assetId}/cancel",operationKey=file.cancelKey,validate={ value,key ->
                            if(key!=file.cancelKey || NativeProtocol.id(value["asset_id"])!=file.assetId || NativeProtocol.id(value["version"])!=file.version || value["status"]!="cancelled"
                                || value["processing_creates_access"]!=false)throw LiveFailure("upload_scope_changed")
                        }) } catch(problem: LiveFailure) { if(problem.status!=409 || problem.code!="upload_already_processing")throw problem }
                        file=currentUploadStatus(scope,file)
                    }
                    if(file.status=="cancelled")vault.removeStagedPhoto(file.localId)
                    onProgress(assertPhotoUpload(scope,allowPaused=true));continue
                }
                if(file.status=="cancelled")throw LiveFailure("upload_cancelled")
                if(file.status=="uploading") {
                    val record=assertPhotoUpload(scope);val bytes=stagedUploadBytes(record,file)
                    try {
                        while(file.status=="uploading") {
                            assertPhotoUpload(scope)
                            val offset=if(file.acknowledged==file.byteSize)((file.byteSize-1)/262144)*262144 else file.acknowledged
                            val end=minOf(file.byteSize,offset+262144).toInt();val chunk=bytes.copyOfRange(offset.toInt(),end)
                            try {
                                val response=transport.request("/uploads/${file.assetId}/chunks?offset=$offset",scope,credentials!!.token,"PUT",chunk,file.contentType!!,
                                    mapOf("X-Lovelies-Chunk-SHA256" to NativeProtocol.sha256(chunk)))
                                try {
                                    val value=jsonMap(JSONObject(response.toString(Charsets.UTF_8)))
                                    if(NativeProtocol.id(value["asset_id"])!=file.assetId || NativeProtocol.id(value["version"])!=file.version
                                        || NativeProtocol.integer(value["byte_size"],1,PhotoUploadFile.MAX_BYTES)!=file.byteSize)throw LiveFailure("upload_scope_changed")
                                } finally { response.fill(0) }
                            } finally { chunk.fill(0) }
                            file=currentUploadStatus(scope,file);onProgress(assertPhotoUpload(scope,allowPaused=true))
                            if(file.status=="uploading" && file.acknowledged==file.byteSize)throw LiveFailure("upload_finalizing")
                        }
                    } finally { bytes.fill(0) }
                }
                assertPhotoUpload(scope)
                if(pending?.key==file.completeKey) { completePhotoUpload(scope,file);file=currentUploadStatus(scope,file) }
                if(file.status=="failed") {
                    if(!retryFailed)throw LiveFailure(file.error ?: "photo_processing_failed")
                    file=file.copy(completeKey="android-upload-complete-${UUID.randomUUID()}",error=null)
                    changePhotoUploads(scope) { it.replace(file) }
                }
                if(file.status in setOf("uploaded","failed")) {
                    completePhotoUpload(scope,file)
                    file=currentUploadStatus(scope,file);onProgress(assertPhotoUpload(scope,allowPaused=true))
                }
                if(file.status !in setOf("processing","ready"))throw LiveFailure("photo_processing_failed")
            }
            val final=changePhotoUploads(scope) { it.copy(paused=it.cancelling,error=null) };onProgress(final);final
        } catch(problem: Exception) {
            if(runCatching { fence.assert(scope) }.isSuccess)runCatching {
                val held=changePhotoUploads(scope) { it.copy(paused=true,error=(problem as? LiveFailure)?.code ?: "connection_unavailable") };onProgress(held)
            }
            throw problem
        }
    } }
    suspend fun refreshPhotoUploads(): PhotoUploadBatch=withContext(Dispatchers.IO) {
        val (scope,_)=ready();val record=assertPhotoUpload(scope,allowPaused=true)
        record.files.filter { it.assetId!=null }.forEach { currentUploadStatus(scope,it) };assertPhotoUpload(scope,allowPaused=true)
    }
    suspend fun upload(uri: Uri,batch: String,title: String): String=withContext(Dispatchers.IO) {
        val (scope,actor)=ready();val type=context.contentResolver.getType(uri) ?: throw LiveFailure("image_required")
        if(type !in listOf("image/jpeg","image/png","image/webp","image/gif"))throw LiveFailure("image_required")
        val bytes=context.contentResolver.openInputStream(uri)?.use { stream ->
            val output=java.io.ByteArrayOutputStream();val buffer=ByteArray(8192)
            try { while(true) { val n=stream.read(buffer);fence.assert(scope);if(n<0)break;if(output.size()+n>20*1024*1024)throw LiveFailure("image_too_large");output.write(buffer,0,n) };output.toByteArray() }
            finally { buffer.fill(0);output.reset() }
        } ?: throw LiveFailure("image_unavailable")
        try {
            val hash=NativeProtocol.sha256(bytes)
            val records=NativeProtocol.rows(saved("upload_records") ?: emptyList<WireObject>()).toMutableList()
            val previous=records.firstOrNull { it["account"]==actor.account && it["uri"]==uri.toString() && it["batch"]==batch }
            if(previous!=null && (previous["hash"]!=hash || previous["title"]!=title))throw LiveFailure("upload_source_changed")
            var id=previous?.get("asset_id")?.let(NativeProtocol::id)
            if(id==null) {
                mutate("photo.upload.reserve",mapOf("content_type" to type,"byte_size" to bytes.size,"upload_batch_id" to batch,"source" to "personal","title" to title),path="/uploads/session",validate={ value,_ ->
                    val assetId=NativeProtocol.id(value["asset_id"])
                    if(value["source"]!="personal" || value["upload_batch_id"]!=batch)throw LiveFailure("upload_scope_changed")
                    records.add(mapOf("account" to actor.account,"uri" to uri.toString(),"batch" to batch,"hash" to hash,"title" to title,"asset_id" to assetId))
                    remember("upload_records",records.toList());id=assetId
                })
            }
            fence.assert(scope);val assetId=id ?: throw LiveFailure("upload_recovery_required")
            val status=get("/uploads/$assetId/status")["status"]
            if(status=="uploading") {
                val response=transport.request("/uploads/$assetId",scope,credentials!!.token,"PUT",bytes,type);response.fill(0)
            }
            if(status in listOf("uploading","uploaded") || pending?.path=="/uploads/$assetId/complete")mutate("photo.upload.complete",emptyMap(),path="/uploads/$assetId/complete")
            else if(status !in listOf("processing","ready"))throw LiveFailure("photo_processing_failed")
            assetId
        } finally { bytes.fill(0) }
    }
    suspend fun logout(revokeIdentity: Boolean=false,expectedScope: SessionScope=currentScope()) {
        var retiring=retirement.get()?.takeIf { it.scope==expectedScope }
            ?: run { val next=retireSessionAuthority(expectedScope);retirement.get()!!.also { fence.assert(next) } }
        withContext(Dispatchers.IO) {
            // This file has its own lock; a blocked session write cannot delay retirement admission.
            try {
                val scope=authorityStorage.persistRetirement(retiring.scope,retiring.snapshot)
                if(scope!=retiring.scope) { val updated=retiring.copy(scope=scope);if(!retirement.compareAndSet(retiring,updated))throw LiveFailure("session_changed");retiring=updated }
            }
            catch(problem: Exception) {
                retirementFailure=LiveFailure("session_retirement_unconfirmed",503,true)
                throw retirementFailure!!
            }
            mutex.withLock {
                synchronized(storageLock) {
                    fence.assert(retiring.scope)
                    var latest=authorityStorage.reloadRetired(retiring.scope)
                    // Failed local writes can leave a nonauthorizing receipt hold only in the
                    // retiring process. Preserve it without replacing another operation's slot.
                    retiring.snapshot["download_uncertainty"]?.let { raw->
                        val unresolved=DownloadOperation.restore(raw,baseUrl)
                        val saved=(latest["download_uncertainty"] ?: latest["download_operation"])?.let { DownloadOperation.restore(it,baseUrl) }
                        if(saved!=null && !saved.sameIntent(unresolved))throw LiveFailure("download_storage_unavailable",503,true)
                        if(saved==null || saved.phase !in setOf("effect_started","effect_completed","not_issued"))latest=latest+mapOf("download_uncertainty" to raw)
                    }
                    retiring.snapshot["push_operation_uncertainty"]?.let { raw->
                        val unresolved=PushOperation.restore(raw,baseUrl)
                        val saved=PushOperation.retained(latest,baseUrl)
                        if(saved!=null && saved!=unresolved)throw LiveFailure("push_operation_storage_requires_status",503,true)
                        latest=latest+mapOf("push_operation_uncertainty" to raw)
                    }
                    retiring.snapshot["guest_deletion"]?.let { raw ->
                        val held=GuestDeletionRecord.restore(raw,baseUrl,null,null)
                        if(held.receipt?.completed==true) {
                            // A local restart can erase this slot and then lose its write acknowledgement.
                            // Retain the exact completed proof as a hold until an explicit retry confirms
                            // that transition. It cannot restore a credential or authorize a new account.
                            val current=latest["guest_deletion"]?.let { GuestDeletionRecord.restore(it,baseUrl,null,null) }
                            if(current!=null)held.assertSameIntent(current)
                            if(current?.receipt?.completed!=true)latest=latest+mapOf("guest_deletion" to held.wire())
                            latest=latest-"credentials"
                        }
                    }
                    storage.clear();storage.putAll(latest)
                    val beforeDevice=latest["device"]?.let(NativeProtocol::obj)
                    val beforeAlias=beforeDevice?.get("alias") as? String
                    val neededAliases=listOfNotNull(
                        latest["enrollment"]?.let { NativeProtocol.obj(it)["alias"] as? String },
                        latest["account_recovery"]?.let { NativeProtocol.obj(it)["alias"] as? String },
                        latest["face_lifecycle"]?.let { NativeProtocol.obj(it)["alias"] as? String })+audienceDeviceRenewals().map { NativeProtocol.text(it["alias"]) }
                    var candidate=SessionAuthorityStorage.retiredSnapshot(latest)
                    // Every unresolved generic/store/push/upload intent remains exact, account bound
                    // evidence. Sign-out is not permission to declare an uncertain mutation absent.
                    candidate["photo_uploads"]?.let { candidate=candidate+mapOf("photo_uploads" to PhotoUploadBatch.restore(it,baseUrl).copy(paused=true).wire()) }
                    candidate=retireRefreshCandidate(candidate)
                    if(revokeIdentity && beforeAlias !in neededAliases)candidate=candidate-"device"-"recovery_key_intent"
                    saveCandidate(candidate,retiring.scope)
                    storage.clear();storage.putAll(candidate);clearCredential()
                    identity=(candidate["device"] as? Map<*,*>)?.let { NativeProtocol.obj(it) }?.let { DeviceIdentity(NativeProtocol.id(it["account"]),NativeProtocol.text(it["alias"]),NativeProtocol.text(it["handle"]),NativeProtocol.id(it["device"])) }
                    enrollment=candidate["enrollment"]?.let { EnrollmentJournal.restore(it,baseUrl) }
                    accountRecovery=candidate["account_recovery"]?.let { AccountRecoveryJournal.restore(it,baseUrl) }
                    faceLifecycle=candidate["face_lifecycle"]?.let { FaceLifecycleJournal.restore(it,baseUrl) }
                    pending=StoreRecoveryRetention.restorePending(candidate["pending"])
                    recoveryKeyIntent=candidate["recovery_key_intent"]?.let { RecoveryKeyIntent.restore(it,baseUrl) }
                    clearPrivateScope()
                    // Only the exact retired, now-unreferenced key is removed. Never delete keys
                    // from a newer independent repository's snapshot or an unresolved journal.
                    if(revokeIdentity && beforeAlias!=null && beforeAlias !in neededAliases && identity?.alias!=beforeAlias) {
                        fence.assert(retiring.scope);vault.deleteDevice(beforeAlias)
                    }
                    retirement.compareAndSet(retiring,null);retirementFailure=null
                }
                val life=faceLifecycle
                if(life?.intent?.capture==true) {
                    try { cancelLifecycleLocked(life,LifecyclePhase(currentScope())) }
                    catch(problem: LiveFailure) {
                        // Durable local retirement has already won. A failed cancellation stays
                        // in its original signed journal for explicit status/retry.
                        if(problem.code=="session_changed")throw problem
                    }
                }
            }
            cancelRetiredRefresh()
            val actor=retiring.actor
            if(actor!=null && !(actor.method=="anonymous" && (enrollment!=null || guestDeletion!=null || accountRecovery!=null))) {
                val body=NativeProtocol.canonical(emptyMap<String,Any?>()).toByteArray()
                try {
                    val localFence=SessionFence();val scope=localFence.switch(actor.account)
                    runCatching { CloudflareTransport(baseUrl,localFence).request("/auth/logout",scope,actor.token,"POST",body).fill(0) }
                } finally { body.fill(0) }
            }
        }
    }
}
