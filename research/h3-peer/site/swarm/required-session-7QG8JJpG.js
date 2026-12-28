// Persistent application identity. Never regenerate this on startup or release.
const PEERNET_APP_ID = 'ebbc3219-1fbf-4e53-9e09-3438b130c495';
const STAR_PROTOCOL = 'swarm-v3';
const DISCOVERY_PROTOCOL_VERSION = 3;
const appIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Generate an app UUID once, commit it in that app, and reuse it on all nodes. */
function createNetwork(appId, name) {
    if (typeof appId !== 'string' || !appIdPattern.test(appId) || typeof name !== 'string' || !labelPattern.test(name))
        throw new TypeError('Network must contain a stable lowercase app UUID and a network name');
    return `${appId}:${name}`;
}
function parseNetwork(network) {
    if (typeof network !== 'string')
        throw new TypeError('Invalid application network');
    const [appId, name, ...rest] = network.split(':');
    if (rest.length || createNetwork(appId, name) !== network)
        throw new TypeError('Invalid application network');
    return { appId, name };
}
/** Reject removed options even when an old JS caller bypasses TypeScript. */
function assertNetworkOptions(options) {
    for (const name of ['protocol', 'networkVersion', 'version', 'discoveryNetwork'])
        if (Object.hasOwn(options, name))
            throw new TypeError(`${name} was removed; use network (<stable-app-id>:<name>) and protocolVersion`);
}
/** Routing labels are not authentication or proof of chain membership. */
function normalizeNamespace(value) {
    const scope = value;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
        Object.keys(scope).some(key => !['network', 'protocolVersion', 'chainId'].includes(key)) ||
        typeof scope.protocolVersion !== 'string' || !labelPattern.test(scope.protocolVersion) ||
        (scope.chainId !== undefined && (typeof scope.chainId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(scope.chainId))))
        throw new TypeError('Invalid Star network namespace');
    parseNetwork(scope.network);
    return Object.freeze({ network: scope.network, protocolVersion: scope.protocolVersion,
        ...(scope.chainId === undefined ? {} : { chainId: scope.chainId }) });
}
function namespaceKey(value) {
    const scope = normalizeNamespace(value);
    return JSON.stringify([scope.network, scope.protocolVersion, scope.chainId ?? null]);
}

