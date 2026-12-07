## Installing on your cluster

The Helm chart in `charts/order-event-platform` installs **auth-service** and **inventory-service**. It does not install MongoDB, NATS or any observability stack: you bring them.

### Prerequisites

* A Kubernetes cluster, `kubectl` and `helm` (3.x).
* An ingress controller, if you want to expose the API.
* **MongoDB** as a replica set (default name `rs0`) with authentication enabled. The members must advertise an address that pods can resolve and reach.
* **NATS** with JetStream enabled.
* `mongosh`, `openssl` and `kubectl` on the machine running `bootstrap.sh`.

For a local MongoDB and NATS you can use `dev/compose.yaml` (development only: run `./dev/keyfile-generator.sh` first, then `docker compose --env-file dev/.env -f dev/compose.yaml up -d`; copy `dev/.env.example` to `dev/.env` and set the password).

The chart uses the `order-event-platform` namespace: the services reach the dependencies as `mongo.order-event-platform` and `nats.order-event-platform`.

### 1. Prepare MongoDB users, Secrets and JWT keys

`bootstrap.sh` creates the application users in MongoDB, then the Kubernetes Secrets and the JWT key pair. It is idempotent.

```bash
export MONGO_HOST=mongo.example.com
export MONGO_RS_HOST=mongo.example.com:27017   # member address, needed to initialize a new replica set
export MONGO_ADMIN_USER=admin
export MONGO_ADMIN_PASSWORD='...'
export NATS_HOST=nats.example.com
./bootstrap.sh
```

It creates in the `order-event-platform` namespace: `auth-service-db-secret`, `inventory-service-db-secret`, `auth-service-jwt-private-key-secret` and the `jwt-public-key` ConfigMap. Generated credentials are stored in `.bootstrap-secrets/` (ignored by Git).

If you manage Secrets yourself, the chart expects:

| Resource | Keys |
|---|---|
| Secret `auth-service-db-secret` | `MONGO_USERNAME`, `MONGO_PASSWORD` (database `auth_db`) |
| Secret `inventory-service-db-secret` | `MONGO_USERNAME`, `MONGO_PASSWORD` (database `inventory_db`) |
| Secret `auth-service-jwt-private-key-secret` | `private.pem` (EC P-256 private key) |
| ConfigMap `jwt-public-key` | `public.pem` |

### 2. Install the chart

Copy `examples/values.example.yaml`, set your MongoDB/NATS addresses and ingress, then:

```bash
helm dependency update charts/order-event-platform
helm upgrade --install order-event-platform charts/order-event-platform \
  --namespace order-event-platform \
  -f my-values.yaml
```

`external-services.mongo.host` and `external-services.nats.host` are required and accept an IPv4 address or a DNS name.

> **Argo CD:** use DNS names. Argo CD excludes `Endpoints` and `EndpointSlice` resources by default, so with an IPv4 address the Service is created without endpoints and the pods cannot reach MongoDB or NATS. Helm and `kubectl` are not affected.

Images are pulled from `ghcr.io/piscoroma/<service>`. The default tag is `latest`; pin a `sha-xxxxxxx` tag in your values for reproducible installs.

### 3. Verify

```bash
kubectl get pods -n order-event-platform
helm list -n order-event-platform
```

### Repository layout

```text
charts/order-event-platform/   Helm chart (umbrella) with its subcharts
deploy/                        values per environment (kind, k3s) and Grafana dashboards
dev/                           MongoDB and NATS for local development and CI
examples/                      Argo CD Application and example values
services/ shared/ tests/       application code
```

### Installing with Argo CD

`examples/argocd-application.yaml` is an Application that installs the chart from this repository with values kept in your own GitOps repository.

### Optional: Prometheus metrics

With the Prometheus Operator installed, set `serviceMonitor.enabled: true`. Grafana dashboards are in `deploy/grafana-dashboards`.

### The author's deployment

The author's homelab follows the `main` branch through Argo CD. The CD workflow (manual trigger) builds and tests the images on kind, pushes them to GHCR and writes the new tags to `deploy/values-k3s.yaml`. The Application and the cluster components live in [homelab-infrastructure](https://github.com/piscoroma/homelab-infrastructure). You do not need `values-k3s.yaml`.

## Tests

### Unit tests

```bash
npm run test
```

### Integration tests

Integration tests use Docker and Testcontainers to provision the required dependencies.

```bash
npm run test:integration
```

### End-to-end tests

```bash
npm run test:e2e
```

## Architecture

The platform is composed of the following components:

- **auth-service** — authentication and authorization
- **inventory-service** — inventory management
- **MongoDB** — persistence
- **NATS** — event-driven messaging
- **Kubernetes** — container orchestration
- **Helm** — Kubernetes package management
- **Prometheus** — metrics collection
- **Grafana** — monitoring and visualization

### High-level architecture

```text
                              ┌──────────────┐
                              │    Client    │
                              └──────┬───────┘
                                     │
                                     ▼
                              ┌──────────────┐
                              │   Ingress    │
                              └──────┬───────┘
                                     │
                         ┌───────────┴───────────┐
                         │                       │
                         ▼                       ▼
                  ┌──────────────┐       ┌──────────────┐
                  │ auth-service │       │ inventory-   │
                  │              │       │   service    │
                  └──────┬───────┘       └───────┬──────┘
                         │                       │
                         │                       │
                         └───────────┬───────────┘
                                     │
                    ┌────────────────┼────────────────┐
                    │                │                │
                    ▼                ▼                ▼
             ┌────────────┐   ┌────────────┐   ┌─────────────┐
             │   MongoDB  │   │    NATS    │   │ Prometheus  │
             │            │   │            │   │             │
             └────────────┘   └────────────┘   └──────┬──────┘
                                                      │
                                                      ▼
                                              ┌─────────────┐
                                              │   Grafana   │
                                              └─────────────┘

                        
```

## Observability

The platform exposes application and infrastructure metrics through Prometheus and Grafana.

The observability stack covers:

- HTTP request metrics
- Application metrics
- NATS metrics
- Service health and readiness
- Kubernetes resource metrics
- Log collector/aggregator

## Development

Install dependencies:

```bash
npm ci
```

Run unit tests:

```bash
npm run test
```

Run integration tests:

```bash
npm run test:integration
```

Run end-to-end tests:

```bash
npm run test:e2e
```
