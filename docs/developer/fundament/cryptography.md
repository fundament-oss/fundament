---
title: Cryptography inventory
sidebar:
  label: Cryptography inventory
  order: 5
---

This page lists every place where Fundament uses or depends on cryptography,
with the algorithm and how it compares to the rules in
[FUN-25 Post-quantum cryptography](/funs/fun-25).
A change that adds a use of cryptography adds a row here.

In short: Fundament's own tokens and hashes are symmetric and not affected.
What needs work is TLS at the Gateway, and the signatures that other projects
make for us, where ML-DSA does not exist yet.

## Status

- **OK**: meets the "Required" column of FUN-25.
- **Interim**: uses the "Interim" column, with the reason in the row.
- **Action**: does not meet FUN-25 yet.
- **Check**: not verified yet.

## Fundament's own cryptography

| Use | Where | Algorithm | Status |
| --- | --- | --- | --- |
| UserToken, PluginToken, WorkloadToken and DCIM token | `authn-api`, `dcim-authn-api`, validated in `common/auth` and `plugin-sdk` | HS256 (HMAC-SHA256) with `JWT_SECRET` | Action: FUN-25 requires at least 256 bits of entropy, but the services only check that `JWT_SECRET` is not empty. Until they check its length, the deployment must set a random secret of at least 32 bytes. The ML-DSA signing key that [FUN-17](/funs/fun-17) plans replaces it. |
| OAuth state cookie | `authn-api/pkg/authn/session.go` | gorilla/sessions: HMAC-SHA256 with `JWT_SECRET`, not encrypted | As for the tokens above |
| OAuth state cookie | `dcim-authn-api/pkg/dcimauthn/session.go` | gorilla/sessions: HMAC-SHA256 and AES-256-CTR, with keys derived from `JWT_SECRET` by HKDF-SHA256 | As for the tokens above |
| API keys | `authn-api`, [FUN-9](/funs/fun-9) | SHA-256 of the key; CRC32 as a typo check, not for security | OK |
| Plugin definition and icon digests | [FUN-19](/funs/fun-19) | SHA-256 | OK |
| TLS client to the shoots' observability ingresses | `organization-api/pkg/catrust` | Go 1.27 `crypto/tls`, which offers `X25519MLKEM768` by default; `MinVersion` is TLS 1.3 | Check: if an ingress has no ML-KEM, Go falls back to `X25519` or `secp256r1`, which FUN-25 does not allow on their own. Once the ingresses are known to offer `X25519MLKEM768` or `secp384r1`, pin `CurvePreferences` to those. |
| ID token check | `authn-api`, `dcim-authn-api`, with `common/auth/oidc.go` | Accepts RSA (RS256 to PS512) and ES384 only; not ES256, ES512 or EdDSA | Check: go-oidc does not check the RSA key size, so this depends on the identity provider's key, see below |
| TLS clients to shoot API servers | `common/gardener` (kube-api-proxy, plugin-proxy, authn-api) | Go `crypto/tls` defaults: `X25519MLKEM768` when the server offers it | Check which group the shoot API servers negotiate |

## What Fundament depends on

| Use | Who controls it | Algorithm | Status |
| --- | --- | --- | --- |
| TLS for every public hostname | The Gateway owner, see the chart's [Gateway and HTTPS](https://github.com/fundament-oss/fundament/blob/master/charts/fundament/README.md#gateway-and-https) | Set on the Gateway | Action: TLS 1.3 with `X25519MLKEM768`, RSA 3072 or ECDSA P-384 certificates |
| Certificates for the public hostnames | The Gateway owner's ACME issuer | Depends on the issuer's `privateKey`; cert-manager's default is RSA 2048 | Interim at best: RSA 3072 or ECDSA P-384 until browsers accept ML-DSA |
| ID tokens from the identity provider | Keycloak (PoC and production), Dex (local) | RS256 by default | Check the realm key size: Keycloak generates RSA 2048 unless configured. Interim with RSA 3072 or more. |
| ServiceAccount tokens of the shoots | Gardener, verified through `TokenReview`, [FUN-22](/funs/fun-22) | RS256 with a key that Gardener generates | Interim: Kubernetes has no ML-DSA. Check the key size. |
| Shoot cluster CAs | Gardener | RSA | Interim: check the key size |
| Signature check on the Trivy image in CI | Aqua Security signs with Sigstore; we verify in `.github/workflows/image-scan.yml` | ECDSA P-256 (Fulcio certificate) | Interim exception: cosign's keyless signing has no ML-DSA or P-384 option |
| SLSA provenance, [ADR-0020](/adr/0020-supply-chain-security-certification) | Not built yet | | Must use an algorithm from FUN-25 |
| Tenant certificates from the cert-manager plugin | The tenant | The Certificate's `privateKey`; cert-manager's default is RSA 2048 | The plugin's README recommends RSA 3072 or ECDSA P-384 |
| PostgreSQL connections | The chart: CloudNativePG, with certificates from cert-manager | TLS 1.3 with `X25519MLKEM768`, and `secp384r1` as the only fallback (`db.postgresql.parameters.ssl_groups`). Clients verify the server with `sslmode=verify-full`, and the server refuses sessions without TLS. Certificates are RSA 3072 (`db.tls.privateKey`). | Key exchange OK. Certificates Interim: cert-manager cannot issue ML-DSA. |
| SSH to shoot nodes, if SSH access is enabled | Gardener generates the key pair | | Check the key type: FUN-25 asks for `ssh-mldsa44-ed25519`, or RSA 3072 or ECDSA P-384 as interim |

## Development and test tooling

| Use | Where | Algorithm | Status |
| --- | --- | --- | --- |
| SSH to the [test environment](./test-env.md), which can run on a Hetzner Cloud server | `test-env/host/lib.sh`, and `test-env/host/providers/hetzner.sh` for the install key | `ssh-ed25519` keys: one per instance, and on Hetzner an install key that nixos-anywhere uses | Action: switch both to `ecdsa-sha2-nistp384`, or `ssh-mldsa44-ed25519` with OpenSSH 10.6 |

`mkcert` signs the certificates of the local deployment and of the test
environment (see [Getting started](./getting-started.md)). They protect test
data only, so they are out of scope. So is the load test client in
`e2e/load/seed.go`: it trusts only the mkcert CA, so it can only reach a local
deployment. It requires TLS 1.3.
