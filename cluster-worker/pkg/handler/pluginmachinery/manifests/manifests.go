// Package manifests holds everything the pluginmachinery handler applies onto
// a shoot: an embedded copy of the PluginInstallation CRD and typed builders
// for the plugin-controller ServiceAccount, ClusterRole, ClusterRoleBinding
// and Deployment, and for the admission policy guarding the installed-by
// annotation.
//
// The CRD's source of truth is the chart file; the copy here is refreshed by
// go generate and pinned byte-for-byte by TestCRDMatchesChart. The builders
// mirror charts/fundament/templates/plugin-controller.yaml — the chart file is
// Helm-templated, so it cannot be embedded directly; TestClusterRoleRulesMatchChart
// pins the RBAC rules against the chart's plain-YAML rules block instead.
package manifests

//go:generate cp ../../../../../charts/fundament/crds/plugininstallations.plugins.fundament.io.yaml plugininstallations.plugins.fundament.io.yaml

import (
	_ "embed"
	"fmt"
	"strconv"

	admissionregistrationv1 "k8s.io/api/admissionregistration/v1"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	"github.com/fundament-oss/fundament/cluster-worker/pkg/client/shoot"
	"github.com/fundament-oss/fundament/common/auth"
	pluginsv1 "github.com/fundament-oss/fundament/plugin-controller/pkg/api/v1"
)

// CRD is the PluginInstallation CustomResourceDefinition manifest, generated
// from charts/fundament/crds/ (see the go:generate directive above).
//
//go:embed plugininstallations.plugins.fundament.io.yaml
var CRD []byte

const (
	// Namespace is where the plugin-controller runs on a shoot.
	Namespace = "fundament-system"

	// DeploymentName is the shoot-side plugin-controller Deployment and
	// ServiceAccount name.
	DeploymentName = "plugin-controller"

	// ClusterRoleName names both the ClusterRole and the ClusterRoleBinding,
	// following the fundament:<component> convention used for shoot-side RBAC.
	ClusterRoleName = "fundament:plugin-controller"

	// LabelManagedBy marks every resource this package builds; the value
	// matches the namespace handler's convention.
	LabelManagedBy = "fundament.io/managed-by"
	// ManagedByValue is the value of LabelManagedBy.
	ManagedByValue = "cluster-worker"

	// componentLabelValue mirrors the chart's app.kubernetes.io/component and
	// doubles as the Deployment's (immutable) selector value.
	componentLabelValue = "plugin-controller"

	healthPort = 8097

	// TokenVolumeName, TokenMountPath and TokenFileName describe the projected
	// ServiceAccount token volume; plugin-controller reads
	// TokenMountPath/TokenFileName (its FUNDAMENT_TOKEN_FILE default).
	TokenVolumeName = "fundament-token"
	TokenMountPath  = "/var/run/secrets/fundament" //nolint:gosec // a path, not a credential
	TokenFileName   = "token"
	// TokenExpirationSeconds is the projected token's lifetime. Deliberately
	// 3600, not the admission default 3607: kube-apiserver's
	// --service-account-extend-token-expiration (on by default) turns a request
	// for exactly 3607 seconds into a year-long token.
	TokenExpirationSeconds int64 = 3600

	// RunAsUser is the non-root uid the plugin-controller runs as. The image is
	// built FROM scratch without a USER, and runAsNonRoot alone refuses an
	// image that runs as root. 65532 is the conventional "nonroot" uid of
	// distroless.
	RunAsUser int64 = 65532
)

// Labels returns the label set applied to every shoot-side plugin machinery
// resource.
func Labels() map[string]string {
	return map[string]string{
		LabelManagedBy:                ManagedByValue,
		"app.kubernetes.io/component": componentLabelValue,
	}
}

