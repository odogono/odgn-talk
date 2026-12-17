package northtalk_test

import (
	"testing"

	talk "northtalk.org/go"
)

func TestTargetControlDuringProperty(t *testing.T) {
	core := talk.New()
	g := core.NewGroup(talk.GroupOptions{Name: "g"})
	kind, err := core.DefineObjectKind(talk.ObjectKindDef{Name: "item", Props: []talk.Prop{
		{Name: "poke", Shape: talk.NothingShape, Get: func(self *talk.Object) (talk.Value, error) {
			if rows, err := g.LiveRuns(); rows != nil || err == nil || err.(*talk.HostError).Code != talk.ReentrantCall {
				t.Errorf("LiveRuns from property: %v %v", rows, err)
			}
			return talk.Nothing, g.HoldTarget(self)
		}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	a, err := g.Object(kind, "a", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = g.Load(talk.LoadOptions{Name: "s", Owner: a, Source: "on first\n return the poke of me\nend first\non second\n return 2\nend second"})
	if err != nil {
		t.Fatal(err)
	}
	deliver := func(name string) talk.DeliveryID {
		t.Helper()
		id, err := g.Deliver(a, talk.Message{Name: name})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	pump := func() *talk.RunEnd {
		t.Helper()
		result, err := g.Pump(bridgeNow, talk.PumpOptions{})
		if err != nil {
			t.Fatal(err)
		}
		var end *talk.RunEnd
		for _, r := range result.Reports {
			if e, ok := r.(*talk.RunEnd); ok {
				if end != nil {
					t.Fatal("unexpected extra Run end", e)
				}
				end = e
			}
		}
		if end == nil {
			t.Fatal("missing Run end")
		}
		return end
	}
	first, second := deliver("first"), deliver("second")
	if end := pump(); end.Delivery != first || end.Outcome != talk.Completed {
		t.Fatal(end)
	}
	if held := g.Inspect().HeldTargets; len(held) != 1 || held[0] != (talk.ObjectRef{Kind: "item", ID: "a"}) {
		t.Fatal(held)
	}
	if err := g.ReleaseTarget(a); err != nil {
		t.Fatal(err)
	}
	if end := pump(); end.Delivery != second || end.Outcome != talk.Completed {
		t.Fatal(end)
	}
	last := deliver("second")
	if err := g.CancelTarget(a); err != nil {
		t.Fatal(err)
	}
	if end := pump(); end.Delivery != last || end.Outcome != talk.Cancelled {
		t.Fatal(end)
	}
}
