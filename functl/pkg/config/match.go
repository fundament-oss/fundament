package config

import "github.com/fundament-oss/fundament/common/discovery"

// MatchContext returns the context URL that input, typed by hand, names. A
// full URL is canonicalised and only ever matched exactly: a different port or
// host is a different installation.
func MatchContext(input string, _ []string) (string, error) {
	return discovery.CanonicalURL(input) //nolint:wrapcheck // names the input and the rule it breaks
}
