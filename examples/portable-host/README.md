# Running the same cell on a VM or Kubernetes

Build the Node starter from this checkout. Use the Node-only target to omit Worker tooling. See [starter commands](../../packages/create-premier/README.md) for the Docker build and volume settings. The npm 0.1.8 starter predates these targets.

Before pushing the image, exercise it locally from the Premier checkout.

```sh
node scripts/verify-container.ts orders
```

The check starts two successive containers on a temporary volume. It kills the first after a signed refund reaches approval, then sends approval to the second and checks completion. It uses simulated payment and signing values. The check deletes its containers and volume.

## Single machine

Run the service under a supervisor with a persistent local filesystem, or mount a persistent volume at `/data` in the container. Provide the two environment values listed in the starter. Route signed requests to one owner per file. For cloud VMs the same design can use an attached block disk on AWS, Azure or Google Cloud. Confirm SQLite locking and crash recovery on your actual disk before production.

## Kubernetes

The manifests target a single cell on self-managed Kubernetes or a managed cluster such as EKS, AKS or GKE. They require a default CSI storage class with `ReadWriteOncePod`, filesystem ownership support and SQLite-compatible file locking. Use a dedicated namespace. Set the image in [kustomization.yaml](./kustomization.yaml) to your reviewed image. Provide an `orders-keys` Secret through your deployment system with `PREMIER_RPC_KEY` and `STRIPE_KEY`. The simulated payment adapter uses a dummy Stripe value.

```sh
kubectl kustomize examples/portable-host
kubectl diff -k examples/portable-host
kubectl apply -k examples/portable-host
kubectl rollout status deployment/orders
```

The internal Service routes to port 8787. Terminate TLS at a trusted proxy. The readiness endpoint is `/healthz` and signed RPC uses `/_premier/rpc` with cell ID `default`. See [portable clients](../portable-client/README.md).

Keep one replica. A replacement waits for the previous owner and may cause downtime. Fence an unreachable old owner before moving storage. Drain before backups, preserve the WAL after interrupted shutdown, and retain compatible plans for parked workflows. Test restart, pending alarms, volume reattachment and restore on your target cluster. A single file has no built-in replication or automatic failover. The manifests are deployment examples, not evidence of hosted performance or provider certification.
