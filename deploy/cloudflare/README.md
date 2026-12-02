# Algetronix Fleet Manager preview

This build serves the original Apache-2.0 Fleet Manager 1.92.0 frontend with
Algetronix branding on the preview. The Worker implements the subset of the
Fleet Manager API needed to sign in and monitor the Shelly Pill from Devices.
The device bridge requests `Shelly.GetStatus` on connect and listens for
`NotifyStatus` and `NotifyFullStatus`. A SQLite-backed Durable Object stores
the latest observed `input:200` and pushes changes to connected dashboards.

## Deploy the preview

Use Node.js 24. Target the existing test Worker, `algetronix-rpc-test`, so the
Pill can keep its outbound `/rpc` URL. The adapter's dashboard RPC and WebSocket
use `/fleet-rpc` and `/fleet-ws`.

Configure these runtime values in the test Worker before routing the Pill to it.

| Variable | Value |
| --- | --- |
| `FLEET_PREVIEW_PASSWORD` | A generated password of at least 32 characters. Store it as a Worker secret. The dashboard username is `gerardo`. |
| `PILL_DEVICE_ID` | The exact `src` from the real Pill's RPC frame. |
| `PILL_RPC_TOKEN` | Optional device secret. When set, the outbound URL must end in `/rpc?key=<URL-encoded-secret>`. |

Without a device secret, the bridge accepts the existing URL and uses the
configured device ID to select frames. A device ID is self-reported and
does not authenticate the sender. Use the secret before relying on telemetry
for operational decisions.

For Git-integrated deployment, select this branch in Workers Builds, use the
repository root, set `NODE_VERSION` to `24`, and deploy with
`npx wrangler deploy`. The Wrangler configuration installs frontend
dependencies and builds UI assets. The deployment uses Workers Static Assets
and a SQLite-backed Durable Object.

Check that the dashboard lists the Pill, then change the physical input and
watch `Input 200` update. On disconnection the last observed value is labeled
as such. Unimplemented RPCs return JSON-RPC error `-32601`. Device writes and
the upstream database, reports, alerts, and integrations are outside this
preview.
