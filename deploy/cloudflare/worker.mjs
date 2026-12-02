import {DurableObject} from 'cloudflare:workers';

const server = 'FLEET_MANAGER';
const deviceRpcSource = 'algetronix-fleet-test';
const inputKey = 'input:200';
const deviceKey = (id) => 'device:' + id;
const tokenKey = (hash) => 'enrollment:' + hash;
const supportedIntervals = new Set([15, 60, 1440]);
const deviceIdPattern = /^shelly[a-z0-9-]*-[a-f0-9]{12}$/i;
const componentPattern = /^[a-z][a-z0-9_.-]{0,39}:[0-9]{1,5}$/i;
const emptyAlerts = {visible: false, openCount: 0, criticalCount: 0};
const dashboardTitle = 'Algetronix Fleet Manager';
const minimumPreviewPasswordLength = 15;
const permissions = {
    roles: ['viewer'],
    group: 'Algetronix',
    canWrite: false,
    isAdmin: false,
    isViewer: true,
    effectiveShape: null,
    uiCapabilities: {components: {
        devices: {read: true},
        waiting_room: {read: true, create: true, delete: true}
    }}
};
const encoder = new TextEncoder();
const headers = {'Cache-Control': 'no-store'};

const json = (data, status = 200) => Response.json(data, {status, headers});
const denied = () => json({error: {code: 401, message: 'Unauthorized'}}, 401);
const notFound = () => new Response('Not found', {status: 404, headers});

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMessage(message) {
    if (typeof message !== 'string' || message.length > 65536) return null;
    try {
        const value = JSON.parse(message);
        return record(value) ? value : null;
    } catch {
        return null;
    }
}

async function signingKey(secret) {
    return crypto.subtle.importKey(
        'raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'},
        false, ['sign', 'verify']
    );
}

function encode(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function createSession(secret) {
    const expiry = String(Date.now() + 8 * 60 * 60 * 1000);
    const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), encoder.encode(expiry));
    return expiry + '.' + encode(signature);
}

async function verifySession(secret, token) {
    const match = /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token ?? '');
    if (!match || Number(match[1]) <= Date.now()) return false;
    const [, expiry, signature] = match;
    const bytes = Uint8Array.from(atob(signature.replaceAll('-', '+').replaceAll('_', '/') + '='), (character) => character.charCodeAt(0));
    return crypto.subtle.verify('HMAC', await signingKey(secret), bytes, encoder.encode(expiry));
}

async function matchesSecret(secret, supplied) {
    if (typeof supplied !== 'string' || supplied.length > 512) return false;
    const data = encoder.encode('Algetronix Fleet Preview');
    const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), data);
    return supplied.length > 0 &&
        crypto.subtle.verify('HMAC', await signingKey(supplied), signature, data);
}

function upgrade(request) {
    return request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
}

