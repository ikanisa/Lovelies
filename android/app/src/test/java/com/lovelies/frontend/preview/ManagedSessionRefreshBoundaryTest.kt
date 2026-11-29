package com.lovelies.frontend.preview

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.util.Base64

class ManagedSessionRefreshBoundaryTest {
    private val url="https://fixture.invalid/functions/v1/lovelies-api"
    private val account="e263d27a-a911-45d4-ac34-41a1a4a883f6"
    private val other="e263d27a-a911-45d4-ac34-41a1a4a883f7"
    private val oldID="e263d27a-a911-45d4-ac34-41a1a4a883f8"
    private val newID="e263d27a-a911-45d4-ac34-41a1a4a883f9"
    private val old="lvs_"+"A".repeat(43)
    private val new="lvs_"+"B".repeat(43)
    private class Vault(var slots: WireObject): TestAuthorityVault() {
        var held=emptyList<ManagedSessionRefresh>()
        override fun load()=slots
        override fun save(value: WireObject) { slots=value }
        override fun managedRefresh(enabled: Boolean): List<ManagedSessionRefresh> {
            if(!enabled && held.isNotEmpty())throw LiveFailure("managed_refresh_requires_reconciliation")
            return held
        }
        override fun changeManagedRefresh(expected: List<ManagedSessionRefresh>,next: List<ManagedSessionRefresh>): Boolean {
            if(held!=expected)return false
            held=next;return true
        }
    }
    private fun wire(id: String,refresh: String,offset: Long=900,subject: String=account,method: String="anonymous"): WireObject {
        val claims=NativeProtocol.canonical(mapOf("sub" to subject,"jti" to id,"iss" to BuildConfig.FACE_TOKEN_ISSUER,
            "aud" to "lovelies-clients","roles" to listOf("user"),"auth_method" to method,"exp" to System.currentTimeMillis()/1000+offset))
        return mapOf("account_id" to subject,"auth_method" to method,"refresh_token" to refresh,
            "access_token" to ("header."+Base64.getUrlEncoder().withoutPadding().encodeToString(claims.toByteArray())+".signature"))
    }
    private fun denied(block: suspend ()->Unit): String=try {
        runBlocking { block() };error("Expected fail-closed refresh")
    } catch(problem: LiveFailure) { problem.code }

    @Test fun expiredStartupUsesTheExactBearerlessCandidateWireAndPersistsSuccessor() {
        val vault=Vault(mapOf("credentials" to wire(oldID,old,-60)))
        var calls=0
        val router: RepositoryJsonBoundary={path,scope,bearer,verb,body,_ ->
            if(path=="/auth/session/refresh") {
                calls++;assertEquals("POST",verb);assertNull(bearer);assertEquals(account,scope.accountId)
                val held=vault.held.single()
                assertEquals(setOf("operation_key","refresh_token"),body!!.keys)
                assertEquals(held.operation,body["operation_key"]);assertEquals(old,body["refresh_token"])
                assertEquals(oldID,held.session);assertFalse(NativeProtocol.canonical(held.wire()).contains(old))
                wire(newID,new)
            } else {
                assertEquals("/me",path);assertEquals(wire(newID,new)["auth_method"],vault.slots["credentials"]?.let(NativeProtocol::obj)?.get("auth_method"))
                assertEquals(new,NativeProtocol.obj(vault.slots["credentials"])["refresh_token"])
                assertNotNull(bearer);mapOf("user_id" to account)
            }
        }
        val repository=CloudflareRepository(url,RepositoryBoundary(vault,router),managedSessionRefresh=true)
        assertEquals(account,runBlocking { repository.bootstrap() }["user_id"])
        assertEquals(1,calls);assertEquals(emptyList<ManagedSessionRefresh>(),vault.held)
    }

    @Test fun uncertainOrInvalidReplyNeverResendsOrCreatesAnotherGuest() {
        for(outcome in listOf("lost","wrong-account","same-session")) {
            val original=wire(oldID,old,-60)
            val vault=Vault(mapOf("credentials" to original))
            var calls=0
            val router: RepositoryJsonBoundary={path,_,_,_,_,_ ->
                assertEquals("/auth/session/refresh",path);calls++
                when(outcome) {
                    "lost"->throw LiveFailure("network_unavailable",503,true)
                    "wrong-account"->wire(newID,new,subject=other)
                    else->wire(oldID,new)
                }
            }
            fun repo(managed: Boolean=true)=CloudflareRepository(url,RepositoryBoundary(vault,router),managedSessionRefresh=managed)
            val originalRepo=repo()
            denied { originalRepo.bootstrap() }
            assertNull(originalRepo.credentials);assertNull(vault.slots["credentials"])
            assertEquals(1,vault.held.size)
            assertEquals("managed_refresh_requires_reconciliation",denied { repo().bootstrap() })
            vault.slots=mapOf("credentials" to original)
            assertEquals("managed_refresh_requires_reconciliation",denied { repo().bootstrap() })
            assertEquals("managed_refresh_requires_reconciliation",denied { repo(false).bootstrap() })
            assertEquals(1,calls)
        }
    }
}
