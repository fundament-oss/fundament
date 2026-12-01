package shoot

import (
	"context"

	"github.com/google/uuid"
	admissionregistrationv1 "k8s.io/api/admissionregistration/v1"
	appsv1 "k8s.io/api/apps/v1"
	rbacv1 "k8s.io/api/rbac/v1"
)

const (
	// FundamentNamespace is where all fundament ServiceAccounts are created.
	FundamentNamespace = "fundament-system"

	// ClusterAdminRole is the built-in ClusterRole that usersync binds a
	// console user's shoot ServiceAccount to.
	ClusterAdminRole = "cluster-admin"

	// LabelUserID is the label key for fundament-managed resources.
	LabelUserID = "fundament.io/user-id"

	// AnnotationUserName is the annotation key for user email.
	AnnotationUserName = "fundament.io/user-name"

	// SANamePrefix starts the name of every user's ServiceAccount (SAName).
	SANamePrefix = "fundament-"

	// LimitRangeName is the name of the managed LimitRange that materializes
	// the effective cluster/project per-container resource defaults inside a
	// project namespace.
	LimitRangeName = "fundament-defaults"
)

// ContainerDefaults are the effective per-container resource defaults applied as
// the managed LimitRange. Nil fields are omitted from the object. CPU values
// are millicores, memory values mebibytes (matching the default_* column
// units on tenant.clusters and tenant.projects).
type ContainerDefaults struct {
	CPURequestMilli *int32
	CPULimitMilli   *int32
	MemoryRequestMi *int32
	MemoryLimitMi   *int32
}

// SAName returns the ServiceAccount name for a user.
func SAName(userID uuid.UUID) string {
	return SANamePrefix + userID.String()
}

// UserSAUsernamePrefix is what the apiserver calls a request made with a user's
// ServiceAccount token, up to the user ID: kube-api-proxy forwards a console
// user's requests with that token, so the user ID follows this prefix.
const UserSAUsernamePrefix = "system:serviceaccount:" + FundamentNamespace + ":" + SANamePrefix

// CRBName returns the ClusterRoleBinding name for an admin user.
func CRBName(userID uuid.UUID) string {
	return "fundament:admin:" + userID.String()
}

// ResourceInfo contains the metadata needed by reconciliation.
type ResourceInfo struct {
	Name        string
	Namespace   string // empty for cluster-scoped resources
	Labels      map[string]string
	Annotations map[string]string
	RoleRef     rbacv1.RoleRef
	Subjects    []rbacv1.Subject
}

