package authz

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const checkAllStoreID = "01HZX5B9N3T7Q2W8E4R6Y1V0KM"

// batchCheckServer answers a BatchCheck with result for every correlation id,
// and records each request body it was sent.
func batchCheckServer(t *testing.T, result func(check map[string]any) map[string]any) (*httptest.Server, *[]map[string]any) {
	t.Helper()

	var bodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/stores":
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"stores": []map[string]any{{"id": checkAllStoreID, "name": "fundament",
					"created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"}},
			}))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/stores/"+checkAllStoreID+"/batch-check"):
			var body map[string]any
			assert.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			bodies = append(bodies, body)

			results := map[string]any{}
			checks, _ := body["checks"].([]any)
			for _, c := range checks {
				check, _ := c.(map[string]any)
				id, _ := check["correlation_id"].(string)
				results[id] = result(check)
			}
			assert.NoError(t, json.NewEncoder(w).Encode(map[string]any{"result": results}))
		default:
			assert.Failf(t, "unexpected request", "%s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	return srv, &bodies
}

func TestCheckAll_OneRequestDecisionsInOrder(t *testing.T) {
	t.Parallel()
	userID := uuid.New()
	clusterID := uuid.New()

	srv, bodies := batchCheckServer(t, func(check map[string]any) map[string]any {
		tupleKey, _ := check["tuple_key"].(map[string]any)
		return map[string]any{"allowed": tupleKey["relation"] == "can_view"}
	})

	c := NewClient(newRef(t, srv.URL))
	got, err := c.CheckAll(context.Background(), User(userID), []Check{
		{Action: CanEdit(), Resource: Cluster(clusterID)},
		{Action: CanView(), Resource: Cluster(clusterID)},
		{Action: CanDelete(), Resource: Cluster(clusterID)},
	})
	require.NoError(t, err)

	assert.Equal(t, []bool{false, true, false}, got)
	require.Len(t, *bodies, 1)

	checks, _ := (*bodies)[0]["checks"].([]any)
	require.Len(t, checks, 3)
	first, _ := checks[0].(map[string]any)
	tupleKey, _ := first["tuple_key"].(map[string]any)
	assert.Equal(t, "user:"+userID.String(), tupleKey["user"])
	assert.Equal(t, "can_edit", tupleKey["relation"])
	assert.Equal(t, "cluster:"+clusterID.String(), tupleKey["object"])
}

// A check OpenFGA could not answer must not read as "not allowed".
func TestCheckAll_ErrorOnOneCheckFailsTheCall(t *testing.T) {
	t.Parallel()

	srv, _ := batchCheckServer(t, func(check map[string]any) map[string]any {
		if check["correlation_id"] == "1" {
			return map[string]any{"error": map[string]any{"message": "relation not found"}}
		}
		return map[string]any{"allowed": true}
	})

	c := NewClient(newRef(t, srv.URL))
	_, err := c.CheckAll(context.Background(), User(uuid.New()), []Check{
		{Action: CanView(), Resource: Organization(uuid.New())},
		{Action: CanEdit(), Resource: Organization(uuid.New())},
	})

	require.ErrorContains(t, err, "relation not found")
}

func TestCheckAll_NoChecksNoRequest(t *testing.T) {
	t.Parallel()

	c := NewClient(newRef(t, "http://127.0.0.1:1"))
	got, err := c.CheckAll(context.Background(), User(uuid.New()), nil)

	require.NoError(t, err)
	assert.Empty(t, got)
}

// Properties feed a conditional relation's context, which CheckAll does not
// send: asking without them would answer a different question.
func TestCheckAll_RefusesChecksWithProperties(t *testing.T) {
	t.Parallel()

	c := NewClient(newRef(t, "http://127.0.0.1:1"))
	resource := ApiKey(uuid.New())
	resource.Properties = map[string]any{"expires": "2026-12-31T00:00:00Z"}

	_, err := c.CheckAll(context.Background(), User(uuid.New()), []Check{
		{Action: CanView(), Resource: Organization(uuid.New())},
		{Action: CanView(), Resource: resource},
	})

	require.ErrorContains(t, err, "has properties")
}
