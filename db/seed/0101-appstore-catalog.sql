-- Appstore plugin catalog — reference data.
--
-- Applied in ALL environments (incl. production) by the db-migrations Job
-- (charts/fundament/templates/db-migrations.yaml), independently of
-- TREK_INSERT_TEST_DATA. This file is the source of truth for the plugin
-- catalog; the dev-only tenant fixtures (orgs/users/clusters) stay in
-- testdata/001_0101-content.sql.
--
-- Each plugin, category, tag, preset and documentation-link row is an idempotent
-- upsert keyed on the stable UUIDs below, so the Job can run this unconditionally
-- on every deploy: a fresh database gets the catalog, and an existing one has
-- those rows reconciled to whatever this file says (added plugins inserted,
-- edited descriptions/links refreshed). The exceptions are keyed on name and
-- only inserted, since an approval may already have created them under a random
-- id: cert-manager's tags and external-dns's listing. A listing is reconciled only until a
-- version of it is first approved: from then on approval owns its listing
-- fields, logos, tags, categories and documentation links (FUN-20), and a
-- deploy must not overwrite them. display_name, description_short and
-- repository_url are seeded once; approval syncs them, and the author, from
-- definition.yaml.
--
-- The association rows (categories_plugins, plugins_tags, preset_plugins) are
-- insert-only: new links are added, but removing a link, re-categorizing a
-- plugin, or dropping one from a preset is NOT reconciled here and needs a
-- dedicated migration.

-- Categories
INSERT INTO appstore.categories (id, name) VALUES
    ('019b4000-4000-7000-8000-000000000001', 'Observability'),
    ('019b4000-4000-7000-8000-000000000002', 'Security'),
    ('019b4000-4000-7000-8000-000000000003', 'Networking'),
    ('019b4000-4000-7000-8000-000000000004', 'Database'),
    ('019b4000-4000-7000-8000-000000000005', 'Identity'),
    ('019b4000-4000-7000-8000-000000000006', 'Storage')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;

-- Tags
INSERT INTO appstore.tags (id, name) VALUES
    ('019b4000-5000-7000-8000-000000000001', 'Metrics'),
    ('019b4000-5000-7000-8000-000000000002', 'Logging'),
    ('019b4000-5000-7000-8000-000000000003', 'Tracing'),
    ('019b4000-5000-7000-8000-000000000004', 'Certificates'),
    ('019b4000-5000-7000-8000-000000000005', 'Service mesh'),
    ('019b4000-5000-7000-8000-000000000006', 'PostgreSQL'),
    ('019b4000-5000-7000-8000-000000000007', 'Elasticsearch'),
    ('019b4000-5000-7000-8000-000000000008', 'Authentication'),
    ('019b4000-5000-7000-8000-000000000009', 'Secrets'),
    ('019b4000-5000-7000-8000-00000000000a', 'Grafana stack')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;

-- Keyed on the name: an approval may already have created one under a random
-- id.
INSERT INTO appstore.tags (id, name) VALUES
    ('019b4000-5000-7000-8000-00000000000b', 'certificates'),
    ('019b4000-5000-7000-8000-00000000000c', 'tls'),
    ('019b4000-5000-7000-8000-00000000000d', 'security'),
    ('019b4000-5000-7000-8000-00000000000e', 'DNS')
ON CONFLICT (name, deleted) DO NOTHING;

