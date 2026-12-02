# Algetronix Fleet Manager preview

This deployment serves the original Apache-2.0 Fleet Manager 1.92.0 frontend
with Algetronix branding. It supports enrolling and monitoring Shelly Gen2+
devices that can originate an outbound WebSocket. The original Devices and
Waiting Room pages use a SQLite-backed Durable Object for the fleet registry,
onboarding state, and latest component readings.

## Deploy the preview

Connect the `cloudflare-preview` branch to the test Worker `algetronix-rpc-test`
in Workers Builds. Use the repository root and `npx wrangler deploy`. The root
`.nvmrc` selects Node.js 24. Wrangler installs and builds the frontend and
preserves dashboard variables. The browser uses `/fleet-rpc` and `/fleet-ws`.
Devices connect on `/rpc`.

After the first build succeeds, open the Worker URL. The deployed Fleet Manager
shows its sign-in screen and serves its runtime configuration at
`/runtime-config.js`. An RPC-only response means the older Worker version is
still active.

| Runtime variable | Value |
| --- | --- |
| `FLEET_PREVIEW_PASSWORD` | A generated password of at least 15 characters. Store it as a Worker secret. The dashboard username is `gerardo`. |
| `PILL_DEVICE_ID` | Optional compatibility setting for the original Pill at `/rpc`. Use the exact lowercase ID reported by that device. |
| `PILL_RPC_TOKEN` | Optional secret for the original Pill only. When set, its outbound URL must end in `/rpc?key=<URL-encoded-secret>`. |

Without a secret, the original Pill's configured ID identifies the device
without authenticating the sender. Add a secret before relying on that device
for operational decisions. Newly enrolled devices always use their own
generated credential.

## Add devices

1. Sign in and select **Devices**, **New device**, then **Real device**.
2. Generate a link and paste it into **Networks → Outbound WebSocket → Server**
   on the device. Enable the connection. Generate a separate link for each
   device and keep it private.
3. Open **Waiting Room** and select **Accept**, or select several devices and
   accept them together. The device ID comes from the device's RPC messages.
4. Check **Devices** to confirm its online status. The first connection must
   claim the link before it expires. The same device keeps using that link for
   reconnects after the enrollment window. A different device cannot claim it.

The Worker requests device information and status, preserves the most recent
component readings, and publishes live updates. When the Pill disconnects, its
card identifies the last observed state. Device control, LAN discovery, and
the upstream reports and integrations are outside this preview.
