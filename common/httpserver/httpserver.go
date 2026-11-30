// Package httpserver builds the http.Server every Fundament service listens
// with, so they all share the same timeouts.
package httpserver

import (
	"net/http"
	"time"
)

const (
	// ReadHeaderTimeout bounds how long a client may take to send the
	// request headers.
	ReadHeaderTimeout = 10 * time.Second

	// ReadTimeout bounds how long a client may take to send the headers and
	// body together. A Connect handler buffers up to its ReadMaxBytes before
	// auth runs, so without it a client that sends all but the last byte pins
	// that memory for as long as it keeps the connection open.
	//
	// It does not cut off streaming responses (TailLogs, the workload metrics
	// streams, kube-api-proxy watches): net/http lifts the deadline once the
	// body has been read, and an upgraded connection (kubectl exec) has none.
	ReadTimeout = 30 * time.Second

	// IdleTimeout closes a keep-alive connection that has no request in
	// flight.
	IdleTimeout = 2 * time.Minute
)

// New returns a server for handler on addr that speaks HTTP/1.1 and
// unencrypted HTTP/2, with the timeouts above. WriteTimeout stays unset: it
// would end streaming responses.
func New(addr string, handler http.Handler) *http.Server {
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true)

	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		Protocols:         protocols,
		ReadHeaderTimeout: ReadHeaderTimeout,
		ReadTimeout:       ReadTimeout,
		IdleTimeout:       IdleTimeout,
	}
}
