package northtalk

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestSendToLaterLoadedScriptIsFIFOAndKeepsSender(t *testing.T) {
	var trace lines
	g := New().NewGroup(GroupOptions{Trace: &trace})
	a, err := g.Load(LoadOptions{Name: "a", Source: `on go
 send ping with 7 to b
 send ping with 8 to b
end go`})
	if err != nil {
		t.Fatal(err)
	}
	_, err = g.Load(LoadOptions{Name: "b", Source: `script variable seen = []
on ping n
 put n after seen
end ping`})
	if err != nil {
		t.Fatal(err)
	}
	a.Deliver(Message{Name: "go"})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(operationalReports(result.Reports)) != 3 {
		t.Fatalf("want sender and two receiver Runs: %+v", result)
	}
	sender := operationalReports(result.Reports)[0].(*RunEnd)
	if sender.Outcome != Completed || sender.Fuel != 55 || sender.Alloc != 96 {
		t.Fatal(sender)
	}
	if got := g.Inspect().Scripts[1].Vars[0].Val.String(); got != "[7, 8]" {
		t.Fatal(got)
	}
	records := strings.Join(trace, "\n")
	for _, line := range []string{`send a/r1 to=b message=ping args=[7]`, `send a/r1 to=b message=ping args=[8]`, `seg b/r1 start from=a/r1 handler=ping clause=1`} {
		if !strings.Contains(records, line) {
			t.Fatalf("missing %s\n%s", line, records)
		}
	}
}

func TestSendToMeUsesMailboxAndLeavesItUnchanged(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	s, err := g.Load(LoadOptions{Name: "s", Source: `script variable seen = []
on go
 let keep be 9
 send ping to me
 put [keep, it] after seen
end go
on ping
 put "ping" after seen
end ping`})
	if err != nil {
		t.Fatal(err)
	}
	s.Deliver(Message{Name: "go"})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 2 {
		t.Fatalf("%+v %v", result, err)
	}
	if got := g.Inspect().Scripts[0].Vars[0].Val.String(); got != `[[9, nothing], "ping"]` {
		t.Fatal(got)
	}
}

func TestSelfSendCountsMailboxAtPersistentBoundaries(t *testing.T) {
	for _, tc := range []struct {
		tail  string
		limit int64
	}{
		{"return", 100},
		{"wait 1 s", 400},
	} {
		t.Run(tc.tail, func(t *testing.T) {
			g := New().NewGroup(GroupOptions{})
			s, err := g.Load(LoadOptions{Name: "s", Limits: Limits{PersistentState: tc.limit}, Source: "on go\n send ping with \"" + strings.Repeat("x", 200) + "\" to me\n " + tc.tail + "\nend go\non ping x\n return\nend ping"})
			if err != nil {
				t.Fatal(err)
			}
			s.Deliver(Message{Name: "go"})
			result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
			if err != nil || len(operationalReports(result.Reports)) != 2 {
				t.Fatalf("%+v %v", result, err)
			}
			sender := operationalReports(result.Reports)[0].(*RunEnd)
			if sender.Outcome != LimitFault || sender.Limit != "persistent" {
				t.Fatal(sender)
			}
			if operationalReports(result.Reports)[1].(*RunEnd).Outcome != Completed {
				t.Fatal("sent message did not survive sender fault", result)
			}
		})
	}
}

// sendBudgetFaults are limits a Send's charge can't cover, each with the
// limit that faults first.
var sendBudgetFaults = []struct {
	limits Limits
	limit  string
}{{Limits{FuelPerRun: 6}, "fuel"}, {Limits{FuelPerRun: 27}, "fuel"}, {Limits{AllocPerRun: 1}, "alloc"}, {Limits{AllocPerRun: 47}, "alloc"}, {Limits{FuelPerRun: 6, AllocPerRun: 1}, "fuel"}}

