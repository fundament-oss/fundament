package config

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/gofrs/flock"
	"gopkg.in/yaml.v3"

	"github.com/fundament-oss/fundament/common/discovery"
)

// FileVersion is the version of config.yaml and credentials this functl
// reads and writes. Files without it are the old single-installation format.
const FileVersion = 2

// File is config.yaml: the current context, the output format and one context
// per installation, keyed by canonical root URL.
type File struct {
	Version  int                      `yaml:"version"`
	Current  string                   `yaml:"current,omitempty"`
	Output   string                   `yaml:"output"`
	Contexts map[string]*ContextEntry `yaml:"contexts,omitempty"`
}

// ContextEntry is what functl keeps about one installation besides its key.
type ContextEntry struct {
	Organization string `yaml:"organization,omitempty"`
	APIEndpoint  string `yaml:"api_endpoint,omitempty"`
	AuthnURL     string `yaml:"authn_url,omitempty"`
	RegistryURL  string `yaml:"registry_url,omitempty"`
}

// Credentials is the credentials file: one API key per installation.
type Credentials struct {
	Version int               `yaml:"version"`
	APIKeys map[string]string `yaml:"api_keys,omitempty"`
}

func newFile() *File {
	return &File{Version: FileVersion, Output: "table", Contexts: map[string]*ContextEntry{}}
}

func newCredentials() *Credentials {
	return &Credentials{Version: FileVersion, APIKeys: map[string]string{}}
}

// Context returns the context for url, creating it if needed.
func (f *File) Context(url string) *ContextEntry {
	entry, ok := f.Contexts[url]
	if !ok || entry == nil {
		entry = &ContextEntry{}
		f.Contexts[url] = entry
	}
	return entry
}

// oldFormatConfig is what the notice needs of a config.yaml from before contexts.
type oldFormatConfig struct {
	URL          string `yaml:"url"`
	APIEndpoint  string `yaml:"api_endpoint"`
	Organization string `yaml:"organization"`
}

// NoticeOutput receives the notice that old-format files were moved aside;
// tests replace it.
var NoticeOutput io.Writer = os.Stderr

// printMovedNotice tells the user which old-format files were moved aside and
// how to log in again to the installation the old config named.
func printMovedNotice(moved, dests []string, old oldFormatConfig) {
	var b strings.Builder
	b.WriteString("functl now keeps one login per installation. Your files from before were moved aside:\n")
	for i, path := range moved {
		fmt.Fprintf(&b, "  %s -> %s\n", path, dests[i])
	}
	url := old.URL
	// Without url or api_endpoint, the old functl used the PoC.
	if url == "" && old.APIEndpoint == "" {
		url = PoCURL
	}
	if url == "" {
		url = "<root URL>"
	}
	fmt.Fprintf(&b, "Log in again: functl auth login --url %s\n", url)
	if old.Organization != "" {
		fmt.Fprintf(&b, "         then: functl org set %s\n", old.Organization)
	}
	_, _ = io.WriteString(NoticeOutput, b.String())
}

// moveAside renames an old-format file to path.old, or path.old.N when an
// earlier one exists, which may be the only copy of an earlier file: functl no
// longer reads it, and its values stay at hand for logging in again. It runs
// under the lock and returns the new name.
func moveAside(path string) (string, error) {
	dest := path + ".old"
	for n := 2; ; n++ {
		_, err := os.Lstat(dest)
		if errors.Is(err, os.ErrNotExist) {
			break
		}
		if err != nil {
			return "", fmt.Errorf("failed to move the old-format %s aside: %w", path, err)
		}
		dest = fmt.Sprintf("%s.old.%d", path, n)
	}
	err := os.Rename(path, dest)
	if err != nil {
		return "", fmt.Errorf("failed to move the old-format %s aside: %w", path, err)
	}
	return dest, nil
}

// fileVersion is the part of either file that says which format it has.
type fileVersion struct {
	Version int `yaml:"version"`
}

