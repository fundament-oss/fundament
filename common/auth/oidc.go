package auth

import "github.com/coreos/go-oidc/v3/oidc"

// OIDCSigningAlgs are the ID token signature algorithms that FUN-25 allows from the
// identity provider: RSA and ECDSA P-384. ES256 (P-256), ES512 (P-521) and EdDSA are
// left out. go-oidc does not check the RSA key size: the provider's key must have at
// least 3072 bits, which the cryptography inventory tracks.
var OIDCSigningAlgs = []string{
	oidc.RS256, oidc.RS384, oidc.RS512,
	oidc.PS256, oidc.PS384, oidc.PS512,
	oidc.ES384,
}
