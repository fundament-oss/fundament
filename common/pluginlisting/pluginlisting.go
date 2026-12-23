// Package pluginlisting derives the listing fields a plugin's definition.yaml
// owns. They are copied onto appstore.plugins when a version becomes the newest
// published one; every other listing field is edited through UpdatePlugin.
package pluginlisting

import (
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"golang.org/x/mod/semver"

	"github.com/fundament-oss/fundament/plugin-sdk/pluginruntime"
)

// Limits mirror registry.v1.CreatePluginRequest's validation.
const (
	MaxDisplayName      = 255
	MaxDescriptionShort = 255
	MaxLicense          = 64
	MaxAuthorName       = 255
	MaxTags             = 20
)

// Fields are the listing columns owned by definition.yaml.
type Fields struct {
	DisplayName      string
	DescriptionShort string
	RepositoryURL    string
	License          string
	AuthorName       string
	AuthorURL        string
}

// FromDefinition maps a parsed definition onto the listing. The one-line
// metadata.description becomes the short description; the long description
// stays with the listing.
func FromDefinition(def *pluginruntime.PluginDefinition) Fields {
	displayName := def.Metadata.DisplayName
	if displayName == "" {
		displayName = def.Metadata.Name
	}

	return Fields{
		DisplayName:      displayName,
		DescriptionShort: def.Metadata.Description,
		RepositoryURL:    def.Metadata.URLs.Repository,
		License:          def.Metadata.License,
		AuthorName:       def.Metadata.Author,
		AuthorURL:        def.Metadata.AuthorURL,
	}
}

// FromManifest parses manifest and returns its listing fields.
func FromManifest(manifest []byte) (Fields, error) {
	def, err := pluginruntime.ParseDefinition(manifest)
	if err != nil {
		return Fields{}, fmt.Errorf("parsing plugin definition: %w", err)
	}
	return FromDefinition(&def), nil
}

// CheckDefinition is the push-time gate: it refuses the retired listing fields
// and fields the listing cannot hold. Approval only runs Validate, so versions
// stored before tags and categories were retired stay approvable.
func CheckDefinition(def *pluginruntime.PluginDefinition) error {
	if len(def.Metadata.Tags) > 0 || len(def.Metadata.Categories) > 0 {
		return errors.New("metadata.tags and metadata.categories are not supported; edit them on the listing in the marketplace")
	}
	fields := FromDefinition(def)
	return fields.Validate()
}

// Validate rejects fields the listing cannot hold, so a version is refused at
// push rather than failing its approval later.
func (f *Fields) Validate() error {
	if n := utf8.RuneCountInString(f.DisplayName); n > MaxDisplayName {
		return fmt.Errorf("metadata.displayName is %d characters, the maximum is %d", n, MaxDisplayName)
	}
	if n := utf8.RuneCountInString(f.DescriptionShort); n > MaxDescriptionShort {
		return fmt.Errorf("metadata.description is %d characters, the maximum is %d", n, MaxDescriptionShort)
	}
	if n := utf8.RuneCountInString(f.License); n > MaxLicense {
		return fmt.Errorf("metadata.license is %d characters, the maximum is %d", n, MaxLicense)
	}
	if n := utf8.RuneCountInString(f.AuthorName); n > MaxAuthorName {
		return fmt.Errorf("metadata.author is %d characters, the maximum is %d", n, MaxAuthorName)
	}
	if f.RepositoryURL != "" && !IsWebURL(f.RepositoryURL) {
		return fmt.Errorf("metadata.urls.repository %q is not an http or https URL", f.RepositoryURL)
	}
	if f.AuthorURL != "" && !IsWebURL(f.AuthorURL) {
		return fmt.Errorf("metadata.authorUrl %q is not an http or https URL", f.AuthorURL)
	}
	return nil
}

// NormalizeTags trims each tag and drops repeats, so "tls " and "tls" do not
// become two entries in the shared vocabulary. It refuses a blank tag.
func NormalizeTags(tags []string) ([]string, error) {
	out := make([]string, 0, len(tags))
	for _, tag := range tags {
		tag = strings.TrimSpace(tag)
		if tag == "" {
			return nil, errors.New("tags contains a blank tag")
		}
		if !slices.Contains(out, tag) {
			out = append(out, tag)
		}
	}
	return out, nil
}

// IsWebURL reports whether value is an absolute http(s) URL with a host. A
// listing renders it as a link, so other schemes are refused. Characters
// outside RFC 3986 are refused too, as the API's uri rule refuses them.
func IsWebURL(value string) bool {
	if !isRFC3986(value) {
		return false
	}
	u, err := url.Parse(value)
	if err != nil {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

const uriChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;="

// isRFC3986 reports whether value holds only URI characters, with every % the
// start of a percent-encoded octet.
func isRFC3986(value string) bool {
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c == '%' {
			if i+2 >= len(value) || !isHex(value[i+1]) || !isHex(value[i+2]) {
				return false
			}
			i += 2
			continue
		}
		if !strings.ContainsRune(uriChars, rune(c)) {
			return false
		}
	}
	return true
}

func isHex(c byte) bool {
	return ('0' <= c && c <= '9') || ('a' <= c && c <= 'f') || ('A' <= c && c <= 'F')
}

// IsNewest reports whether version sorts at or above every one of others by
// semver, so approving a fix on an older version line leaves the listing alone.
// Versions are stored without the "v" prefix; one that is not valid semver
// sorts below every valid one.
func IsNewest(version string, others []string) bool {
	v := canonical(version)
	for _, other := range others {
		if semver.Compare(v, canonical(other)) < 0 {
			return false
		}
	}
	return true
}

func canonical(version string) string {
	return "v" + strings.TrimPrefix(version, "v")
}
