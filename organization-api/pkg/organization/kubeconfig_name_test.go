package organization

import (
	"regexp"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"

	"github.com/fundament-oss/fundament/common/kubename"
)

const poc = "https://fundament-poc.nl"

func TestKubeconfigEntryName(t *testing.T) {
	t.Parallel()
	id := uuid.MustParse("01a0cf34-278e-7bef-9d93-916ff8bdea4f")
	suffix := kubename.HashHex(id[:])[:4]

	tests := []struct {
		cluster string
		want    string
	}{
		{"production", "acme-corp--production--fundament-poc-nl"},
		{"eu-west-2", "acme-corp--eu-west-2--fundament-poc-nl"},
		{"Production", "acme-corp--production-" + suffix + "--fundament-poc-nl"},
		{"my cluster/v2", "acme-corp--my-cluster-v2-" + suffix + "--fundament-poc-nl"},
		{"  --Edge__Case--  ", "acme-corp--edge-case-" + suffix + "--fundament-poc-nl"},
		{"prod--eu", "acme-corp--prod-eu-" + suffix + "--fundament-poc-nl"},
		{"!!!", "acme-corp--" + suffix + "--fundament-poc-nl"},
		{"Ünïcode", "acme-corp--n-code-" + suffix + "--fundament-poc-nl"},
	}
	// URL- and path-safe, with "--" exactly twice: organization, cluster, host.
	valid := regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*--[a-z0-9]+(-[a-z0-9]+)*--[a-z0-9]+(-[a-z0-9]+)*$`)
	for _, tt := range tests {
		got := kubeconfigEntryName("acme-corp", tt.cluster, id, poc)
		assert.Equal(t, tt.want, got, tt.cluster)
		assert.Regexp(t, valid, got, "URL- and path-safe: %q", tt.cluster)
	}
}

// Two clusters whose free-form names reduce to the same slug must still get
// distinct entry names.
func TestKubeconfigEntryName_DistinctForCollidingSlugs(t *testing.T) {
	t.Parallel()
	a := kubeconfigEntryName("acme", "prod", uuid.New(), poc)
	b := kubeconfigEntryName("acme", "Prod", uuid.New(), poc)
	c := kubeconfigEntryName("acme", "PROD", uuid.New(), poc)
	assert.Equal(t, "acme--prod--fundament-poc-nl", a)
	assert.NotEqual(t, a, b)
	assert.NotEqual(t, b, c)
}

// A user in two organizations merges both kubeconfigs: pairs that would join
// to the same string with a single dash must stay apart.
func TestKubeconfigEntryName_DistinctAcrossOrganizations(t *testing.T) {
	t.Parallel()
	a := kubeconfigEntryName("acme", "prod-eu", uuid.New(), poc)
	b := kubeconfigEntryName("acme-prod", "eu", uuid.New(), poc)
	assert.Equal(t, "acme--prod-eu--fundament-poc-nl", a)
	assert.Equal(t, "acme-prod--eu--fundament-poc-nl", b)
	assert.NotEqual(t, a, b)
}

// The same organization and cluster on two installations stay apart in a
// merged kubeconfig.
func TestKubeconfigEntryName_DistinctAcrossInstallations(t *testing.T) {
	t.Parallel()
	id := uuid.New()
	assert.Equal(t, "acme-corp--production--fundament-localhost-8443", kubeconfigEntryName("acme-corp", "production", id, "https://fundament.localhost:8443"))
	assert.Equal(t, "acme-corp--production--fundament-poc-nl", kubeconfigEntryName("acme-corp", "production", id, poc))
}
