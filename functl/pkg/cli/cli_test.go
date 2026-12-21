package cli

import (
	"testing"

	"github.com/alecthomas/kong"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// An empty --url would leave FUNCTL_URL or the current context to select the
// installation without the user noticing.
func TestURLFlag_EmptyIsRefused(t *testing.T) {
	for _, args := range [][]string{{"--url", ""}, {"--url="}, {"--url", " "}} {
		var root CLI
		parser, err := kong.New(&root, kong.Vars{"sdk_version": "test"})
		require.NoError(t, err)
		_, err = parser.Parse(append(args, "version"))
		require.ErrorContains(t, err, "--url: must not be empty", args)
	}

	var root CLI
	parser, err := kong.New(&root, kong.Vars{"sdk_version": "test"})
	require.NoError(t, err)
	_, err = parser.Parse([]string{"--url", "poc", "version"})
	require.NoError(t, err)
	assert.Equal(t, URLFlag("poc"), root.URL)
}

func TestNeedsInstallation(t *testing.T) {
	for command, want := range map[string]bool{
		"version":                 false,
		"config dir":              false,
		"plugin create":           false,
		"context use <url>":       false,
		"plugin publish <dir>":    true,
		"auth login":              true,
		"cluster token <cluster>": true,
		"versions":                true,
	} {
		assert.Equal(t, want, NeedsInstallation(command), command)
	}
}
