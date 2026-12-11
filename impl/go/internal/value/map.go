package value

import (
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

// Maps keep a key index and an insertion-order index. Both are persistent;
// existing ordinals survive replacement, and reinsertion gets a new ordinal.
// A Map made from pairs keeps them and builds both indexes in one pass: a
// large one at once, a small one only when it is first changed, since most
// decoded Maps are small and only read.
type mapView struct {
	built    sync.Once
	keys     *tree[string, int]
	order    *tree[int, Pair]
	next     int
	once     sync.Once
	pairs    []Pair
	contents atomic.Int64
	// seeded means pairs is the whole Map, in order, as it was made.
	seeded bool
}

// smallMap is the size up to which a seeded Map looks keys up by scanning
// and defers its indexes.
const smallMap = 8

func newMapView(pairs []Pair) *mapView {
	view := &mapView{next: len(pairs), pairs: pairs, seeded: true}
	view.once.Do(func() {})
	if len(pairs) > smallMap {
		view.trees()
	}
	return view
}

// trees returns both indexes, building a seeded Map's on first use.
func (view *mapView) trees() (*tree[string, int], *tree[int, Pair]) {
	if view.seeded {
		view.built.Do(func() {
			view.order = buildOrder(view.pairs, 0)
			byKey := make([]int, len(view.pairs))
			for i := range byKey {
				byKey[i] = i
			}
			slices.SortFunc(byKey, func(a, b int) int { return strings.Compare(view.pairs[a].Key, view.pairs[b].Key) })
			view.keys = buildKeys(view.pairs, byKey)
		})
	}
	return view.keys, view.order
}

// buildOrder and buildKeys make balanced trees from sorted entries.
func buildOrder(pairs []Pair, first int) *tree[int, Pair] {
	if len(pairs) == 0 {
		return nil
	}
	mid := len(pairs) / 2
	return treeNode(first+mid, pairs[mid], 1, buildOrder(pairs[:mid], first), buildOrder(pairs[mid+1:], first+mid+1))
}
func buildKeys(pairs []Pair, byKey []int) *tree[string, int] {
	if len(byKey) == 0 {
		return nil
	}
	mid := len(byKey) / 2
	i := byKey[mid]
	return treeNode(pairs[i].Key, i, 1, buildKeys(pairs, byKey[:mid]), buildKeys(pairs, byKey[mid+1:]))
}

func (v Value) MapLen() int {
	if view, ok := v.data.(*mapView); ok {
		if view.seeded {
			return len(view.pairs)
		}
		return treeTotal(view.order)
	}
	return len(v.Entries())
}

// MapEntry reads an already-normalized key; unlike Get it distinguishes a
// present Nothing from an absent key.
func (v Value) MapEntry(key string) (Value, bool) {
	if view, ok := v.data.(*mapView); ok {
		if view.seeded && len(view.pairs) <= smallMap {
			for _, p := range view.pairs {
				if p.Key == key {
					return p.Val, true
				}
			}
			return Value{}, false
		}
		keys, order := view.trees()
		if found := treeFind(keys, key); found != nil {
			return treeFind(order, found.val).val.Val, true
		}
		return Value{}, false
	}
	for _, p := range v.Entries() {
		if p.Key == key {
			return p.Val, true
		}
	}
	return Value{}, false
}

// SetMapEntry changes one normalized key, copying only the affected paths.
func (v Value) SetMapEntry(key string, part Value, deleting bool) Value {
	view, ok := v.data.(*mapView)
	if !ok {
		view = newMapView(v.Entries())
	}
	keys, order := view.trees()
	found := treeFind(keys, key)
	if deleting && found == nil {
		return v
	}
	next := &mapView{keys: keys, order: order, next: view.next}
	if deleting {
		next.keys = treeRemove(keys, key)
		next.order = treeRemove(order, found.val)
	} else {
		ordinal := view.next
		if found != nil {
			ordinal = found.val
		} else {
			next.keys = treePut(keys, key, ordinal, 1)
			next.next++
		}
		next.order = treePut(order, ordinal, Pair{Key: key, Val: part}, 1)
	}
	v.data = next
	return v
}
func (v Value) MapContents(size func(Value) int64) int64 {
	if view, ok := v.data.(*mapView); ok {
		if cached := view.contents.Load(); cached != 0 {
			return cached - 1
		}
	}
	var total int64
	visit := func(p Pair) { total += int64(16+len(p.Key)) + size(p.Val) }
	if view, ok := v.data.(*mapView); ok && !view.seeded {
		treeWalk(view.order, visit)
	} else {
		for _, p := range v.Entries() {
			visit(p)
		}
	}
	v.CacheMapContents(total)
	return total
}
func (v Value) CacheMapContents(contents int64) {
	if view, ok := v.data.(*mapView); ok {
		view.contents.Store(contents + 1)
	}
}
