package authnhttp_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fundament-oss/fundament/authn-api/pkg/authnhttp"
)

func TestOpenAPIHandler(t *testing.T) {
	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, authnhttp.OpenAPIPath, nil)
	rec := httptest.NewRecorder()

	authnhttp.OpenAPIHandler().ServeHTTP(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
	assert.Equal(t, "*", rec.Header().Get("Access-Control-Allow-Origin"))

	loader := openapi3.NewLoader()
	doc, err := loader.LoadFromData(rec.Body.Bytes())
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(doc.OpenAPI, "3.1"), "openapi field is %q", doc.OpenAPI)
	assert.Equal(t, "3.1", doc.OpenAPIMajorMinor())
	require.NoError(t, doc.Validate(loader.Context))

	for _, path := range []string{"/login", "/login/methods", "/login/password", "/callback", "/refresh", "/logout"} {
		assert.NotNil(t, doc.Paths.Find(path), "path %s", path)
	}
}
