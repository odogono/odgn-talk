package northtalk

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

type liveTrace []string

func (tr *liveTrace) Record(line string) { *tr = append(*tr, line) }

func requireRuns(t *testing.T, g *Group, want ...LiveRun) []LiveRun {
	t.Helper()
	rows, err := g.LiveRuns()
	if err != nil || rows == nil || len(rows) != len(want) || (len(want) > 0 && !reflect.DeepEqual(rows, want)) {
		t.Fatalf("LiveRuns() = %+v, %v; want %+v", rows, err, want)
	}
	return rows
}

func TestLiveRunsDoors(t *testing.T) {
	for _, traced := range []bool{false, true} {
		for _, wait := range []string{"", " and wait"} {
			t.Run(fmt.Sprintf("trace=%t/send%s", traced, wait), func(t *testing.T) {
				play := func(read bool) []any {
					c := New()
					var trace liveTrace
					ready := 0
					opts := GroupOptions{Name: "g", OnReady: func() { ready++ }}
					if traced {
						opts.Trace = &trace
					}
					g := c.NewGroup(opts)
					if read {
						requireRuns(t, g)
					}
					kind, err := c.DefineObjectKind(ObjectKindDef{Name: "door"})
					if err != nil {
						t.Fatal(err)
					}
					p, err := g.Object(kind, "parent", nil)
					if err != nil {
						t.Fatal(err)
					}
					a, err := g.Object(kind, "A", nil, WithParent(p))
					if err != nil {
						t.Fatal(err)
					}
					b, err := g.Object(kind, "B", nil, WithParent(p))
					if err != nil {
						t.Fatal(err)
					}
					s, err := g.Load(LoadOptions{Name: "doors", Owner: p, Objects: map[string]*Object{"other": b}, Source: "on start\n send work to other" + wait + "\nend start\non work\n wait 100 ms\nend work"})
					if err != nil {
						t.Fatal(err)
					}
					if _, err := g.Deliver(a, Message{Name: "start"}); err != nil {
						t.Fatal(err)
					}
					if read {
						requireRuns(t, g)
					}
					first, err := g.Pump(time.Time{}, PumpOptions{})
					if err != nil {
						t.Fatal(err)
					}
					want := []LiveRun{{"doors/r1", "doors", Suspended, &ObjectRef{"door", "A"}}, {"doors/r2", "doors", Suspended, &ObjectRef{"door", "B"}}}
					if wait == "" {
						want = want[1:]
					}
					var kept []LiveRun
					if read {
						rows := requireRuns(t, g, want...)
						rows[0].Target.ID = "changed"
						rows[0].Script = "changed"
						kept = requireRuns(t, g, want...)
					}
					fp, counters := g.Fingerprint(), s.Counters()
					last, err := g.Pump(time.Time{}.Add(100*time.Millisecond), PumpOptions{})
					if err != nil {
						t.Fatal(err)
					}
					if read {
						requireRuns(t, g)
						if !reflect.DeepEqual(kept, want) {
							t.Fatal(kept)
						}
					}
					return []any{first, fp, counters, last, g.Fingerprint(), s.Counters(), ready, trace}
				}
				if got, want := play(true), play(false); !reflect.DeepEqual(got, want) {
					t.Fatalf("read changed execution: %+v vs %+v", got, want)
				}
			})
		}
	}
}

