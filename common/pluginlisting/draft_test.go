package pluginlisting

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
)

func TestDraftEqualIgnoresCategoryOrder(t *testing.T) {
	a, b := uuid.New(), uuid.New()

	assert.True(t, (&Draft{CategoryIDs: []uuid.UUID{a, b}}).Equal(&Draft{CategoryIDs: []uuid.UUID{b, a}}))
	assert.False(t, (&Draft{CategoryIDs: []uuid.UUID{a}}).Equal(&Draft{CategoryIDs: []uuid.UUID{a, b}}))
}

func TestSortCategoryIDs(t *testing.T) {
	a := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	b := uuid.MustParse("00000000-0000-0000-0000-000000000002")
	ids := []uuid.UUID{b, a}

	SortCategoryIDs(ids)

	assert.Equal(t, []uuid.UUID{a, b}, ids)
}
