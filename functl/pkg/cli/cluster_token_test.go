package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fundament-oss/fundament/functl/pkg/config"
)

// isolateConfig gives the test its own config directory and an environment
// without functl's variables (the repo's mise sets FUNCTL_URL).
func isolateConfig(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("FUNCTL_CONFIG_DIR", dir)
	for _, name := range []string{config.EnvURL, config.EnvAPIEndpoint, config.EnvAuthnURL, config.EnvRegistryURL, config.EnvAPIKey} {
		t.Setenv(name, "")
	}
	return dir
}

// kubectl shows what an exec plugin writes to stderr, so the notice and the
// error of `cluster token` reach the user there.
func TestClusterToken_OldFilesShowTheNotice(t *testing.T) {
	dir := isolateConfig(t)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte("url: https://fundament-poc.nl\norganization: org-old\n"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "credentials"), []byte("api_key: fun_old\n"), 0o600))
	var stderr bytes.Buffer
	config.NoticeOutput = &stderr
	t.Cleanup(func() { config.NoticeOutput = os.Stderr })
	// As a kubeconfig names its installation.
	t.Setenv(config.EnvURL, "https://fundament-poc.nl")

	cfg, err := config.Load("")
	require.NoError(t, err)
	err = (&ClusterTokenCmd{ClusterID: "c"}).Run(&Context{Config: cfg})

	require.ErrorIs(t, err, config.ErrNotAuthenticated, "the old key is not used")
	assert.EqualError(t, err, "no context for https://fundament-poc.nl: run functl auth login --url https://fundament-poc.nl")
	assert.Contains(t, stderr.String(), "Your files from before were moved aside")
	assert.Contains(t, stderr.String(), "Log in again: functl auth login --url https://fundament-poc.nl")
}
