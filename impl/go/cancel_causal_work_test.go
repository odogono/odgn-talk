package northtalk_test

import (
	"context"
	"testing"
	"time"

	talk "northtalk.org/go"
)

func TestCancelCausalWork(t *testing.T) {
	g := talk.New().NewGroup(talk.GroupOptions{Name: "g"})
	s, err := g.Load(talk.LoadOptions{Name: "bell", Source: "on slow\n wait 2 s\n return 1\nend slow\non leak\n wait 1 s\n return 2\nend leak"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	slow, keep, err := s.Request(ctx, talk.Message{Name: "slow"})
	if err != nil {
		t.Fatal(err)
	}
	leak, drop, err := s.Request(ctx, talk.Message{Name: "leak"})
	if err != nil {
		t.Fatal(err)
	}
	now := bridgeNow
	if _, err = g.Pump(now, talk.PumpOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err = g.CancelCausalWork([]string{string(slow), "b00"}); err == nil {
		t.Fatal("accepted malformed selection")
	}
	b, d, err := g.DecideBroadcast(ctx, talk.Message{Name: "leak"})
	if err != nil {
		t.Fatal(err)
	}
	got, err := g.CancelCausalWork([]string{string(b), string(leak), string(leak)})
	if err != nil {
		t.Fatal(err)
	}
	if !got.NextDeadline.Equal(now.Add(2 * time.Second)) {
		t.Fatalf("deadline %v", got.NextDeadline)
	}
	if r, ok := got.Reports[1].(*talk.BroadcastCancelled); !ok || r.Broadcast != b {
		t.Fatalf("reports %#v", got.Reports)
	}
	select {
	case <-drop.Done():
	default:
		t.Fatal("cancelled request pending")
	}
	if _, failure := drop.Result(); failure == nil {
		t.Fatal("cancelled request succeeded")
	}
	select {
	case <-d.Done():
	default:
		t.Fatal("decision pending")
	}
	if result, err := g.CancelCausalWork(nil); err != nil || len(result.Reports) > 0 {
		t.Fatal(result, err)
	}
	if _, err = g.Pump(now.Add(2*time.Second), talk.PumpOptions{}); err != nil {
		t.Fatal(err)
	}
	if v, failure := keep.Result(); failure != nil || v.String() != "1" {
		t.Fatal(v, failure)
	}
}
