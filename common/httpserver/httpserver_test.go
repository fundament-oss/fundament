package httpserver

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testReadTimeout = 200 * time.Millisecond

type protocol struct {
	name   string
	client func() *http.Client
}

func protocols() []protocol {
	h1 := new(http.Protocols)
	h1.SetHTTP1(true)
	h2c := new(http.Protocols)
	h2c.SetUnencryptedHTTP2(true)

	return []protocol{
		{"http1", func() *http.Client { return &http.Client{Transport: &http.Transport{Protocols: h1}} }},
		{"h2c", func() *http.Client { return &http.Client{Transport: &http.Transport{Protocols: h2c}} }},
	}
}

// serve starts a server from New with a short ReadTimeout and returns its
// host:port.
func serve(t *testing.T, handler http.Handler) string {
	t.Helper()

	ts := httptest.NewUnstartedServer(handler)
	ts.Config = New("", handler)
	ts.Config.ReadTimeout = testReadTimeout
	ts.Start()
	t.Cleanup(ts.Close)
	return ts.Listener.Addr().String()
}

func TestNew(t *testing.T) {
	srv := New(":0", http.NotFoundHandler())

	assert.Equal(t, ReadHeaderTimeout, srv.ReadHeaderTimeout)
	assert.Equal(t, ReadTimeout, srv.ReadTimeout)
	assert.Equal(t, IdleTimeout, srv.IdleTimeout)
	assert.Zero(t, srv.WriteTimeout, "WriteTimeout would end streaming responses")
	assert.True(t, srv.Protocols.HTTP1())
	assert.True(t, srv.Protocols.UnencryptedHTTP2())
}

// A client that stops sending halfway through the body loses the request
// instead of pinning what the handler has buffered.
func TestReadTimeoutCutsStalledBody(t *testing.T) {
	for _, p := range protocols() {
		t.Run(p.name, func(t *testing.T) {
			readErr := make(chan error, 1)
			addr := serve(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				_, err := io.ReadAll(r.Body)
				readErr <- err
			}))

			body, stall := io.Pipe()
			t.Cleanup(func() { _ = stall.Close() })
			go func() { _, _ = stall.Write([]byte("partial")) }()

			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+addr, body)
			require.NoError(t, err)
			go func() { _, _ = p.client().Do(req) }() //nolint:bodyclose // the server never answers

			select {
			case err := <-readErr:
				require.Error(t, err)
			case <-time.After(10 * testReadTimeout):
				t.Fatal("body read still blocked after ReadTimeout")
			}
		})
	}
}

// A handler that has read its body keeps streaming long past ReadTimeout.
func TestReadTimeoutSparesStreamingResponse(t *testing.T) {
	for _, p := range protocols() {
		for _, method := range []string{http.MethodGet, http.MethodPost} {
			t.Run(p.name+"/"+method, func(t *testing.T) {
				addr := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if _, err := io.ReadAll(r.Body); !assert.NoError(t, err) {
						return
					}
					for range 5 {
						time.Sleep(testReadTimeout)
						if !assert.NoError(t, r.Context().Err(), "request context cancelled while streaming") {
							return
						}
						_, _ = w.Write([]byte("x"))
						_ = http.NewResponseController(w).Flush()
					}
				}))

				var body io.Reader
				if method == http.MethodPost {
					body = strings.NewReader("request")
				}
				req, err := http.NewRequestWithContext(t.Context(), method, "http://"+addr, body)
				require.NoError(t, err)
				res, err := p.client().Do(req)
				require.NoError(t, err)
				defer func() { _ = res.Body.Close() }()

				got, err := io.ReadAll(res.Body)
				require.NoError(t, err)
				assert.Equal(t, "xxxxx", string(got))
			})
		}
	}
}

// An upgraded connection, like kubectl exec through kube-api-proxy, stays
// usable past ReadTimeout.
func TestReadTimeoutSparesUpgradedConnection(t *testing.T) {
	addr := serve(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		conn, rw, err := http.NewResponseController(w).Hijack()
		if !assert.NoError(t, err) {
			return
		}
		defer func() { _ = conn.Close() }()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n")
		_ = rw.Flush()

		// Echo one line sent after ReadTimeout has passed.
		line, err := rw.ReadString('\n')
		if !assert.NoError(t, err) {
			return
		}
		_, _ = rw.WriteString(line)
		_ = rw.Flush()
	}))

	conn, err := new(net.Dialer).DialContext(t.Context(), "tcp", addr)
	require.NoError(t, err)
	defer func() { _ = conn.Close() }()
	_, err = conn.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n"))
	require.NoError(t, err)

	br := bufio.NewReader(conn)
	res, err := http.ReadResponse(br, nil)
	require.NoError(t, err)
	defer func() { _ = res.Body.Close() }()
	require.Equal(t, http.StatusSwitchingProtocols, res.StatusCode)

	time.Sleep(3 * testReadTimeout)
	_, err = conn.Write([]byte("still here\n"))
	require.NoError(t, err)
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))
	echo, err := br.ReadString('\n')
	require.NoError(t, err)
	assert.Equal(t, "still here\n", echo)
}
