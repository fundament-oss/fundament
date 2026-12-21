package config

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMatchContext(t *testing.T) {
	stored := []string{pocURL, localURL, "https://fundament.localhost"}

	tests := map[string]struct {
		input   string
		want    string
		wantErr string
	}{
		"one match":                {input: "poc", want: pocURL},
		"one match, upper case":    {input: "PoC", want: pocURL},
		"host form with a port":    {input: "fundament.localhost:8443", want: localURL},
		"host form wins over part": {input: "fundament.localhost", want: "https://fundament.localhost"},
		"port alone":               {input: "8443", want: localURL},
		"several matches":          {input: "fundament", wantErr: "\"fundament\" matches several contexts, give more of the URL:\n  " + pocURL + "\n  " + localURL + "\n  https://fundament.localhost"},
		"no match":                 {input: "sandbox", wantErr: "no context matches \"sandbox\": give the full URL, such as https://sandbox"},
		"empty":                    {input: "", wantErr: "no context matches"},
		"full URL, stored":         {input: "https://Fundament-PoC.nl:443/", want: pocURL},
		"full URL, not stored":     {input: "https://other.example", want: "https://other.example"},
		"full URL never by part":   {input: "https://fundament-poc", want: "https://fundament-poc"},
		"full URL, invalid":        {input: "https://fundament-poc.nl/x", wantErr: "must not have a path"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			got, err := MatchContext(tc.input, stored)
			if tc.wantErr != "" {
				require.ErrorContains(t, err, tc.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

// auth login sends a new key to the context it matches, so a part that
// happens to match another installation is not enough.
func TestMatchContextExact(t *testing.T) {
	stored := []string{pocURL, localURL, "https://staging.example.test"}

	tests := map[string]struct {
		input   string
		want    string
		wantErr string
	}{
		"host form":            {input: "Fundament-PoC.nl", want: pocURL},
		"host form with port":  {input: "fundament.localhost:8443", want: localURL},
		"part of another host": {input: "example.test", wantErr: "no context has the host \"example.test\": give the full URL, such as https://example.test"},
		"part":                 {input: "poc", wantErr: "no context has the host \"poc\""},
		"full URL, not stored": {input: "https://example.test", want: "https://example.test"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			got, err := MatchContextExact(tc.input, stored)
			if tc.wantErr != "" {
				require.ErrorContains(t, err, tc.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestHostForm(t *testing.T) {
	assert.Equal(t, "fundament-poc.nl", hostForm(pocURL))
	assert.Equal(t, "fundament.localhost:8443", hostForm(localURL))
	assert.Equal(t, "127.0.0.1:8080", hostForm("http://127.0.0.1:8080"))
}

func TestMatchContext_HostFormOfTwoSchemes(t *testing.T) {
	_, err := MatchContext("localhost", []string{"http://localhost", "https://localhost"})
	require.EqualError(t, err, "\"localhost\" matches several contexts, give more of the URL:\n  http://localhost\n  https://localhost")
}

// review: auth login --url example.test must not send the new key to the
// stored https://staging.example.test.
func TestLoadForLogin_PartsDoNotMatch(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, "version: 2\ncontexts:\n  https://staging.example.test: {}\n", "")

	cfg, err := Load("example.test")
	require.NoError(t, err)
	assert.Equal(t, "https://staging.example.test", cfg.URL, "other commands accept a part")

	_, err = LoadForLogin("example.test")
	require.EqualError(t, err, `no context has the host "example.test": give the full URL, such as https://example.test`)

	cfg, err = LoadForLogin("https://example.test")
	require.NoError(t, err)
	assert.Equal(t, "https://example.test", cfg.URL)
}