func TestSendBudgetFaultDoesNotDeliver(t *testing.T) {
	for _, tc := range sendBudgetFaults {
		limits := tc.limits
		var trace lines
		g := New().NewGroup(GroupOptions{Trace: &trace})
		a, err := g.Load(LoadOptions{Name: "a", Limits: limits, Source: "on go\n send ping with 7 to b\nend go"})
		if err != nil {
			t.Fatal(err)
		}
		_, err = g.Load(LoadOptions{Name: "b", Source: "on ping n\n return n\nend ping"})
		if err != nil {
			t.Fatal(err)
		}
		a.Deliver(Message{Name: "go"})
		result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
		if err != nil || len(operationalReports(result.Reports)) != 1 {
			t.Fatalf("%+v %v", result, err)
		}
		end := operationalReports(result.Reports)[0].(*RunEnd)
		if end.Outcome != LimitFault || end.Limit != tc.limit || end.Fuel != 6 || end.Alloc != 0 || end.At.Unit != "a" || end.At.PC != 4 || result.FuelUsed != 6 {
			t.Fatal(end)
		}
		if len(g.Inspect().Scripts[1].Runs) != 0 || g.Script("b").Counters().Runs != 0 || strings.Contains(strings.Join(trace, "\n"), "send a/r1") {
			t.Fatal("budget fault delivered message")
		}
	}
}

func TestFullMailboxSendIsChargedAndCatchable(t *testing.T) {
	var trace lines
	g := New().NewGroup(GroupOptions{Trace: &trace})
	a, err := g.Load(LoadOptions{Name: "a", Source: `script variable failure = nothing
on go
 try
  send ping with 7 to b
 catch e
  put e into failure
 end try
end go`})
	if err != nil {
		t.Fatal(err)
	}
	b, err := g.Load(LoadOptions{Name: "b", Limits: Limits{MailboxDepth: 1}, Source: "on ping n\n return n\nend ping"})
	if err != nil {
		t.Fatal(err)
	}
	a.Deliver(Message{Name: "go"})
	b.Deliver(Message{Name: "ping", Args: []Value{Int(0)}})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 2 {
		t.Fatalf("%+v %v", result, err)
	}
	end := operationalReports(result.Reports)[0].(*RunEnd)
	if end.Outcome != Completed || end.Alloc != 48 {
		t.Fatal(end)
	}
	failure := g.Inspect().Scripts[0].Vars[0].Val
	if failure.Get("code").String() != `"mailbox full"` || failure.Get("to").String() != `"b"` || failure.Get("at").Get("line").String() != "4" {
		t.Fatal(failure)
	}
	if strings.Contains(strings.Join(trace, "\n"), "send a/r1") {
		t.Fatal(trace)
	}
}

func TestNamedReceiverSurvivesPreemptionWithoutValueSize(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	a, err := g.Load(LoadOptions{Name: "a", Source: "on go\n send ping with 7 to b\nend go"})
	if err != nil {
		t.Fatal(err)
	}
	b, err := g.Load(LoadOptions{Name: "b", Source: "on ping n\n return n\nend ping"})
	if err != nil {
		t.Fatal(err)
	}
	a.Deliver(Message{Name: "go"})
	first, err := g.Pump(time.Unix(0, 0), PumpOptions{FuelSlice: 6})
	if err != nil || first.State != Sliced || first.FuelUsed != 6 {
		t.Fatalf("%+v %v", first, err)
	}
	if got := a.Counters().PersistentState; got != 192 {
		t.Fatalf("receiver Name is not a Value: state=%d, want192", got)
	}
	if b.Counters().Runs != 0 {
		t.Fatal("receiver ran before send")
	}
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 2 {
		t.Fatalf("%+v %v", result, err)
	}
	if operationalReports(result.Reports)[1].(*RunEnd).Result.String() != "7" {
		t.Fatal(result)
	}
}

func TestCommittedSendSurvivesSenderError(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	a, err := g.Load(LoadOptions{Name: "a", Source: "on go\n send ping with 7 to b\n throw \"bad\"\nend go"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = g.Load(LoadOptions{Name: "b", Source: "on ping n\n return n\nend ping"})
	if err != nil {
		t.Fatal(err)
	}
	a.Deliver(Message{Name: "go"})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 2 {
		t.Fatalf("%+v %v", result, err)
	}
	if operationalReports(result.Reports)[0].(*RunEnd).Outcome != Errored || operationalReports(result.Reports)[1].(*RunEnd).Result.String() != "7" {
		t.Fatal(result)
	}
}

func TestMultipleReceiverNamesOnStackHaveNoValueSize(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	s, err := g.Load(LoadOptions{Name: "s", Source: `on watch
 wait for
 when from a: ping then return
 when from b: pong then return
 end wait
end watch`})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a", "b"} {
		if _, err = g.Load(LoadOptions{Name: name, Source: "on ping\n return\nend ping"}); err != nil {
			t.Fatal(err)
		}
	}
	s.Deliver(Message{Name: "watch"})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{FuelSlice: 6})
	if err != nil || result.FuelUsed != 6 {
		t.Fatalf("%+v %v", result, err)
	}
	if got := s.Counters().PersistentState; got != 192 {
		t.Fatalf("two receiver Names are not Values: state=%d, want192", got)
	}
}