// decode parses data into out when it carries FileVersion. It leaves out
// alone for a missing or empty file and for the old format, and reports the
// old format.
func decode(path string, data []byte, out any) (bool, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return false, nil
	}
	var v fileVersion
	err := yaml.Unmarshal(data, &v)
	if err != nil {
		return false, fmt.Errorf("failed to parse %s: %w", path, err)
	}
	if v.Version > FileVersion {
		return false, fmt.Errorf("%s has version %d, which this functl does not know: upgrade functl", path, v.Version)
	}
	if v.Version < FileVersion {
		return true, nil
	}
	err = yaml.Unmarshal(data, out)
	if err != nil {
		return false, fmt.Errorf("failed to parse %s: %w", path, err)
	}
	return false, nil
}

// canonicalKeys keys m by canonical URL, so a context written by hand as
// https://Example.org/ is found. Two keys for one installation are refused.
func canonicalKeys[V any](path string, m map[string]V) (map[string]V, error) {
	out := make(map[string]V, len(m))
	from := make(map[string]string, len(m))
	for key, v := range m {
		url, err := discovery.CanonicalURL(key)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
		prev, ok := from[url]
		if ok {
			pair := []string{prev, key}
			sort.Strings(pair)
			return nil, fmt.Errorf("%s names %s twice, as %q and %q: remove one", path, url, pair[0], pair[1])
		}
		from[url] = key
		out[url] = v
	}
	return out, nil
}

func readFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path) //nolint:gosec // path is one of functl's own files
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("failed to read %s: %w", path, err)
	}
	return data, nil
}

// loaded holds both files as read, so a write can tell whether it changed them.
type loaded struct {
	configPath, credentialsPath string
	configData, credentialsData []byte
	file                        *File
	creds                       *Credentials
	// old is set when a file has the old format and was not moved aside.
	old bool
}

// load reads config.yaml, and credentials when withCreds is set. A file in the
// old format reads as empty; with move set, which needs the lock, it is moved
// aside with a notice.
func load(withCreds, move bool) (*loaded, error) {
	configPath, err := ConfigPath()
	if err != nil {
		return nil, err
	}
	credentialsPath, err := CredentialsPath()
	if err != nil {
		return nil, err
	}
	l := &loaded{configPath: configPath, credentialsPath: credentialsPath, file: newFile(), creds: newCredentials()}

	var moved []string
	var old oldFormatConfig

	l.configData, err = readFile(configPath)
	if err != nil {
		return nil, err
	}
	isOld, err := decode(configPath, l.configData, l.file)
	if err != nil {
		return nil, err
	}
	if isOld {
		// Only to name it in the notice; a file without these reads as empty.
		_ = yaml.Unmarshal(l.configData, &old)
		l.configData = nil
		moved = append(moved, configPath)
	}

	if withCreds {
		l.credentialsData, err = readFile(credentialsPath)
		if err != nil {
			return nil, err
		}
		isOld, err = decode(credentialsPath, l.credentialsData, l.creds)
		if err != nil {
			return nil, err
		}
		if isOld {
			l.credentialsData = nil
			moved = append(moved, credentialsPath)
		}
	}

	l.file.Contexts, err = canonicalKeys(configPath, l.file.Contexts)
	if err != nil {
		return nil, err
	}
	// An invalid current is reported when it is selected.
	current, err := discovery.CanonicalURL(l.file.Current)
	if err == nil {
		l.file.Current = current
	}
	l.creds.APIKeys, err = canonicalKeys(credentialsPath, l.creds.APIKeys)
	if err != nil {
		return nil, err
	}

	if len(moved) == 0 {
		return l, nil
	}
	if !move {
		l.old = true
		return l, nil
	}
	dests := make([]string, 0, len(moved))
	for _, path := range moved {
		dest, err := moveAside(path)
		if err != nil {
			return nil, err
		}
		dests = append(dests, dest)
	}
	printMovedNotice(moved, dests, old)
	return l, nil
}

