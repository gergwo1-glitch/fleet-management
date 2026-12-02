<template>
    <div class="condo">
        <header class="condo-header">
            <div>
                <RouterLink class="condo-brand" :to="CONDO_PATH">ALGETRONIX</RouterLink>
                <p>Fleet Management System</p>
            </div>
            <div class="condo-actions">
                <button type="button" :disabled="loading" @click="refresh">Refresh</button>
                <button type="button" @click="auth.logout()">Sign out</button>
            </div>
        </header>

        <nav class="condo-nav" aria-label="Condominium">
            <RouterLink
                v-for="item in menu"
                :key="item.key"
                :to="{path: CONDO_PATH, query: item.key === 'dashboard' ? {} : {view: item.key}}"
                :aria-current="view === item.key ? 'page' : undefined"
            >{{ item.label }}</RouterLink>
        </nav>

        <div v-if="loading" class="condo-status" role="status">Refreshing Fleet Manager data…</div>

        <section v-if="view === 'dashboard'" aria-labelledby="condo-dashboard">
            <h1 id="condo-dashboard">Dashboard</h1>
            <dl class="condo-metrics">
                <div><dt>Total devices</dt><dd>{{ deviceCount }}</dd></div>
                <div class="condo-online"><dt>Online</dt><dd>{{ onlineCount }}</dd></div>
                <div class="condo-offline"><dt>Offline</dt><dd>{{ offlineCount }}</dd></div>
                <div class="condo-alarm"><dt>Active alarms</dt><dd>{{ activeAlarmCount ?? '—' }}</dd></div>
            </dl>
            <p v-if="deviceNotice" class="condo-status">{{ deviceNotice }}</p>
            <section aria-labelledby="condo-properties">
                <h2 id="condo-properties">Properties</h2>
                <div v-if="buildings.length" class="condo-properties">
                    <RouterLink
                        v-for="building in buildings"
                        :key="building.id"
                        :to="{path: CONDO_PATH, query: {view: 'devices', building: building.id}}"
                    >{{ building.name }}</RouterLink>
                </div>
                <p v-else class="condo-panel">{{ buildingNotice || 'No buildings have been assigned.' }}</p>
            </section>
        </section>

        <section v-else-if="view === 'buildings'" aria-labelledby="condo-buildings">
            <h1 id="condo-buildings">Buildings</h1>
            <div v-if="buildings.length" class="condo-properties">
                <RouterLink
                    v-for="building in buildings"
                    :key="building.id"
                    :to="{path: CONDO_PATH, query: {view: 'devices', building: building.id}}"
                >{{ building.name }}</RouterLink>
            </div>
            <p v-else class="condo-panel">{{ buildingNotice || 'No buildings have been assigned.' }}</p>
        </section>

        <section v-else-if="view === 'devices'" aria-labelledby="condo-devices">
            <h1 id="condo-devices">{{ selectedBuilding?.name ?? 'Devices' }}</h1>
            <p v-if="deviceNotice" class="condo-status">{{ deviceNotice }}</p>
            <div v-if="filteredDevices.length" class="condo-list">
                <article v-for="device in filteredDevices" :key="device.shellyID">
                    <div>
                        <h2>{{ getDeviceName(device.info, device.shellyID) }}</h2>
                        <p>{{ locationName(device.locationId) || device.shellyID }}</p>
                        <p v-if="deviceInput(device)">{{ deviceInput(device) }}</p>
                    </div>
                    <span :class="device.online ? 'condo-online' : 'condo-offline'">
                        {{ device.online ? 'Online' : device.sleeping ? 'Sleeping' : 'Offline' }}
                    </span>
                </article>
            </div>
            <p v-else-if="!deviceNotice && !loading" class="condo-panel">No devices available for this view.</p>
        </section>

        <section v-else aria-labelledby="condo-alarms">
            <h1 id="condo-alarms">Alarms</h1>
            <p v-if="alarmNotice" class="condo-panel">{{ alarmNotice }}</p>
            <div v-else-if="alarmRows.length" class="condo-list">
                <article v-for="alarm in alarmRows" :key="alarm.id">
                    <div>
                        <h2>{{ alarm.title }}</h2>
                        <p>{{ alarm.message }}</p>
                        <p>{{ formatDate(alarm.lastTriggeredAt) }}</p>
                    </div>
                    <span :class="alarm.resolvedAt ? 'condo-online' : 'condo-alarm'">
                        {{ alarm.resolvedAt ? 'Resolved' : alarm.state.replaceAll('_', ' ') }}
                    </span>
                </article>
            </div>
            <p v-else-if="!loading" class="condo-panel">No alarms reported.</p>
        </section>
    </div>
