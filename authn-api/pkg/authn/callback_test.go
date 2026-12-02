package authn

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fundament-oss/fundament/authn-api/pkg/authnhttp"
)

// TestHandleCallback_Rejections runs /callback through the generated router,
// so the query parameters bind as the OpenAPI document declares them.
func TestHandleCallback_Rejections(t *testing.T) {
	server := loginServer()
	mux := http.NewServeMux()
	_ = authnhttp.HandlerWithOptions(server, authnhttp.StdHTTPServerOptions{
		BaseRouter:       mux,
		ErrorHandlerFunc: server.HandleRequestError,
	})

	tests := map[string]struct {
		query     string
		wantError string
	}{
		"provider error without code": {
			query:     "?error=access_denied&error_description=User+cancelled&state=abc",
			wantError: "Authentication failed: User cancelled",
		},
		"no code": {
			query:     "?state=abc",
			wantError: "Missing authorization code",
		},
		"empty state": {
			query:     "?code=xyz&state=",
			wantError: "Missing state",
		},
		"no state": {
			query:     "?code=xyz",
			wantError: "Query argument state is required, but not found",
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/callback"+tt.query, http.NoBody)
			mux.ServeHTTP(recorder, request)

			assert.Equal(t, http.StatusBadRequest, recorder.Code)
			assert.Equal(t, "application/json", recorder.Header().Get("Content-Type"))
			var body authnhttp.ErrorResponse
			require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
			assert.Equal(t, tt.wantError, body.Error)
		})
	}
}