function browserOrigin(request, origin) {
    const suppliedOrigin = request.headers.get('Origin');
    if (suppliedOrigin !== null) return suppliedOrigin === origin;
    // The stock frontend sends same-origin HTTP requests, which can omit Origin.
    return !upgrade(request) && request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === '/runtime-config.js') {
            const config = JSON.stringify({devMode: true, algetronixFleetPreview: true, waitingRoomRefreshMs: 5000, rpcBaseUrl: '/fleet-rpc', wsBaseUrl: '/fleet-ws'});
            return new Response('window.__FM_RUNTIME_CONFIG__ = ' + config + ';', {
                headers: {...headers, 'Content-Type': 'application/javascript; charset=utf-8'}
            });
        }
        if (url.pathname === '/api/auth/session' && request.method === 'DELETE') {
            return new Response(null, {status: 204, headers});
        }
        if (url.pathname.startsWith('/api/')) return notFound();

        const fleet = () => env.FLEET.getByName('preview');
        if (url.pathname === '/rpc') {
            if (!upgrade(request)) return new Response('WebSocket required', {status: 426, headers});
            if (request.headers.has('Origin')) return denied();
            const enrollment = url.searchParams.get('enroll');
            if (enrollment !== null) {
                if (!/^[A-Za-z0-9_-]{43}$/.test(enrollment)) return denied();
                url.search = '';
                url.searchParams.set('tokenHash', await hashToken(enrollment));
            } else {
                if (!env.PILL_DEVICE_ID) return denied();
                if (env.PILL_RPC_TOKEN && !(await matchesSecret(env.PILL_RPC_TOKEN, url.searchParams.get('key')))) return denied();
                url.search = '';
            }
            return fleet().fetch(new Request(url, request));
        }

        if (url.pathname === '/fleet-rpc' || url.pathname === '/fleet-ws') {
            if (!browserOrigin(request, url.origin)) return denied();
            if (!env.FLEET_PREVIEW_PASSWORD || env.FLEET_PREVIEW_PASSWORD.length < minimumPreviewPasswordLength) {
                return json({error: {code: 503, message: 'Preview login is not configured'}}, 503);
            }
            if (url.pathname === '/fleet-ws') {
                const token = request.headers.get('Sec-WebSocket-Protocol');
                if (!upgrade(request) || !(await verifySession(env.FLEET_PREVIEW_PASSWORD, token))) return denied();
                return fleet().fetch(request);
            }
            if (request.method !== 'POST') return notFound();
            const message = parseMessage(await request.text());
            if (!message) return json({error: {code: 400, message: 'Invalid RPC request'}}, 400);
            if (message.method === 'User.Authenticate') {
                if (message.params?.username !== 'gerardo' ||
                    !(await matchesSecret(env.FLEET_PREVIEW_PASSWORD, message.params?.password))) return denied();
                return json({access_token: await createSession(env.FLEET_PREVIEW_PASSWORD)});
            }
            const token = request.headers.get('Authorization')?.replace(/^Bearer /, '');
            if (!(await verifySession(env.FLEET_PREVIEW_PASSWORD, token))) return denied();
            return fleet().fetch(new Request(url, {method: 'POST', body: JSON.stringify(message)}));
        }

        const response = await env.ASSETS.fetch(request);
        if (response.headers.get('Content-Type')?.startsWith('text/html')) {
            return new HTMLRewriter()
                .on('title', {element: (title) => title.setInnerContent(dashboardTitle)})
                .on('meta[name="apple-mobile-web-app-title"]', {
                    element: (meta) => meta.setAttribute('content', dashboardTitle)
                })
                .transform(response);
        }
        if (url.pathname === '/manifest.webmanifest' && response.ok) {
            return json({...await response.json(), name: dashboardTitle, short_name: 'Algetronix'});
        }
        return response;
    }
};

