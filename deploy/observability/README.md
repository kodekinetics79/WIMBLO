# API monitoring (Prometheus and Grafana)

The two API processes expose Prometheus metrics. This folder holds a scrape
configuration, a Grafana dashboard and the provisioning files to load it.

| Process | Start command | Default port | Prometheus job |
|---|---|---|---|
| Platform (all workspaces) | `npm run start:legacy` | 4311 | `wimblo-platform` |
| SaaS web | `npm run start:saas:web` | 3000 (`PORT`) | `wimblo-web` |

## 1. Turn the endpoint on

`/metrics` is **off by default** and answers 404 until a scrape token is set.
Set `METRICS_TOKEN` to a random secret of at least 16 characters in the
environment of each process, through your secret store rather than a committed
file:

```sh
METRICS_TOKEN="$(openssl rand -hex 24)"   # generate once, store as a secret
```

The endpoint takes `Authorization: Bearer <token>` only. A token in the query
string is never read. Scrape it over the private network and do not expose
`/metrics` through a public route.

## 2. What is measured

| Metric | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `service`, `method`, `route`, `status` |
| `http_request_duration_seconds` | histogram | `service`, `method`, `route`, `status` |
| `http_requests_in_flight` | gauge | `service` |
| `dependency_probe_duration_seconds` (SaaS web) | histogram | `service`, `dependency`, `outcome` |
| `process_resident_memory_bytes`, `process_start_time_seconds`, `nodejs_eventloop_delay_p99_seconds` | gauge | `service` |

`route` is the matched route template (`/api/constituents/:id`), never the raw
URL. Two shared labels cover traffic with no route: `api_gate` for `/api`
requests refused with 401, 403 or 429 before any route ran, and `unmatched`
for everything else unknown, so a scanner cannot create new series. Each metric
is capped at 500 label sets; beyond that, new sets are folded into one
`overflow` series. Query strings, headers, cookies, request bodies, client
addresses, workspace ids and user ids are never recorded.

Request duration includes database time. The SaaS web process also times its
two readiness database probes separately (`control_database`,
`tenant_database`).

## 3. Scrape it

Put the same token in a file Prometheus can read, then load `prometheus.yml`:

```sh
mkdir -p secrets && printf '%s' "$METRICS_TOKEN" > secrets/metrics_token && chmod 600 secrets/metrics_token
```

The file is mounted at `/etc/prometheus/secrets/metrics_token`
(`credentials_file` in `prometheus.yml`). Adjust the targets
(`wimblo-platform:4311`, `wimblo-web:3000`) to your hosts.

## 4. Load the dashboard

Mount these into Grafana:

| From this folder | To |
|---|---|
| `grafana/provisioning/datasources/` | `/etc/grafana/provisioning/datasources/` |
| `grafana/provisioning/dashboards/` | `/etc/grafana/provisioning/dashboards/` |
| `grafana/dashboards/` | `/etc/grafana/dashboards/` |

Grafana then shows **Wimblo / Wimblo API monitoring** (uid
`wimblo-api-monitoring`). Edit the datasource `url` if Prometheus is not at
`http://prometheus:9090`. To import by hand instead, use Dashboards, New,
Import and upload `grafana/dashboards/wimblo-api-monitoring.json`, then pick
your Prometheus data source.

The dashboard follows the rate, errors, duration layout: Overview, Rate,
Errors, Duration, and Dependencies and process. The **Service** variable
filters every panel.

## Not included

This only makes the numbers available. There are no alert rules, no paging or
notification channel, and no uptime target. Those belong to the deployment
owner, and nothing here establishes a monitored, alerted production service.
