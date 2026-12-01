package manifests

import (
	"testing"

	"github.com/google/cel-go/cel"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	admissionregistrationv1 "k8s.io/api/admissionregistration/v1"

	"github.com/fundament-oss/fundament/cluster-worker/pkg/client/shoot"
	pluginsv1 "github.com/fundament-oss/fundament/plugin-controller/pkg/api/v1"
)

// admits evaluates InstalledByPolicy's variables and validations the way the
// apiserver does, for one request: true when every validation passes. A nil
// annotations map is an object without metadata.annotations; a nil oldObject is
// a create.
func admits(t *testing.T, operation, username string, oldAnnotations, annotations map[string]any, isCreate bool) bool {
	t.Helper()

	env, err := cel.NewEnv(
		cel.Variable("object", cel.DynType),
		cel.Variable("oldObject", cel.DynType),
		cel.Variable("request", cel.DynType),
		cel.Variable("variables", cel.DynType),
	)
	require.NoError(t, err)

	object := installationObject(annotations)
	var oldObject any
	if !isCreate {
		oldObject = installationObject(oldAnnotations)
	}

	policy := InstalledByPolicy()
	variables := map[string]any{}
	activation := func() map[string]any {
		return map[string]any{
			"object":    object,
			"oldObject": oldObject,
			"request": map[string]any{
				"operation": operation,
				"userInfo":  map[string]any{"username": username},
			},
			"variables": variables,
		}
	}
	eval := func(expression string) any {
		ast, issues := env.Compile(expression)
		require.NoError(t, issues.Err(), expression)
		program, err := env.Program(ast)
		require.NoError(t, err, expression)
		out, _, err := program.Eval(activation())
		require.NoError(t, err, expression)
		return out.Value()
	}

	for _, variable := range policy.Spec.Variables {
		variables[variable.Name] = eval(variable.Expression)
	}
	for _, validation := range policy.Spec.Validations {
		passed, ok := eval(validation.Expression).(bool)
		require.True(t, ok, validation.Expression)
		if !passed {
			return false
		}
	}
	return true
}

func installationObject(annotations map[string]any) map[string]any {
	metadata := map[string]any{"name": "acme--cnpg"}
	if annotations != nil {
		metadata["annotations"] = annotations
	}
	return map[string]any{"metadata": metadata}
}

func installedBy(userID string) map[string]any {
	return map[string]any{pluginsv1.AnnotationInstalledBy: userID}
}

func TestInstalledByPolicy(t *testing.T) {
	t.Parallel()

	user := uuid.New().String()
	other := uuid.New().String()
	userSA := shoot.UserSAUsernamePrefix + user
	admin := "kubernetes-admin"

	tests := []struct {
		name           string
		operation      string
		username       string
		oldAnnotations map[string]any
		annotations    map[string]any
		create         bool
		want           bool
	}{
		{name: "user names themselves", operation: "CREATE", username: userSA, annotations: installedBy(user), create: true, want: true},
		{name: "user names someone else", operation: "CREATE", username: userSA, annotations: installedBy(other), create: true, want: false},
		{name: "user leaves it out", operation: "CREATE", username: userSA, create: true, want: true},
		{name: "user sets other annotations only", operation: "CREATE", username: userSA, annotations: map[string]any{"example.com/x": "y"}, create: true, want: true},
		{name: "user sets it empty", operation: "CREATE", username: userSA, annotations: installedBy(""), create: true, want: true},
		{name: "admin names a user", operation: "CREATE", username: admin, annotations: installedBy(user), create: true, want: false},
		{name: "admin leaves it out", operation: "CREATE", username: admin, create: true, want: true},
		{name: "update keeps it", operation: "UPDATE", username: admin, oldAnnotations: installedBy(user), annotations: installedBy(user), want: true},
		{name: "update changes it", operation: "UPDATE", username: userSA, oldAnnotations: installedBy(other), annotations: installedBy(user), want: false},
		{name: "update adds it", operation: "UPDATE", username: userSA, annotations: installedBy(user), want: false},
		{name: "update removes it", operation: "UPDATE", username: userSA, oldAnnotations: installedBy(user), want: false},
		{name: "update without it either side", operation: "UPDATE", username: admin, want: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := admits(t, tc.operation, tc.username, tc.oldAnnotations, tc.annotations, tc.create)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestInstalledByPolicyBindingDenies(t *testing.T) {
	t.Parallel()

	binding := InstalledByPolicyBinding()
	assert.Equal(t, InstalledByPolicy().Name, binding.Spec.PolicyName)
	assert.Equal(t, []admissionregistrationv1.ValidationAction{admissionregistrationv1.Deny}, binding.Spec.ValidationActions)
}
