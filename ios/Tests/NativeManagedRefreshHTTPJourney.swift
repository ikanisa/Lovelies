import Foundation
import CryptoKit

private final class FixtureVault: NativeSecretStore, @unchecked Sendable {
    let authorityNamespace = "managed-refresh-fixture-" + UUID().uuidString.lowercased()
    private let lock = NSLock()
    private var values: [String: Data] = [:]
    func read(_ name: String) throws -> Data? { lock.lock(); defer { lock.unlock() }; return values[name] }
    func write(_ name: String, data: Data?) throws { lock.lock(); defer { lock.unlock() }; values[name] = data }
}
private struct FixtureSigner: NativeDeviceSigner {
    func sign(_ data: Data) throws -> String { throw NativeAPIError.invalidResponse }
    func sha256(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
    func clear() {}
}

/// Real Swift repository and NativeURLTransport against a TCP loopback v21
/// test boundary. Only synthetic provider, in-memory host vault and signer.
@main struct NativeManagedRefreshHTTPJourney {
    private static func require(_ value: Bool, _ failure: String) throws {
        guard value else { throw NativeAPIError.unsupported(failure) }
    }
    static func main() async throws {
        guard CommandLine.arguments.count == 3,
              let url = URL(string: CommandLine.arguments[1]), url.scheme == "http", url.host == "127.0.0.1",
              url.port != nil, url.path.isEmpty, url.user == nil, url.password == nil, url.query == nil, url.fragment == nil
        else { throw NativeAPIError.invalidResponse }
        let mode = CommandLine.arguments[2]
        guard ["acknowledged", "lost"].contains(mode) else { throw NativeAPIError.invalidResponse }
        let vault = FixtureVault()
        func open() -> BackendRepository {
            BackendRepository(origin: url, transport: NativeURLTransport(), secrets: vault, signer: FixtureSigner(),
                              managedAnonymousSignup: true, managedSessionRefresh: true)
        }
        let client = open()
        guard let initial = try await client.bootstrap(),
              let original = try vault.read("credentials") else { throw NativeAPIError.invalidResponse }
        try require(!initial.authenticated, "Synthetic fixture must start as a guest")
        if mode == "lost" {
            do {
                try await client.refresh()
                throw NativeAPIError.invalidResponse
            } catch NativeAPIError.unavailable { /* Real TCP response was lost. */ }
            try require(try vault.read("credentials") == nil, "Uncertain predecessor must be retired")
            let journal = try vault.read("managed-session-refresh-v21")
            try require(journal != nil, "Uncertainty marker must survive")
            let predecessor = try JSONDecoder().decode(NativeCredentials.self, from: original)
            try require(journal?.range(of: Data(predecessor.refresh_token.utf8)) == nil, "No token in surviving marker")
            do {
                _ = try await open().bootstrap()
                throw NativeAPIError.invalidResponse
            } catch NativeAPIError.operationUnconfirmed { /* Never start another account. */ }
            try require(try vault.read("managed-session-refresh-v21") == journal, "Restart must preserve the exact marker")
        } else {
            try await client.refresh()
            guard let next = try vault.read("credentials") else { throw NativeAPIError.invalidResponse }
            try require(next != original, "Successor credentials must be durable")
            try require(try vault.read("managed-session-refresh-v21") == nil, "Acknowledged marker must clear")
            let restored = try await open().bootstrap()
            try require(restored?.accountID == initial.accountID, "Durable successor must restore the same account")
        }
    }
}
