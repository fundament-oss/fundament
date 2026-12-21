package config

import (
	"fmt"
	"net/url"
	"strings"

	"github.com/fundament-oss/fundament/common/discovery"
)

// MatchContext returns the context URL that input, typed by hand, names.
//
// A full URL is canonicalised and only ever matched exactly: a different port
// or host is a different installation. Other input is a short form: the
// context whose host form (host, and port if not the default) equals it, else
// the one context URL that contains it. Several matches are listed in the
// error; no match asks for a full URL.
func MatchContext(input string, urls []string) (string, error) {
	return matchContext(input, urls, true)
}

// MatchContextExact is MatchContext without parts: a full URL, or a context's
// host form. auth login uses it, since it sends a new key to the match.
func MatchContextExact(input string, urls []string) (string, error) {
	return matchContext(input, urls, false)
}

func matchContext(input string, urls []string, partial bool) (string, error) {
	if strings.Contains(input, "://") {
		return discovery.CanonicalURL(input) //nolint:wrapcheck // names the input and the rule it breaks
	}

	part := strings.ToLower(input)
	var exact, matches []string
	for _, u := range urls {
		if hostForm(u) == part {
			exact = append(exact, u)
		}
		if partial && part != "" && strings.Contains(u, part) {
			matches = append(matches, u)
		}
	}
	// http://h and https://h share a host form, so an exact match can be ambiguous too.
	if len(exact) > 0 {
		matches = exact
	}
	switch len(matches) {
	case 1:
		return matches[0], nil
	case 0:
		if !partial {
			return "", fmt.Errorf("no context has the host %q: give the full URL, such as https://%s", input, input)
		}
		return "", fmt.Errorf("no context matches %q: give the full URL, such as https://%s", input, input)
	default:
		return "", fmt.Errorf("%q matches several contexts, give more of the URL:\n  %s", input, strings.Join(matches, "\n  "))
	}
}

// hostForm is a canonical context URL without its scheme: the host, and the
// port when it is not the scheme's default.
func hostForm(contextURL string) string {
	u, err := url.Parse(contextURL)
	if err != nil {
		return contextURL
	}
	return u.Host
}
