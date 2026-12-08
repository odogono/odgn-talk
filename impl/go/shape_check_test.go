package northtalk

import "testing"

// Host checks (ADR 0176): a Host-built Shape, the Built-in's acceptance and report.
func TestConformsAndExplain(t *testing.T) {
	text := func(s string) Value { v, _ := Text(s); return v }
	line := MapShape(Field{Key: "sku", Shape: TextShape}, Field{Key: "qty", Shape: NumberShape})
	invoice := MapShape(
		Field{Key: "amount", Shape: QuantityOf("GBP")},
		Field{Key: "lines", Shape: ListOf(line)},
		Field{Key: "ref", Shape: TextShape, Optional: true},
	)
	good, _ := Map(KV("lines", List()), KV("amount", must(Quantity(mustDec(Int(3)), "GBP"))))
	if !Conforms(good, invoice) {
		t.Fatal("a fitting value should conform")
	}
	if got := encoded(t, Explain(good, invoice)); got != "[]" {
		t.Fatalf("explain of a fit = %s", got)
	}
	sku, _ := Map(KV("sku", Int(1)), KV("qty", Int(2)))
	bad, _ := Map(KV("lines", List(sku, text("x"))))
	want := `[{"code":"wrong kind","expected":"GBP","got":"nothing","value":null,"path":{"$path":["amount"]}},` +
		`{"code":"wrong kind","expected":"text","got":"number","value":1,"path":{"$path":["lines",1,"sku"]}},` +
		`{"code":"wrong kind","expected":"map","got":"text","value":"x","path":{"$path":["lines",2]}}]`
	if Conforms(bad, invoice) {
		t.Fatal("a mismatch should not conform")
	}
	if got := encoded(t, Explain(bad, invoice)); got != want {
		t.Fatalf("explain = %s", got)
	}
	union := encoded(t, Explain(Int(3), Optional(OneOf(TextShape, BoolShape))))
	wantUnion := `[{"code":"wrong kind","expected":"text or boolean or nothing","got":"number","value":3,` +
		`"alternatives":[[{"code":"wrong kind","expected":"text","got":"number","value":3}],` +
		`[{"code":"wrong kind","expected":"boolean","got":"number","value":3}]]}]`
	if union != wantUnion {
		t.Fatalf("union explain = %s", union)
	}
}

func TestLiteralShape(t *testing.T) {
	text := func(s string) Value { v, _ := Text(s); return v }
	dir := OneOf(Literal(text("ascending")), Literal(text("descending")))
	if !Conforms(text("ascending"), dir) {
		t.Fatal("exact text literal should conform")
	}
	if Conforms(text("Ascending"), dir) {
		t.Fatal("literal text must be case-sensitive")
	}
	wantDir := `[{"code":"wrong kind","expected":"\"ascending\" or \"descending\"","got":"text","value":"sideways",` +
		`"alternatives":[[{"code":"wrong kind","expected":"\"ascending\"","got":"text","value":"sideways"}],` +
		`[{"code":"wrong kind","expected":"\"descending\"","got":"text","value":"sideways"}]]}]`
	if got := encoded(t, Explain(text("sideways"), dir)); got != wantDir {
		t.Fatalf("dir explain = %s", got)
	}
	meter := Literal(must(Quantity(mustDec(Int(1)), "m")))
	onePointZeroM := must(Quantity(mustDec(must(Dec("1.0"))), "m"))
	hundredCM := must(Quantity(mustDec(Int(100)), "cm"))
	if !Conforms(onePointZeroM, meter) {
		t.Fatal("1.0 m should conform to 1 m")
	}
	if Conforms(hundredCM, meter) {
		t.Fatal("100 cm must not conform to 1 m")
	}
	if got := encoded(t, Explain(hundredCM, meter)); got != `[{"code":"wrong kind","expected":"1 m","got":"quantity","value":{"$quantity":["100","cm"]}}]` {
		t.Fatalf("meter explain = %s", got)
	}
	defer func() {
		r := recover()
		he, ok := r.(*HostError)
		if !ok || he.Code != InvalidValue {
			t.Fatalf("Literal(Nothing) panic = %#v, want InvalidValue", r)
		}
	}()
	_ = Literal(Nothing)
}

func must(v Value, err error) Value {
	if err != nil {
		panic(err)
	}
	return v
}

func mustDec(v Value) Decimal {
	d, ok := v.AsDec()
	if !ok {
		panic("not a number")
	}
	return d
}

func encoded(t *testing.T, v Value) string {
	t.Helper()
	b, err := EncodeValue(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
