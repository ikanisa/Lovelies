package com.lovelies.frontend.preview

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.net.URI
import java.util.UUID

/** Real production JVM repository and HttpURLConnection. Synthetic host vault;
 * does not exercise Android Keystore, UI or iOS transport. */
class ManagedRefreshRepositoryHttpTest {
    private class Vault: TestAuthorityVault() {
        private var credentials: WireObject=emptyMap()
        private val signup=UUID.randomUUID().toString()
        private var holds=emptyList<ManagedSessionRefresh>()
        override fun load()=credentials
        override fun save(value: WireObject) { credentials=value }
        override fun managedSignupKey(enabled: Boolean)=if(enabled)signup else null
        override fun managedRefresh(enabled: Boolean)=holds
        override fun changeManagedRefresh(expected: List<ManagedSessionRefresh>, next: List<ManagedSessionRefresh>): Boolean {
            if(holds!=expected)return false
            holds=next;return true
        }
    }

    @Test fun exactRotationAgainstLocalV21TcpHandler()=runBlocking {
        val configured=System.getenv("LOVELIES_ANDROID_MANAGED_HTTP_ORIGIN")
        assumeTrue("Explicit owned localhost v21 fixture missing",!configured.isNullOrBlank())
        val origin=requireNotNull(configured)
        val uri=URI(origin)
        require(uri.scheme=="http" && uri.host=="127.0.0.1" && uri.port>0 &&
            uri.path.isEmpty() && uri.userInfo==null && uri.fragment==null && uri.query==null)
        val mode=System.getenv("LOVELIES_ANDROID_MANAGED_HTTP_MODE")
        require(mode in listOf("acknowledged","lost"))
        val vault=Vault()
        fun open()=CloudflareRepository(origin,RepositoryBoundary(vault,{_,_,_,_,_,_->error("Unexpected mock transport")},
            useNetwork=true),managedAnonymousSignup=true,managedSessionRefresh=true)
        val original=open()
        val first=original.bootstrap()
        val account=NativeProtocol.id(first["user_id"])
        val predecessor=original.credentials!!.refresh
        // The fixture issues a near-expiry predecessor with server clock offset.
        assertTrue(original.credentials!!.expires<=System.currentTimeMillis()+30_000)
        if(mode=="lost") {
            try { open().bootstrap();fail("Lost TCP response did not fail closed") }
            catch(error: LiveFailure) { assertEquals("connection_unavailable",error.code) }
            assertNull(vault.load()["credentials"])
            val marker=vault.managedRefresh(true).single()
            assertEquals(account,marker.account)
            assertFalse(NativeProtocol.canonical(marker.wire()).contains(predecessor))
            try { open().bootstrap();fail("A new session was created from uncertain refresh") }
            catch(error: LiveFailure) { assertEquals("managed_refresh_requires_reconciliation",error.code) }
            assertEquals(listOf(marker),vault.managedRefresh(true))
        } else {
            assertEquals(account,open().bootstrap()["user_id"])
            assertNotEquals(predecessor,NativeProtocol.obj(vault.load()["credentials"])["refresh_token"])
            assertEquals(emptyList<ManagedSessionRefresh>(),vault.managedRefresh(true))
            assertEquals(account,open().bootstrap()["user_id"])
        }
    }
}