-- Plugins
INSERT INTO appstore.plugins (id, organization_id, name, display_name, description_short, description, author_name, author_url, repository_url, image) VALUES
    ('019b4000-3000-7000-8000-000000000001', '019b4000-0000-7000-8000-000000000000', 'grafana-alloy', 'Grafana Alloy', 'OpenTelemetry Collector distribution', '## Overview

Grafana Alloy is a flexible, high-performance OpenTelemetry Collector distribution with native Prometheus support.

## Key Features

- **OpenTelemetry Native**: Full support for OTLP and OpenTelemetry instrumentation
- **Prometheus Compatible**: Scrape Prometheus metrics and remote write to any compatible backend
- **Flexible Pipelines**: Build custom telemetry pipelines with a rich component library
- **Grafana Integration**: Seamless integration with Loki, Mimir, Tempo, and Grafana

## Use Cases

- Unified telemetry collection for metrics, logs, and traces
- Prometheus metrics collection and forwarding
- OpenTelemetry instrumentation aggregation', 'Grafana Labs', 'https://grafana.com', 'https://github.com/grafana/alloy', 'docker.io/grafana/alloy:v1.8.3'),
    ('019b4000-3000-7000-8000-000000000002', '019b4000-0000-7000-8000-000000000000', 'cert-manager', 'Cert Manager', 'Automated TLS certificate management for Kubernetes using cert-manager.', '## Overview

cert-manager adds certificates and certificate issuers as resource types in Kubernetes clusters, and simplifies the process of obtaining, renewing and using those certificates.

## Installed versions

- cert-manager v1.21.3

## Key Features

- **Automated Issuance**: Automatically provision TLS certificates from various issuers
- **Multiple Issuers**: Support for Let''s Encrypt, HashiCorp Vault, Venafi, and more
- **Auto-Renewal**: Certificates are automatically renewed before expiry
- **Ingress Integration**: Native integration with Kubernetes Ingress resources

## Use Cases

- Automatic HTTPS for web applications
- Securing internal service-to-service communication
- Managing certificates for ingress controllers', 'cert-manager maintainers', 'https://cert-manager.io', 'https://github.com/cert-manager/cert-manager', 'quay.io/jetstack/cert-manager-controller:v1.21.3'),
    -- `cloudnativepg`, not `cloudnative-pg`: the Console derives the PluginInstallation's
    -- metadata.name from this column via pluginResourceName(), which slugified the old
    -- prose name "CloudNativePG" to "cloudnativepg". Any cluster already running this
    -- plugin has a CR under that name, so changing it here would orphan the installation
    -- (the Console would show it as not installed and create a second CR on re-install).
    ('019b4000-3000-7000-8000-000000000003', '019b4000-0000-7000-8000-000000000000', 'cloudnativepg', 'CloudNativePG', 'PostgreSQL operator for Kubernetes', '## Overview

Create PostgreSQL databases for your projects from the console. The plugin installs the CloudNativePG operator, which runs and looks after each database.

## Installed versions

- CloudNativePG operator 1.30.1 (Helm chart 0.29.1)

## Key Features

- **Self-service**: Project admins create a database by choosing a name, namespace, size, PostgreSQL version and StorageClass
- **Ready to connect**: Every database comes with database `app`, user `app` and a Secret holding the credentials and a connection URI

## Limitations

- One instance per database, without failover
- No backups
- No extensions or custom PostgreSQL settings

## Use Cases

- Development and test databases
- Applications that need a relational database in their own namespace', 'CloudNativePG Contributors', 'https://cloudnative-pg.io', 'https://github.com/cloudnative-pg/cloudnative-pg', 'ghcr.io/cloudnative-pg/cloudnative-pg:v1.30.1'),
    ('019b4000-3000-7000-8000-000000000004', '019b4000-0000-7000-8000-000000000000', 'eck-operator', 'ECK operator', 'Elasticsearch and Kibana on Kubernetes', '## Overview

Elastic Cloud on Kubernetes (ECK) automates the deployment, provisioning, management, and orchestration of Elasticsearch, Kibana, and the Elastic Stack on Kubernetes.

## Key Features

- **Full Stack Support**: Deploy Elasticsearch, Kibana, APM Server, Beats, and more
- **Automated Operations**: Rolling upgrades, scaling, and configuration changes
- **Security Built-in**: TLS encryption and user authentication out of the box
- **Resource Management**: Automatic memory and storage configuration

## Use Cases

- Log aggregation and analysis
- Application performance monitoring
- Full-text search infrastructure', 'Elastic', 'https://www.elastic.co', 'https://github.com/elastic/cloud-on-k8s', 'docker.elastic.co/eck/eck-operator:2.16.0'),
    ('019b4000-3000-7000-8000-000000000005', '019b4000-0000-7000-8000-000000000000', 'grafana', 'Grafana', 'Metrics visualization and alerting', '## Overview

Grafana is the open source analytics and monitoring solution for every database. It allows you to query, visualize, alert on and understand your metrics no matter where they are stored.

## Key Features

- **Visualization**: Create stunning dashboards with a variety of visualization options
- **Alerting**: Define alert rules and get notified when metrics exceed thresholds
- **Data Sources**: Connect to multiple data sources including Prometheus, InfluxDB, and more
- **Plugins**: Extend functionality with a rich ecosystem of plugins

## Use Cases

- Infrastructure monitoring
- Application performance monitoring
- Business analytics
- IoT data visualization', 'Grafana Labs', 'https://grafana.com', 'https://github.com/grafana/grafana', 'docker.io/grafana/grafana:11.6.0'),
    ('019b4000-3000-7000-8000-000000000006', '019b4000-0000-7000-8000-000000000000', 'istio-gateway', 'Istio Gateway', 'Ingress gateway for service mesh', '## Overview

Istio Gateway provides a dedicated ingress gateway for managing inbound traffic to your service mesh, offering advanced traffic management and security features.

## Key Features

- **Traffic Management**: Advanced routing, load balancing, and traffic splitting
- **TLS Termination**: Automatic certificate management and TLS termination
- **Gateway API Support**: Native support for Kubernetes Gateway API
- **Observability**: Built-in metrics, logging, and tracing

## Use Cases

- API gateway for microservices
- Multi-cluster ingress
- Canary deployments and A/B testing', 'Istio Authors', 'https://istio.io', 'https://github.com/istio/istio', 'docker.io/istio/pilot:1.24.3'),
    ('019b4000-3000-7000-8000-000000000007', '019b4000-0000-7000-8000-000000000000', 'istio', 'Istio', 'Service mesh for Kubernetes', '## Overview

Istio extends Kubernetes to establish a programmable, application-aware network. Working with both Kubernetes and traditional workloads, Istio brings standard, universal traffic management, telemetry, and security to complex deployments.

## Key Features

- **Traffic Management**: Fine-grained control of traffic behavior with routing rules
- **Security**: Automatic mTLS, authentication, and authorization policies
- **Observability**: Distributed tracing, monitoring, and logging
- **Resilience**: Timeouts, retries, circuit breakers, and fault injection

## Use Cases

- Microservices communication security
- Traffic management and load balancing
- Observability across services
- Zero-trust networking', 'Istio Authors', 'https://istio.io', 'https://github.com/istio/istio', 'docker.io/istio/pilot:1.24.3'),
    ('019b4000-3000-7000-8000-000000000008', '019b4000-0000-7000-8000-000000000000', 'keycloak', 'Keycloak', 'Identity and access management', '## Overview

Keycloak is an open source Identity and Access Management solution aimed at modern applications and services. It provides single sign-on, identity brokering, and user federation.

## Key Features

- **Single Sign-On**: SSO and Single Sign-Out for browser applications
- **Identity Brokering**: Connect with external identity providers via OIDC or SAML
- **User Federation**: Sync users from LDAP and Active Directory
- **Fine-Grained Authorization**: Role-based and attribute-based access control

## Use Cases

- Centralized authentication for applications
- API security and OAuth 2.0 provider
- User management and self-service registration', 'Red Hat', 'https://www.keycloak.org', 'https://github.com/keycloak/keycloak', 'quay.io/keycloak/keycloak:26.2.0'),
    ('019b4000-3000-7000-8000-000000000009', '019b4000-0000-7000-8000-000000000000', 'grafana-loki', 'Grafana Loki', 'Log aggregation system', '## Overview

Loki is a horizontally scalable, highly available, multi-tenant log aggregation system inspired by Prometheus. It is designed to be cost effective and easy to operate.

## Key Features

- **Label-Based Indexing**: Index logs by labels, not content, for cost efficiency
- **LogQL**: Powerful query language similar to PromQL
- **Scalable**: Horizontally scalable components for any workload size
- **Grafana Integration**: Native integration with Grafana for visualization

## Use Cases

- Kubernetes log aggregation
- Application log analysis
- Debugging and troubleshooting
- Compliance and audit logging', 'Grafana Labs', 'https://grafana.com', 'https://github.com/grafana/loki', 'docker.io/grafana/loki:3.4.3'),
    ('019b4000-3000-7000-8000-00000000000a', '019b4000-0000-7000-8000-000000000000', 'grafana-mimir', 'Grafana Mimir', 'Long-term Prometheus storage', '## Overview

Grafana Mimir is an open source, horizontally scalable, highly available, multi-tenant, long-term storage for Prometheus metrics.

## Key Features

- **Unlimited Retention**: Store metrics for years with object storage backends
- **High Availability**: Built-in replication and automatic failover
- **Multi-Tenancy**: Isolate metrics data between tenants
- **100% Prometheus Compatible**: Drop-in replacement for Prometheus remote storage

## Use Cases

- Long-term metrics storage
- Multi-cluster Prometheus aggregation
- Metrics-as-a-Service platforms
- Historical analysis and capacity planning', 'Grafana Labs', 'https://grafana.com', 'https://github.com/grafana/mimir', 'docker.io/grafana/mimir:2.15.0'),
    ('019b4000-3000-7000-8000-00000000000b', '019b4000-0000-7000-8000-000000000000', 'pinniped', 'Pinniped', 'Kubernetes cluster authentication', '## Overview

Pinniped provides identity services for Kubernetes clusters, enabling users to authenticate using external identity providers and providing a consistent login experience across clusters.

## Key Features

- **External Identity Providers**: Connect to OIDC providers and LDAP directories
- **Consistent Experience**: Same login flow across all your clusters
- **Credential Exchange**: Secure token exchange for cluster access
- **Multi-Cluster Support**: Centralized identity management for multiple clusters

## Use Cases

- Enterprise Kubernetes authentication
- Multi-cluster identity management
- Integration with corporate identity providers', 'VMware', 'https://pinniped.dev', 'https://github.com/vmware-tanzu/pinniped', 'ghcr.io/vmware-tanzu/pinniped/pinniped-concierge:v0.35.0'),
    ('019b4000-3000-7000-8000-00000000000c', '019b4000-0000-7000-8000-000000000000', 'sealed-secrets', 'Sealed Secrets', 'Encrypted secrets for Git', '## Overview

Sealed Secrets allows you to encrypt your Kubernetes secrets so they can be safely stored in Git repositories. Only the controller running in your cluster can decrypt them.

## Key Features

- **Asymmetric Encryption**: Secrets encrypted with public key, decrypted only in-cluster
- **GitOps Friendly**: Store encrypted secrets alongside your application manifests
- **Scoped Secrets**: Namespace and name scoping for additional security
- **Key Rotation**: Support for key rotation and re-encryption

## Use Cases

- GitOps workflows with sensitive data
- Secure secret distribution
- Compliance with secret management policies', 'Bitnami', 'https://bitnami.com', 'https://github.com/bitnami-labs/sealed-secrets', 'ghcr.io/bitnami-labs/sealed-secrets:v0.28.1'),
    ('019b4000-3000-7000-8000-00000000000d', '019b4000-0000-7000-8000-000000000000', 'grafana-tempo', 'Grafana Tempo', 'Distributed tracing backend', '## Overview

Grafana Tempo is an open source, easy-to-use, and high-scale distributed tracing backend. Tempo requires only object storage to operate and is deeply integrated with Grafana.

## Key Features

- **Cost Effective**: Uses only object storage, no complex dependencies
- **TraceQL**: Powerful query language for exploring traces
- **High Scale**: Designed for high-volume trace ingestion
- **Open Standards**: Native support for Jaeger, Zipkin, and OpenTelemetry

## Use Cases

- Distributed system debugging
- Request flow visualization
- Performance optimization
- Root cause analysis', 'Grafana Labs', 'https://grafana.com', 'https://github.com/grafana/tempo', 'docker.io/grafana/tempo:2.7.2'),
    ('019b4000-3000-7000-8000-000000000010', '019b4000-0000-7000-8000-000000000000', 'gateway-api-envoy', 'Gateway API (Envoy Gateway)', 'Gateway API implementation powered by Envoy Gateway', '## Overview

The Gateway API plugin powered by Envoy Gateway installs the Envoy Gateway control plane and manages Gateways, HTTPRoutes, GRPCRoutes, TCPRoutes, TLSRoutes, and Envoy Gateway policies.

## Installed versions

- Envoy Gateway v1.9.3

## Key Features

- **Standard Gateway API**: Native support for the Kubernetes Gateway API
- **Envoy Gateway-powered**: Backed by the Envoy Gateway control plane
- **Guided Gateway creation**: Create Gateways from the console with sensible defaults
- **Policy support**: SecurityPolicy, BackendTrafficPolicy, and ClientTrafficPolicy

## Use Cases

- Ingress for Kubernetes workloads via the Gateway API
- Advanced traffic management with Envoy
- Per-Gateway security and traffic policies', 'Fundament', 'https://gateway.envoyproxy.io', 'https://github.com/envoyproxy/gateway', ''),
    ('019b4000-3000-7000-8000-000000000011', '019b4000-0000-7000-8000-000000000000', 'ceph-rook', 'Ceph Storage (Rook)', 'Block, shared file and S3-compatible object storage for in-cluster workloads, backed by Ceph and Rook', '## Overview

The Ceph Storage plugin deploys a Rook-managed Ceph cluster on your Kubernetes nodes and turns their spare raw disks into block, shared file and object storage. Once installed, create a DiskPool to contribute disks, then a BlockStorage or FileStorage to provision a StorageClass that any PersistentVolumeClaim can reference, or an ObjectStorage to provision S3-compatible buckets through ObjectBucketClaims.

## Installed versions

- Rook v1.21.1
- Ceph v19.2.7
- Ceph CSI v3.18.2

## Key Features

- **Automatic disk discovery**: nodes are scanned for raw block devices, which appear in the console as Disks
- **Declarative disk pools**: a DiskPool selects which discovered disks to contribute to the shared cluster
- **Block, file and object storage classes**: a BlockStorage produces a ready-to-use ReadWriteOnce StorageClass; a FileStorage produces a ReadWriteMany StorageClass backed by a shared filesystem with active and standby metadata servers; an ObjectStorage produces an S3-compatible object store (Ceph RGW) whose StorageClass provisions buckets for ObjectBucketClaims
- **Tunable replication**: set 1, 2 or 3 replicas per storage object, or leave it unset to derive the count from the number of nodes contributing disks

## Use Cases

- Persistent block volumes for stateful workloads (databases, message queues)
- Shared volumes many pods can mount at once (shared caches, content repositories)
- S3-compatible buckets for in-cluster workloads (artifacts, backups, media)
- ReadWriteOnce and ReadWriteMany volumes on bare-metal or VM clusters
- Cost-effective in-cluster storage using spare raw disks

## Requirements

- **Raw, unpartitioned disks** on the cluster nodes. Disks that already hold a filesystem or partition table are not offered.
- **Cluster-admin-equivalent permissions.** The Rook operator runs privileged, host-networked device-discovery DaemonSets, installs the Ceph CSI driver, and manages its own cluster-wide RBAC, so this plugin requests wildcard permissions and runs as cluster-admin on the cluster you install it into.

## Limitations

- The S3 endpoint is reachable in-cluster only; exposing it externally (and standalone S3 users) is not offered yet.
- All disk pools feed one shared Ceph cluster, and data is placed across every disk in it. Additional BlockStorage/FileStorage/ObjectStorage objects give you additional StorageClasses over the same disks.', 'Fundament', 'https://rook.io', 'https://github.com/rook/rook', '')
ON CONFLICT (id) DO UPDATE SET
    organization_id = EXCLUDED.organization_id,
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    author_name = EXCLUDED.author_name,
    author_url = EXCLUDED.author_url,
    image = EXCLUDED.image
WHERE NOT EXISTS (
    SELECT 1 FROM appstore.plugin_definitions
    WHERE appstore.plugin_definitions.plugin_id = EXCLUDED.id
      AND appstore.plugin_definitions.published IS NOT NULL
);

-- external-dns, in its own statements: where it was published with --create
-- before this row existed, the system organization already holds the listing
-- under a random id, and that listing is left alone.
INSERT INTO appstore.plugins (id, organization_id, name, display_name, description_short, description, author_name, repository_url, image)
SELECT '019b4000-3000-7000-8000-000000000012', '019b4000-0000-7000-8000-000000000000', 'external-dns', 'External DNS', 'Automatic DNS record management for Kubernetes resources using ExternalDNS.', '## Overview

Keeps DNS records in step with the cluster. The plugin installs ExternalDNS, which reads DNSEndpoint resources and creates and updates the matching records at a DNS provider.

## Installed versions

- ExternalDNS Helm chart 1.23.0

## Key Features

- **Declarative records**: describe records as DNSEndpoint resources, next to the workloads that need them
- **Upsert only**: ExternalDNS creates and updates records, and never deletes them

## Limitations

- No DNS provider is configured yet: ExternalDNS runs with the chart''s default provider, AWS Route 53, without credentials, so it writes no records
- Records come from DNSEndpoint resources only, not from Services or Ingresses

## Use Cases

- Publishing DNS records for workloads from the cluster itself
- Managing records declaratively alongside the rest of a deployment', 'Fundament', 'https://github.com/kubernetes-sigs/external-dns', ''
WHERE NOT EXISTS (
    SELECT 1 FROM appstore.plugins
    WHERE appstore.plugins.organization_id = '019b4000-0000-7000-8000-000000000000'
      AND appstore.plugins.name = 'external-dns'
      AND appstore.plugins.id <> '019b4000-3000-7000-8000-000000000012'
      AND appstore.plugins.deleted IS NULL
)
ON CONFLICT (id) DO UPDATE SET
    description = EXCLUDED.description,
    author_name = EXCLUDED.author_name,
    image = EXCLUDED.image
WHERE NOT EXISTS (
    SELECT 1 FROM appstore.plugin_definitions
    WHERE appstore.plugin_definitions.plugin_id = EXCLUDED.id
      AND appstore.plugin_definitions.published IS NOT NULL
);

-- external-dns: Networking, DNS and its documentation. Selected through the
-- plugin row, so nothing is attached when the statement above left it out.
INSERT INTO appstore.categories_plugins (plugin_id, category_id)
SELECT appstore.plugins.id, '019b4000-4000-7000-8000-000000000003'::uuid
FROM appstore.plugins
WHERE appstore.plugins.id = '019b4000-3000-7000-8000-000000000012'
  AND NOT EXISTS (
      SELECT 1 FROM appstore.plugin_definitions
      WHERE appstore.plugin_definitions.plugin_id = appstore.plugins.id
        AND appstore.plugin_definitions.published IS NOT NULL
  )
ON CONFLICT (plugin_id, category_id) DO NOTHING;

INSERT INTO appstore.plugins_tags (plugin_id, tag_id)
SELECT appstore.plugins.id, appstore.tags.id
FROM appstore.plugins
JOIN appstore.tags ON appstore.tags.name = 'DNS' AND appstore.tags.deleted IS NULL
WHERE appstore.plugins.id = '019b4000-3000-7000-8000-000000000012'
  AND NOT EXISTS (
      SELECT 1 FROM appstore.plugin_definitions
      WHERE appstore.plugin_definitions.plugin_id = appstore.plugins.id
        AND appstore.plugin_definitions.published IS NOT NULL
  )
ON CONFLICT (plugin_id, tag_id) DO NOTHING;

INSERT INTO appstore.plugin_documentation_links (id, plugin_id, title, url_name, url)
SELECT '019b4000-6000-7000-8000-0000000000d0'::uuid, appstore.plugins.id, 'Documentation', 'Official documentation', 'https://kubernetes-sigs.github.io/external-dns/latest/'
FROM appstore.plugins
WHERE appstore.plugins.id = '019b4000-3000-7000-8000-000000000012'
  AND NOT EXISTS (
    SELECT 1 FROM appstore.plugin_definitions
    WHERE appstore.plugin_definitions.plugin_id = appstore.plugins.id
      AND appstore.plugin_definitions.published IS NOT NULL
)
ON CONFLICT (id) DO UPDATE SET
    title = EXCLUDED.title,
    url_name = EXCLUDED.url_name,
    url = EXCLUDED.url;

-- Logos the listing owns rather than its definition.yaml (FUN-20); set only
-- while none is uploaded and no version has been approved.
UPDATE appstore.plugins SET
    logo = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PGcgZmlsbD0ibm9uZSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiBzdHJva2Utd2lkdGg9IjIiPjxwYXRoIGQ9Ik0wIDBoMjR2MjRIMHoiLz48cGF0aCBmaWxsPSIjNUIyRjdCIiBkPSJNMTIuMDEgMi4wMTFhMy4yIDMuMiAwIDAgMSAyLjExMy43OTdsLjE1NC4xNDVsLjY5OC42OThhMS4yIDEuMiAwIDAgMCAuNzEuMzQxTDE1LjgyIDRoMWEzLjIgMy4yIDAgMCAxIDMuMTk1IDMuMDE4bC4wMDUuMTgydjFjMCAuMjcuMDkyLjUzMy4yNTguNzQzbC4wOS4xbC42OTcuNjk4YTMuMiAzLjIgMCAwIDEgLjE0NyA0LjM4MmwtLjE0NS4xNTRsLS42OTguNjk4YTEuMiAxLjIgMCAwIDAtLjM0MS43MWwtLjAwOC4xMzV2MWEzLjIgMy4yIDAgMCAxLTMuMDE4IDMuMTk1bC0uMTgyLjAwNWgtMWExLjIgMS4yIDAgMCAwLS43NDMuMjU4bC0uMS4wOWwtLjY5OC42OTdhMy4yIDMuMiAwIDAgMS00LjM4Mi4xNDdsLS4xNTQtLjE0NWwtLjY5OC0uNjk4YTEuMiAxLjIgMCAwIDAtLjcxLS4zNDFMOC4yIDIwLjAyaC0xYTMuMiAzLjIgMCAwIDEtMy4xOTUtMy4wMThMNCAxNi44MnYtMWExLjIgMS4yIDAgMCAwLS4yNTgtLjc0M2wtLjA5LS4xbC0uNjk3LS42OThhMy4yIDMuMiAwIDAgMS0uMTQ3LTQuMzgybC4xNDUtLjE1NGwuNjk4LS42OThhMS4yIDEuMiAwIDAgMCAuMzQxLS43MUw0IDguMnYtMWwuMDA1LS4xODJhMy4yIDMuMiAwIDAgMSAzLjAxMy0zLjAxM0w3LjIgNGgxYTEuMiAxLjIgMCAwIDAgLjc0My0uMjU4bC4xLS4wOWwuNjk4LS42OTdhMy4yIDMuMiAwIDAgMSAyLjI2OS0uOTQ0bTMuNjk3IDcuMjgyYTEgMSAwIDAgMC0xLjQxNCAwTDExIDEyLjU4NWwtMS4yOTMtMS4yOTJsLS4wOTQtLjA4M2ExIDEgMCAwIDAtMS4zMiAxLjQ5N2wyIDJsLjA5NC4wODNhMSAxIDAgMCAwIDEuMzItLjA4M2w0LTRsLjA4My0uMDk0YTEgMSAwIDAgMC0uMDgzLTEuMzIiLz48L2c+PC9zdmc+Cg==',
    logo_dark = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PGcgZmlsbD0ibm9uZSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiBzdHJva2Utd2lkdGg9IjIiPjxwYXRoIGQ9Ik0wIDBoMjR2MjRIMHoiLz48cGF0aCBmaWxsPSIjQzRBM0UwIiBkPSJNMTIuMDEgMi4wMTFhMy4yIDMuMiAwIDAgMSAyLjExMy43OTdsLjE1NC4xNDVsLjY5OC42OThhMS4yIDEuMiAwIDAgMCAuNzEuMzQxTDE1LjgyIDRoMWEzLjIgMy4yIDAgMCAxIDMuMTk1IDMuMDE4bC4wMDUuMTgydjFjMCAuMjcuMDkyLjUzMy4yNTguNzQzbC4wOS4xbC42OTcuNjk4YTMuMiAzLjIgMCAwIDEgLjE0NyA0LjM4MmwtLjE0NS4xNTRsLS42OTguNjk4YTEuMiAxLjIgMCAwIDAtLjM0MS43MWwtLjAwOC4xMzV2MWEzLjIgMy4yIDAgMCAxLTMuMDE4IDMuMTk1bC0uMTgyLjAwNWgtMWExLjIgMS4yIDAgMCAwLS43NDMuMjU4bC0uMS4wOWwtLjY5OC42OTdhMy4yIDMuMiAwIDAgMS00LjM4Mi4xNDdsLS4xNTQtLjE0NWwtLjY5OC0uNjk4YTEuMiAxLjIgMCAwIDAtLjcxLS4zNDFMOC4yIDIwLjAyaC0xYTMuMiAzLjIgMCAwIDEtMy4xOTUtMy4wMThMNCAxNi44MnYtMWExLjIgMS4yIDAgMCAwLS4yNTgtLjc0M2wtLjA5LS4xbC0uNjk3LS42OThhMy4yIDMuMiAwIDAgMS0uMTQ3LTQuMzgybC4xNDUtLjE1NGwuNjk4LS42OThhMS4yIDEuMiAwIDAgMCAuMzQxLS43MUw0IDguMnYtMWwuMDA1LS4xODJhMy4yIDMuMiAwIDAgMSAzLjAxMy0zLjAxM0w3LjIgNGgxYTEuMiAxLjIgMCAwIDAgLjc0My0uMjU4bC4xLS4wOWwuNjk4LS42OTdhMy4yIDMuMiAwIDAgMSAyLjI2OS0uOTQ0bTMuNjk3IDcuMjgyYTEgMSAwIDAgMC0xLjQxNCAwTDExIDEyLjU4NWwtMS4yOTMtMS4yOTJsLS4wOTQtLjA4M2ExIDEgMCAwIDAtMS4zMiAxLjQ5N2wyIDJsLjA5NC4wODNhMSAxIDAgMCAwIDEuMzItLjA4M2w0LTRsLjA4My0uMDk0YTEgMSAwIDAgMC0uMDgzLTEuMzIiLz48L2c+PC9zdmc+Cg=='
WHERE id = '019b4000-3000-7000-8000-000000000002'
  AND logo = ''
  AND logo_dark = ''
  AND NOT EXISTS (
      SELECT 1 FROM appstore.plugin_definitions
      WHERE appstore.plugin_definitions.plugin_id = appstore.plugins.id
        AND appstore.plugin_definitions.published IS NOT NULL
  );

-- Plugin-Category associations
WITH seeded_categories (plugin_id, category_id) AS (VALUES
    -- Grafana Alloy -> Observability
    ('019b4000-3000-7000-8000-000000000001', '019b4000-4000-7000-8000-000000000001'),
    -- cert-manager -> Security
    ('019b4000-3000-7000-8000-000000000002', '019b4000-4000-7000-8000-000000000002'),
    -- CloudNativePG -> Database
    ('019b4000-3000-7000-8000-000000000003', '019b4000-4000-7000-8000-000000000004'),
    -- ECK operator -> Database
    ('019b4000-3000-7000-8000-000000000004', '019b4000-4000-7000-8000-000000000004'),
    -- Grafana -> Observability
    ('019b4000-3000-7000-8000-000000000005', '019b4000-4000-7000-8000-000000000001'),
    -- Istio Gateway -> Networking
    ('019b4000-3000-7000-8000-000000000006', '019b4000-4000-7000-8000-000000000003'),
    -- Istio -> Networking
    ('019b4000-3000-7000-8000-000000000007', '019b4000-4000-7000-8000-000000000003'),
    -- Keycloak -> Identity
    ('019b4000-3000-7000-8000-000000000008', '019b4000-4000-7000-8000-000000000005'),
    -- Grafana Loki -> Observability
    ('019b4000-3000-7000-8000-000000000009', '019b4000-4000-7000-8000-000000000001'),
    -- Grafana Mimir -> Observability
    ('019b4000-3000-7000-8000-00000000000a', '019b4000-4000-7000-8000-000000000001'),
    -- Pinniped -> Identity
    ('019b4000-3000-7000-8000-00000000000b', '019b4000-4000-7000-8000-000000000005'),
    -- Sealed Secrets -> Security
    ('019b4000-3000-7000-8000-00000000000c', '019b4000-4000-7000-8000-000000000002'),
    -- Grafana Tempo -> Observability
    ('019b4000-3000-7000-8000-00000000000d', '019b4000-4000-7000-8000-000000000001'),
    -- Gateway API (Envoy Gateway) -> Networking
    ('019b4000-3000-7000-8000-000000000010', '019b4000-4000-7000-8000-000000000003'),
    -- Ceph Storage (Rook) -> Storage
    ('019b4000-3000-7000-8000-000000000011', '019b4000-4000-7000-8000-000000000006')
)
INSERT INTO appstore.categories_plugins (plugin_id, category_id)
SELECT seeded_categories.plugin_id::uuid, seeded_categories.category_id::uuid
FROM seeded_categories
WHERE NOT EXISTS (
    SELECT 1 FROM appstore.plugin_definitions
    WHERE appstore.plugin_definitions.plugin_id = seeded_categories.plugin_id::uuid
      AND appstore.plugin_definitions.published IS NOT NULL
)
ON CONFLICT (plugin_id, category_id) DO NOTHING;

-- cert-manager carries the lowercase "certificates" tag below, not this one;
-- drop the edge while the seed still owns the listing.
DELETE FROM appstore.plugins_tags
WHERE appstore.plugins_tags.plugin_id = '019b4000-3000-7000-8000-000000000002'
  AND appstore.plugins_tags.tag_id = '019b4000-5000-7000-8000-000000000004'
  AND NOT EXISTS (
      SELECT 1 FROM appstore.plugin_definitions
      WHERE appstore.plugin_definitions.plugin_id = appstore.plugins_tags.plugin_id
        AND appstore.plugin_definitions.published IS NOT NULL
  );

-- Plugin-Tag associations
WITH seeded_tags (plugin_id, tag_id) AS (VALUES
    -- Grafana Alloy: Metrics, Logging, Tracing, Grafana stack
    ('019b4000-3000-7000-8000-000000000001', '019b4000-5000-7000-8000-000000000001'),
    ('019b4000-3000-7000-8000-000000000001', '019b4000-5000-7000-8000-000000000002'),
    ('019b4000-3000-7000-8000-000000000001', '019b4000-5000-7000-8000-000000000003'),
    ('019b4000-3000-7000-8000-000000000001', '019b4000-5000-7000-8000-00000000000a'),
    -- CloudNativePG: PostgreSQL
    ('019b4000-3000-7000-8000-000000000003', '019b4000-5000-7000-8000-000000000006'),
    -- ECK operator: Elasticsearch
    ('019b4000-3000-7000-8000-000000000004', '019b4000-5000-7000-8000-000000000007'),
    -- Grafana: Metrics, Logging, Tracing, Grafana stack
    ('019b4000-3000-7000-8000-000000000005', '019b4000-5000-7000-8000-000000000001'),
    ('019b4000-3000-7000-8000-000000000005', '019b4000-5000-7000-8000-000000000002'),
    ('019b4000-3000-7000-8000-000000000005', '019b4000-5000-7000-8000-000000000003'),
    ('019b4000-3000-7000-8000-000000000005', '019b4000-5000-7000-8000-00000000000a'),
    -- Istio Gateway: Service mesh
    ('019b4000-3000-7000-8000-000000000006', '019b4000-5000-7000-8000-000000000005'),
    -- Istio: Service mesh
    ('019b4000-3000-7000-8000-000000000007', '019b4000-5000-7000-8000-000000000005'),
    -- Keycloak: Authentication
    ('019b4000-3000-7000-8000-000000000008', '019b4000-5000-7000-8000-000000000008'),
    -- Grafana Loki: Logging, Grafana stack
    ('019b4000-3000-7000-8000-000000000009', '019b4000-5000-7000-8000-000000000002'),
    ('019b4000-3000-7000-8000-000000000009', '019b4000-5000-7000-8000-00000000000a'),
    -- Grafana Mimir: Metrics, Grafana stack
    ('019b4000-3000-7000-8000-00000000000a', '019b4000-5000-7000-8000-000000000001'),
    ('019b4000-3000-7000-8000-00000000000a', '019b4000-5000-7000-8000-00000000000a'),
    -- Pinniped: Authentication
    ('019b4000-3000-7000-8000-00000000000b', '019b4000-5000-7000-8000-000000000008'),
    -- Sealed Secrets: Secrets
    ('019b4000-3000-7000-8000-00000000000c', '019b4000-5000-7000-8000-000000000009'),
    -- Grafana Tempo: Tracing, Grafana stack
    ('019b4000-3000-7000-8000-00000000000d', '019b4000-5000-7000-8000-000000000003'),
    ('019b4000-3000-7000-8000-00000000000d', '019b4000-5000-7000-8000-00000000000a')
)
INSERT INTO appstore.plugins_tags (plugin_id, tag_id)
SELECT seeded_tags.plugin_id::uuid, seeded_tags.tag_id::uuid
FROM seeded_tags
WHERE NOT EXISTS (
    SELECT 1 FROM appstore.plugin_definitions
    WHERE appstore.plugin_definitions.plugin_id = seeded_tags.plugin_id::uuid
      AND appstore.plugin_definitions.published IS NOT NULL
)
ON CONFLICT (plugin_id, tag_id) DO NOTHING;

-- cert-manager: certificates, tls, security, looked up by name (see above).
INSERT INTO appstore.plugins_tags (plugin_id, tag_id)
SELECT '019b4000-3000-7000-8000-000000000002'::uuid, appstore.tags.id
FROM appstore.tags
WHERE appstore.tags.name IN ('certificates', 'tls', 'security')
  AND appstore.tags.deleted IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM appstore.plugin_definitions
      WHERE appstore.plugin_definitions.plugin_id = '019b4000-3000-7000-8000-000000000002'::uuid
        AND appstore.plugin_definitions.published IS NOT NULL
  )
ON CONFLICT (plugin_id, tag_id) DO NOTHING;

-- Test data for presets
INSERT INTO appstore.presets (id, name, description) VALUES
    ('019b4000-4000-7000-8000-000000000001', 'Haven+', 'Full Haven+ stack with all plugins enabled'),
    ('019b4000-4000-7000-8000-000000000002', 'Observability', 'Monitoring and logging stack')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description;

-- Haven+ preset: all plugins
INSERT INTO appstore.preset_plugins (preset_id, plugin_id) VALUES
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000001'), -- Grafana Alloy
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000002'), -- cert-manager
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000003'), -- CloudNativePG
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000004'), -- ECK operator
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000005'), -- Grafana
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000006'), -- Istio Gateway
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000007'), -- Istio
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000008'), -- Keycloak
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000009'), -- Grafana Loki
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-00000000000a'), -- Grafana Mimir
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-00000000000b'), -- Pinniped
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-00000000000c'), -- Sealed Secrets
    ('019b4000-4000-7000-8000-000000000001', '019b4000-3000-7000-8000-00000000000d') -- Grafana Tempo
ON CONFLICT (preset_id, plugin_id) DO NOTHING;

-- Observability preset: Grafana, Grafana Loki, Grafana Mimir, Grafana Tempo, Grafana Alloy
INSERT INTO appstore.preset_plugins (preset_id, plugin_id) VALUES
    ('019b4000-4000-7000-8000-000000000002', '019b4000-3000-7000-8000-000000000001'), -- Grafana Alloy
    ('019b4000-4000-7000-8000-000000000002', '019b4000-3000-7000-8000-000000000005'), -- Grafana
    ('019b4000-4000-7000-8000-000000000002', '019b4000-3000-7000-8000-000000000009'), -- Grafana Loki
    ('019b4000-4000-7000-8000-000000000002', '019b4000-3000-7000-8000-00000000000a'), -- Grafana Mimir
    ('019b4000-4000-7000-8000-000000000002', '019b4000-3000-7000-8000-00000000000d') -- Grafana Tempo
ON CONFLICT (preset_id, plugin_id) DO NOTHING;

-- Documentation links (using 019b4000-6000-7000-8000-* prefix for doc link IDs)
INSERT INTO appstore.plugin_documentation_links (id, plugin_id, title, url_name, url) VALUES
    -- Alloy documentation
    ('019b4000-6000-7000-8000-000000000001', '019b4000-3000-7000-8000-000000000001', 'Documentation', 'Official documentation', 'https://grafana.com/docs/alloy/latest/'),
    ('019b4000-6000-7000-8000-000000000002', '019b4000-3000-7000-8000-000000000001', 'Getting Started', 'Get started guide', 'https://grafana.com/docs/alloy/latest/get-started/'),
    ('019b4000-6000-7000-8000-000000000003', '019b4000-3000-7000-8000-000000000001', 'Configuration Reference', 'Configuration reference', 'https://grafana.com/docs/alloy/latest/reference/'),

    -- Cert-manager documentation
    ('019b4000-6000-7000-8000-000000000010', '019b4000-3000-7000-8000-000000000002', 'Documentation', 'Official documentation', 'https://cert-manager.io/docs/'),
    ('019b4000-6000-7000-8000-000000000011', '019b4000-3000-7000-8000-000000000002', 'Installation Guide', 'Installation guide', 'https://cert-manager.io/docs/installation/'),
    ('019b4000-6000-7000-8000-000000000012', '019b4000-3000-7000-8000-000000000002', 'Issuer Configuration', 'Issuer configuration', 'https://cert-manager.io/docs/configuration/'),

    -- CloudNativePG documentation
    ('019b4000-6000-7000-8000-000000000020', '019b4000-3000-7000-8000-000000000003', 'Documentation', 'Official documentation', 'https://cloudnative-pg.io/documentation/'),
    ('019b4000-6000-7000-8000-000000000021', '019b4000-3000-7000-8000-000000000003', 'Quickstart', 'Quickstart guide', 'https://cloudnative-pg.io/documentation/current/quickstart/'),
    ('019b4000-6000-7000-8000-000000000022', '019b4000-3000-7000-8000-000000000003', 'Architecture', 'Architecture overview', 'https://cloudnative-pg.io/documentation/current/architecture/'),

    -- ECK-operator documentation
    ('019b4000-6000-7000-8000-000000000030', '019b4000-3000-7000-8000-000000000004', 'Documentation', 'Official documentation', 'https://www.elastic.co/guide/en/cloud-on-k8s/current/index.html'),
    ('019b4000-6000-7000-8000-000000000031', '019b4000-3000-7000-8000-000000000004', 'Quickstart', 'Quickstart guide', 'https://www.elastic.co/guide/en/cloud-on-k8s/current/k8s-quickstart.html'),

    -- Grafana documentation
    ('019b4000-6000-7000-8000-000000000040', '019b4000-3000-7000-8000-000000000005', 'Documentation', 'Official documentation', 'https://grafana.com/docs/grafana/latest/'),
    ('019b4000-6000-7000-8000-000000000041', '019b4000-3000-7000-8000-000000000005', 'Getting Started', 'Get started guide', 'https://grafana.com/docs/grafana/latest/getting-started/'),
    ('019b4000-6000-7000-8000-000000000042', '019b4000-3000-7000-8000-000000000005', 'Dashboards', 'Dashboard documentation', 'https://grafana.com/docs/grafana/latest/dashboards/'),

    -- Istio-gateway documentation
    ('019b4000-6000-7000-8000-000000000050', '019b4000-3000-7000-8000-000000000006', 'Gateway Documentation', 'Gateway documentation', 'https://istio.io/latest/docs/tasks/traffic-management/ingress/ingress-control/'),
    ('019b4000-6000-7000-8000-000000000051', '019b4000-3000-7000-8000-000000000006', 'Gateway API', 'Gateway API guide', 'https://istio.io/latest/docs/tasks/traffic-management/ingress/gateway-api/'),

    -- Istio documentation
    ('019b4000-6000-7000-8000-000000000060', '019b4000-3000-7000-8000-000000000007', 'Documentation', 'Official documentation', 'https://istio.io/latest/docs/'),
    ('019b4000-6000-7000-8000-000000000061', '019b4000-3000-7000-8000-000000000007', 'Getting Started', 'Get started guide', 'https://istio.io/latest/docs/setup/getting-started/'),
    ('019b4000-6000-7000-8000-000000000062', '019b4000-3000-7000-8000-000000000007', 'Traffic Management', 'Traffic management concepts', 'https://istio.io/latest/docs/concepts/traffic-management/'),

    -- Keycloak documentation
    ('019b4000-6000-7000-8000-000000000070', '019b4000-3000-7000-8000-000000000008', 'Documentation', 'Official documentation', 'https://www.keycloak.org/documentation'),
    ('019b4000-6000-7000-8000-000000000071', '019b4000-3000-7000-8000-000000000008', 'Getting Started', 'Kubernetes quickstart', 'https://www.keycloak.org/getting-started/getting-started-kube'),
    ('019b4000-6000-7000-8000-000000000072', '019b4000-3000-7000-8000-000000000008', 'Admin Guide', 'Server administration guide', 'https://www.keycloak.org/docs/latest/server_admin/'),

    -- Loki documentation
    ('019b4000-6000-7000-8000-000000000080', '019b4000-3000-7000-8000-000000000009', 'Documentation', 'Official documentation', 'https://grafana.com/docs/loki/latest/'),
    ('019b4000-6000-7000-8000-000000000081', '019b4000-3000-7000-8000-000000000009', 'Getting Started', 'Get started guide', 'https://grafana.com/docs/loki/latest/get-started/'),
    ('019b4000-6000-7000-8000-000000000082', '019b4000-3000-7000-8000-000000000009', 'LogQL Reference', 'LogQL query reference', 'https://grafana.com/docs/loki/latest/logql/'),

    -- Mimir documentation
    ('019b4000-6000-7000-8000-000000000090', '019b4000-3000-7000-8000-00000000000a', 'Documentation', 'Official documentation', 'https://grafana.com/docs/mimir/latest/'),
    ('019b4000-6000-7000-8000-000000000091', '019b4000-3000-7000-8000-00000000000a', 'Getting Started', 'Get started guide', 'https://grafana.com/docs/mimir/latest/get-started/'),
    ('019b4000-6000-7000-8000-000000000092', '019b4000-3000-7000-8000-00000000000a', 'Architecture', 'Architecture reference', 'https://grafana.com/docs/mimir/latest/references/architecture/'),

    -- Pinniped documentation
    ('019b4000-6000-7000-8000-0000000000a0', '019b4000-3000-7000-8000-00000000000b', 'Documentation', 'Official documentation', 'https://pinniped.dev/docs/'),
    ('019b4000-6000-7000-8000-0000000000a1', '019b4000-3000-7000-8000-00000000000b', 'Getting Started', 'How-to guides', 'https://pinniped.dev/docs/howto/'),
    ('019b4000-6000-7000-8000-0000000000a2', '019b4000-3000-7000-8000-00000000000b', 'Architecture', 'Architecture overview', 'https://pinniped.dev/docs/background/architecture/'),

    -- Sealed-secrets documentation
    ('019b4000-6000-7000-8000-0000000000b0', '019b4000-3000-7000-8000-00000000000c', 'Documentation', 'GitHub README', 'https://github.com/bitnami-labs/sealed-secrets#readme'),
    ('019b4000-6000-7000-8000-0000000000b1', '019b4000-3000-7000-8000-00000000000c', 'Installation', 'Installation instructions', 'https://github.com/bitnami-labs/sealed-secrets#installation'),

    -- Tempo documentation
    ('019b4000-6000-7000-8000-0000000000c0', '019b4000-3000-7000-8000-00000000000d', 'Documentation', 'Official documentation', 'https://grafana.com/docs/tempo/latest/'),
    ('019b4000-6000-7000-8000-0000000000c1', '019b4000-3000-7000-8000-00000000000d', 'Getting Started', 'Get started guide', 'https://grafana.com/docs/tempo/latest/getting-started/'),
    ('019b4000-6000-7000-8000-0000000000c2', '019b4000-3000-7000-8000-00000000000d', 'TraceQL Reference', 'TraceQL query reference', 'https://grafana.com/docs/tempo/latest/traceql/')
ON CONFLICT (id) DO UPDATE SET
    plugin_id = EXCLUDED.plugin_id,
    title = EXCLUDED.title,
    url_name = EXCLUDED.url_name,
    url = EXCLUDED.url
WHERE NOT EXISTS (
    SELECT 1 FROM appstore.plugin_definitions
    WHERE appstore.plugin_definitions.plugin_id = EXCLUDED.plugin_id
      AND appstore.plugin_definitions.published IS NOT NULL
);