func TestLiveRunsMembership(t *testing.T) {
	for _, traced := range []bool{false, true} {
		c := New()
		opts := GroupOptions{Name: "g"}
		if traced {
			opts.Trace = &liveTrace{}
		}
		g := c.NewGroup(opts)
		pump := func(ms int, slice int64) GroupState {
			t.Helper()
			p, err := g.Pump(time.Time{}.Add(time.Duration(ms)*time.Millisecond), PumpOptions{FuelSlice: slice})
			if err != nil {
				t.Fatal(err)
			}
			return p.State
		}
		lib, err := c.CompileLibrary(LibrarySource{Name: "unused", Version: "1", Source: "function label\n return 1\nend label"}, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := g.AddLibrary(lib); err != nil {
			t.Fatal(err)
		}
		s, err := g.Load(LoadOptions{Name: "z/room", Source: "on work, queued\n wait 1 s\nend work"})
		if err != nil {
			t.Fatal(err)
		}
		var want []LiveRun
		for i := 1; i <= 10; i++ {
			if _, err := s.Deliver(Message{Name: "work"}); err != nil {
				t.Fatal(err)
			}
			want = append(want, LiveRun{RunID(fmt.Sprintf("z/room/r%d", i)), "z/room", Parked, nil})
		}
		want[0].Status = Suspended
		pump(0, 0)
		saved, err := g.Save()
		if err != nil {
			t.Fatal(err)
		}
		for _, libs := range [][]*Library{{lib}, nil} {
			restored, result, err := c.Restore(saved, RestoreOptions{Name: "copy", Trace: opts.Trace, Libraries: libs, Mismatch: VariablesOnly})
			if err != nil || result.VariablesOnly != (libs == nil) {
				t.Fatal(result, err)
			}
			if libs == nil {
				requireRuns(t, restored)
			} else {
				requireRuns(t, restored, want...)
			}
		}
		kind, err := c.DefineObjectKind(ObjectKindDef{Name: "service"})
		if err != nil {
			t.Fatal(err)
		}
		o, err := g.Object(kind, "x", nil)
		if err != nil {
			t.Fatal(err)
		}
		home, err := g.Load(LoadOptions{Name: "a", Owner: o, Source: "on make\n return given\n  wait 1 s\n end given\nend make\non work\n wait 100 ms\nend work"})
		if err != nil {
			t.Fatal(err)
		}
		_, pending, err := home.Request(context.Background(), Message{Name: "make"})
		if err != nil {
			t.Fatal(err)
		}
		pump(0, 0)
		fn, fail := pending.Result()
		if fail != nil {
			t.Fatal(fail)
		}
		if _, _, err := g.Call(context.Background(), fn, nil, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := home.Deliver(Message{Name: "work"}); err != nil {
			t.Fatal(err)
		}
		pump(0, 0)
		if _, err := s.Deliver(Message{Name: "work"}); err != nil {
			t.Fatal(err)
		}
		independent := LiveRun{"a/r2", "a", Suspended, nil}
		service := LiveRun{"a/r3", "a", Suspended, &ObjectRef{"service", "x"}}
		s.Stop("done")
		requireRuns(t, g, append(want, independent, service)...)
		if err := g.HoldTarget(o); err != nil {
			t.Fatal(err)
		}
		if pump(100, 0) != Idle {
			t.Fatal("expected idle")
		}
		service.Status = Ready
		if err := g.CancelTarget(o); err != nil {
			t.Fatal(err)
		}
		requireRuns(t, g, independent, service)
		pump(100, 0)
		requireRuns(t, g, independent)
		pump(1000, 0)
		requireRuns(t, g)
		spin, err := g.Load(LoadOptions{Name: "spin", Source: "on spin\n repeat forever\n end repeat\nend spin\non work\n try\n  wait 1 s\n finally\n  repeat 100 times\n   put 1 into n\n  end repeat\n end try\nend work"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := spin.Deliver(Message{Name: "spin"}); err != nil {
			t.Fatal(err)
		}
		if pump(1000, 50) != Sliced {
			t.Fatal("expected slice")
		}
		spin.RewindRun("spin/r1")
		requireRuns(t, g, LiveRun{"spin/r1", "spin", Preempted, nil})
		if pump(1000, 50) != Rewound {
			t.Fatal("expected rewind")
		}
		requireRuns(t, g)
		pump(1000, 50)
		requireRuns(t, g, LiveRun{"spin/r2", "spin", Preempted, nil})
		spin.CancelRun("spin/r2")
		if _, err := spin.Deliver(Message{Name: "work"}); err != nil {
			t.Fatal(err)
		}
		pump(1000, 0)
		spin.CancelRun("spin/r3")
		pump(1000, 50)
		requireRuns(t, g, LiveRun{"spin/r3", "spin", Preempted, nil})
		pump(1000, 0)
		requireRuns(t, g)
	}
}

func TestLiveRunsUnsupported(t *testing.T) {
	g := New().NewGroup(GroupOptions{Name: "g"})
	frames := recordFrames(t)
	g.reg.liveRuns = false
	if rows, err := g.LiveRuns(); rows != nil || err == nil || !strings.Contains(err.Error(), "live-runs-v1") {
		t.Fatal(rows, err)
	}
	if got := frames(); len(got) > 0 {
		t.Fatal(got)
	}
	if _, err := g.Pump(time.Time{}, PumpOptions{}); err != nil {
		t.Fatal(err)
	}
}

// Deliver a matching-ref failure to the read through the adapter's admission
// queue, without making the reactor itself run out of process memory.
func TestLiveRunsFailures(t *testing.T) {
	for _, lost := range []bool{false, true} {
		g := New().NewGroup(GroupOptions{Name: "g"})
		s, err := g.Load(LoadOptions{Name: "s", Source: "on work\n wait 1 s\nend work"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Deliver(Message{Name: "work"}); err != nil {
			t.Fatal(err)
		}
		g.frameMu.Lock()
		g.exporting = true
		g.frameMu.Unlock()
		done := make(chan error, 1)
		go func() {
			rows, err := g.LiveRuns()
			if rows != nil {
				t.Errorf("partial result: %v", rows)
			}
			done <- err
		}()
		select {
		case <-g.inlineWake:
		case err := <-done:
			t.Fatalf("read ended without a frame: %v", err)
		case <-time.After(5 * time.Second):
			t.Fatal("read did not reach the admission queue")
		}
		g.frameMu.Lock()
		req := g.admissions[0]
		g.admissions = nil
		g.exporting = false
		g.frameMu.Unlock()
		detail := "out of memory"
		var packet zigResponse
		if lost {
			detail = "transport lost"
			err = fmt.Errorf("transport lost")
		} else {
			frame := fmt.Sprintf(`{"ref":%d,"err":{"kind":"protocol error","detail":"out of memory"}}`, req.fields["ref"])
			packet, err = g.replyReader().read([]byte(frame), req.fields["ref"].(int64), "live-runs")
		}
		g.finishAdmission(req, packet, err)
		if got := <-done; got == nil || !strings.Contains(got.Error(), detail) {
			t.Fatal(got)
		}
		if !lost {
			if _, err := g.Pump(time.Time{}, PumpOptions{}); err != nil {
				t.Fatal(err)
			}
			requireRuns(t, g, LiveRun{"s/r1", "s", Suspended, nil})
		}
	}
}
