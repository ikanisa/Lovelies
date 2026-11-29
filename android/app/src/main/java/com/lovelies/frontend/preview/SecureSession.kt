package com.lovelies.frontend.preview

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** No exported private key, plaintext tokens, backup or shared external storage. */
class SecureSession(context: Context,endpoint: String) {
    private companion object { val signupLock=Any();val managedRefreshLock=Any() }
    private val signupAlias="lovelies.signup.aes.v1"
    // One installation slot, no backup. Bind the file to the exact API URL so
    // changing endpoints cannot turn an unresolved signup into a fresh one.
    private val signupFile=SessionAtomicStorage(PlatformSessionAtomicFile(File(context.noBackupFilesDir,"lovelies-managed-signup-v1.bin")))
    private val signupAad="${context.packageName}:$endpoint:managed-signup-v1".toByteArray(Charsets.UTF_8)
    internal fun managedSignupKey(enabled: Boolean): String?=synchronized(signupLock) {
        try {
            val saved=signupFile.read()
            if(saved!=null) {
                try {
                    if(!enabled || saved.size!=65 || saved[0].toInt()!=1)throw LiveFailure("managed_signup_requires_reconciliation")
                    val cipher=Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE,secret(create=false,keyAlias=signupAlias),GCMParameterSpec(128,saved.copyOfRange(1,13)))
                    cipher.updateAAD(signupAad)
                    val raw=cipher.doFinal(saved.copyOfRange(13,saved.size))
                    try { return@synchronized raw.toString(Charsets.UTF_8) } finally { raw.fill(0) }
                } finally { saved.fill(0) }
            }
            if(store.containsAlias(signupAlias))throw LiveFailure("managed_signup_requires_reconciliation")
            if(!enabled)return@synchronized null
            val key=java.util.UUID.randomUUID().toString()
            val raw=key.toByteArray(Charsets.UTF_8)
            try {
                val cipher=Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE,secret(keyAlias=signupAlias));cipher.updateAAD(signupAad)
                val sealed=byteArrayOf(1)+cipher.iv+cipher.doFinal(raw)
                try { signupFile.write(sealed) } finally { sealed.fill(0) }
            } finally { raw.fill(0) }
            key
        } catch (_: Exception) { throw LiveFailure("managed_signup_requires_reconciliation",503,true) }
    }

    // An independent installation slot survives credential clear/logout.
    private val managedRefreshEndpoint=endpoint
    private val managedRefreshAlias="lovelies.managed.refresh.aes.v21"
    private val managedRefreshFile=SessionAtomicStorage(PlatformSessionAtomicFile(File(context.noBackupFilesDir,"lovelies-managed-refresh-v21.bin")))
    private val managedRefreshAad="${context.packageName}:$endpoint:managed-refresh-v21".toByteArray(Charsets.UTF_8)
    internal fun managedRefresh(enabled: Boolean): List<ManagedSessionRefresh> = synchronized(managedRefreshLock) {
        try {
            val raw=managedRefreshFile.read()
            if(raw==null) {
                if(store.containsAlias(managedRefreshAlias))throw LiveFailure("managed_refresh_requires_reconciliation")
                return@synchronized emptyList()
            }
            try {
                if(!enabled || raw.size !in 31..40960 || raw[0].toInt()!=1)throw LiveFailure("managed_refresh_requires_reconciliation")
                val cipher=Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE,secret(false,managedRefreshAlias),GCMParameterSpec(128,raw.copyOfRange(1,13)))
                cipher.updateAAD(managedRefreshAad)
                val plain=cipher.doFinal(raw.copyOfRange(13,raw.size))
                try { ManagedSessionRefresh.restore(jsonMap(JSONObject(plain.toString(Charsets.UTF_8))),managedRefreshEndpoint) }
                finally { plain.fill(0) }
            } finally { raw.fill(0) }
        } catch(_: Exception) { throw LiveFailure("managed_refresh_requires_reconciliation") }
    }
    internal fun changeManagedRefresh(expected: List<ManagedSessionRefresh>,next: List<ManagedSessionRefresh>): Boolean =
        synchronized(managedRefreshLock) {
            if(managedRefresh(true)!=expected)return@synchronized false
            val wire=mapOf("entries" to next.map(ManagedSessionRefresh::wire))
            if(ManagedSessionRefresh.restore(wire,managedRefreshEndpoint)!=next)throw LiveFailure("managed_refresh_requires_reconciliation")
            val plain=NativeProtocol.canonical(wire).toByteArray(Charsets.UTF_8)
            try {
                if(plain.size>40000)throw LiveFailure("managed_refresh_journal_full")
                val cipher=Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE,secret(keyAlias=managedRefreshAlias));cipher.updateAAD(managedRefreshAad)
                val sealed=byteArrayOf(1)+cipher.iv+cipher.doFinal(plain)
                try { managedRefreshFile.write(sealed) } finally { sealed.fill(0) }
                true
            } finally { plain.fill(0) }
        }

    private val store=KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private val alias="lovelies.session.aes.v2"
    private val file=SessionAtomicStorage(PlatformSessionAtomicFile(File(context.noBackupFilesDir,"lovelies-session-v2-${NativeProtocol.sha256(endpoint.toByteArray()).take(16)}.bin")))
    private val aad="${context.packageName}:$endpoint:v2".toByteArray(Charsets.UTF_8)
    private val deviceScope=NativeProtocol.sha256("$endpoint:${context.noBackupFilesDir.absolutePath}".toByteArray()).take(16)
    internal val authorityKey="${context.noBackupFilesDir.canonicalPath}:$endpoint"
    private val authorityFile=SessionAtomicStorage(PlatformSessionAtomicFile(File(context.noBackupFilesDir,"lovelies-authority-$deviceScope.bin")))
    private val authorityAad=aad+":authority-v1".toByteArray(Charsets.UTF_8)
    // This monitor is deliberately different from the session ciphertext monitor.
    private val authorityLock=SessionStorageCoordinator.forVault(authorityKey).authority
    private val keyLock=SessionStorageCoordinator.forVault("lovelies-keystore:$alias").authority
    private val uploadDirectory=File(context.noBackupFilesDir,"photo-uploads-$deviceScope")
    private fun uploadFile(id: String)=AtomicFile(File(uploadDirectory,"${NativeProtocol.id(id)}.bin"))
    private fun uploadAad(account: String,batch: String,id: String)=aad+":photo:${NativeProtocol.id(account)}:${NativeProtocol.id(batch)}:${NativeProtocol.id(id)}".toByteArray()
    /** Atomic encrypted originals survive provider grant loss, cache eviction and process death. */
    @Synchronized fun stagePhoto(account: String,batch: String,id: String,bytes: ByteArray) {
        if(bytes.size.toLong() !in 1..PhotoUploadFile.MAX_BYTES)throw LiveFailure("image_too_large")
        if(!uploadDirectory.isDirectory && !uploadDirectory.mkdirs())throw LiveFailure("upload_storage_unavailable")
        if(uploadDirectory.usableSpace<bytes.size+1024L*1024)throw LiveFailure("upload_storage_full")
        val cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,secret());cipher.updateAAD(uploadAad(account,batch,id))
        val sealed=byteArrayOf(1)+cipher.iv+cipher.doFinal(bytes);val target=uploadFile(id);val stream=target.startWrite()
        try { stream.write(sealed);target.finishWrite(stream) }
        catch(problem: Exception) { target.failWrite(stream);throw LiveFailure("upload_storage_unavailable") }
        finally { sealed.fill(0) }
    }
    @Synchronized fun hasStagedPhoto(id: String)=uploadFile(id).baseFile.isFile
    @Synchronized fun stagedPhoto(account: String,batch: String,id: String): ByteArray {
        val target=uploadFile(id)
        if(!target.baseFile.isFile || target.baseFile.length() !in 30..(PhotoUploadFile.MAX_BYTES+29))throw LiveFailure("upload_source_unavailable")
        val sealed=target.readFully()
        try {
            if(sealed[0].toInt()!=1)throw LiveFailure("upload_source_changed")
            val cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,secret(),GCMParameterSpec(128,sealed.copyOfRange(1,13)))
            cipher.updateAAD(uploadAad(account,batch,id));return cipher.doFinal(sealed.copyOfRange(13,sealed.size))
        } catch(problem: Exception) { throw LiveFailure("upload_source_changed") }
        finally { sealed.fill(0) }
    }
    @Synchronized fun removeStagedPhoto(id: String) { uploadFile(id).delete() }
    // A distinct directory and authenticated domain prevent upload/download or
    // account/session substitution even when a file identifier is reused.
    private val originalDirectory=File(context.noBackupFilesDir,"download-originals-$deviceScope")
    private fun originalFile(id: String)=AtomicFile(File(originalDirectory,"${NativeProtocol.id(id)}.bin"))
    private fun originalAad(account: String,session: String,id: String)=aad+":download-v2:${NativeProtocol.id(account)}:${NativeProtocol.id(session)}:${NativeProtocol.id(id)}".toByteArray()
    @Synchronized fun stageOriginal(account: String,session: String,id: String,bytes: ByteArray) {
        if(bytes.size !in 1..DownloadProtocol.MAX_BYTES)throw LiveFailure("download_content_invalid")
        if(!originalDirectory.isDirectory && !originalDirectory.mkdirs())throw LiveFailure("download_staging_unavailable")
        if(originalDirectory.usableSpace<bytes.size+1024L*1024)throw LiveFailure("download_staging_unavailable")
        val cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,secret());cipher.updateAAD(originalAad(account,session,id))
        val sealed=byteArrayOf(1)+cipher.iv+cipher.doFinal(bytes);val target=originalFile(id);val stream=target.startWrite()
        try { stream.write(sealed);target.finishWrite(stream) }
        catch(problem: Exception) { target.failWrite(stream);throw LiveFailure("download_staging_unavailable",503,true) }
        finally { sealed.fill(0) }
    }
    @Synchronized fun stagedOriginal(account: String,session: String,id: String): ByteArray {
        val target=originalFile(id)
        // AtomicFile.openRead also recovers an interrupted atomic replacement.
        val sealed=try { target.openRead().use { stream ->
            if(stream.channel.size() !in 30..(DownloadProtocol.MAX_BYTES+29))throw LiveFailure("download_staging_invalid")
            stream.readBytes()
        } } catch(_: Exception) { throw LiveFailure("download_staging_unavailable",503,true) }
        try {
            if(sealed.size !in 30..(DownloadProtocol.MAX_BYTES+29) || sealed[0].toInt()!=1)throw LiveFailure("download_staging_invalid")
            val cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,secret(create=false),GCMParameterSpec(128,sealed.copyOfRange(1,13)))
            cipher.updateAAD(originalAad(account,session,id));return cipher.doFinal(sealed.copyOfRange(13,sealed.size))
        } catch(_: Exception) { throw LiveFailure("download_staging_invalid",503,true) }
        finally { sealed.fill(0) }
    }
    @Synchronized fun removeStagedOriginal(id: String) { originalFile(id).delete() }
    fun enrollmentAlias(account: String)="lovelies.device.$account.$deviceScope.${java.util.UUID.randomUUID()}"
    fun recoveryAlias()="lovelies.device.recovery.$deviceScope.${java.util.UUID.randomUUID()}"
    fun hasEnrollmentKeys()=hasUnreferencedEnrollmentKeys(emptySet())
    fun hasUnreferencedEnrollmentKeys(known: Set<String>)=store.aliases().asSequence().any {
        it.startsWith("lovelies.device.") && it.contains(".$deviceScope.") && it !in known
    }
    private fun secret(create: Boolean=true,keyAlias: String=alias): SecretKey = synchronized(keyLock) {
        (store.getKey(keyAlias,null) as? SecretKey)?.let { return it }
        if(!create)throw LiveFailure("secure_storage_reset")
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(keyAlias,KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).setRandomizedEncryptionRequired(true).build())
        }.generateKey()
    }
    internal fun loadAuthority(): WireObject?=synchronized(authorityLock) {
        val sealed=authorityFile.read() ?: return@synchronized null
        try {
            if(sealed.size !in 30..2097152 || sealed[0].toInt()!=1)throw LiveFailure("session_authority_invalid",503,true)
            val cipher=Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE,secret(create=false),GCMParameterSpec(128,sealed.copyOfRange(1,13)));cipher.updateAAD(authorityAad)
            val plain=cipher.doFinal(sealed.copyOfRange(13,sealed.size))
            try { jsonMap(JSONObject(plain.toString(Charsets.UTF_8))) } finally { plain.fill(0) }
        } catch(problem: Exception) { authorityFile.hold();throw LiveFailure("session_authority_invalid",503,true) }
        finally { sealed.fill(0) }
    }
    internal fun saveAuthority(value: WireObject)=synchronized(authorityLock) {
        loadAuthority()
        val plain=NativeProtocol.canonical(value).toByteArray(Charsets.UTF_8)
        if(plain.size>1572864)throw LiveFailure("session_retirement_storage_full",503,true)
        try {
            val cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,secret());cipher.updateAAD(authorityAad)
            val sealed=byteArrayOf(1)+cipher.iv+cipher.doFinal(plain)
            try { authorityFile.write(sealed) } finally { sealed.fill(0) }
        } finally { plain.fill(0) }
    }
    @Synchronized fun load(): WireObject {
        val encrypted=file.read() ?: return emptyMap()
        try {
            if(encrypted.size !in 30..2097152 || encrypted[0].toInt()!=2)throw LiveFailure("secure_storage_invalid")
            val cipher=Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE,secret(create=false),GCMParameterSpec(128,encrypted.copyOfRange(1,13)));cipher.updateAAD(aad)
            val plain=cipher.doFinal(encrypted.copyOfRange(13,encrypted.size))
            try { return jsonMap(JSONObject(plain.toString(Charsets.UTF_8))) } finally { plain.fill(0) }
        } catch(error: Exception) { file.hold();throw LiveFailure("secure_storage_reset") } finally { encrypted.fill(0) }
    }
    @Synchronized fun save(value: WireObject) {
        // Validate any recovered ciphertext before replacement; decryption never generates a missing key.
        load()
        val plain=NativeProtocol.canonical(value).toByteArray(Charsets.UTF_8)
        if(plain.size>1572864)throw LiveFailure("secure_storage_full")
        try {
            val cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,secret());cipher.updateAAD(aad)
            val data=byteArrayOf(2)+cipher.iv+cipher.doFinal(plain)
            try { file.write(data) } finally { data.fill(0) }
        } finally { plain.fill(0) }
    }
    @Synchronized fun clear() { file.clear() }
    fun createDevice(alias: String): WireObject {
        if(!store.containsAlias(alias))KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC,"AndroidKeyStore").apply {
            initialize(KeyGenParameterSpec.Builder(alias,KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256).build());generateKeyPair()
        }
        return existingDevice(alias)
    }
    fun existingDevice(alias: String): WireObject {
        if(!store.containsAlias(alias) || store.getKey(alias,null) !is java.security.PrivateKey)throw LiveFailure("device_key_unavailable")
        val key=store.getCertificate(alias)?.publicKey as? ECPublicKey ?: throw LiveFailure("device_key_unavailable")
        fun coordinate(value: java.math.BigInteger): String {
            val bytes=value.toByteArray();val unsigned=if(bytes.size>32 && bytes[0].toInt()==0)bytes.copyOfRange(1,bytes.size) else bytes
            if(unsigned.size>32)throw LiveFailure("device_key_invalid")
            return NativeProtocol.base64(ByteArray(32).also { unsigned.copyInto(it,32-unsigned.size) })
        }
        return mapOf("kty" to "EC","crv" to "P-256","x" to coordinate(key.w.affineX),"y" to coordinate(key.w.affineY),"ext" to true,"key_ops" to listOf("verify"))
    }
    fun sign(alias: String,envelope: WireObject): String {
        val signature=Signature.getInstance("SHA256withECDSA")
        signature.initSign(store.getKey(alias,null) as? java.security.PrivateKey ?: throw LiveFailure("device_key_unavailable"))
        val bytes=NativeProtocol.canonical(envelope).toByteArray(Charsets.UTF_8)
        try { signature.update(bytes);return NativeProtocol.base64(NativeProtocol.derToRaw(signature.sign())) } finally { bytes.fill(0) }
    }
    fun deleteDevice(alias: String?) { if(alias!=null && alias.startsWith("lovelies.device."))store.deleteEntry(alias) }
}

fun jsonMap(json: JSONObject): WireObject = json.keys().asSequence().associateWith { key -> jsonValue(json.opt(key)) }
private fun jsonValue(value: Any?): Any? = when(value) {
    null,JSONObject.NULL -> null
    is JSONObject -> jsonMap(value)
    is org.json.JSONArray -> (0 until value.length()).map { jsonValue(value.opt(it)) }
    else -> value
}
