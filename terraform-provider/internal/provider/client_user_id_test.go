package provider

import (
	"context"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func signedTestToken(t *testing.T, subject string) string {
	t.Helper()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.RegisteredClaims{Subject: subject}).
		SignedString([]byte("test-secret"))
	require.NoError(t, err)
	return token
}

func TestFundamentClientUserID(t *testing.T) {
	t.Parallel()

	userID := uuid.New().String()
	client := &FundamentClient{TokenSource: StaticTokenSource(signedTestToken(t, userID))}

	got, err := client.UserID(context.Background())
	require.NoError(t, err)
	assert.Equal(t, userID, got)
}

func TestFundamentClientUserID_NoTokenSource(t *testing.T) {
	t.Parallel()

	got, err := (&FundamentClient{}).UserID(context.Background())
	require.NoError(t, err)
	assert.Empty(t, got)
}

// A workload or other non-user token has a subject that is not a user ID; it
// must not end up in the installed-by annotation.
func TestFundamentClientUserID_SubjectNotAUserID(t *testing.T) {
	t.Parallel()

	client := &FundamentClient{TokenSource: StaticTokenSource(signedTestToken(t, "system:plugin-controller"))}

	_, err := client.UserID(context.Background())
	require.Error(t, err)
}

func TestFundamentClientUserID_NotAJWT(t *testing.T) {
	t.Parallel()

	client := &FundamentClient{TokenSource: StaticTokenSource("not-a-jwt")}

	_, err := client.UserID(context.Background())
	require.Error(t, err)
}
