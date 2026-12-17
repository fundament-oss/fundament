package authz

import (
	"context"
	"fmt"
	"strconv"

	"github.com/openfga/go-sdk/client"
)

// Check is one (action, resource) pair for CheckAll; the subject is shared.
type Check struct {
	Action   Action
	Resource Object
}

// CheckAll asks OpenFGA whether subject holds each check, in one BatchCheck
// call rather than one Check per relation as Evaluations does. The decisions
// come back in the order of checks. A check OpenFGA could not answer fails the
// whole call: a caller that hides what the user may not do must not read an
// error as "no".
//
// Unlike Evaluate it sends no check context, so a check whose action or
// resource carries properties, for a conditional relation, is refused rather
// than asked without them.
func (c *Client) CheckAll(ctx context.Context, subject Object, checks []Check) ([]bool, error) {
	if len(checks) == 0 {
		return nil, nil
	}
	for _, check := range checks {
		if check.Action.Properties != nil || check.Resource.Properties != nil {
			return nil, fmt.Errorf("batch check: %s on %s has properties, which CheckAll does not send; use Evaluate",
				check.Action.Name, check.Resource)
		}
	}

	ctx, cancel := context.WithTimeout(ctx, callBudget)
	defer cancel()

	storeID, err := c.store.ID(ctx)
	if err != nil {
		return nil, err
	}

	// A correlation id may hold letters, digits and hyphens only, so the index
	// in checks is used as is.
	items := make([]client.ClientBatchCheckItem, len(checks))
	for i, check := range checks {
		items[i] = client.ClientBatchCheckItem{
			User:          subject.String(),
			Relation:      string(check.Action.Name),
			Object:        check.Resource.String(),
			CorrelationId: strconv.Itoa(i),
		}
	}

	resp, err := c.fga.BatchCheck(ctx).
		Body(client.ClientBatchCheckRequest{Checks: items}).
		Options(client.BatchCheckOptions{StoreId: &storeID}).
		Execute()
	if err != nil {
		return nil, fmt.Errorf("batch check: %w", err)
	}

	results := resp.GetResult()
	decisions := make([]bool, len(checks))
	for i, check := range checks {
		result, ok := results[strconv.Itoa(i)]
		if !ok {
			return nil, fmt.Errorf("batch check: no result for %s on %s", check.Action.Name, check.Resource)
		}
		if checkErr, ok := result.GetErrorOk(); ok && checkErr != nil {
			return nil, fmt.Errorf("batch check: %s on %s: %s", check.Action.Name, check.Resource, checkErr.GetMessage())
		}
		decisions[i] = result.GetAllowed()
	}

	return decisions, nil
}