</template>

<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {useRoute} from 'vue-router';
import {CONDO_PATH} from '@/constants';
import {getDeviceName, isDiscovered} from '@/helpers/device';
import {host} from '@/shell/template-host';
import {useAuthStore} from '@/stores/auth';
import {useDevicesStore} from '@/stores/devices';
import type {shelly_device_t} from '@/types';

const menu = [
    {key: 'dashboard', label: 'Dashboard'},
    {key: 'buildings', label: 'Buildings'},
    {key: 'devices', label: 'Devices'},
    {key: 'alarms', label: 'Alarms'}
] as const;

const route = useRoute();
const auth = useAuthStore();
const deviceStore = useDevicesStore();
const preview = window.__FM_RUNTIME_CONFIG__?.algetronixFleetPreview;
const view = computed(() => menu.find((item) => item.key === route.query.view)?.key ?? 'dashboard');
const locations = ref<Awaited<ReturnType<typeof host.locations.list>>>([]);
const alarmRows = ref<Awaited<ReturnType<typeof host.alerts.listInstancesPage>>['items']>([]);
const activeAlarmCount = ref<number | null>(null);
const loading = ref(false);
const deviceLoaded = ref(false);
const deviceNotice = ref('');
const buildingNotice = ref('');
const alarmNotice = ref('');
const canReadDevices = computed(() => auth.canPerformComponent('devices', 'read'));
const canReadBuildings = computed(() => !preview && auth.canPerformComponent('locations', 'read'));
const canReadAlarms = computed(() => !preview && auth.canPerformComponent('alerts', 'read'));
const devices = computed(() => canReadDevices.value
    ? Object.values(deviceStore.devices).filter((device) => !isDiscovered(device.shellyID))
    : []);
const deviceCount = computed(() => deviceLoaded.value && canReadDevices.value ? devices.value.length : '—');
const onlineCount = computed(() => deviceLoaded.value && canReadDevices.value
    ? devices.value.filter((device) => device.online).length : '—');
const offlineCount = computed(() => deviceLoaded.value && canReadDevices.value
    ? devices.value.filter((device) => !device.online && !device.sleeping && !device.loading).length : '—');
const locationsById = computed(() => new Map(locations.value.map((location) => [location.id, location])));
const buildings = computed(() => locations.value.filter((location) => location.kind === 'building'));
const selectedBuilding = computed(() => buildings.value.find((building) => String(building.id) === route.query.building));
const filteredDevices = computed(() => {
    if (!route.query.building) return devices.value;
    const building = selectedBuilding.value;
    return building ? devices.value.filter((device) => belongsTo(device, building.id)) : [];
});

function belongsTo(device: shelly_device_t, buildingId: number) {
    const seen = new Set<number>();
    for (let id = device.locationId; id != null && !seen.has(id); id = locationsById.value.get(id)?.parentLocationId) {
        if (id === buildingId) return true;
        seen.add(id);
    }
    return false;
}

function locationName(id: number | null | undefined) {
    return id == null ? undefined : locationsById.value.get(id)?.name;
}

function deviceInput(device: shelly_device_t) {
    return Object.entries(device.status ?? {}).flatMap(([key, data]) => {
        if (!/^input:\d+$/.test(key) || typeof data?.state !== 'boolean') return [];
        return ['Input ' + key.slice(6) + ' · ' + (data.state ? 'On' : 'Off')];
    }).join(' · ');
}

