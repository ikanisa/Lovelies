package com.lovelies.frontend.preview

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ManagedSignupBoundaryTest {
    private val url="https://fixture.invalid/functions/v1/lovelies-api"
    private val key="e263d27a-a911-45d4-ac34-41a1a4a883f6"
    private class Vault : TestAuthorityVault() {
        var key: String?=null
        var writable=true
        override fun load(): WireObject=emptyMap()
        override fun save(value: WireObject)=error("Signup must not publish a session on an uncertain outcome")
        override fun managedSignupKey(enabled: Boolean): String? {
            if(!writable || !enabled && key!=null)throw LiveFailure("managed_signup_requires_reconciliation")
            if(!enabled)return null
            return key ?: "e263d27a-a911-45d4-ac34-41a1a4a883f6".also { key=it }
        }
    }
    private fun denied(block: suspend ()->Unit): String=try {
        runBlocking { block() }
        error("Expected a held signup")
    } catch(problem: LiveFailure) { problem.code }

    @Test fun startupAndEnrollmentFallbackKeepTheSamePersistedKeyAfterAnUncertainResponse() {
        val vault=Vault()
        val sent=mutableListOf<String>()
        val wire: RepositoryJsonBoundary={path,scope,bearer,method,body,_ ->
            assertEquals("/auth/anonymous",path)
            assertNull(bearer);assertNull(scope.accountId);assertEquals("POST",method)
            assertEquals(mapOf("operation_key" to vault.key),body)
            sent.add(body!!["operation_key"] as String)
            throw LiveFailure("managed_auth_signup_outcome_unresolved",503,true)
        }
        fun create(managed: Boolean=true)=CloudflareRepository(url,RepositoryBoundary(vault,wire),managed)
        assertEquals("managed_auth_signup_outcome_unresolved",denied { create().bootstrap() })
        assertEquals("managed_auth_signup_outcome_unresolved",denied { create().faceChallenge() })
        assertEquals("managed_signup_requires_reconciliation",denied { create(false).bootstrap() })
        assertEquals(listOf(key,key),sent)
    }
    @Test fun failedOrMalformedProtectedStorageNeverSendsSignup() {
        val vault=Vault()
        val repo=CloudflareRepository(url,RepositoryBoundary(vault,{_,_,_,_,_,_-> error("Unexpected dispatch") }),true)
        vault.writable=false
        assertEquals("managed_signup_requires_reconciliation",denied { repo.bootstrap() })
        assertNull(vault.key)
        vault.writable=true
        vault.key="wrong-version"
        assertEquals("managed_signup_requires_reconciliation",denied { repo.faceChallenge() })
        assertEquals("wrong-version",vault.key)
    }
}