// ClusterRoleRules are the permissions the shoot-side plugin-controller needs.
//
// KEEP IN SYNC with the rules block of
// charts/fundament/templates/plugin-controller.yaml (the management-cluster
// deployment of the same controller); TestClusterRoleRulesMatchChart enforces
// the equivalence.
func ClusterRoleRules() []rbacv1.PolicyRule {
	return []rbacv1.PolicyRule{
		{
			APIGroups: []string{"plugins.fundament.io"},
			Resources: []string{"plugininstallations"},
			Verbs:     []string{"get", "list", "watch", "update", "patch"},
		},
		{
			APIGroups: []string{"plugins.fundament.io"},
			Resources: []string{"plugininstallations/status"},
			Verbs:     []string{"get", "update", "patch"},
		},
		{
			APIGroups: []string{""},
			Resources: []string{"namespaces", "serviceaccounts", "services"},
			Verbs:     []string{"get", "list", "watch", "create", "update", "patch", "delete"},
		},
		{
			// Read uncached to explain why an unreachable plugin's pod is not starting.
			APIGroups: []string{""},
			Resources: []string{"pods"},
			Verbs:     []string{"list"},
		},
		{
			APIGroups: []string{"apps"},
			Resources: []string{"deployments"},
			Verbs:     []string{"get", "list", "watch", "create", "update", "patch", "delete"},
		},
		{
			APIGroups: []string{"rbac.authorization.k8s.io"},
			Resources: []string{"rolebindings"},
			Verbs:     []string{"get", "list", "watch", "create", "update", "patch", "delete", "bind"},
		},
		{
			APIGroups: []string{"rbac.authorization.k8s.io"},
			Resources: []string{"clusterroles"},
			// escalate: plugin-scope ClusterRoles carry rules materialised from
			// the pinned PluginDefinition (FUN-17), which the controller SA does
			// not itself hold. Escalation is bounded by the definition-hash gate;
			// see the chart template for the full rationale.
			Verbs: []string{"get", "list", "watch", "create", "update", "patch", "delete", "bind", "escalate"},
		},
		{
			APIGroups: []string{"rbac.authorization.k8s.io"},
			Resources: []string{"clusterrolebindings"},
			Verbs:     []string{"get", "list", "watch", "create", "update", "patch", "delete"},
		},
	}
}

// DeploymentParams are the per-shoot inputs of the plugin-controller Deployment.
type DeploymentParams struct {
	// Image is the plugin-controller container image, resolvable from shoot nodes.
	Image string
	// ClusterID is the fundament cluster UUID, stamped as FUNDAMENT_CLUSTER_ID
	// and (until a real installation-id concept exists) FUNDAMENT_INSTALL_ID.
	ClusterID string
	// OrganizationID is the owning organization UUID.
	OrganizationID string
	// CatalogAPIURL is the externally routable marketplace-catalog-api base URL
	// (FUN-19: the controller runs outside the management cluster).
	CatalogAPIURL string
	// AuthnAPIURL is the externally routable authn-api base URL, where the
	// controller exchanges its projected ServiceAccount token for a
	// WorkloadToken (FUN-22).
	AuthnAPIURL string
	// AllowUnpinnedHash skips definition-hash verification. Local dev only;
	// never set for production shoots.
	AllowUnpinnedHash bool
	// LogLevel is the controller's LOG_LEVEL value; empty means the
	// controller's default.
	LogLevel string
}

