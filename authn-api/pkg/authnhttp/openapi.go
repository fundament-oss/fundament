package authnhttp

import (
	_ "embed"
	"net/http"
)

// OpenAPIPath is where authn-api serves its OpenAPI document.
const OpenAPIPath = "/openapi.json"

// openAPIDocument is openapi.yaml converted to JSON by go generate.
//
//go:embed openapi.gen.json
var openAPIDocument []byte

// OpenAPIHandler serves the OpenAPI document of the HTTP endpoints. The
// document is public, so any origin may read it: a browser-based API viewer
// on another host can fetch it without credentials.
func OpenAPIHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write(openAPIDocument)
	})
}
