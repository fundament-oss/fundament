package cnpg

import (
	"context"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

const (
	pg16 = "ghcr.io/cloudnative-pg/postgresql:16.15-202610120828-standard-bookworm@sha256:1fe5"
	pg17 = "ghcr.io/cloudnative-pg/postgresql:17.11-202610120828-standard-bookworm@sha256:fe22"
	// The same minor, rebuilt a week later.
	pg17Rebuilt = "ghcr.io/cloudnative-pg/postgresql:17.11-202610190828-standard-bookworm@sha256:aaaa"
	pg17Older   = "ghcr.io/cloudnative-pg/postgresql:17.9-202605110828-standard-bookworm@sha256:bbbb"
	pg18        = "ghcr.io/cloudnative-pg/postgresql:18.6-202610120828-standard-bookworm@sha256:a008"
	// The same minor on Debian 13, from a build a few minutes earlier.
	pg18Trixie = "ghcr.io/cloudnative-pg/postgresql:18.6-202610120810-standard-trixie@sha256:cccc"
)

// testdata holds CloudNativePG's catalog as published, which the Dockerfile
// fetches at build time.
func TestParseCatalog(t *testing.T) {
	t.Parallel()
	data, err := os.ReadFile("testdata/catalog-standard-bookworm.yaml")
	require.NoError(t, err)

	images, err := ParseCatalog(data)
	require.NoError(t, err)
	majors := make([]int, 0, len(images))
	for _, image := range images {
		majors = append(majors, image.Major)
		assert.Contains(t, image.Image, "@sha256:", "digest-pinned")
	}
	// Operator 1.30 runs 14 to 18.
	assert.Equal(t, []int{14, 15, 16, 17, 18}, majors)
}

func TestParseCatalogWithoutMaxMajor(t *testing.T) {
	t.Parallel()
	_, err := ParseCatalog([]byte("spec:\n  images:\n  - major: 16\n    image: " + pg16 + "\n"))
	assert.Error(t, err)
}

// The plugin applies the catalog cluster-wide, so an entry that is not
// digest-pinned or not of its own major is a defect of the image.
func TestParseCatalogRejectsEntry(t *testing.T) {
	t.Parallel()
	const digest = "@sha256:fe22b9fcd038dcd08c2019b17d95f517f137801e5f39d857a895d65e8c63033b"
	catalog := func(image string) []byte {
		return []byte("spec:\n  images:\n  - major: 18\n    image: " + image + "\n")
	}
	_, err := ParseCatalog(catalog("ghcr.io/cloudnative-pg/postgresql:18.6-202610120828-standard-bookworm" + digest))
	require.NoError(t, err, "valid entry")
	for name, image := range map[string]string{
		"no digest":     "ghcr.io/cloudnative-pg/postgresql:18.6-202610120828-standard-bookworm",
		"short digest":  pg18,
		"other major":   "ghcr.io/cloudnative-pg/postgresql:17.11-202610120828-standard-bookworm" + digest,
		"no tag":        "ghcr.io/cloudnative-pg/postgresql" + digest,
		"tag not minor": "ghcr.io/cloudnative-pg/postgresql:latest" + digest,
	} {
		_, err := ParseCatalog(catalog(image))
		assert.Error(t, err, name)
	}
}

func TestMergeCatalog(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		current []CatalogImage
		shipped []CatalogImage
		want    []CatalogImage
	}{
		{"new", nil, []CatalogImage{{17, pg17}, {16, pg16}}, []CatalogImage{{16, pg16}, {17, pg17}}},
		{"raises a minor", []CatalogImage{{17, pg17Older}}, []CatalogImage{{17, pg17}}, []CatalogImage{{17, pg17}}},
		{"takes a rebuild", []CatalogImage{{17, pg17}}, []CatalogImage{{17, pg17Rebuilt}}, []CatalogImage{{17, pg17Rebuilt}}},
		// A plugin rollback ships an older catalog.
		{"keeps a newer minor", []CatalogImage{{17, pg17}}, []CatalogImage{{17, pg17Older}}, []CatalogImage{{17, pg17}}},
		{"keeps a newer build", []CatalogImage{{17, pg17Rebuilt}}, []CatalogImage{{17, pg17}}, []CatalogImage{{17, pg17Rebuilt}}},
		// A newer plugin's major that databases may refer to.
		{"keeps an extra major", []CatalogImage{{18, pg18}}, []CatalogImage{{17, pg17}}, []CatalogImage{{17, pg17}, {18, pg18}}},
		{"replaces a hand edit", []CatalogImage{{17, "postgres:latest"}}, []CatalogImage{{17, pg17}}, []CatalogImage{{17, pg17}}},
		// The newer build is on the OS the plugin no longer ships.
		{"moves to the shipped OS", []CatalogImage{{18, pg18}}, []CatalogImage{{18, pg18Trixie}}, []CatalogImage{{18, pg18Trixie}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			assert.Equal(t, tt.want, mergeCatalog(tt.current, tt.shipped))
		})
	}
}

func TestApplyCatalog(t *testing.T) {
	t.Parallel()
	kube := fake.NewClientBuilder().WithScheme(testScheme(t)).Build()
	ctx := context.Background()

	require.NoError(t, ApplyCatalog(ctx, kube, []CatalogImage{{16, pg16}, {17, pg17}}))
	// A rollback: 17 stays at the newer image.
	require.NoError(t, ApplyCatalog(ctx, kube, []CatalogImage{{16, pg16}, {17, pg17Older}}))

	catalog := &unstructured.Unstructured{}
	catalog.SetGroupVersionKind(CatalogGVK)
	require.NoError(t, kube.Get(ctx, client.ObjectKey{Name: CatalogName}, catalog))
	images, _, err := unstructured.NestedSlice(catalog.Object, "spec", "images")
	require.NoError(t, err)
	assert.Equal(t, []any{
		map[string]any{"major": int64(16), "image": pg16},
		map[string]any{"major": int64(17), "image": pg17},
	}, images)
	assert.Equal(t, "fundament-cloudnativepg", catalog.GetLabels()["app.kubernetes.io/managed-by"])

	require.NoError(t, DeleteCatalog(ctx, kube))
	require.NoError(t, DeleteCatalog(ctx, kube), "deleting twice")
}