// readFiles is load for a reader. Old-format files are moved aside under the
// lock, so a login that another functl writes meanwhile is not moved with them.
func readFiles(withCreds bool) (*loaded, error) {
	l, err := load(withCreds, false)
	if err != nil || !l.old {
		return l, err
	}
	err = withLock(func() error {
		l, err = load(withCreds, true)
		return err
	})
	if err != nil {
		return nil, err
	}
	return l, nil
}

// Read returns both files as they are, without the environment. A missing
// file reads as empty; one in the old format is moved aside and reads as empty.
func Read() (*File, *Credentials, error) {
	l, err := readFiles(true)
	if err != nil {
		return nil, nil, err
	}
	return l.file, l.creds, nil
}

// lockTimeout bounds how long a write waits for another functl to finish.
const lockTimeout = 30 * time.Second

// Update reads both files under the lock in the config directory, lets fn
// change them, and writes back the files that changed, each through a
// temporary file and a rename. Holding the lock across the read and the write
// keeps two concurrent runs from losing each other's update.
func Update(fn func(file *File, creds *Credentials) error) error {
	return withLock(func() error {
		l, err := load(true, true)
		if err != nil {
			return err
		}
		err = fn(l.file, l.creds)
		if err != nil {
			return err
		}
		l.file.Version = FileVersion
		l.creds.Version = FileVersion

		// Read takes no lock, so a reader can see one file new and the other old.
		// Keys first: a key whose context is not written yet is never used, while
		// a current context whose key is not written yet would read as logged out.
		err = writeIfChanged(l.credentialsPath, l.credentialsData, l.creds, newCredentials())
		if err != nil {
			return err
		}
		return writeIfChanged(l.configPath, l.configData, l.file, newFile())
	})
}

// withLock runs fn holding the lock in the config directory.
func withLock(fn func() error) error {
	err := EnsureConfigDir()
	if err != nil {
		return err
	}
	path, err := lockPath()
	if err != nil {
		return err
	}
	lock := flock.New(path, flock.SetPermissions(0o600))
	ctx, cancel := context.WithTimeout(context.Background(), lockTimeout)
	defer cancel()
	locked, err := lock.TryLockContext(ctx, 20*time.Millisecond)
	if err != nil || !locked {
		return fmt.Errorf("waiting for the lock %s: %w", path, err)
	}
	defer func() { _ = lock.Unlock() }()
	return fn()
}

func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	err := enc.Encode(v)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal: %w", err)
	}
	err = enc.Close()
	if err != nil {
		return nil, fmt.Errorf("failed to marshal: %w", err)
	}
	return buf.Bytes(), nil
}

func writeIfChanged(path string, old []byte, v, empty any) error {
	data, err := marshal(v)
	if err != nil {
		return err
	}
	if bytes.Equal(data, old) {
		return nil
	}
	// A file that does not exist and would stay empty is not created.
	if len(old) == 0 {
		emptyData, err := marshal(empty)
		if err != nil {
			return err
		}
		if bytes.Equal(data, emptyData) {
			return nil
		}
	}
	return writeAtomic(path, data)
}

// writeAtomic replaces path with data through a temporary file in the same
// directory, so a reader sees the old or the new file, never a torn one. A
// symlink, such as one into a dotfiles repository, is written through.
func writeAtomic(path string, data []byte) error {
	target, err := filepath.EvalSymlinks(path)
	switch {
	case err == nil:
		path = target
	case errors.Is(err, os.ErrNotExist):
		// A link whose target does not exist yet is written through too.
		link, linkErr := os.Readlink(path)
		if linkErr == nil && !filepath.IsAbs(link) {
			link = filepath.Join(filepath.Dir(path), link)
		}
		if linkErr == nil {
			path = link
		}
	default:
		return fmt.Errorf("failed to write %s: %w", path, err)
	}

	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+"-*")
	if err != nil {
		return fmt.Errorf("failed to write %s: %w", path, err)
	}
	defer func() { _ = os.Remove(tmp.Name()) }()

	err = tmp.Chmod(0o600)
	if err == nil {
		_, err = tmp.Write(data)
	}
	if err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		return fmt.Errorf("failed to write %s: %w", path, err)
	}
	return nil
}
