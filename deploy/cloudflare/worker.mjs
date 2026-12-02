import {DurableObject} from 'cloudflare:workers';

const server = 'FLEET_MANAGER';
const deviceRpcSource = 'algetronix-fleet-test';
const inputKey = 'input:200';
const dashboardTitle = 'Algetronix Fleet Manager';
const permissions = {
    roles: ['viewer'],
    group: 'Algetronix',
    canWrite: false,
    isAdmin: false,
    isViewer: true,
    effectiveShape: null,
    uiCapabilities: {components: {devices: {read: true}}}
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
            const config = JSON.stringify({devMode: true, algetronixFleetPreview: true, rpcBaseUrl: '/fleet-rpc', wsBaseUrl: '/fleet-ws'});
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
            if (request.headers.has('Origin') || !env.PILL_DEVICE_ID) return denied();
            if (env.PILL_RPC_TOKEN && !(await matchesSecret(env.PILL_RPC_TOKEN, url.searchParams.get('key')))) return denied();
            url.search = '';
            return fleet().fetch(new Request(url, request));
        }

        if (url.pathname === '/fleet-rpc' || url.pathname === '/fleet-ws') {
            if (!browserOrigin(request, url.origin)) return denied();
            if (!env.FLEET_PREVIEW_PASSWORD || env.FLEET_PREVIEW_PASSWORD.length < 32) {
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

export class FleetPreview extends DurableObject {
    async fetch(request) {
        const {pathname} = new URL(request.url);
        if (pathname === '/fleet-rpc') {
            const payload = await this.rpc(await request.json());
            return json(payload.result ?? payload, payload.error ? 400 : 200);
        }
        const dashboard = pathname === '/fleet-ws';
        const pair = new WebSocketPair();
        const [client, socket] = Object.values(pair);
        const tag = dashboard ? 'dashboard' : 'pill';
        if (this.ctx.getWebSockets(tag).length >= (dashboard ? 12 : 4)) {
            return new Response('Too many connections', {status: 429});
        }
        this.ctx.acceptWebSocket(socket, [tag]);
        if (dashboard) {
            const token = request.headers.get('Sec-WebSocket-Protocol');
            socket.serializeAttachment({expiry: Number(token.split('.')[0])});
            return new Response(null, {status: 101, webSocket: client, headers: {
                'Sec-WebSocket-Protocol': token
            }});
        }
        socket.serializeAttachment({verified: false});
        socket.send(JSON.stringify({
            id: 200, src: deviceRpcSource, dst: this.env.PILL_DEVICE_ID, method: 'Shelly.GetStatus'
        }));
        return new Response(null, {status: 101, webSocket: client});
    }

    async webSocketMessage(socket, message) {
        const frame = parseMessage(message);
        if (!frame) return;
        if (this.ctx.getTags(socket).includes('dashboard')) {
            if (!this.checkSession(socket)) return;
            const result = await this.rpc(frame);
            if (Number.isInteger(frame.id)) {
                socket.send(JSON.stringify({jsonrpc: '2.0', id: frame.id, src: server, dst: frame.src ?? 'FLEET_MANAGER_UI', ...result}));
            }
        } else {
            await this.receivePill(socket, frame);
        }
    }

    checkSession(socket) {
        if (socket.deserializeAttachment()?.expiry > Date.now()) return true;
        socket.close(4401, 'Session expired');
        return false;
    }

    async receivePill(socket, frame) {
        if (frame.src !== this.env.PILL_DEVICE_ID) {
            socket.close(1008, 'Unknown device');
            return;
        }
        const method = typeof frame.method === 'string' ? frame.method.toLowerCase() : '';
        const notify = method === 'notifystatus' || method === 'notifyfullstatus';
        const statusReply = frame.id === 200 && frame.dst === deviceRpcSource && record(frame.result);
        if (!notify && !statusReply) return;
        const opened = !socket.deserializeAttachment()?.verified;
        if (opened) {
            socket.serializeAttachment({verified: true});
            for (const other of this.ctx.getWebSockets('pill')) {
                if (other !== socket && other.deserializeAttachment()?.verified) {
                    other.serializeAttachment({verified: false});
                    other.close(1000, 'Pill reconnected');
                }
            }
        }
        const reading = (notify ? frame.params : frame.result)?.[inputKey];
        if (record(reading) && [true, false, null].includes(reading.state)) {
            await this.ctx.storage.put('input200:' + frame.src, {state: reading.state, time: Date.now()});
        }
        if (opened) {
            this.publish('Shelly.Connect', {shellyID: frame.src, device: await this.device(), emittedAt: Date.now()});
        } else if (record(reading) && [true, false, null].includes(reading.state)) {
            this.publish('Shelly.Status', {shellyID: frame.src, status: {[inputKey]: {id: 200, state: reading.state}}, partial: true});
        }
    }

    webSocketClose(socket) {
        if (socket.deserializeAttachment()?.verified !== true) return;
        socket.serializeAttachment({verified: false});
        this.publish('Shelly.Disconnect', {shellyID: this.env.PILL_DEVICE_ID, emittedAt: Date.now()});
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

    async device() {
        const reading = await this.ctx.storage.get('input200:' + this.env.PILL_DEVICE_ID);
        const online = this.ctx.getWebSockets('pill').some((socket) =>
            socket.readyState === WebSocket.OPEN && socket.deserializeAttachment()?.verified
        );
        if (!reading && !online) return null;
        const shellyID = this.env.PILL_DEVICE_ID;
        return {
            id: 1, shellyID, source: 'ws', presence: online ? 'online' : 'offline',
            info: {id: shellyID, name: 'Shelly Pill'},
            status: reading ? {[inputKey]: {id: 200, state: reading.state}} : {},
            _statusTs: reading?.time,
            settings: {}, selected: false, kvs: {}, entities: [], capabilities: {},
            meta: {}, methods: [], groupIds: [], tagIds: []
        };
    }

    async rpc({method, params, dst}) {
        switch (typeof method === 'string' ? method.toLowerCase() : '') {
            case 'system.subscribe':
                return {result: {}};
            case 'mobile.getbootstrap': {
                const device = await this.device();
                return {result: {
                    permissions,
                    serverTime: new Date().toISOString(),
                    user: {username: 'gerardo', organizationId: null, isAdmin: false},
                    uiCapabilities: permissions.uiCapabilities,
                    devices: {visible: true, items: device ? [device] : [], total: device ? 1 : 0},
                    waitingRoom: {visible: false, pendingCount: 0, pending: {}},
                    alerts: {visible: false, openCount: 0, criticalCount: 0}
                }};
            }
            case 'user.getme':
                return {result: permissions};
            case 'organization.getprofile':
                return {result: {name: 'Algetronix', displayName: 'Algetronix', brandInitials: 'A', brandColor: '#141D4D', localeDefault: 'en-US'}};
            case 'device.list': {
                const device = await this.device();
                const included = device && (!Array.isArray(params?.shellyIDs) || params.shellyIDs.includes(device.shellyID));
                return {result: {items: included && !params?.offset ? [device] : [], total: included ? 1 : 0}};
            }
            case 'device.get': {
                const id = params?.shellyID ?? dst;
                const device = id === this.env.PILL_DEVICE_ID ? await this.device() : null;
                return device ? {result: device} : {error: {code: 404, message: 'Device not found'}};
            }
            case 'entity.list':
                return {result: Number.isInteger(params?.limit) ? {items: [], total: 0} : {}};
            case 'group.list':
            case 'location.list':
            case 'tag.list':
                return {result: []};
            case 'storage.getall':
            case 'storage.getitem':
            case 'system.getconfig':
            case 'waitingroom.getpending':
                return {result: {}};
            default:
                return {error: {code: -32601, message: 'Unavailable in the read-only Fleet Manager preview'}};
        }
    }
}
