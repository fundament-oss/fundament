package main

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/rs/cors"
	"github.com/stretchr/testify/assert"

	"github.com/fundament-oss/fundament/authn-api/pkg/authnhttp"
)

func TestRootHandlerServesOpenAPIToAnyOrigin(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /login/methods", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	handler := rootHandler(mux, cors.New(cors.Options{
		AllowedOrigins:   []string{"https://console.example"},
		AllowCredentials: true,
	}))

	request := func(method, path, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(t.Context(), method, path, nil)
		req.Header.Set("Origin", origin)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	t.Run("document from another origin", func(t *testing.T) {
		rec := request(http.MethodGet, authnhttp.OpenAPIPath, "https://viewer.example")
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
		assert.Equal(t, "*", rec.Header().Get("Access-Control-Allow-Origin"))
		assert.Empty(t, rec.Header().Get("Access-Control-Allow-Credentials"))
	})

	t.Run("document from the console origin", func(t *testing.T) {
		rec := request(http.MethodGet, authnhttp.OpenAPIPath, "https://console.example")
		assert.Equal(t, "*", rec.Header().Get("Access-Control-Allow-Origin"))
		assert.Empty(t, rec.Header().Get("Access-Control-Allow-Credentials"))
	})

	t.Run("other paths keep the console CORS policy", func(t *testing.T) {
		rec := request(http.MethodGet, "/login/methods", "https://viewer.example")
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Empty(t, rec.Header().Get("Access-Control-Allow-Origin"))

		rec = request(http.MethodGet, "/login/methods", "https://console.example")
		assert.Equal(t, "https://console.example", rec.Header().Get("Access-Control-Allow-Origin"))
		assert.Equal(t, "true", rec.Header().Get("Access-Control-Allow-Credentials"))
	})

	t.Run("document is read-only", func(t *testing.T) {
		rec := request(http.MethodPost, authnhttp.OpenAPIPath, "https://viewer.example")
		assert.Equal(t, http.StatusMethodNotAllowed, rec.Code)
		assert.Equal(t, "GET, HEAD", rec.Header().Get("Allow"))
	})

	t.Run("HEAD gets the headers of GET without the document", func(t *testing.T) {
		get := request(http.MethodGet, authnhttp.OpenAPIPath, "https://viewer.example")
		head := request(http.MethodHead, authnhttp.OpenAPIPath, "https://viewer.example")
		assert.Equal(t, http.StatusOK, head.Code)
		assert.Equal(t, get.Header(), head.Header())
		assert.Equal(t, strconv.Itoa(get.Body.Len()), head.Header().Get("Content-Length"))
		assert.Empty(t, head.Body.Bytes())
	})
}
