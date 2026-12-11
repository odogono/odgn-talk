// Package value holds the shared value model, used by the Go embedding seam
// and the internal Abstract Machine. Constructors own and normalize inputs.
package value

import (
	"fmt"
	"math/big"
	"slices"
	"sync/atomic"

	"northtalk.org/go/internal/decimal"
	coreunicode "northtalk.org/go/internal/unicode"
)

type Kind uint8

const (
	Nothing Kind = iota
	Boolean
	Number
	Quantity
	Text
	Bytes
	List
	Map
	Range
	Instant
	CivilDate
	Pattern
	Function
	Object
	Path
	Iterator
	BinaryReader
	Replacement
	Deadline
)

var KindNames = []string{"nothing", "boolean", "number", "quantity", "text", "bytes", "list", "map", "range", "instant", "civil date", "pattern", "function", "object", "path", "iterator", "reader", "replacement", "deadline"}

type DateFields struct {
	Year, Month, Day                  int
	HasTime                           bool
	Hour, Minute, Second, Microsecond int
}
type Pair struct {
	Key string
	Val Value
}
type ObjectData struct {
	Kind, ID string
	Handle   any
	Disposed *atomic.Bool // Core lifecycle state; identity and encoding ignore it.
}
type FunctionData struct {
	CodeState any
	Body      int
	Owner     any
	Group     any
	Name      string
	// Arity is value metadata, retained even when a save drops stale code.
	Required, Total int
	Home, Code      string
	Captures        []Pair
}

// WireFunction is the CodeState of a Function Value another Core made and
// the Message Layer carried: its Code is the opaque token, and Display its
// whole display form. Saves never hold one.
type WireFunction struct {
	Display string
	// Unit identifies the defining source, independently of the opaque token.
	Unit    [32]byte
	HasUnit bool
}

// WireDisplay is a carried Function Value's display form, if it is one.
func (f *FunctionData) WireDisplay() (string, bool) {
	w, ok := f.CodeState.(WireFunction)
	return w.Display, ok
}

// IteratorData is private machine state retained by an internal value.
// Advancement copies it before rebinding the iterator.
type IteratorData struct {
	Snapshot  Value
	Position  int
	Remaining decimal.Number
	Current   decimal.Number
	Done      bool
}

// Fields are internal to the Core. Consumers must rebind values rather than
// mutate their container slices or metadata; constructors copy all slices.
type ReaderData struct {
	Snapshot Value
	Position int
}

type ReplacementData struct {
	Subject      Value
	Matches      []Value
	Position, At int
	Parts        []string
}

// DeadlineData is a Timeout Block's deadline, kept on the stack below its
// body: the Instant in Clock nanoseconds, and the block's duration as a
// Quantity in `ms` (ADR 0073).
type DeadlineData struct {
	At    *big.Int
	After Value
}

// Value is a compact tagged value. A container slot holds only its kind,
// flags and an immutable payload, rather than metadata for every value kind.
// Copies share payloads; transformations rebind rather than mutate them.
type Value struct {
	_           [0]func() // Payloads can contain slices; Values are not map keys.
	Kind        Kind
	CoreMessage bool
	Bool        bool
	data        any
}

// Fields is temporary construction data and the stable snapshot wire layout.
// It is never stored as a container element. Internal callers own the supplied
// slices and metadata; public constructors copy and normalize their inputs.
type Fields struct {
	// CoreMessage marks only a Core-generated error message. It is visible to
	// Scripts but omitted from parity Trace values (chapter 11).
	CoreMessage bool

	Reader      *ReaderData
	Replacement *ReplacementData
	Iterator    *IteratorData
	Deadline    *DeadlineData
	Kind        Kind
	Bool        bool
	Number      decimal.Number
	Text        string
	Bytes       []byte
	Items       []Value
	Entries     []Pair
	Unit        Unit
	Date        DateFields
	Seconds     int64
	Micros      int32
	Object      *ObjectData
	Function    *FunctionData
}

type quantityData struct {
	number decimal.Number
	unit   Unit
}
type instantData struct {
	seconds int64
	micros  int32
}