func TestSendCountsHostReservationsAcceptedDuringPump(t *testing.T) {
	c := New()
	var b *Script
	var inputError error
	// The Host's Delivery is accepted between the two sends, during the Pump.
	def, err := c.DefineCapability("h", Operation{Name: "poke", Mode: Immediate, Result: NothingShape, Do: func(*Call, []Value) (Value, error) {
		_, inputError = b.Deliver(Message{Name: "ping", Args: []Value{Int(99)}})
		return Nothing, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	g := c.NewGroup(GroupOptions{})
	a, err := g.Load(LoadOptions{Name: "a", Grants: map[string]*Grant{"h": def.GrantAll(nil)}, Source: "on go\n send ping with 7 to b\n ask h to poke\n send ping with 8 to b\nend go"})
	if err != nil {
		t.Fatal(err)
	}
	b, err = g.Load(LoadOptions{Name: "b", Limits: Limits{MailboxDepth: 2}, Source: "on ping n\n return n\nend ping"})
	if err != nil {
		t.Fatal(err)
	}
	a.Deliver(Message{Name: "go"})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || inputError != nil || len(operationalReports(result.Reports)) != 2 {
		t.Fatalf("%+v %v %v", result, err, inputError)
	}
	if operationalReports(result.Reports)[0].(*RunEnd).Error.Code != "mailbox full" || operationalReports(result.Reports)[1].(*RunEnd).Result.String() != "7" {
		t.Fatal(result)
	}
	result, err = g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 1 || operationalReports(result.Reports)[0].(*RunEnd).Result.String() != "99" {
		t.Fatalf("%+v %v", result, err)
	}
	if _, err = b.Deliver(Message{Name: "ping"}); err != nil {
		t.Fatal("reservation leaked", err)
	}
}

func TestSentRunUsesReceiverLimits(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	a, err := g.Load(LoadOptions{Name: "a", Source: "on go\n send ping with 7 to b\nend go"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = g.Load(LoadOptions{Name: "b", Limits: Limits{FuelPerRun: 5}, Source: "on ping n\n return n\nend ping"})
	if err != nil {
		t.Fatal(err)
	}
	a.Deliver(Message{Name: "go", Limits: &LimitOverride{FuelPerRun: 40}})
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 2 {
		t.Fatalf("%+v %v", result, err)
	}
	if operationalReports(result.Reports)[0].(*RunEnd).Outcome != Completed {
		t.Fatal(result)
	}
	receiver := operationalReports(result.Reports)[1].(*RunEnd)
	if receiver.Outcome != LimitFault || receiver.Limit != "fuel" || receiver.Fuel != 5 {
		t.Fatal(receiver)
	}
}

func TestCancellingSenderPreservesSentRunAndCanSendFromCleanup(t *testing.T) {
	ready := make(chan struct{}, 2)
	g := New().NewGroup(GroupOptions{OnReady: func() { ready <- struct{}{} }})
	a, err := g.Load(LoadOptions{Name: "a", Source: `on go
 try
  send ping to b
  wait 10 s
 finally
  send cleanup to b
 end try
end go`})
	if err != nil {
		t.Fatal(err)
	}
	_, err = g.Load(LoadOptions{Name: "b", Source: `script variable seen = []
on ping
 wait 0 s
 put "ping" after seen
end ping
on cleanup
 put "cleanup" after seen
end cleanup`})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, pending, err := a.Request(ctx, Message{Name: "go"})
	if err != nil {
		t.Fatal(err)
	}
	<-ready
	if _, err = g.Pump(time.Unix(0, 0), PumpOptions{}); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("cancellation not queued")
	}
	result, err := g.Pump(time.Unix(0, 0), PumpOptions{})
	if err != nil || len(operationalReports(result.Reports)) != 3 {
		t.Fatalf("%+v %v", result, err)
	}
	_, failure := pending.Result()
	if failure == nil || failure.Data.Get("reason").String() != `"cancelled"` {
		t.Fatal(failure)
	}
	if got := g.Inspect().Scripts[1].Vars[0].Val.String(); got != `["ping", "cleanup"]` {
		t.Fatal(got)
	}
}
