package controller

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	pluginsv1 "github.com/fundament-oss/fundament/plugin-controller/pkg/api/v1"
	"github.com/fundament-oss/fundament/plugin-sdk/pluginruntime/metadata/proto/gen/v1/pluginmetadatav1connect"
)

func TestCapPluginMessage_KeepsShortMessage(t *testing.T) {
	t.Parallel()

	assert.Equal(t, "database not ready", capPluginMessage("database not ready"))
	assert.Empty(t, capPluginMessage(""))
}

func TestCapPluginMessage_KeepsMessageAtLimit(t *testing.T) {
	t.Parallel()

	message := strings.Repeat("a", maxPluginMessageBytes)
	assert.Equal(t, message, capPluginMessage(message))
}

func TestCapPluginMessage_CutsLongMessage(t *testing.T) {
	t.Parallel()

	got := capPluginMessage(strings.Repeat("a", maxPluginMessageBytes+1))

	assert.LessOrEqual(t, len(got), maxPluginMessageBytes)
	assert.True(t, strings.HasSuffix(got, pluginMessageTruncated))
}

// A cut that lands inside a multi-byte rune moves back to its start, so the
// message stays valid UTF-8 for the apiserver and the console.
func TestCapPluginMessage_CutsOnRuneBoundary(t *testing.T) {
	t.Parallel()

	got := capPluginMessage(strings.Repeat("é", maxPluginMessageBytes))

	assert.True(t, utf8.ValidString(got))
	assert.LessOrEqual(t, len(got), maxPluginMessageBytes)
	assert.True(t, strings.HasSuffix(got, pluginMessageTruncated))
}

// A plugin that has been up and now fails its status call reports that call's
// error, which can carry text of its own choosing: it is held to the same
// bound as what the plugin reports about itself.
func TestStatusPoller_UnreachableMessageIsCapped(t *testing.T) {
	t.Parallel()

	reader := fake.NewClientBuilder().WithScheme(newTestScheme()).Build()
	huge := strings.Repeat("x", 10*maxPluginMessageBytes)
	poller := newStatusPoller(reader).WithClient(&http.Client{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return nil, errors.New(huge)
		}),
	})
	cr := testCR()
	runningOnGeneration(1)(cr)

	got, reachable := poller.poll(context.Background(), cr)

	assert.False(t, reachable)
	assert.Equal(t, pluginsv1.PluginPhaseDegraded, got.Phase)
	assert.True(t, strings.HasPrefix(got.Message, "plugin not reachable"))
	assert.LessOrEqual(t, len(got.Message), maxPluginMessageBytes)
}

// An unknown phase is quoted in the status message, and the phase is the
// plugin's own text: it is held to the same bound.
func TestStatusPoller_UnknownPhaseMessageIsCapped(t *testing.T) {
	t.Parallel()

	reader := fake.NewClientBuilder().WithScheme(newTestScheme()).Build()
	_, handler := pluginmetadatav1connect.NewPluginMetadataServiceHandler(
		statusOnlyHandler{phase: strings.Repeat("x", 10*maxPluginMessageBytes)})
	poller := newStatusPoller(reader).WithClient(&http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			return rec.Result(), nil
		}),
	})

	got, reachable := poller.poll(context.Background(), testCR())

	assert.True(t, reachable)
	assert.Equal(t, pluginsv1.PluginPhaseDegraded, got.Phase)
	assert.True(t, strings.HasPrefix(got.Message, "unknown plugin phase"))
	assert.LessOrEqual(t, len(got.Message), maxPluginMessageBytes)
}
