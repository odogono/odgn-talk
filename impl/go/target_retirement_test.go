package northtalk_test

import (
	"context"
	"errors"
	"testing"
	"time"

	talk "northtalk.org/go"
)

// Target Retirement (#2573): Host sends to a retired Target are refused,
// while a surviving Run reads its properties as Nothing without the Host.
func TestTargetRetirement(t *testing.T) {
	core := talk.New()
	g := core.NewGroup(talk.GroupOptions{Name: "g"})
	reads := 0
	kind, err := core.DefineObjectKind(talk.ObjectKindDef{Name: "item", Props: []talk.Prop{
		{Name: "label", Shape: talk.NumberShape, Get: func(*talk.Object) (talk.Value, error) {
			reads++
			return talk.Int(1), nil
		}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	parent, err := g.Object(kind, "p", nil)
	if err != nil {
		t.Fatal(err)
	}
	a, err := g.Object(kind, "a", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := g.SetParent(a, parent); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Load(talk.LoadOptions{Name: "s", Owner: parent, Source: "on ping\n return the id of the target\nend ping"}); err != nil {
		t.Fatal(err)
	}
	reader, err := g.Load(talk.LoadOptions{Name: "reader", Source: "on probe old\n return the label of old\nend probe"})
	if err != nil {
		t.Fatal(err)
	}
	now := bridgeNow
	pump := func() talk.PumpResult {
		t.Helper()
		now = now.Add(time.Millisecond)
		result, err := g.Pump(now, talk.PumpOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if err := g.RetireTarget(a); err != nil {
		t.Fatal(err)
	}
	// Queued after the retirement, so refused when it drains.
	late, pending, err := g.Request(context.Background(), a, talk.Message{Name: "ping"})
	if err != nil {
		t.Fatal(err)
	}
	refused := false
	for _, r := range pump().Reports {
		if e, ok := r.(*talk.HostError); ok && e.Code == talk.TargetRetired && e.Delivery == late {
			refused = true
		}
	}
	if !refused {
		t.Fatal("missing target retired report")
	}
	select {
	case <-pending.Done():
	default:
		t.Fatal("refused Request still pending")
	}
	if _, failure := pending.Result(); failure == nil {
		t.Fatal("refused Request succeeded")
	}
	// Once retired, a fresh Host send is refused at the call.
	var host *talk.HostError
	if _, err := g.Deliver(a, talk.Message{Name: "ping"}); !errors.As(err, &host) || host.Code != talk.TargetRetired {
		t.Fatal(err)
	}
	_, probe, err := reader.Request(context.Background(), talk.Message{Name: "probe", Args: []talk.Value{a.Value()}})
	if err != nil {
		t.Fatal(err)
	}
	pump()
	if v, failure := probe.Result(); failure != nil || v.Kind() != talk.KindNothing || reads != 0 {
		t.Fatal(v, failure, reads)
	}
}