// ShootAccess provides operations on shoot clusters for user access management.
type ShootAccess interface {
	// EnsureNamespace creates the namespace if it doesn't exist.
	EnsureNamespace(ctx context.Context, clusterID uuid.UUID, name string) error

	// GetNamespace returns the namespace's metadata, or nil if it does not exist.
	GetNamespace(ctx context.Context, clusterID uuid.UUID, name string) (*ResourceInfo, error)

	// CreateNamespace creates a namespace with the given labels.
	CreateNamespace(ctx context.Context, clusterID uuid.UUID, name string, labels map[string]string) error

	// UpdateNamespaceLabels merges the given labels onto an existing namespace,
	// preserving labels not in the provided set (e.g. operator-added labels).
	UpdateNamespaceLabels(ctx context.Context, clusterID uuid.UUID, name string, labels map[string]string) error

	// DeleteNamespace deletes a namespace (no-op if absent).
	DeleteNamespace(ctx context.Context, clusterID uuid.UUID, name string) error

	// ListNamespaces lists namespaces filtered by label key existence.
	ListNamespaces(ctx context.Context, clusterID uuid.UUID, labelKey string) ([]ResourceInfo, error)

	// FindNamespaceByLabel returns a namespace carrying label key=value, or nil
	// if there is none.
	FindNamespaceByLabel(ctx context.Context, clusterID uuid.UUID, key, value string) (*ResourceInfo, error)

	// EnsureLimitRange creates or updates the managed fundament-defaults
	// LimitRange in a namespace to match the given defaults.
	EnsureLimitRange(ctx context.Context, clusterID uuid.UUID, namespace string, defaults ContainerDefaults, labels map[string]string) error

	// DeleteLimitRange deletes the managed fundament-defaults LimitRange from
	// a namespace (no-op if absent).
	DeleteLimitRange(ctx context.Context, clusterID uuid.UUID, namespace string) error

	// EnsureServiceAccount creates or updates a ServiceAccount.
	EnsureServiceAccount(ctx context.Context, clusterID uuid.UUID, namespace, name string, labels, annotations map[string]string) error

	// EnsureClusterRoleBinding creates or updates a ClusterRoleBinding binding
	// the ServiceAccount to the named ClusterRole.
	EnsureClusterRoleBinding(ctx context.Context, clusterID uuid.UUID, name, roleName, saNamespace, saName string, labels, annotations map[string]string) error

	// EnsureCRD creates or updates a CustomResourceDefinition from its YAML manifest.
	EnsureCRD(ctx context.Context, clusterID uuid.UUID, manifest []byte) error

	// EnsureClusterRole creates or updates a ClusterRole with the given rules.
	EnsureClusterRole(ctx context.Context, clusterID uuid.UUID, name string, rules []rbacv1.PolicyRule, labels map[string]string) error

	// EnsureDeployment creates or updates a Deployment; the namespace is taken
	// from the object's metadata.
	EnsureDeployment(ctx context.Context, clusterID uuid.UUID, deployment *appsv1.Deployment) error

	// EnsureValidatingAdmissionPolicy creates or updates a ValidatingAdmissionPolicy.
	EnsureValidatingAdmissionPolicy(ctx context.Context, clusterID uuid.UUID, policy *admissionregistrationv1.ValidatingAdmissionPolicy) error

	// EnsureValidatingAdmissionPolicyBinding creates or updates a
	// ValidatingAdmissionPolicyBinding.
	EnsureValidatingAdmissionPolicyBinding(ctx context.Context, clusterID uuid.UUID, binding *admissionregistrationv1.ValidatingAdmissionPolicyBinding) error

	// DeleteServiceAccount deletes a ServiceAccount (no-op if absent).
	DeleteServiceAccount(ctx context.Context, clusterID uuid.UUID, namespace, name string) error

	// DeleteClusterRoleBinding deletes a ClusterRoleBinding (no-op if absent).
	DeleteClusterRoleBinding(ctx context.Context, clusterID uuid.UUID, name string) error

	// ListServiceAccounts lists ServiceAccounts in a namespace filtered by label key existence.
	ListServiceAccounts(ctx context.Context, clusterID uuid.UUID, namespace, labelKey string) ([]ResourceInfo, error)

	// ListClusterRoleBindings lists ClusterRoleBindings filtered by label key existence.
	ListClusterRoleBindings(ctx context.Context, clusterID uuid.UUID, labelKey string) ([]ResourceInfo, error)

	// EnsureRoleBinding creates or updates a RoleBinding in a namespace. A
	// changed roleRef (immutable) recreates the binding.
	EnsureRoleBinding(ctx context.Context, clusterID uuid.UUID, namespace, name string, roleRef rbacv1.RoleRef, subjects []rbacv1.Subject, labels map[string]string) error

	// DeleteRoleBinding deletes a RoleBinding (no-op if absent).
	DeleteRoleBinding(ctx context.Context, clusterID uuid.UUID, namespace, name string) error

	// ListRoleBindings lists RoleBindings across all namespaces filtered by
	// label key existence.
	ListRoleBindings(ctx context.Context, clusterID uuid.UUID, labelKey string) ([]ResourceInfo, error)

	// EnsureRole creates or updates a namespaced Role with the given rules.
	EnsureRole(ctx context.Context, clusterID uuid.UUID, namespace, name string, rules []rbacv1.PolicyRule, labels map[string]string) error

	// EnsureClusterRoleBindingSubjects creates or updates a ClusterRoleBinding
	// with arbitrary subjects (groups, users, ServiceAccounts). A changed
	// roleRef (immutable) recreates the binding.
	EnsureClusterRoleBindingSubjects(ctx context.Context, clusterID uuid.UUID, name string, roleRef rbacv1.RoleRef, subjects []rbacv1.Subject, labels map[string]string) error

	// ListNodePools lists the shoot's nodes per worker pool, keyed by the
	// worker.gardener.cloud/pool label (the generated worker name).
	ListNodePools(ctx context.Context, clusterID uuid.UUID) (map[string][]PoolNode, error)
}
