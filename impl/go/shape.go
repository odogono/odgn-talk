package northtalk

import (
	"northtalk.org/go/internal/shape"
	corevalue "northtalk.org/go/internal/value"
)

type Shape struct{ inner shape.Shape }
type Field struct {
	Key      string
	Shape    Shape
	Optional bool
}

var (
	AnyShape       Shape = Shape{shape.Shape{Kind: "any"}}
	ValueShape     Shape = Shape{shape.Shape{Kind: "value"}}
	NothingShape   Shape = kindShape("nothing")
	BoolShape      Shape = kindShape("boolean")
	NumberShape    Shape = kindShape("number")
	TextShape      Shape = kindShape("text")
	BytesShape     Shape = kindShape("bytes")
	InstantShape   Shape = kindShape("instant")
	RangeShape     Shape = kindShape("range")
	PathShape      Shape = kindShape("path")
	CivilDateShape Shape = kindShape("civil date")
	PatternShape   Shape = kindShape("pattern")
	FunctionShape  Shape = kindShape("function")
)

func kindShape(name string) Shape { return Shape{shape.Shape{Kind: "kind", Name: name}} }
func QuantityOf(unit string) Shape {
	u, e := corevalue.ParseUnit(unit)
	if e != nil {
		panic(&HostError{Code: InvalidValue, Detail: e.Error()})
	}
	return Shape{shape.Shape{Kind: "quantity", Name: u.String()}}
}
func QuantityKind(kind string) Shape { return Shape{shape.Shape{Kind: "unitKind", Name: kind}} }
func Literal(v Value) Shape {
	switch v.inner.Kind {
	case corevalue.Text, corevalue.Number, corevalue.Quantity, corevalue.Boolean:
		return Shape{shape.Shape{Kind: "literal", Literal: v.inner}}
	default:
		panic(&HostError{Code: InvalidValue, Detail: "A literal Shape requires text, a number, a Quantity or a boolean"})
	}
}
func ListOf(s Shape) Shape   { return Shape{shape.Shape{Kind: "list", Of: []shape.Shape{s.inner}}} }
func Optional(s Shape) Shape { return Shape{shape.Shape{Kind: "optional", Of: []shape.Shape{s.inner}}} }
func OneOf(ss ...Shape) Shape {
	out := shape.Shape{Kind: "oneOf"}
	for _, s := range ss {
		out.Of = append(out.Of, s.inner)
	}
	return Shape{out}
}
func MapShape(fields ...Field) Shape { return mapShape(false, fields) }
func OpenMap(fields ...Field) Shape  { return mapShape(true, fields) }
func mapShape(open bool, fields []Field) Shape {
	out := shape.Shape{Kind: "map", Open: open}
	for _, f := range fields {
		out.Fields = append(out.Fields, shape.Field{Key: f.Key, Shape: f.Shape.inner, Optional: f.Optional})
	}
	return Shape{out}
}
func ObjectShape(kind *ObjectKind) Shape {
	if kind == nil {
		panic(&HostError{Code: InvalidValue, Detail: "nil Object Kind"})
	}
	return Shape{shape.Shape{Kind: "object", Name: kind.name}}
}

// Conforms reports whether v fits s, with a Capability argument's acceptance (ADR 0176).
func Conforms(v Value, s Shape) bool {
	diags, _ := shape.Diagnostics(v.inner, s.inner, true, 0)
	return len(diags) == 0
}

// Explain gives the explain Built-in's report for v against s (ADR 0176).
func Explain(v Value, s Shape) Value {
	diags, _ := shape.Diagnostics(v.inner, s.inner, false, 0)
	records := make([]corevalue.Value, len(diags))
	for i, d := range diags {
		records[i] = shape.Record(d)
	}
	return Value{corevalue.NewList(records)}
}
