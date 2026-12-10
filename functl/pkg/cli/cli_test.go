package cli

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestNeedsInstallation(t *testing.T) {
	for command, want := range map[string]bool{
		"version":                 false,
		"config dir":              false,
		"plugin create":           false,
		"plugin publish <dir>":    true,
		"auth login":              true,
		"cluster token <cluster>": true,
		"versions":                true,
	} {
		assert.Equal(t, want, NeedsInstallation(command), command)
	}
}
