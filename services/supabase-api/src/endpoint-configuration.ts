/** The public client origin and private service origin are different trust
 * boundaries. No cloud-project hostname or Docker hostname is implicit. */
export type InternalEndpointPolicy = Readonly<{ trustedHttpOrigins?: readonly string[] }>;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function exactUrl(value: string): URL {
    if (typeof value !== 'string' || value !== value.trim() || !value || /[\\\s]/.test(value))
        throw new Error('Invalid endpoint URL');
    // URL parsing normalizes dot segments before callers can inspect them.
    const path = value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0];
    if (/%(?:2f|5c)/i.test(path) || path.split('/').some(segment => /^(?:\.|%2e){1,2}$/i.test(segment)))
        throw new Error('Endpoint path normalization is forbidden');
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash)
        throw new Error('Endpoint credentials, query and fragment are forbidden');
    return url;
}

export function internalEndpoint(value: string, policy: InternalEndpointPolicy = {}, allowPath = false): URL {
    const url = exactUrl(value);
    if (!allowPath && url.pathname !== '/') throw new Error('Internal service origin required');
    const trusted = new Set(policy.trustedHttpOrigins ?? []);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (loopback.has(url.hostname) || trusted.has(url.origin))))
        throw new Error('HTTPS or an explicitly trusted private HTTP origin required');
    return url;
}

export function internalEndpointPolicy(value: string | undefined): InternalEndpointPolicy {
    const origins = value ? value.split(',').map(origin => origin.trim()) : [];
    if (origins.some(origin => !origin)) throw new Error('Empty trusted internal service origin');
    for (const origin of origins) {
        const url = exactUrl(origin);
        if (url.protocol !== 'http:' || url.pathname !== '/' || url.origin !== origin)
            throw new Error('Trusted internal HTTP entries must be exact origins');
    }
    return Object.freeze({ trustedHttpOrigins: Object.freeze([...new Set(origins)]) });
}
