# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Run Commands

```bash
# Run the service locally (from repo root)
just authn-api

# Or run directly
cd authn-api && JWT_SECRET=abc LISTEN_ADDR=:10100 go run ./cmd/fun-authn-api

# Lint Go code
cd authn-api && golangci-lint run ./...

# Generate protobuf code
cd authn-api/proto && buf generate

# Generate sqlc database code
cd authn-api/pkg/storage/sqlc && sqlc generate

# Generate all code (proto + sqlc) from repo root
just generate
```

## Required Services

- **PostgreSQL**: `just db` (runs on port 5432)
- **Dex OIDC provider**: `just dex` (runs on port 5556)

## Architecture

This is a Go authentication service using:
- **HTTP endpoints** for browser-facing auth flow (login, callback, refresh, logout)
- **Connect RPC** for service-to-service API (`GetUserInfo`)
- **OIDC** via coreos/go-oidc for external identity provider integration
- **JWT** for internal session tokens (HS256 signed)
- **Gorilla Sessions** for OAuth state management (CSRF protection + PKCE)
- **PostgreSQL** with pgx/v5 driver and sqlc for type-safe queries

### Key Files

- `cmd/fun-authn-api/main.go` - Server setup, OIDC provider initialization, HTTP routing
- `handler.go` - HTTP handlers for auth flow + RPC handler for GetUserInfo
- `auth.go` - AuthnServer struct, JWT generation/validation, cookie signing with HMAC-SHA256
- `pkg/session/session.go` - Gorilla Sessions wrapper for OAuth state + PKCE management
- `pkg/storage/storage.go` - PostgreSQL connection pool management
- `config/config.go` - Environment variable configuration

### Authentication Flow

1. User visits `/login` → state + PKCE verifier stored in session cookie → redirect to OIDC provider
2. OIDC provider authenticates user → redirects to `/callback` with code and state
3. `/callback` verifies state, exchanges code for tokens (with PKCE), creates/updates user in DB
4. JWT set in `fundament_auth` cookie → user redirected to frontend
5. Frontend can call `GetUserInfo` RPC (via cookie or Bearer token) to get user data

### Endpoints

**HTTP (browser auth):**
- `GET /login` - Initiates OIDC login flow (with PKCE)
- `GET /login/methods` - Tells the console's login page whether to show the password form and/or a "Log in" button for the identity provider
- `POST /login/password` - Direct password authentication via OIDC password grant (Dex only; 404 when `PASSWORD_LOGIN_ENABLED=false`)
- `GET /callback` - Handles OIDC redirect
- `POST /refresh` - Refreshes JWT token
- `POST /logout` - Clears the auth cookie, and returns the identity provider's end-session URL (`logout_url`, with the ID token kept in the `fundament_id_token` cookie as `id_token_hint`) when the provider advertises one, so the provider's session ends too
- `GET /openapi.json` - The OpenAPI 3.1 document of these HTTP endpoints, public with `Access-Control-Allow-Origin: *`. Source is `openapi.yaml`; `go generate` converts it to `pkg/authnhttp/openapi.gen.json`, which the binary embeds

**RPC (Connect):**
- `GetUserInfo` - Returns user info from valid JWT
- `TokenService/ExchangeToken` - API key → UserToken (15 min)
- `TokenService/MintPluginToken` - UserToken → PluginToken bound to a plugin installation
- `TokenService/ExchangeWorkloadToken` - projected ServiceAccount token of a shoot workload → WorkloadToken (`aud=fundament-workload`, ≤ 15 min), verified by TokenReview against the named cluster (FUN-22)

### Proto and Database Code Generation

- Proto files: `proto/authn/v1/authn.proto` → generates to `proto/gen/`
- SQL queries: `pkg/storage/sqlc/queries.sql` → generates to `pkg/storage/sqlc/db/`
- Schema source: `../db/fundament.sql`

## Environment Variables

Required: `JWT_SECRET`

Optional with defaults:
- `OIDC_ISSUER` (http://localhost:5556)
- `OIDC_DISCOVERY_URL` (defaults to OIDC_ISSUER) - Internal URL for OIDC discovery in k8s
- `OIDC_CLIENT_ID` (authn-api)
- `OIDC_CLIENT_SECRET` - for a confidential client (Fundament SSO / Keycloak); empty for Dex's public client
- `OIDC_SCOPES` (openid,profile,email,groups) - set it for an external provider, as the Helm chart does (`authnApi.oidc.scopes`, default openid,profile,email): Keycloak refuses `groups`, which it does not define
- `OIDC_DISPLAY_NAME` - name of the identity provider; non-empty turns on the console's "Log in" button, empty means no button
- `PASSWORD_LOGIN_ENABLED` (true) - serves `/login/password`; false with an external provider, which then needs `OIDC_DISPLAY_NAME`
- `OIDC_REDIRECT_URL` (https://authn.fundament.localhost:8443/callback)
- `FRONTEND_URL` (https://console.fundament.localhost:8443)
- `DATABASE_URL` (postgres://authn_api:password@localhost:5432/fundament)
- `LISTEN_ADDR` (:8080)
- `LOG_LEVEL` (info)
- `CORS_ALLOWED_ORIGINS` (http://localhost:5173,http://localhost:4200,https://console.fundament.localhost:8443)
- `PLUGIN_PROXY_INTERNAL_URL` (http://plugin-proxy:8081) - plugin-proxy internal RPC URL, called by `MintPluginToken`
- `COOKIE_DOMAIN` (fundament.localhost)
- `COOKIE_SECURE` (false)
- `GARDENER_MODE` (mock) / `GARDENER_KUBECONFIG` - real mode verifies shoot workload tokens by TokenReview through Gardener (FUN-22)
- `PLUGIN_SANDBOX_KUBECONFIG` - kubeconfig of the local plugin sandbox cluster; when set and present, TokenReview runs there (without it and without Gardener or mock, every exchange is denied)
- `SHOOT_VERIFIER_MODE` (auto) - `mock` accepts HMAC mock tokens (`MOCK_SHOOT_SECRET`, default `mock-shoot-secret`) for the seeded cluster; tests only
- `LOCAL_CLUSTER_ID` / `LOCAL_ORGANIZATION_ID` - the one cluster the sandbox and mock verifiers answer for (default: seeded acme-corp cluster)
- `LOCAL_PLUGIN_CONTROLLER_SUBJECT` (system:serviceaccount:fundament:fundament-plugin-controller) - the plugin sandbox controller's ServiceAccount, allow-listed next to the fixed shoot one except in real Gardener mode
