package northtalk

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestBatchReloadOriginalCaller(t *testing.T) {
	for _, timing := range []string{"queued", "reserved", "host"} {
		t.Run(timing, func(t *testing.T) {
			core := New()
			var trace liveTrace
			g := core.NewGroup(GroupOptions{Name: "g", Trace: &trace})
			started := make(chan *Call, 1)
			def, err := core.DefineCapability("api", Operation{Name: "hold", Mode: Suspending, Result: NumberShape, Start: func(c *Call, _ []Value) error { started <- c; return nil }})
			if err != nil {
				t.Fatal(err)
			}
			door, err := g.Load(LoadOptions{Name: "doors", Source: "script variable n = 57\non status\n return n\nend status"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = g.Load(LoadOptions{Name: "weather"}); err != nil {
				t.Fatal(err)
			}
			prompt, err := g.Load(LoadOptions{Name: "prompt", Source: "on question\n ask api to hold and wait\n return it\nend question", Grants: map[string]*Grant{"api": def.GrantAll(nil)}})
			if err != nil {
				t.Fatal(err)
			}
			_, caller, err := prompt.Request(context.Background(), Message{Name: "question"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = g.Pump(time.Time{}, PumpOptions{}); err != nil {
				t.Fatal(err)
			}
			call := <-started
			ask := func() *Pending {
				_, p, err := door.Request(context.Background(), Message{Name: "status"})
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			first := ask()
			if timing == "queued" {
				call.Answer(Int(42))
			}
			second := ask()
			n := len(trace)
			edits := []ReloadCandidate{{"doors", "script variable n = 1\non status\n return n + 2\nend status"}, {"weather", "on bad"}}
			bad, err := g.PreflightReload(edits)
			if err != nil || bad.Status != "refused" || bad.Plan != nil || len(bad.Findings) == 0 {
				t.Fatal(bad, err)
			}
			edits[1].Source = "constant k = 1"
			slices.Reverse(edits)
			preview, err := g.PreflightReload(edits)
			if err != nil || preview.Plan == nil {
				t.Fatal(preview, err)
			}
			edits[0].Source = "on broken"
			if _, err = g.PrepareReload(preview.Plan, "lost"); err != nil {
				t.Fatal(err)
			}
			a, err := g.ReloadAttempt("lost")
			if err != nil || a.Prepared == nil || len(a.Carried) != 1 || !a.Carried[0].Value.Equal(Int(57)) {
				t.Fatal(a, err)
			}
			if timing == "reserved" {
				done := make(chan struct{})
				go func() { defer close(done); call.Answer(Int(42)) }()
				<-done
			}
			if _, err = g.Pump(time.Time{}, PumpOptions{}); !isReloadBusy(err) {
				t.Fatal(err)
			}
			if id, p, _, err := door.RequestPump(context.Background(), Message{Name: "status"}, time.Time{}, PumpOptions{}); id != "" || p != nil || !isReloadBusy(err) {
				t.Fatal(id, p, err)
			}
			if _, err = a.Prepared.Abort(); err != nil {
				t.Fatal(err)
			}
			if len(trace) != n {
				t.Fatal(trace[n:])
			}
			b, err := g.PrepareReload(preview.Plan, "retry")
			if err != nil || b.Prepared == nil {
				t.Fatal(b, err)
			}
			if _, err = a.Prepared.Abort(); err != nil || !g.reloadBusy() {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				pub, err := b.Prepared.Publish()
				if err != nil || !slices.Equal(pub.Changed, []string{"doors", "weather"}) || len(pub.Reports) != 2 {
					t.Fatal(pub, err)
				}
			}
			if _, err = b.Prepared.Abort(); err == nil {
				t.Fatal("conflicting decision")
			}
			if pub, err := g.ReloadAttempt("retry"); err != nil || pub.Status != "published" {
				t.Fatal(pub, err)
			}
			if err = g.ReleaseReloadAttempt("retry"); err != nil {
				t.Fatal(err)
			}
			if _, err = b.Prepared.Publish(); err == nil {
				t.Fatal("released handle")
			}
			if timing == "host" {
				call.Answer(Int(42))
			}
			select {
			case <-caller.Done():
				t.Fatal("publication settled caller")
			default:
			}
			if _, err = g.Pump(time.Time{}, PumpOptions{}); err != nil {
				t.Fatal(err)
			}
			for p, want := range map[*Pending]int64{first: 59, second: 59, caller: 42} {
				if v, e := p.Result(); e != nil || !v.Equal(Int(want)) {
					t.Fatal(v, e)
				}
			}
			lines := strings.Join(trace, "\n")
			if strings.Count(lines, "> batch-reload ") != 1 || strings.Count(lines, "> answer ") != 1 {
				t.Fatal(lines)
			}
		})
	}
}

func TestBatchReloadReleaseOnce(t *testing.T) {
	core := New()
	var releases int
	var refusal error
	def := releaseCapability(t, core, func(c GrantContext) {
		releases++
		_, refusal = c.Group.Broadcast(Message{Name: "go"})
		panic("cannot veto")
	})
	g := core.NewGroup(GroupOptions{Name: "g"})
	releaseLoad(t, g, "s", releaseSource, map[string]*Grant{"api": def.GrantAll(nil)})
	review, err := g.PreflightReload([]ReloadCandidate{{"s", ""}})
	if err != nil {
		t.Fatal(err)
	}
	r, err := g.PrepareReload(review.Plan, "tx")
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, e := r.Prepared.Publish(); e != nil {
			t.Fatal(e)
		}
	}
	if releases != 1 || !isReloadBusy(refusal) {
		t.Fatal(releases, refusal)
	}
}

func TestBatchReloadCancellationAndRetirement(t *testing.T) {
	core := New()
	ready := make(chan struct{}, 4)
	g := core.NewGroup(GroupOptions{Name: "g", OnReady: func() { ready <- struct{}{} }})
	s := releaseLoad(t, g, "s", "on go\n wait 1 s\nend go", nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, p, err := s.Request(ctx, Message{Name: "go"})
	if err != nil {
		t.Fatal(err)
	}
	<-ready
	if _, e := g.Pump(time.Time{}, PumpOptions{}); e != nil {
		t.Fatal(e)
	}
	refusal, e := g.PreflightReload([]ReloadCandidate{{"s", ""}})
	if e != nil || refusal.Status != "refused" || !slices.ContainsFunc(refusal.Findings, func(f ReloadFinding) bool { return f.Run != nil && f.Run.ID == "s/r1" }) {
		t.Fatal(refusal, e)
	}
	r, e := g.PreflightReload(nil)
	if e != nil {
		t.Fatal(e)
	}
	other := core.NewGroup(GroupOptions{Name: "g"})
	if _, e = other.PrepareReload(r.Plan, "tx"); e == nil {
		t.Fatal("foreign plan")
	}
	a, e := g.PrepareReload(r.Plan, "tx")
	if e != nil {
		t.Fatal(e)
	}
	cancel()
	deadline := time.Now().Add(5 * time.Second)
	for {
		g.mu.Lock()
		wake := g.reservation.wake
		g.mu.Unlock()
		if wake {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("lost cancellation")
		}
		time.Sleep(time.Millisecond)
	}
	select {
	case <-ready:
		t.Fatal("scheduled while reserved")
	default:
	}
	if _, e = a.Prepared.Abort(); e != nil {
		t.Fatal(e)
	}
	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("did not resume")
	}
	if _, e = g.Pump(time.Time{}, PumpOptions{}); e != nil {
		t.Fatal(e)
	}
	if _, failure := p.Result(); failure == nil {
		t.Fatal("pending was not cancelled")
	}
	if e = g.ReleaseReloadAttempt("tx"); e != nil {
		t.Fatal(e)
	}
	if _, e = g.PrepareReload(r.Plan, "tx"); e == nil {
		t.Fatal("reused retired id")
	}
}

func isReloadBusy(err error) bool {
	e, ok := err.(*HostError)
	return ok && e.Code == ReloadBusy
}

func TestBatchReloadStaleAndMissingFeature(t *testing.T) {
	g := New().NewGroup(GroupOptions{Name: "g"})
	s := releaseLoad(t, g, "s", "on go\n return 1\nend go", nil)
	edits := []ReloadCandidate{{Name: "s", Source: "on go\n return 2\nend go"}}
	g.reg.batchReload = false
	if _, err := g.PreflightReload(edits); err == nil || !strings.Contains(err.Error(), zigBatchFeature) {
		t.Fatal(err)
	}
	g.reg.batchReload = true
	review, err := g.PreflightReload(edits)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Reload("on go\n return 3\nend go", CarryVariables); err != nil {
		t.Fatal(err)
	}
	result, err := g.PrepareReload(review.Plan, "fresh")
	if err != nil || result.Status != "stale" || len(result.Findings) == 0 {
		t.Fatal(result, err)
	}
	if _, err = g.ReloadAttempt("fresh"); err == nil {
		t.Fatal("stale review claimed an attempt")
	}
	fresh, err := g.PreflightReload(edits)
	if err != nil {
		t.Fatal(err)
	}
	attempt, err := g.PrepareReload(fresh.Plan, "fresh")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = attempt.Prepared.Publish(); err != nil {
		t.Fatal(err)
	}
}

func TestBatchReloadControlRefusalAndLostDecision(t *testing.T) {
	for _, decision := range []string{"publish", "abort"} {
		t.Run(decision, func(t *testing.T) {
			wakes := 0
			g := New().NewGroup(GroupOptions{Name: "g", OnReady: func() { wakes++ }})
			s := releaseLoad(t, g, "s", "on go\n return 1\nend go", nil)
			prepare := func(id string) *PreparedReload {
				t.Helper()
				review, err := g.PreflightReload(nil)
				if err != nil {
					t.Fatal(err)
				}
				r, err := g.PrepareReload(review.Plan, id)
				if err != nil || r.Prepared == nil {
					t.Fatal(r, err)
				}
				return r.Prepared
			}
			prepared := prepare("lost")
			for _, err := range []error{s.Stop("x"), s.CancelRun("s/r1"), s.RewindRun("s/r1"), s.Revoke("api")} {
				if !isReloadBusy(err) {
					t.Fatalf("control returned %v", err)
				}
			}
			if wakes != 0 {
				t.Fatal("refused control scheduled a Pump")
			}
			// A scheduled Pump reaches the reservation. Bypass binding bookkeeping
			// to model a guest decision whose caller never observed the final reply.
			g.ready()
			if _, err := g.send(decision+"-reload", map[string]any{"handle": prepared.token}); err != nil {
				t.Fatal(err)
			}
			outcome, err := g.ReloadAttempt("lost")
			if err != nil || outcome.Status != decision+"ed" || wakes != 1 || g.reloadBusy() || g.directSettlements {
				t.Fatal(outcome, err, wakes)
			}
			next := prepare("next")
			if _, err = g.ReloadAttempt("lost"); err != nil || !g.reloadBusy() || wakes != 1 {
				t.Fatal("old query disturbed new reservation", err)
			}
			if _, err = next.Abort(); err != nil {
				t.Fatal(err)
			}
			_, p, err := s.Request(context.Background(), Message{Name: "go"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = g.Pump(time.Time{}, PumpOptions{}); err != nil {
				t.Fatal(err)
			}
			if v, failure := p.Result(); failure != nil || !v.Equal(Int(1)) {
				t.Fatal(v, failure)
			}
		})
	}
}
