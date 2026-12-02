package authnhttp

import (
	_ "embed"
	"net/http"
	"strconv"
)

// OpenAPIPath is where authn-api serves its OpenAPI document.
const OpenAPIPath = "/openapi.json"

// openAPIDocument is openapi.yaml converted to JSON by go generate.
//
//go:embed openapi.gen.json
var openAPIDocument []byte

// OpenAPIHandler serves the OpenAPI document of the HTTP endpoints to GET and
// HEAD, and answers other methods with 405. The document is public, so any
// origin may read it: a browser-based API viewer on another host can fetch it
// without credentials.
func OpenAPIHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(openAPIDocument)))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method == http.MethodHead {
			return
		}
		_, _ = w.Write(openAPIDocument)
	})
}