func (f Fields) Value() Value {
	v := Value{Kind: f.Kind, CoreMessage: f.CoreMessage, Bool: f.Bool}
	switch f.Kind {
	case Number:
		v.data = f.Number
	case Quantity:
		v.data = quantityData{f.Number, f.Unit}
	case Text, Pattern:
		v.data = f.Text
	case List, Range, Path:
		v.data = f.Items
	case Bytes:
		v.data = f.Bytes
	case Map:
		v.data = f.Entries
	case CivilDate:
		v.data = f.Date
	case Instant:
		v.data = instantData{f.Seconds, f.Micros}
	case Object:
		v.data = f.Object
	case Function:
		v.data = f.Function
	case Iterator:
		v.data = f.Iterator
	case BinaryReader:
		v.data = f.Reader
	case Replacement:
		v.data = f.Replacement
	case Deadline:
		v.data = f.Deadline
	}
	return v
}

func (v Value) Number() decimal.Number {
	if q, ok := v.data.(quantityData); ok {
		return q.number
	}
	n, _ := v.data.(decimal.Number)
	return n
}
func (v Value) Unit() Unit     { q, _ := v.data.(quantityData); return q.unit }
func (v Value) Seconds() int64 { i, _ := v.data.(instantData); return i.seconds }
func (v Value) Micros() int32  { i, _ := v.data.(instantData); return i.micros }
func (v Value) WithNumber(n decimal.Number) Value {
	if v.Kind == Quantity {
		v.data = quantityData{n, v.Unit()}
	} else {
		v.data = n
	}
	return v
}
func (v Value) Items() []Value {
	if view := v.view(); view != nil {
		if items := view.items.Load(); items != nil {
			return *items
		}
		items := make([]Value, 0, v.ListLen())
		treeWalk(view.root, func(chunk []Value) { items = append(items, chunk...) })
		items = append(items, view.tail.prefix(view.tailLen)...)
		// Concurrent first reads may build equal copies; keep the published one.
		if !view.items.CompareAndSwap(nil, &items) {
			return *view.items.Load()
		}
		return items
	}
	x, _ := v.data.([]Value)
	return x
}

// CachedContents returns a container's previously computed logical contents.
// Size uses it to walk uncached descendants iteratively, retaining the fast
// path for Values shared across instructions.
func (v Value) CachedContents() (int64, bool) {
	var cached int64
	if v.Kind == List {
		if view := v.view(); view != nil {
			cached = view.contents.Load()
		}
	}
	if v.Kind == Map {
		if view, ok := v.data.(*mapView); ok {
			cached = view.contents.Load()
		}
	}
	return cached - 1, cached != 0
}
func (v Value) WithItems(x []Value) Value {
	if v.Kind == List || v.Kind == Range || v.Kind == Path {
		v.data = x
	}
	return v
}
func (v Value) Text() string  { x, _ := v.data.(string); return x }
func (v Value) Bytes() []byte { x, _ := v.data.([]byte); return x }
func (v Value) Entries() []Pair {
	if view, ok := v.data.(*mapView); ok {
		view.once.Do(func() {
			view.pairs = make([]Pair, 0, treeTotal(view.order))
			treeWalk(view.order, func(p Pair) { view.pairs = append(view.pairs, p) })
		})
		return view.pairs
	}
	x, _ := v.data.([]Pair)
	return x
}
func (v Value) WithEntries(x []Pair) Value {
	if v.Kind == Map {
		v.data = x
	}
	return v
}
func (v Value) Date() DateFields        { x, _ := v.data.(DateFields); return x }
func (v Value) Object() *ObjectData     { x, _ := v.data.(*ObjectData); return x }
func (v Value) Function() *FunctionData { x, _ := v.data.(*FunctionData); return x }
func (v Value) WithFunction(x *FunctionData) Value {
	if v.Kind == Function {
		v.data = x
	}
	return v
}
func (v Value) Iterator() *IteratorData       { x, _ := v.data.(*IteratorData); return x }
func (v Value) Reader() *ReaderData           { x, _ := v.data.(*ReaderData); return x }
func (v Value) Replacement() *ReplacementData { x, _ := v.data.(*ReplacementData); return x }
func (v Value) Deadline() *DeadlineData       { x, _ := v.data.(*DeadlineData); return x }

// Fields returns the snapshot representation without copying containers.
func (v Value) Fields() Fields {
	return Fields{Kind: v.Kind, CoreMessage: v.CoreMessage, Bool: v.Bool, Text: v.Text(), Items: v.Items(),
		Number: v.Number(), Unit: v.Unit(), Bytes: v.Bytes(), Entries: v.Entries(), Date: v.Date(),
		Seconds: v.Seconds(), Micros: v.Micros(), Object: v.Object(), Function: v.Function(),
		Iterator: v.Iterator(), Reader: v.Reader(), Replacement: v.Replacement(), Deadline: v.Deadline()}
}

