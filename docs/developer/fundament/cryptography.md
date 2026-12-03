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
| UserToken, PluginToken, WorkloadToken and DCIM token | `authn-api`, `dcim-authn-api`, validated in `common/auth` and `plugin-sdk` | HS256 (HMAC-SHA256) with `JWT_SECRET` | OK, if `JWT_SECRET` has at least 256 bits of entropy. Nothing checks its length yet. The ML-DSA signing key that [FUN-17](/funs/fun-17) plans replaces it. |
| API keys | `authn-api`, [FUN-9](/funs/fun-9) | SHA-256 of the key; CRC32 as a typo check, not for security | OK |
| Plugin definition and icon digests | [FUN-19](/funs/fun-19) | SHA-256 | OK |
| TLS client to the shoots' observability ingresses | `organization-api/pkg/catrust` | Go 1.27 `crypto/tls`, which offers `X25519MLKEM768` by default; `MinVersion` is TLS 1.3 | OK |
| ID token check | `authn-api`, `dcim-authn-api`, with `common/auth/oidc.go` | Accepts RSA (RS256 to PS512) and ES384 only; not ES256, ES512 or EdDSA | OK. The RSA key size depends on the identity provider, see below. |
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
| PostgreSQL connections | The database operator | | Check |
| SSH to shoot nodes, if SSH access is enabled | Gardener generates the key pair | | Check the key type: FUN-25 asks for `ssh-mldsa44-ed25519`, or RSA 3072 or ECDSA P-384 as interim |

## Local development

`mkcert` signs the local certificates (see [Getting started](./getting-started.md)
and [Test environment](./test-env.md)). Its keys protect nothing outside your
machine, so they are out of scope. The same goes for the load test's TLS client
in `e2e/load/seed.go` (TLS 1.2 minimum) and for `just test-env ssh`.