async function hashToken(token) {
    return encode(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
}

function rpcError(code, message) {
    return {error: {code, message}};
}

// Keep common component readings without network settings, firmware credentials
// or keys that could change JavaScript object prototypes in a dashboard merge.
function safeReading(value, depth = 0) {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return value.slice(0, 160);
    if (depth >= 3) return undefined;
    if (Array.isArray(value)) return value.slice(0, 24).map((item) => safeReading(item, depth + 1) ?? null);
    if (!record(value)) return undefined;
    const entries = Object.entries(value).filter(([key]) =>
        /^[a-z][a-z0-9_]{0,47}$/i.test(key) && key !== 'constructor' && key !== 'prototype'
    );
    return Object.fromEntries(entries.slice(0, 48).flatMap(([key, item]) => {
        const reading = safeReading(item, depth + 1);
        return reading === undefined ? [] : [[key, reading]];
    }));
}

function readTelemetry(payload) {
    return Object.fromEntries(Object.entries(payload ?? {}).filter(([key, value]) =>
        componentPattern.test(key) && record(value)
    ).slice(0, 128).map(([key, value]) => [key, safeReading(value)]));
}

function page(items, params) {
    const offset = Number.isSafeInteger(params?.offset) ? Math.max(0, params.offset) : 0;
    const limit = Number.isSafeInteger(params?.limit) ? Math.min(1000, Math.max(0, params.limit)) : 1000;
    return {items: items.slice(offset, offset + limit), total: items.length};
}

export class FleetPreview extends DurableObject {
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/fleet-rpc') {
            const payload = await this.rpc(await request.json(), url.origin);
            return json(payload.result ?? payload, payload.error ? 400 : 200);
        }

        const dashboard = url.pathname === '/fleet-ws';
        const hash = url.searchParams.get('tokenHash');
        if (!dashboard && hash) {
            const token = await this.ctx.storage.get(tokenKey(hash));
            if (!token || token.revokedAt || (!token.usedAt && token.expiresAt <= Date.now())) return denied();
        }

        const tag = dashboard ? 'dashboard' : hash ? 'device' : 'pill';
        const limit = dashboard ? 12 : 4;
        const tagged = hash ? this.ctx.getWebSockets('enroll:' + hash) : this.ctx.getWebSockets(tag);
        if (tagged.length >= limit) return new Response('Too many connections', {status: 429});

        const pair = new WebSocketPair();
        const [client, socket] = Object.values(pair);
        this.ctx.acceptWebSocket(socket, hash ? [tag, 'enroll:' + hash] : [tag]);
        if (dashboard) {
            const token = request.headers.get('Sec-WebSocket-Protocol');
            socket.serializeAttachment({expiry: Number(token.split('.')[0]), origin: url.origin});
            return new Response(null, {status: 101, webSocket: client, headers: {
                'Sec-WebSocket-Protocol': token
            }});
        }
        socket.serializeAttachment({hash, verified: false});
        if (!hash) this.askDevice(socket, this.env.PILL_DEVICE_ID);
        return new Response(null, {status: 101, webSocket: client});
    }

    askDevice(socket, shellyID) {
        for (const [id, method] of [[200, 'Shelly.GetStatus'], [201, 'Shelly.GetDeviceInfo']]) {
            socket.send(JSON.stringify({id, src: deviceRpcSource, dst: shellyID, method}));
        }
    }

    async webSocketMessage(socket, message) {
        const frame = parseMessage(message);
        if (!frame) return;
        if (this.ctx.getTags(socket).includes('dashboard')) {
            if (!this.checkSession(socket)) return;
            const result = await this.rpc(frame, socket.deserializeAttachment().origin);
            if (Number.isInteger(frame.id)) {
                socket.send(JSON.stringify({jsonrpc: '2.0', id: frame.id, src: server, dst: frame.src ?? 'FLEET_MANAGER_UI', ...result}));
            }
        } else {
            await this.receiveDevice(socket, frame);
        }
    }

    checkSession(socket) {
        if (socket.deserializeAttachment()?.expiry > Date.now()) return true;
        socket.close(4401, 'Session expired');
        return false;
    }

    sockets() {
        return [...this.ctx.getWebSockets('device'), ...this.ctx.getWebSockets('pill')];
    }

    connectedId(socket) {
        const session = socket.deserializeAttachment();
        if (!session?.verified) return null;
        return session.shellyID ?? this.env.PILL_DEVICE_ID ?? null;
    }

    async receiveDevice(socket, frame) {
        const session = socket.deserializeAttachment();
        const shellyID = typeof frame.src === 'string' ? frame.src.toLowerCase() : '';
        const oldId = this.connectedId(socket);
        if ((oldId && oldId !== shellyID) || (session?.hash
            ? !deviceIdPattern.test(shellyID)
            : !shellyID || shellyID !== this.env.PILL_DEVICE_ID)) {
            socket.close(1008, 'Unknown device');
            return;
        }
        const method = typeof frame.method === 'string' ? frame.method.toLowerCase() : '';
        const notify = method === 'notifystatus' || method === 'notifyfullstatus';
        const reply = frame.dst === deviceRpcSource && record(frame.result);
        const infoReply = reply && frame.id === 201;
        if (!notify && !infoReply && !(reply && frame.id === 200)) return;

        const now = Date.now();
        const patch = infoReply ? {} : readTelemetry(notify ? frame.params : frame.result);
        const hasReadings = Object.keys(patch).length > 0;
        const device = await this.ctx.storage.transaction(async (store) => {
            const hash = session?.hash ?? null;
            const token = hash ? await store.get(tokenKey(hash)) : null;
            if (hash && (!token || token.revokedAt ||
                (token.shellyID ? token.shellyID !== shellyID : token.expiresAt <= now))) return null;

            let item = await store.get(deviceKey(shellyID));
            if (item && item.hash !== hash) {
                if (!hash || item.phase !== 'denied') return null;
                item = {...item, hash, phase: 'pending', addedAt: now};
            }
            if (!item) {
                const id = hash ? ((await store.get('device-counter')) ?? 1) + 1 : 1;
                if (hash) await store.put('device-counter', id);
                const legacy = hash ? null : await store.get('input200:' + shellyID);
                item = {
                    id, shellyID, hash, phase: hash ? 'pending' : 'approved', addedAt: now,
                    status: legacy ? {[inputKey]: {id: 200, state: legacy.state}} : {},
                    statusAt: legacy?.time,
                    info: {id: shellyID, ...(hash ? {} : {name: 'Shelly Pill'})}
                };
            }
            if (!token?.shellyID && hash) {
                await store.put(tokenKey(hash), {...token, shellyID, usedAt: now});
            }
            // Ignore housekeeping notifications from an already established device.
            if (oldId && !hasReadings && !infoReply) return item;
            if (hasReadings) {
                for (const [key, value] of Object.entries(patch)) {
                    item.status[key] = {...item.status[key], ...value};
                }
                item.statusAt = now;
            }
            if (infoReply) {
                for (const key of ['name', 'model', 'app', 'fw_id', 'ver', 'profile']) {
                    if (typeof frame.result[key] === 'string') item.info[key] = frame.result[key].slice(0, 120);
                }
                if (Number.isInteger(frame.result.gen)) item.info.gen = frame.result.gen;
            }
            item.touchedAt = now;
            await store.put(deviceKey(shellyID), item);
            return item;
        });

        if (!device) {
            socket.close(1008, 'Device credential rejected');
            return;
        }
        if (!oldId) {
            socket.serializeAttachment({hash: session?.hash ?? null, verified: true, shellyID});
            for (const other of this.sockets()) {
                if (other !== socket && this.connectedId(other) === shellyID) {
                    other.serializeAttachment({verified: false});
                    other.close(1000, 'Device reconnected');
                }
            }
            if (session?.hash) this.askDevice(socket, shellyID);
        }
        if (device.phase !== 'approved') return;
        if (!oldId) this.publish('Shelly.Connect', {shellyID, device: this.toExternal(device, true), emittedAt: now});
        else if (infoReply) this.publish('Shelly.Info', {shellyID, info: device.info});
        else if (hasReadings) this.publish('Shelly.Status', {shellyID, status: patch, partial: true});
    }

    webSocketClose(socket) {
        const shellyID = this.connectedId(socket);
        if (!shellyID) return;
        socket.serializeAttachment({verified: false});
        if (!this.sockets().some((other) => other !== socket && this.connectedId(other) === shellyID)) {
            this.publish('Shelly.Disconnect', {shellyID, emittedAt: Date.now()});
        }
    }

    webSocketError(socket) {
        this.webSocketClose(socket);
    }

    publish(method, params) {
        const frame = JSON.stringify({jsonrpc: '2.0', src: server, method, params});
        for (const socket of this.ctx.getWebSockets('dashboard')) {
            if (socket.readyState !== WebSocket.OPEN || !this.checkSession(socket)) continue;
            try {
                socket.send(frame);
            } catch {
                socket.close(1011, 'Dashboard connection unavailable');
            }
        }
    }

    toExternal(device, online) {
        return {
            id: device.id, shellyID: device.shellyID, source: 'ws', presence: online ? 'online' : 'offline',
            info: device.info, status: device.status, _statusTs: device.statusAt,
            settings: {}, selected: false, kvs: {}, entities: [], capabilities: {},
            meta: {}, methods: [], groupIds: [], tagIds: []
        };
    }

    async devices(phase) {
        const entries = await this.ctx.storage.list({prefix: 'device:'});
        const online = new Set(this.sockets().filter((socket) => socket.readyState === WebSocket.OPEN)
            .map((socket) => this.connectedId(socket)));
        const legacyID = this.env.PILL_DEVICE_ID;
        if (phase === 'approved' && legacyID && !entries.has(deviceKey(legacyID))) {
            const reading = await this.ctx.storage.get('input200:' + legacyID);
            if (reading || online.has(legacyID)) {
                entries.set(deviceKey(legacyID), {
                    id: 1, shellyID: legacyID, phase: 'approved', info: {id: legacyID, name: 'Shelly Pill'},
                    status: reading ? {[inputKey]: {id: 200, state: reading.state}} : {}, statusAt: reading?.time
                });
            }
        }
        const matching = [...entries.values()].filter((item) => item.phase === phase)
            .sort((a, b) => a.id - b.id);
        if (phase === 'approved') return matching.map((item) => this.toExternal(item, online.has(item.shellyID)));
        return Object.fromEntries(matching.map((item) => ['deviceIngress:' + item.id, {
            shellyID: item.shellyID,
            status: {...item.status, sys: {gen: item.info.gen, device: {model: item.info.model}}},
            addedAt: item.addedAt,
            touchedAt: item.touchedAt ?? item.addedAt
        }]));
    }

    async createToken(params, origin) {
        if (!origin) return rpcError(409, 'Reload Fleet Manager to generate a device link');
        const minutes = params?.validityMinutes;
        if (!supportedIntervals.has(minutes)) return rpcError(400, 'Choose a valid enrollment window');
        const bytes = new Uint8Array(32);
        crypto.getRandomValues(bytes);
        const tokenOnce = encode(bytes.buffer);
        const hash = await hashToken(tokenOnce);
        const createdAt = Date.now();
        const expiresAt = createdAt + minutes * 60000;
        await this.ctx.storage.put(tokenKey(hash), {prefix: tokenOnce.slice(0, 10), createdAt, expiresAt});
        const url = new URL('/rpc', origin);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.searchParams.set('enroll', tokenOnce);
        return {result: {url: url.toString(), tokenOnce, expiresAt: new Date(expiresAt).toISOString()}};
    }

    async listTokens() {
        const tokens = await this.ctx.storage.list({prefix: 'enrollment:'});
        const items = [...tokens].map(([key, token]) => ({
            id: key.slice('enrollment:'.length),
            tokenPrefix: token.prefix,
            preferredProfileId: null,
            state: token.revokedAt ? 'revoked' : token.usedAt ? 'consumed' : 'active',
            maxUses: 1, useCount: token.usedAt ? 1 : 0,
            createdBy: 'gerardo',
            createdAt: new Date(token.createdAt).toISOString(),
            notAfter: new Date(token.expiresAt).toISOString(),
            lastUsedAt: token.usedAt ? new Date(token.usedAt).toISOString() : null,
            revokedAt: token.revokedAt ? new Date(token.revokedAt).toISOString() : null
        }));
        return {result: {items, total: items.length}};
    }

    async revokeToken(id) {
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) return rpcError(404, 'Token not found');
        const found = await this.ctx.storage.transaction(async (store) => {
            const token = await store.get(tokenKey(id));
            if (!token) return false;
            if (!token.revokedAt) await store.put(tokenKey(id), {...token, revokedAt: Date.now()});
            return true;
        });
        if (!found) return rpcError(404, 'Token not found');
        for (const socket of this.ctx.getWebSockets('enroll:' + id)) socket.close(1008, 'Device token revoked');
        return {result: {success: true}};
    }

    async approval(entryId, action) {
        const match = /^deviceIngress:(\d+)$/.exec(entryId ?? '');
        if (!match || action !== 'create_new_device') return rpcError(400, 'Select a waiting device');
        const id = Number(match[1]);
        const changed = await this.ctx.storage.transaction(async (store) => {
            const devices = await store.list({prefix: 'device:'});
            const item = [...devices.values()].find((device) => device.id === id);
            if (!item || item.phase === 'denied') return false;
            if (item.phase !== 'approved') await store.put(deviceKey(item.shellyID), {...item, phase: 'approved'});
            return true;
        });
        if (!changed) return rpcError(404, 'Waiting device not found');
        this.publish('WaitingRoomEvent.Accepted', {});
        return {result: {success: true}};
    }

    async reject(shellyIDs) {
        if (!Array.isArray(shellyIDs) || shellyIDs.some((id) => typeof id !== 'string') || shellyIDs.length > 1000) {
            return rpcError(400, 'Select waiting devices');
        }
        const rejected = await this.ctx.storage.transaction(async (store) => {
            const hashes = [];
            for (const id of new Set(shellyIDs)) {
                const item = await store.get(deviceKey(id));
                if (item?.phase !== 'pending') continue;
                const token = await store.get(tokenKey(item.hash));
                if (token) await store.put(tokenKey(item.hash), {...token, revokedAt: Date.now()});
                // Keep the rejected device visible. A new LINK may re-enroll it.
                await store.put(deviceKey(id), {...item, phase: 'denied'});
                hashes.push(item.hash);
            }
            return hashes;
        });
        for (const hash of rejected) {
            for (const socket of this.ctx.getWebSockets('enroll:' + hash)) socket.close(1008, 'Device rejected');
        }
        return {result: {success: true}};
    }

    async rpc({method, params, dst}, origin) {
        switch (typeof method === 'string' ? method.toLowerCase() : '') {
            case 'system.subscribe':
                return {result: {}};
            case 'mobile.getbootstrap': {
                const items = await this.devices('approved');
                const pending = await this.devices('pending');
                return {result: {
                    permissions,
                    serverTime: new Date().toISOString(),
                    user: {username: 'gerardo', organizationId: null, isAdmin: false},
                    uiCapabilities: permissions.uiCapabilities,
                    devices: {visible: true, items, total: items.length},
                    waitingRoom: {visible: true, pendingCount: Object.keys(pending).length, pending},
                    alerts: emptyAlerts
                }};
            }
            case 'mobile.syncdelta': {
                const pending = await this.devices('pending');
                return {result: {
                    serverTime: new Date().toISOString(),
                    devices: {visible: true, changed: []},
                    waitingRoom: {visible: true, pendingCount: Object.keys(pending).length, pending},
                    alerts: emptyAlerts
                }};
            }
            case 'user.getme':
                return {result: permissions};
            case 'organization.getprofile':
                return {result: {name: 'Algetronix', displayName: 'Algetronix', brandInitials: 'A', brandColor: '#141D4D', localeDefault: 'en-US'}};
            case 'device.list': {
                const items = await this.devices('approved');
                return {result: page(Array.isArray(params?.shellyIDs)
                    ? items.filter((item) => params.shellyIDs.includes(item.shellyID))
                    : items, params)};
            }
            case 'device.get': {
                const id = params?.shellyID ?? dst;
                const device = (await this.devices('approved')).find((item) => item.shellyID === id);
                return device ? {result: device} : rpcError(404, 'Device not found');
            }
            case 'deviceingress.profile.list':
                return {result: {items: []}};
            case 'deviceingress.authmethods':
                return {result: {token: true, approvedId: Boolean(this.env.PILL_DEVICE_ID), certificate: false, keysChecked: true}};
            case 'deviceingress.enrollmenttoken.create':
                return this.createToken(params, origin);
            case 'deviceingress.enrollmenttoken.list':
                return this.listTokens();
            case 'deviceingress.enrollmenttoken.revoke':
                return this.revokeToken(params?.id);
            case 'waitingroom.getpending':
                return {result: await this.devices('pending')};
            case 'waitingroom.getdenied':
                return {result: await this.devices('denied')};
            case 'waitingroom.approve':
                return this.approval(params?.entryId, params?.action);
            case 'waitingroom.rejectpending':
                return this.reject(params?.shellyIDs);
            case 'entity.list':
                return {result: Number.isInteger(params?.limit) ? {items: [], total: 0} : {}};
            case 'group.list':
            case 'location.list':
            case 'tag.list':
                return {result: []};
            case 'storage.getall':
            case 'storage.getitem':
            case 'system.getconfig':
                return {result: {}};
            default:
                return rpcError(-32601, 'Unavailable in this Fleet Manager build');
        }
    }
}