function formatDate(timestamp: string) {
    return new Date(timestamp).toLocaleString();
}

async function refresh() {
    if (!auth.permissionsLoaded || loading.value) return;
    loading.value = true;
    deviceNotice.value = canReadDevices.value ? '' : 'Device access is unavailable for this account.';
    buildingNotice.value = canReadBuildings.value ? '' : 'Building data is unavailable on this server or for this account.';
    alarmNotice.value = canReadAlarms.value ? '' : 'Alarm data is unavailable on this server or for this account.';
    try {
        await Promise.all([
            canReadDevices.value && deviceStore.fetchDevices().then(() => {
                deviceLoaded.value = true;
            }).catch(() => {
                deviceLoaded.value = false;
                deviceNotice.value = 'Fleet Manager could not load devices.';
            }),
            canReadBuildings.value && host.locations.list().then((items) => {
                locations.value = items;
            }).catch(() => {
                locations.value = [];
                buildingNotice.value = 'Fleet Manager could not load buildings.';
            }),
            canReadAlarms.value && Promise.all([
                host.alerts.listInstancesPage({limit: 50}),
                host.alerts.listInstancesPage({open: true, limit: 1})
            ]).then(([recent, active]) => {
                alarmRows.value = recent.items;
                activeAlarmCount.value = active.total ?? null;
            }).catch(() => {
                alarmRows.value = [];
                activeAlarmCount.value = null;
                alarmNotice.value = 'Fleet Manager could not load alarms.';
            })
        ]);
    } finally {
        loading.value = false;
    }
}

watch(() => auth.permissionsLoaded, (ready) => {
    if (ready) void refresh();
}, {immediate: true});
</script>

<style scoped>
.condo {
    width: min(100%, 78rem);
    margin-inline: auto;
    padding: clamp(1rem, 3vw, 2.5rem);
    color: #e9f3fd;
}
.condo-header, .condo-nav, .condo-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: .65rem;
}
.condo-header {justify-content: space-between; margin-bottom: 1.4rem;}
.condo-brand {color: #edf7ff; font-size: clamp(1.55rem, 4vw, 2rem); font-weight: 800; letter-spacing: .04em;}
.condo-header p, .condo-list p, dt {color: #b9cbdd;}
.condo-nav {margin-bottom: 1.6rem;}
.condo-nav a, .condo-actions button, .condo-properties a {
    border: 1px solid #426784;
    border-radius: .55rem;
    padding: .55rem .85rem;
    color: #eef7ff;
    background: #1c354d;
    font-weight: 600;
}
.condo-nav a[aria-current], .condo-nav a:hover, .condo-actions button:hover, .condo-properties a:hover {
    background: #2a5577;
}
.condo-actions button:disabled {opacity: .55;}
.condo h1 {font-size: 1.5rem; font-weight: 700; margin-bottom: .85rem;}
.condo h2 {font-size: 1.2rem; font-weight: 700; margin-bottom: .3rem;}
.condo-metrics {display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .7rem; margin-bottom: 1.25rem;}
.condo-metrics > div, .condo-panel, .condo-list article {
    background: #17293a;
    padding: clamp(.85rem, 2vw, 1.25rem);
    border: 1px solid #2a4358;
    border-radius: .7rem;
}
.condo-metrics dd {font-size: clamp(1.6rem, 5vw, 2.6rem); margin-top: .35rem; font-weight: 750;}
.condo-online {color: #63dfae;}
.condo-offline {color: #ffd480;}
.condo-alarm {color: #ff99a6;}
.condo-status {color: #ffd480; margin-block: .65rem;}
.condo-properties, .condo-list {display: grid; gap: .6rem;}
.condo-list article {display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; overflow-wrap: anywhere;}
.condo-list article span {white-space: nowrap;}
@media (min-width: 58rem) {
    .condo-metrics {grid-template-columns: repeat(4, minmax(0, 1fr));}
}
</style>
