package northtalk

import (
	"errors"
	"testing"
)

// `ask` is "" (`to`) or "for", and "for" only on an Operation a call asks:
// anything else is `invalid value` (ADR 0185).
func TestDefineCapabilityChecksAsk(t *testing.T) {
	c := New()
	do := func(*Call, []Value) (Value, error) { return Nothing, nil }
	start := func(*Call, []Value) error { return nil }
	for _, tc := range []struct {
		op Operation
		ok bool
	}{
		{Operation{Name: "now", Mode: Immediate, Do: do}, true},
		{Operation{Name: "now", Mode: Immediate, Ask: "for", Do: do}, true},
		{Operation{Name: "now", Mode: Suspending, Ask: "for", Start: start}, true},
		{Operation{Name: "now", Mode: Immediate, Ask: "to", Do: do}, false},
		{Operation{Name: "now", Mode: Immediate, Ask: "For", Do: do}, false},
		{Operation{Name: "log", Mode: FireAndForget, Ask: "for", Fire: start}, false},
	} {
		_, err := c.DefineCapability("x", tc.op)
		var host *HostError
		if tc.ok && err != nil || !tc.ok && (!errors.As(err, &host) || host.Code != InvalidValue) {
			t.Errorf("%v %q: %v", tc.op.Mode, tc.op.Ask, err)
		}
	}
}

// A call writes the Ask Word its Operation Declaration gives, in a Script
// and in a Library compiled against GrantDecls (ADR 0185).
func TestAskWordFollowsTheDeclaration(t *testing.T) {
	c := New()
	def, err := c.DefineCapability("feed", Operation{Name: "latest", Mode: Immediate, Ask: "for", Result: NumberShape, Do: func(*Call, []Value) (Value, error) { return Int(7), nil }})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		source string
		ok     bool
	}{
		{"on go\n ask feed for latest\n return it\nend go", true},
		{"on go\n ask feed to latest\n return it\nend go", false},
	} {
		g := c.NewGroup(GroupOptions{Name: "g"})
		_, err := g.Load(LoadOptions{Name: "s", Source: tc.source, Grants: map[string]*Grant{"feed": def.GrantAll(nil)}})
		var load *LoadError
		if tc.ok && err != nil || !tc.ok && (!errors.As(err, &load) || load.Diagnostics[0].Code != "wrong ask word") {
			t.Errorf("%q: %v", tc.source, err)
		}
	}
	src := LibrarySource{Name: "reader", Version: "1", Source: "function latest\n ask feed for latest\n return it\nend latest\n"}
	if _, err := c.CompileLibrary(src, nil, GrantDecls{"feed": {"latest": {Mode: Immediate, Ask: "for"}}}); err != nil {
		t.Fatal(err)
	}
	var load *LoadError
	if _, err := c.CompileLibrary(src, nil, GrantDecls{"feed": {"latest": {Mode: Immediate}}}); !errors.As(err, &load) || load.Diagnostics[0].Code != "wrong ask word" {
		t.Fatalf("without ask: %v", err)
	}
}
