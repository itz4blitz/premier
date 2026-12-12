# Clustered self-hosting

Build the Worker and SQLite cell classes once with `premier build --target self-host`. Give each workerd node the same verified `dist` bundle, private cluster key file of at least 32 bytes, and bucket prefix. Use a private network for the unencrypted peer transport and a separate local data directory for every node.

```sh
premier serve --bundle ./dist --data-dir /var/lib/premier/node-a \
  --cluster-bucket s3://billing-state/prod \
  --cluster-key-file /run/secrets/cluster-key \
  --cluster-addr 10.0.0.4:7000 --cluster-advertise 10.0.0.4:7000 \
  --port 8787
```

Use `--s3-endpoint https://storage.example` for a compatible service. The service must honor conditional object creation and replacement. The host forwards AWS credentials for S3 or `GOOGLE_APPLICATION_CREDENTIALS` for a `gs://` bucket. Only explicit cluster flags choose a bucket or endpoint. The application listens on loopback. Route public traffic through a trusted reverse proxy. Keep the peer port private.

## Roll a node

1. Start the replacement with its own private addresses and data directory. Verify that `GET /ready` on its peer port succeeds. Check the application's authenticated read path before moving traffic.
2. Shift traffic and send the old process one SIGTERM on Unix. Allow the supervisor enough time to drain connections and hand cells to peers. A second SIGTERM can interrupt the drain.
3. Confirm the replacement still reports ready and can read the same application data. A process crash, including abrupt termination on Windows, can leave requests unavailable until the native lease expires. Retry mutations only with their original idempotency keys.

workerd owns each cell through conditional writes in the bucket. On a new owner, the self-host bundle advances the persisted Premier boot epoch and live fiber fencing tokens in one transaction. A stale activation cannot reuse a captured SQL method, alarm or callback token. The initial cold lookup on an empty cell creates no application schema. The guard applies to registered SQLite cell classes built with this version. Custom storage protocols require their own fencing. `PREMIER_HOST_INSTANCE` is reserved by the host.

Cluster mode uses workerd's experimental cluster support. The integration fixture starts two native processes with separate data directories and a local conditional object store. Test the target provider's consistency, credentials, shutdown policy and network conditions before production rollout.