// Deployment builds the shoot-side plugin-controller Deployment. It mirrors
// the chart's management-cluster Deployment with fixed names and real
// per-shoot identity instead of Release.Name placeholders.
func Deployment(params *DeploymentParams) *appsv1.Deployment {
	env := []corev1.EnvVar{
		{
			Name: "NAMESPACE",
			ValueFrom: &corev1.EnvVarSource{
				FieldRef: &corev1.ObjectFieldSelector{FieldPath: "metadata.namespace"},
			},
		},
		{Name: "FUNDAMENT_CLUSTER_ID", Value: params.ClusterID},
		// No platform concept of an installation id exists yet; the value is
		// required (plugin-sdk hard-fails without it) but consumed by nothing,
		// so the cluster UUID stands in until a real concept lands.
		{Name: "FUNDAMENT_INSTALL_ID", Value: params.ClusterID},
		{Name: "FUNDAMENT_ORGANIZATION_ID", Value: params.OrganizationID},
		{Name: "MARKETPLACE_CATALOG_API_URL", Value: params.CatalogAPIURL},
		{Name: "FUNDAMENT_AUTHN_API_URL", Value: params.AuthnAPIURL},
	}
	if params.LogLevel != "" {
		env = append(env, corev1.EnvVar{Name: "LOG_LEVEL", Value: params.LogLevel})
	}
	if params.AllowUnpinnedHash {
		env = append(env, corev1.EnvVar{Name: "PLUGIN_CONTROLLER_ALLOW_UNPINNED_HASH", Value: "true"})
	}

	selectorLabels := map[string]string{"app.kubernetes.io/component": componentLabelValue}
	replicas := int32(1)

	return &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      DeploymentName,
			Namespace: Namespace,
			Labels:    Labels(),
		},
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Selector: &metav1.LabelSelector{MatchLabels: selectorLabels},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: selectorLabels},
				Spec: corev1.PodSpec{
					ServiceAccountName: DeploymentName,
					// Pod Security Standard "restricted", so the controller also
					// starts on a shoot whose admission policies enforce it, such as
					// Kyverno. FSGroup keeps the projected token readable.
					SecurityContext: &corev1.PodSecurityContext{
						RunAsNonRoot: new(true),
						RunAsUser:    new(RunAsUser),
						RunAsGroup:   new(RunAsUser),
						FSGroup:      new(RunAsUser),
						SeccompProfile: &corev1.SeccompProfile{
							Type: corev1.SeccompProfileTypeRuntimeDefault,
						},
					},
					// The controller's fundament credential (FUN-22): a ServiceAccount
					// token bound to this pod, audience-restricted to authn-api so it
					// is useless against the shoot's own API server, rotated by kubelet
					// at ~80% of its lifetime. automountServiceAccountToken stays on:
					// controller-runtime needs the ordinary kube token.
					Volumes: []corev1.Volume{{
						Name: TokenVolumeName,
						VolumeSource: corev1.VolumeSource{
							Projected: &corev1.ProjectedVolumeSource{
								Sources: []corev1.VolumeProjection{{
									ServiceAccountToken: &corev1.ServiceAccountTokenProjection{
										Audience:          auth.WorkloadCredentialAudience,
										ExpirationSeconds: new(TokenExpirationSeconds),
										Path:              TokenFileName,
									},
								}},
							},
						},
					}},
					Containers: []corev1.Container{
						{
							Name:  "plugin-controller",
							Image: params.Image,
							Env:   env,
							SecurityContext: &corev1.SecurityContext{
								AllowPrivilegeEscalation: new(false),
								ReadOnlyRootFilesystem:   new(true),
								Capabilities: &corev1.Capabilities{
									Drop: []corev1.Capability{"ALL"},
								},
							},
							VolumeMounts: []corev1.VolumeMount{{
								Name:      TokenVolumeName,
								MountPath: TokenMountPath,
								ReadOnly:  true,
							}},
							LivenessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/livez",
										Port: intstr.FromInt32(healthPort),
									},
								},
								InitialDelaySeconds: 5,
								PeriodSeconds:       10,
							},
							ReadinessProbe: &corev1.Probe{
								ProbeHandler: corev1.ProbeHandler{
									HTTPGet: &corev1.HTTPGetAction{
										Path: "/readyz",
										Port: intstr.FromInt32(healthPort),
									},
								},
								InitialDelaySeconds: 5,
								PeriodSeconds:       5,
							},
						},
					},
				},
			},
		},
	}
}

// Validate reports the first missing required Deployment parameter.
func (p *DeploymentParams) Validate() error {
	if p.Image == "" {
		return fmt.Errorf("plugin-controller image is empty")
	}
	if p.ClusterID == "" {
		return fmt.Errorf("cluster id is empty")
	}
	if p.OrganizationID == "" {
		return fmt.Errorf("organization id is empty")
	}
	if p.CatalogAPIURL == "" {
		return fmt.Errorf("catalog-api URL is empty")
	}
	if p.AuthnAPIURL == "" {
		return fmt.Errorf("authn-api URL is empty")
	}
	return nil
}

// InstalledByPolicyName names the ValidatingAdmissionPolicy that guards the
// PluginInstallation installed-by annotation, and its binding.
const InstalledByPolicyName = "fundament-plugininstallation-installed-by"

