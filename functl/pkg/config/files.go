package config

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/gofrs/flock"
	"gopkg.in/yaml.v3"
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

// oldFormatNotice is printed when a file has the format from before contexts.
const oldFormatNotice = "functl now keeps one login per installation; your earlier login was not carried over.\n" +
	"Run: functl auth login --url <URL>   (then: functl org set <organization>)\n"

// NoticeOutput receives the old-format notice; tests replace it.
var NoticeOutput io.Writer = os.Stderr

var notice sync.Once

func printOldFormatNotice() {
	notice.Do(func() {
		_, _ = io.WriteString(NoticeOutput, oldFormatNotice)
	})
}

// fileVersion is the part of either file that says which format it has.
type fileVersion struct {
	Version int `yaml:"version"`
}

// decode parses data into out when it carries FileVersion. It leaves out
// alone for a missing or empty file and for the old format, which both read as
// empty; it prints the notice for the old format.
func decode(path string, data []byte, out any) error {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	var v fileVersion
	err := yaml.Unmarshal(data, &v)
	if err != nil {
		return fmt.Errorf("failed to parse %s: %w", path, err)
	}
	if v.Version > FileVersion {
		return fmt.Errorf("%s has version %d, which this functl does not know: upgrade functl", path, v.Version)
	}
	if v.Version < FileVersion {
		printOldFormatNotice()
		return nil
	}
	err = yaml.Unmarshal(data, out)
	if err != nil {
		return fmt.Errorf("failed to parse %s: %w", path, err)
	}
	return nil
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
}

func load() (*loaded, error) {
	configPath, err := ConfigPath()
	if err != nil {
		return nil, err
	}
	credentialsPath, err := CredentialsPath()
	if err != nil {
		return nil, err
	}
	l := &loaded{configPath: configPath, credentialsPath: credentialsPath, file: newFile(), creds: newCredentials()}

	l.configData, err = readFile(configPath)
	if err != nil {
		return nil, err
	}
	err = decode(configPath, l.configData, l.file)
	if err != nil {
		return nil, err
	}
	if l.file.Contexts == nil {
		l.file.Contexts = map[string]*ContextEntry{}
	}

	l.credentialsData, err = readFile(credentialsPath)
	if err != nil {
		return nil, err
	}
	err = decode(credentialsPath, l.credentialsData, l.creds)
	if err != nil {
		return nil, err
	}
	if l.creds.APIKeys == nil {
		l.creds.APIKeys = map[string]string{}
	}
	return l, nil
}

// Read returns both files as they are, without the environment. A missing
// file, and one in the old format, read as empty.
func Read() (*File, *Credentials, error) {
	l, err := load()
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

	l, err := load()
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
// directory, so a reader sees the old or the new file, never a torn one.
func writeAtomic(path string, data []byte) error {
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
