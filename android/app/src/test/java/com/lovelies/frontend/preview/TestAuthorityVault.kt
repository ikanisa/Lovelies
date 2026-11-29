package com.lovelies.frontend.preview

/** Each fake vault models the independent retirement journal across repository restarts. */
internal abstract class TestAuthorityVault : RepositoryVault {
    private var authority: WireObject?=null
    @Synchronized override fun loadAuthority(): WireObject?=authority?.toMap()
    @Synchronized override fun saveAuthority(value: WireObject) { authority=value.toMap() }
}
