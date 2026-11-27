package com.lovelies.frontend.preview

import org.json.JSONObject
import java.util.Base64
import java.util.UUID

/** Token-free custody shared by the native v21 API consumer and encrypted vault. */
internal data class ManagedSessionRefresh(val api: String,val account: String,val method: String,
    val session: String,val fingerprint: String,val operation: String) {
    fun wire(): WireObject=mapOf("api" to api,"account" to account,"method" to method,
        "session" to session,"fingerprint" to fingerprint,"operation" to operation)
    fun request(actor: LiveCredentials): WireObject {
        if(actor.account!=account || actor.method!=method || sessionID(actor)!=session || digest(actor)!=fingerprint)
            throw LiveFailure("managed_refresh_scope_changed")
        return mapOf("operation_key" to operation,"refresh_token" to actor.refresh)
    }
    fun matches(actor: LiveCredentials)=sessionID(actor)==session || digest(actor)==fingerprint
    fun assertSuccessor(actor: LiveCredentials) {
        if(actor.account!=account || actor.method!=method || matches(actor) || actor.expires<=System.currentTimeMillis())
            throw LiveFailure("managed_refresh_response_invalid")
    }
    companion object {
        const val LIMIT=64
        private val operationPattern=Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
        private val digestPattern=Regex("[0-9a-f]{64}")
        private val tokenPattern=Regex("lvs_[A-Za-z0-9_-]{43}")
        private fun digest(actor: LiveCredentials): String {
            if(!tokenPattern.matches(actor.refresh))throw LiveFailure("managed_refresh_scope_changed")
            val bytes=actor.refresh.toByteArray(Charsets.UTF_8)
            return try { NativeProtocol.sha256(bytes) } finally { bytes.fill(0) }
        }
        private fun sessionID(actor: LiveCredentials): String {
            val parts=actor.token.split('.')
            if(parts.size!=3 || actor.token.length>8192)throw LiveFailure("managed_refresh_scope_changed")
            return try {
                val raw=Base64.getUrlDecoder().decode(parts[1])
                try { NativeProtocol.id(JSONObject(raw.toString(Charsets.UTF_8)).opt("jti")) } finally { raw.fill(0) }
            } catch(_: Exception) { throw LiveFailure("managed_refresh_scope_changed") }
        }
        fun create(api: String,actor: LiveCredentials)=ManagedSessionRefresh(api,actor.account,actor.method,
            sessionID(actor),digest(actor),UUID.randomUUID().toString())
        fun restore(value: WireObject,api: String): List<ManagedSessionRefresh> {
            if(value.keys!=setOf("entries"))throw LiveFailure("managed_refresh_requires_reconciliation")
            val result=NativeProtocol.rows(value["entries"],LIMIT).map { row->
                if(row.keys!=setOf("api","account","method","session","fingerprint","operation")||row["api"]!=api)
                    throw LiveFailure("managed_refresh_requires_reconciliation")
                val method=NativeProtocol.text(row["method"]);val fingerprint=NativeProtocol.text(row["fingerprint"])
                val operation=NativeProtocol.text(row["operation"])
                if(method !in setOf("anonymous","registered_face") || !digestPattern.matches(fingerprint) || !operationPattern.matches(operation))
                    throw LiveFailure("managed_refresh_requires_reconciliation")
                ManagedSessionRefresh(api,NativeProtocol.id(row["account"]),method,NativeProtocol.id(row["session"]),fingerprint,operation)
            }
            if(result.map { it.session }.toSet().size!=result.size || result.map { it.fingerprint }.toSet().size!=result.size)
                throw LiveFailure("managed_refresh_requires_reconciliation")
            return result
        }
    }
}