// installedByAnnotation is the annotation as a CEL string literal.
var installedByAnnotation = strconv.Quote(pluginsv1.AnnotationInstalledBy)

// InstalledByPolicy makes the installed-by annotation trustworthy enough to
// show as who to contact about an installation:
//
//   - On create it may be left out (an older console or Terraform provider, the
//     sandbox), but when set it must name the user making the request. A
//     console user's request reaches the shoot as that user's ServiceAccount,
//     whose name carries the user ID, so a user can only name themselves, and a
//     request that is not a user's (an admin kubeconfig) cannot name anyone.
//   - On update it cannot change, nor be added or removed afterwards.
//
// It does not hold against a cluster admin. A user bound to cluster-admin may
// impersonate another user's ServiceAccount (kubectl --as passes through
// kube-api-proxy), and the policy then sees that user, so it lets the request
// name them. It cannot tell: the apiserver gives admission the impersonated
// identity. Such a user could delete the policy anyway; it keeps everyone
// else, and every honest client, to the truth.
//
// The status subresource is not matched: the controller's status writes never
// touch metadata.
func InstalledByPolicy() *admissionregistrationv1.ValidatingAdmissionPolicy {
	failurePolicy := admissionregistrationv1.Fail
	return &admissionregistrationv1.ValidatingAdmissionPolicy{
		ObjectMeta: metav1.ObjectMeta{
			Name:   InstalledByPolicyName,
			Labels: Labels(),
		},
		Spec: admissionregistrationv1.ValidatingAdmissionPolicySpec{
			FailurePolicy: &failurePolicy,
			MatchConstraints: &admissionregistrationv1.MatchResources{
				ResourceRules: []admissionregistrationv1.NamedRuleWithOperations{{
					RuleWithOperations: admissionregistrationv1.RuleWithOperations{
						Operations: []admissionregistrationv1.OperationType{
							admissionregistrationv1.Create,
							admissionregistrationv1.Update,
						},
						Rule: admissionregistrationv1.Rule{
							APIGroups:   []string{pluginsv1.GroupVersion.Group},
							APIVersions: []string{"*"},
							Resources:   []string{"plugininstallations"},
						},
					},
				}},
			},
			Variables: []admissionregistrationv1.Variable{
				{
					Name: "installedBy",
					Expression: fmt.Sprintf(
						"has(object.metadata.annotations) && %[1]s in object.metadata.annotations ? object.metadata.annotations[%[1]s] : ''",
						installedByAnnotation),
				},
				{
					Name: "oldInstalledBy",
					Expression: fmt.Sprintf(
						"oldObject != null && has(oldObject.metadata.annotations) && %[1]s in oldObject.metadata.annotations ? oldObject.metadata.annotations[%[1]s] : ''",
						installedByAnnotation),
				},
			},
			Validations: []admissionregistrationv1.Validation{
				{
					Expression: fmt.Sprintf(
						"request.operation != 'CREATE' || variables.installedBy == '' || request.userInfo.username == %s + variables.installedBy",
						strconv.Quote(shoot.UserSAUsernamePrefix)),
					Message: pluginsv1.AnnotationInstalledBy + " must be the user ID of whoever creates the installation",
					Reason:  new(metav1.StatusReasonForbidden),
				},
				{
					Expression: "request.operation != 'UPDATE' || variables.installedBy == variables.oldInstalledBy",
					Message:    pluginsv1.AnnotationInstalledBy + " cannot be changed",
					Reason:     new(metav1.StatusReasonForbidden),
				},
			},
		},
	}
}

// InstalledByPolicyBinding puts InstalledByPolicy into effect cluster-wide.
func InstalledByPolicyBinding() *admissionregistrationv1.ValidatingAdmissionPolicyBinding {
	return &admissionregistrationv1.ValidatingAdmissionPolicyBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:   InstalledByPolicyName,
			Labels: Labels(),
		},
		Spec: admissionregistrationv1.ValidatingAdmissionPolicyBindingSpec{
			PolicyName:        InstalledByPolicyName,
			ValidationActions: []admissionregistrationv1.ValidationAction{admissionregistrationv1.Deny},
		},
	}
}