const SESSION_PROTOCOL_VERSION = 1;
const HANDSHAKE_ID = 'swarm:required-session:v1';
const PQ_SESSION_SUITE = 'ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1';
function assertRequiredSecurity(value) {
    const config = value;
    if (!config || config.mode !== 'required-pq' || config.provider?.suite !== PQ_SESSION_SUITE ||
        typeof config.provider.create !== 'function')
        throw new Error('Required PQ session provider is missing or unsupported');
}
// Transport-independent dispatch gate. No application frame is released before
// authentication; a transport change always creates a fresh gate/session.
class RequiredSession {
    sendRaw;
    fail;
    #session;
    #closed = false;
    #authenticated = false;
    #timer;
    #incoming = Promise.resolve();
    #outgoing = Promise.resolve();
    #queued = 0;
    #count = 0;
    #handshakesQueued = 0;
    #rejectClosed;
    #ready;
    #startup;
    get authenticated() { return this.#authenticated && !this.#closed; }
    constructor(config, localPeerId, remotePeerId, namespace, sendRaw, fail, timeout = 10000) {
        this.sendRaw = sendRaw;
        this.fail = fail;
        assertRequiredSecurity(config);
        const snapshot = Object.freeze({ ...namespace });
        this.#session = config.provider.create({ localPeerId, remotePeerId, namespace: snapshot,
            sendHandshake: frame => {
                if (this.#closed)
                    throw new Error('Session is closed');
                this.#bytes(frame, 32768);
                const write = this.#outgoing.then(() => this.sendRaw(frame, HANDSHAKE_ID));
                this.#outgoing = write.catch(error => this.#abort(error));
            } });
        this.#timer = setTimeout(() => this.#abort(new Error('PQ session authentication timed out')), timeout);
        const closed = new Promise((_, reject) => { this.#rejectClosed = reject; });
        this.#ready = Promise.race([this.#session.ready, closed]).then(binding => {
            if (this.#closed || binding.peerId !== remotePeerId || binding.suite !== PQ_SESSION_SUITE ||
                namespaceKey(binding.namespace) !== namespaceKey(snapshot))
                throw new Error('PQ session binding mismatch');
        });
        void this.#ready.catch(error => this.#abort(error));
    }
    #bytes(data, max = 16 * 1024 * 1024) {
        if (!(data instanceof Uint8Array) || data.length === 0 || data.length > max)
            throw new Error('Invalid or oversized PQ session frame');
    }
    #abort(error) {
        if (this.#closed)
            return;
        this.destroy();
        this.fail(error instanceof Error ? error : new Error('PQ session failed'));
    }
    start() { return this.#startup ??= this.#start(); }
    async #start() {
        try {
            await this.#session.start();
            await this.#ready;
        }
        catch (error) {
            this.#abort(error);
            throw error;
        }
        if (this.#closed)
            throw new Error('PQ session is closed');
        this.#authenticated = true;
        clearTimeout(this.#timer);
    }
    send(data, id, send) {
        if (typeof id !== 'string' || !id || new TextEncoder().encode(id).length > 1024)
            return Promise.reject(new Error('Invalid PQ message ID'));
        if (!this.authenticated || id === HANDSHAKE_ID)
            return Promise.reject(new Error('PQ peer is not authenticated or message ID is reserved'));
        try {
            this.#bytes(data);
        }
        catch (error) {
            return Promise.reject(error);
        }
        if (this.#count >= 64 || this.#queued + data.length > 16 * 1024 * 1024)
            return Promise.reject(new Error('PQ session queue is full'));
        const copy = data.slice();
        this.#queued += copy.length;
        this.#count++;
        const task = this.#outgoing.then(async () => {
            if (!this.authenticated)
                throw new Error('PQ session is closed');
            const sealed = await this.#session.seal(copy, id);
            this.#bytes(sealed);
            if (!this.authenticated)
                throw new Error('PQ session is closed');
            await send(sealed);
        }).finally(() => { this.#count--; this.#queued -= copy.length; copy.fill(0); });
        this.#outgoing = task.then(() => { }, error => this.#abort(error));
        return task;
    }
    receive(data, id, deliver) {
        try {
            this.#bytes(data, id === HANDSHAKE_ID ? 32768 : undefined);
        }
        catch (error) {
            this.#abort(error);
            return;
        }
        if (this.#closed)
            return;
        // No queue of unauthenticated application data or unbounded handshake work.
        if (id !== HANDSHAKE_ID && !this.authenticated && this.#handshakesQueued === 0) {
            this.#abort(new Error('Application data before PQ authentication'));
            return;
        }
        if (this.#count >= 64 || this.#queued + data.length > 16 * 1024 * 1024) {
            this.#abort(new Error('PQ session queue is full'));
            return;
        }
        const copy = data.slice();
        this.#queued += copy.length;
        this.#count++;
        if (id === HANDSHAKE_ID)
            this.#handshakesQueued++;
        this.#incoming = this.#incoming.then(async () => {
            if (this.#closed)
                return;
            if (id === HANDSHAKE_ID) {
                if (this.authenticated)
                    throw new Error('Unexpected handshake after authentication');
                await this.#session.receiveHandshake(copy);
            }
            else {
                // A final handshake and the first encrypted record may arrive in the
                // same transport read. Process confirmation first, within existing bounds.
                await this.#ready;
                if (!this.#startup)
                    throw new Error('PQ transport has not started');
                await this.#startup;
                const plain = await this.#session.open(copy, id);
                this.#bytes(plain);
                if (this.authenticated)
                    deliver(plain);
            }
        }).catch(error => this.#abort(error)).finally(() => {
            if (id === HANDSHAKE_ID)
                this.#handshakesQueued--;
            this.#count--;
            this.#queued -= copy.length;
            copy.fill(0);
        });
    }
    destroy() {
        if (this.#closed)
            return;
        this.#closed = true;
        this.#authenticated = false;
        clearTimeout(this.#timer);
        this.#rejectClosed(new Error('PQ session is closed'));
        try {
            this.#session.destroy();
        }
        catch { /* Closed regardless of provider cleanup. */ }
    }
}

export { DISCOVERY_PROTOCOL_VERSION as D, HANDSHAKE_ID as H, PEERNET_APP_ID as P, RequiredSession as R, STAR_PROTOCOL as S, SESSION_PROTOCOL_VERSION as a, assertRequiredSecurity as b, createNetwork as c, assertNetworkOptions as d, namespaceKey as e, PQ_SESSION_SUITE as f, normalizeNamespace as n };