func NewText(s string) (Value, error) {
	s, e := coreunicode.NFC(s)
	return Fields{Kind: Text, Text: s}.Value(), e
}
func NewMap(pairs []Pair) (Value, error) {
	out := make([]Pair, len(pairs))
	// A small Map checks for a repeated key by scanning, without a set.
	var seen map[string]bool
	if len(pairs) > smallMap {
		seen = make(map[string]bool, len(pairs))
	}
	for i, p := range pairs {
		key, e := coreunicode.NFC(p.Key)
		if e != nil {
			return Value{}, e
		}
		repeated := seen[key]
		if seen == nil {
			repeated = slices.ContainsFunc(out[:i], func(q Pair) bool { return q.Key == key })
		} else {
			seen[key] = true
		}
		if repeated {
			return Value{}, fmt.Errorf("duplicate map key %q", key)
		}
		out[i] = Pair{key, p.Val}
	}
	return Value{Kind: Map, data: newMapView(out)}, nil
}
func NewBytes(b []byte) Value { return Fields{Kind: Bytes, Bytes: slices.Clone(b)}.Value() }
func NewQuantity(n decimal.Number, s string) (Value, error) {
	u, e := ParseUnit(s)
	if e != nil {
		return Value{}, e
	}
	if len(u.Slots) == 0 {
		return Fields{Kind: Number, Number: n}.Value(), nil
	}
	return Fields{Kind: Quantity, Number: n, Unit: u}.Value(), nil
}
func NewRange(a, b Value) (Value, error) {
	if a.Kind != b.Kind || a.Kind != Number && a.Kind != Quantity {
		return Value{}, fmt.Errorf("range ends must be numbers or quantities")
	}
	if a.Kind == Quantity && !a.Unit().Compatible(b.Unit()) {
		return Value{}, fmt.Errorf("range dimensions differ")
	}
	return Fields{Kind: Range, Items: []Value{a, b}}.Value(), nil
}

// PositionLimit is the largest magnitude of a Path position (chapter 3, Paths).
const PositionLimit = 1<<31 - 1

// PathStep reports whether v can be a Path segment: text, a key, or a
// non-zero integer position within PositionLimit.
func IsPathStep(v Value) bool {
	if v.Kind == Text {
		return true
	}
	if v.Kind != Number || v.Number().Exponent() != 0 {
		return false
	}
	i, ok := v.Number().SmallInteger()
	return ok && i != 0 && i >= -PositionLimit && i <= PositionLimit
}

// ErrorPath is an error's `path` field (ADR 0184): the longest leading
// prefix of the steps taken that is a Path, an integral position such as
// 1.0 written 1.
func ErrorPath(steps []Value) Value {
	out := make([]Value, 0, len(steps))
	for _, s := range steps {
		if s.Kind == Number {
			if i, ok := s.Number().Integer(); ok && i.IsInt64() {
				s = Fields{Kind: Number, Number: decimal.FromInt(i.Int64())}.Value()
			}
		}
		if !IsPathStep(s) {
			break
		}
		out = append(out, s)
	}
	return Fields{Kind: Path, Items: out}.Value()
}

// NewPath builds a Path from its segments (ADR 0184), refusing any step a
// Path can't hold. Keys are normalised to NFC.
func NewPath(steps []Value) (Value, error) {
	out := make([]Value, len(steps))
	for i, s := range steps {
		if !IsPathStep(s) {
			return Value{}, fmt.Errorf("invalid Path step %s", s.Display())
		}
		if s.Kind == Text {
			t, e := NewText(s.Text())
			if e != nil {
				return Value{}, e
			}
			s = t
		}
		out[i] = s
	}
	return Fields{Kind: Path, Items: out}.Value(), nil
}

func (v Value) Get(key string) Value {
	key, e := coreunicode.NFC(key)
	if e != nil {
		return Value{}
	}
	result, _ := v.MapEntry(key)
	return result
}
func (v Value) Equal(w Value) bool { return NewComparer(false).Equal(v, w) }

// Compare reports the first unequal list pair, so a later unorderable value
// cannot mask an earlier ordering decision (chapter 3).
func (v Value) Compare(w Value) (int, error) { return NewComparer(false).Compare(v, w) }
func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
