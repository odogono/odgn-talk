package northtalk

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sync"
	"time"

	"northtalk.org/go/internal/decimal"
	"northtalk.org/go/internal/syntax"
	coretrace "northtalk.org/go/internal/trace"
	corevalue "northtalk.org/go/internal/value"
	"northtalk.org/go/internal/zigwasm"
)

var ErrMailboxFull error = errors.New("mailbox full")

type Group struct {
	reservation       *reloadReservation
	discardedPlans    []string
	directSettlements bool
	refreshDeadline   func(time.Time)
	traceMu           sync.Mutex
	traceQueue        []string
	recording         bool

	mu        sync.Mutex
	core      *Core
	options   GroupOptions
	libraries map[string]*Library
	// libraryOrder is the user Libraries' names in the order the Group added
	// them; a replacement keeps its place.
	libraryOrder []string
	objects      map[objectKey]*Object
	scripts      []*Script
	pumping      bool
	musicalClock *CapabilityDef

	// Reactor and Message Layer exchange state.
	reactor *zigwasm.Reactor
	// Serializes exports, receipt bookkeeping and refs. The Group worker guard
	// owns the entire conversation, including pauses while Host code runs.
	// Inline admission leaves the export on its original guest stack.
	frameMu       sync.Mutex
	exporting     bool
	exportMethod  string
	admissions    []*zigAdmission
	inlineRequest *zigAdmission
	inlineError   error
	inlineWait    []<-chan struct{}
	inlineWake    chan struct{}
	ref           int64
	pendingMu     sync.Mutex
	pending       map[DeliveryID]*Pending
	decisions     map[string]*Deciding
	// Property crossings' Host details, in crossing order, for this Pump.
	propertyDetails []string
	// The guest's Session-scoped registrations, shared with every Group on it.
	reg            *zigRegistry
	runs           map[RunID]DeliveryID
	coordinators   map[*SegmentLifecycle]string
	effectDetails  map[string]string
	callsMu        sync.Mutex
	calls          map[CallID]context.CancelFunc
	failureDetails map[CallID]string
	// The last need's clock reading, as sent and as parsed.
	replyClock     zigReplyClock
	restoreOptions *RestoreOptions
	restoredCalls  map[CallID]*Call
	paused         bool
	// The guest this Group shares with others of its Core, if any, and the
	// Group's handle on it.
	shared *zigShared
	handle string
	// Settlements queued for the next settle-pump (#1320), and how many
	// inputs are sending the queue ahead of themselves.
	// Each queued charge request's future, until a Pump reports it.
	chargesMu     sync.Mutex
	charges       map[ChargeRequestID]*ChargeRequest
	settlementsMu sync.Mutex
	settlements   []zigSettlement
	flushing      int
	// Guest state exists; accessed by the export owner.
	created bool
	// Whether the Group has had nothing but its name, so it may move guest.
	untouched bool
	dropping  runtime.Cleanup
}

type Script struct {
	source string

	group  *Group
	name   string
	limits Limits
	grants map[string]*Grant
	owner  *Object
}

type delivery struct {
	kind     string
	function *corevalue.Value
	target   *Object       // fixed initial recipient
	path     bool          // recheck the Object path before dispatch
	combined *combinedPump // combined admission and Pump (#1245)
}

type Pending struct {
	mu      sync.Mutex
	done    chan struct{}
	value   Value
	err     *ScriptError
	settled bool
	stop    func() bool
}

func (p *Pending) Done() <-chan struct{} { return p.done }
func (p *Pending) Result() (Value, *ScriptError) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.value, p.err
}
func (p *Pending) settle(v Value, e *ScriptError) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.settled {
		return
	}
	p.settled = true
	if p.stop != nil {
		p.stop()
		p.stop = nil
	}
	p.value = v
	p.err = e
	close(p.done)
}

func (g *Group) initReactorState() {
	g.inlineWake = make(chan struct{}, 1)
	g.pending = map[DeliveryID]*Pending{}
	g.decisions = map[string]*Deciding{}
	g.runs = map[RunID]DeliveryID{}
	g.coordinators = map[*SegmentLifecycle]string{}
	g.effectDetails = map[string]string{}
	g.calls = map[CallID]context.CancelFunc{}
	g.failureDetails = map[CallID]string{}
}

func (c *Core) NewGroup(o GroupOptions, options ...GroupOption) *Group {
	g := &Group{core: c, options: o, libraries: map[string]*Library{}}
	g.applyGroupOptions(options)
	g.initSharedReactor()
	return g
}

func (g *Group) Name() string               { return g.options.Name }
func (g *Group) Script(name string) *Script { g.mu.Lock(); defer g.mu.Unlock(); return g.script(name) }

// ScriptNames returns the Group's Scripts' names in load order. It is Host
// inspection, not a worker call, so it records nothing in the Trace and may be
// called at any time, including from an Operation or hook inside a Pump: the
// Core never holds the Group's lock while Host code runs.
func (g *Group) ScriptNames() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	names := make([]string, len(g.scripts))
	for i, s := range g.scripts {
		names[i] = s.name
	}
	return names
}

// Libraries gives the user Libraries the Group holds now, in the order it
// added them, with every Library ReplaceLibrary recompiled in place of the one
// it replaced, and no stdlib Library (spec chapter 9). It is what Restore
// takes. Like ScriptNames it is Host inspection: it charges nothing, records
// nothing in the Trace, and may be called inside a Pump.
func (g *Group) Libraries() []*Library {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]*Library, 0, len(g.libraryOrder))
	for _, name := range g.libraryOrder {
		if l := g.libraries[name]; l != nil {
			out = append(out, l)
		}
	}
	return out
}

// holdLibraries sets the Libraries the Group holds, by name, in add order.
func (g *Group) holdLibraries(byName map[string]*Library, order []string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.libraries, g.libraryOrder = byName, order
}

func (g *Group) script(name string) *Script {
	for _, s := range g.scripts {
		if s.name == name {
			return s
		}
	}
	return nil
}

func (s *Script) Name() string { return s.name }
func (g *Group) record(name string, input bool, ids []string, fields map[string]string) {
	if g.options.Trace != nil {
		g.emit(coretrace.Format(name, input, ids, fields))
	}
}
func (g *Group) refuse(code HostErrorCode, detail string) error {
	g.record("refused", false, nil, map[string]string{"code": corevalue.DisplayText(string(code))})
	return &HostError{Code: code, Detail: detail}
}

func (g *Group) Load(o LoadOptions) (*Script, error) {
	return g.load(o)
}

// ReplaceLibrary validates every transitive dependent before stopping any Run.
// KeepMailbox keeps every reloaded Script's mailbox, as Reload's does.
func (g *Group) ReplaceLibrary(l *Library, carry CarryOver, o ...ReloadOptions) ([]Report, error) {
	if l == nil {
		return nil, &HostError{Code: InvalidValue, Detail: "nil Library"}
	}
	return g.replaceLibrary(l, carry, len(o) > 0 && o[0].KeepMailbox)
}

func (s *Script) Deliver(m Message) (DeliveryID, error) {
	id, _, e := s.group.deliver(s, m, nil, false)
	return id, e
}
func (s *Script) Request(ctx context.Context, m Message) (DeliveryID, *Pending, error) {
	return s.group.deliver(s, m, ctx, true)
}
func (g *Group) Deliver(to *Object, m Message) (DeliveryID, error) {
	id, _, e := g.enqueue(nil, m, nil, false, nil, to)
	return id, e
}
func (g *Group) Request(ctx context.Context, to *Object, m Message) (DeliveryID, *Pending, error) {
	return g.enqueue(nil, m, ctx, true, nil, to)
}

// Broadcast queues a message for the Scripts that want it at the next drain.
func (g *Group) Broadcast(m Message) (BroadcastID, error) {
	id, _, err := g.admit(nil, m, nil, false, nil, delivery{kind: "broadcast"})
	return BroadcastID(id), err
}

func (g *Group) DecideBroadcast(ctx context.Context, m Message) (BroadcastID, *Deciding, error) {
	d := &Deciding{done: make(chan struct{})}
	id, _, err := g.admit(nil, m, ctx, false, d, delivery{kind: "broadcast"})
	if err != nil {
		return "", nil, err
	}
	return BroadcastID(id), d, nil
}

// Call admits a Function Value into its Home Script's mailbox. Staleness is
// checked at drain, after earlier Host Inputs; arity belongs to the new Run.
func (g *Group) Call(ctx context.Context, fn Value, args []Value, limits *LimitOverride) (DeliveryID, *Pending, error) {
	return g.call(ctx, fn, args, limits, nil)
}

func (g *Group) call(ctx context.Context, fn Value, args []Value, limits *LimitOverride, combined *combinedPump) (DeliveryID, *Pending, error) {
	fields := map[string]string{"fn": fn.String()}
	if len(args) > 0 {
		fields["args"] = argsDisplay(args)
	}
	if limits != nil {
		fields["limits"] = overrideDisplay(*limits)
	}
	code := HostErrorCode("")
	if fn.inner.Kind != corevalue.Function || fn.inner.Function() == nil {
		code = InvalidValue
	} else if !validGroup(fn.inner, g) {
		code = WrongGroup
	}
	if code != "" {
		g.recordRefusal("call-value", nil, fields, code)
		return "", nil, &HostError{Code: code, Detail: "invalid Function Value"}
	}
	return g.admit(nil, Message{Name: fn.String(), Args: args, Limits: limits}, ctx, true, nil, delivery{function: &fn.inner, combined: combined})
}

func (g *Group) deliver(s *Script, m Message, ctx context.Context, request bool) (DeliveryID, *Pending, error) {
	return g.enqueue(s, m, ctx, request, nil)
}
func (g *Group) enqueue(s *Script, m Message, ctx context.Context, request bool, decision *Deciding, objects ...*Object) (DeliveryID, *Pending, error) {
	address := delivery{}
	if len(objects) > 0 {
		address.target = objects[0]
		address.path = true
	}
	return g.admit(s, m, ctx, request, decision, address)
}

func (g *Group) admit(s *Script, m Message, ctx context.Context, request bool, decision *Deciding, address delivery) (DeliveryID, *Pending, error) {
	if g.reloadBusy() {
		return "", nil, &HostError{Code: ReloadBusy}
	}
	fields := map[string]string{"to": "unknown", "message": m.Name}
	if s != nil {
		fields["to"] = s.name
	}
	if len(m.Args) > 0 {
		fields["args"] = argsDisplay(m.Args)
	}
	if m.Limits != nil {
		fields["limits"] = overrideDisplay(*m.Limits)
	}
	name := "deliver"
	if request {
		name = "request"
	}
	if decision != nil {
		name = "decide"
	}
	if address.function != nil {
		name = "call-value"
		delete(fields, "to")
		delete(fields, "message")
		fields["fn"] = Value{*address.function}.String()
	}
	broadcast := address.kind == "broadcast"
	if broadcast {
		name = "broadcast"
		if decision != nil {
			name = "decide-broadcast"
		}
		delete(fields, "to")
	}
	refused := func(code HostErrorCode, detail string) (DeliveryID, *Pending, error) {
		g.recordRefusal(name, nil, fields, code)
		return "", nil, &HostError{Code: code, Detail: detail}
	}
	// The guest knows only this Group's handles, so ownership is checked
	// here, in the native order; the guest admits everything else.
	if address.path && (address.target == nil || address.target.group != g) {
		return refused(WrongGroup, "Object does not belong to Group")
	}
	if !broadcast && !address.path && address.function == nil && (s == nil || s.group != g) {
		return refused(WrongGroup, "receiver does not belong to Group")
	}
	if address.function != nil || syntax.ValidMessageSelector(m.Name, len(m.Args)) {
		for _, v := range m.Args {
			if !validGroup(v.inner, g) {
				return refused(WrongGroup, "argument belongs to another Group")
			}
		}
	}
	var fn *Value
	if address.function != nil {
		fn = &Value{*address.function}
	}
	if address.combined != nil {
		return g.queueCombined(s, address.target, fn, m, ctx, name, address.combined)
	}
	return g.queue(s, address.target, fn, m, ctx, name, decision)
}

func validGroup(root corevalue.Value, g *Group) bool {
	stack := []corevalue.Value{root}
	for len(stack) > 0 {
		v := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if v.Kind == corevalue.Function {
			if v.Function() == nil || v.Function().Group != g {
				return false
			}
			continue
		}
		if v.Kind == corevalue.Object {
			if v.Object() == nil {
				return false
			}
			o, ok := v.Object().Handle.(*Object)
			if !ok || o == nil || o.group != g {
				return false
			}
			continue
		}
		stack = append(stack, v.Items()...)
		for _, p := range v.Entries() {
			stack = append(stack, p.Val)
		}
	}
	return true
}

func (g *Group) Pump(now time.Time, o PumpOptions) (PumpResult, error) {
	return g.pump(now, o)
}

func (r *RunEnd) isReport()      {}
func (r *Unhandled) isReport()   {}
func (*EffectFailure) isReport() {}
func (*Stop) isReport()          {}
func (*CallFailed) isReport()    {}

type CarryOver int

const (
	ResetVariables CarryOver = iota
	CarryVariables
)

// ReloadOptions: KeepMailbox keeps the mailbox, a rewound message included
// (ADR 0068).
type ReloadOptions struct {
	KeepMailbox bool
}

type Stop struct {
	Script          string
	Reason          string
	DiscardedRuns   []RunID
	DroppedMessages []DeliveryID
	PendingCalls    []CallID
}

type OperationRef struct{ Capability, Operation string }

type CallFailed struct {
	Script    string
	Call      CallID
	Operation OperationRef
	Detail    string
}

// Reload validates and checks carried state before terminating old Runs and
// rolling back their participants.
func (s *Script) Reload(source string, carry CarryOver, o ...ReloadOptions) ([]Report, error) {
	return s.group.reload(s, source, carry, len(o) > 0 && o[0].KeepMailbox)
}

// Extend adds an Entry atomically, keeping existing frames and Function Values.
func (s *Script) Extend(source string) error {
	return s.group.extend(s, source)
}

// CancelRun queues cleanup at a Host crossing or the Pump's end.
func (s *Script) CancelRun(id RunID) error {
	return s.group.control(s, "cancel-run", map[string]any{"run": id})
}

// RewindRun queues a Rewind (ADR 0068). It lands as CancelRun does: at a Host
// crossing or the Pump's end.
func (s *Script) RewindRun(id RunID) error {
	return s.group.control(s, "rewind-run", map[string]any{"run": id})
}

// Stop queues sticky Script termination, without finally cleanup. During a
// Pump it lands at the next Host crossing or the Pump's end, like CancelRun.
func (s *Script) Stop(reason string) error {
	return s.group.control(s, "stop", map[string]any{"reason": reason})
}

func (g *Group) beginWorker() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.pumping {
		return &HostError{Code: ReentrantCall, Detail: "worker call during execution"}
	}
	g.pumping = true
	return nil
}
func (g *Group) endWorker() { g.mu.Lock(); g.pumping = false; g.mu.Unlock() }

func overrideDisplay(o LimitOverride) string {
	var pairs []corevalue.Pair
	for _, p := range []struct {
		k   string
		n   int64
		set LimitOverrideFields
	}{{"fuelPerRun", o.FuelPerRun, OverrideFuelPerRun}, {"allocPerRun", o.AllocPerRun, OverrideAllocPerRun}, {"maxWaitMs", int64(o.MaxWait / time.Millisecond), OverrideMaxWait}, {"maxJoin", int64(o.MaxJoin), OverrideMaxJoin}} {
		if p.n != 0 || o.Set&p.set != 0 {
			pairs = append(pairs, corevalue.Pair{Key: p.k, Val: corevalue.Fields{Kind: corevalue.Number, Number: decimal.FromInt(p.n)}.Value()})
		}
	}
	v, _ := corevalue.NewMap(pairs)
	return v.Display()
}

// LiveRuns returns detached records in Script load and Run start order.
// Call it between Pumps. Neither a read nor a refusal writes to the Trace.
func (g *Group) LiveRuns() ([]LiveRun, error) {
	if err := g.beginWorker(); err != nil {
		return nil, err
	}
	defer g.endWorker()
	if !g.reg.liveRuns {
		return nil, reactorUnsupported(zigLiveRunsFeature)
	}
	// A shared guest creates the Group lazily. Until its first input it
	// cannot have any Runs and a read must not allocate guest state.
	g.frameMu.Lock()
	untouched := g.untouched
	g.frameMu.Unlock()
	if untouched {
		return []LiveRun{}, nil
	}
	reply, err := g.send("live-runs", map[string]any{})
	if err != nil {
		return nil, err
	}
	return zigLiveRuns(reply)
}

func (g *Group) Inspect() Inspection {
	return g.inspect()
}
func (s *Script) Counters() Counters {
	return s.group.counters(s)
}

// emit serializes the sink without holding the input queue lock. A queued call
// made by a sink callback can append records without recursively entering it.
func (g *Group) emit(lines ...string) {
	if g.options.Trace == nil {
		return
	}
	g.traceMu.Lock()
	g.traceQueue = append(g.traceQueue, lines...)
	if g.recording {
		g.traceMu.Unlock()
		return
	}
	g.recording = true
	g.traceMu.Unlock()
	for {
		g.traceMu.Lock()
		if len(g.traceQueue) == 0 {
			g.recording = false
			g.traceMu.Unlock()
			return
		}
		line := g.traceQueue[0]
		g.traceQueue = g.traceQueue[1:]
		g.traceMu.Unlock()
		if g.reloadBusy() {
			// A panicking Trace observer cannot prevent a committed publication.
			func() { defer func() { _ = recover() }(); g.options.Trace.Record(line) }()
		} else {
			g.options.Trace.Record(line)
		}
	}
}

func (g *Group) recordRefusal(name string, ids []string, fields map[string]string, code HostErrorCode) {
	lines := []string{
		coretrace.Format(name, true, ids, fields),
		coretrace.Format("refused", false, nil, map[string]string{"code": corevalue.DisplayText(string(code))}),
	}
	g.emit(lines...)
}

// Cleanup cannot refuse its lifecycle boundary, including through a transport.
func invokeReleaseHook(hook ReleaseHook, ctx GrantContext) {
	defer func() { _ = recover() }()
	hook(ctx)
}

func invokeProperty(prop Prop, o *Object, set bool, input Value) (v Value, err error) {
	defer func() {
		if caught := recover(); caught != nil {
			err = fmt.Errorf("Host panic: %v", caught)
		}
	}()
	if set {
		return Nothing, prop.Set(o, input)
	}
	return prop.Get(o)
}

func invokeEffect(hook func(SegmentContext) EffectResult, ctx SegmentContext) (result EffectResult) {
	defer func() {
		if caught := recover(); caught != nil {
			result = EffectResult{EffectUnknown, fmt.Sprintf("Host panic: %v", caught)}
		}
	}()
	result = hook(ctx)
	if result.Status != EffectOK && result.Status != EffectFailed && result.Status != EffectUnknown {
		result = EffectResult{EffectUnknown, "invalid lifecycle result"}
	}
	return
}

func invokeOperation(op Operation, c *Call, args []Value) (v Value, err error) {
	defer func() {
		if caught := recover(); caught != nil {
			err = fmt.Errorf("Host panic: %v", caught)
		}
	}()
	if op.Mode == Immediate {
		return op.Do(c, args)
	}
	if op.Mode == Suspending {
		return Nothing, op.Start(c, args)
	}
	return Nothing, op.Fire(c, args)
}

func operationContext(mode Mode) (context.Context, context.CancelFunc) {
	if mode == Suspending {
		return context.WithCancel(context.Background())
	}
	return context.Background(), func() {}
}

func hostFailureValue(e *ScriptError) corevalue.Value {
	fields := []corevalue.Pair{}
	if e != nil {
		fields = append(fields, corevalue.Pair{Key: "code", Val: mustText(e.Code)})
		if e.Message != "" {
			fields = append(fields, corevalue.Pair{Key: "message", Val: mustText(e.Message)})
		}
		fields = append(fields, e.Data.inner.Entries()...)
	}
	v, err := corevalue.NewMap(fields)
	if err != nil {
		// Keep the Host input's error field a map; resumption validates the raw failure.
		v, _ = corevalue.NewMap(nil)
	}
	return v
}

func argsDisplay(args []Value) string {
	vs := make([]corevalue.Value, len(args))
	for j, v := range args {
		vs[j] = v.inner
	}
	return coretrace.Display(corevalue.NewList(vs))
}

func sendFailure(reason string, e *ScriptError) *ScriptError {
	fields := []Pair{KV("reason", Value{mustText(reason)})}
	if e != nil {
		vs := []corevalue.Pair{{Key: "code", Val: mustText(e.Code)}, {Key: "message", Val: mustText(e.Message)}}
		for _, p := range e.Data.inner.Entries() {
			vs = append(vs, p)
		}
		errorMap, _ := corevalue.NewMap(vs)
		fields = append(fields, KV("error", Value{errorMap}))
	}
	data, _ := Map(fields...)
	return &ScriptError{Code: "send failed", Data: data}
}

func mustText(s string) corevalue.Value { v, _ := corevalue.NewText(s); return v }

func scriptError(v corevalue.Value) *ScriptError {
	var fields []corevalue.Pair
	for _, p := range v.Entries() {
		if p.Key != "code" && p.Key != "message" {
			fields = append(fields, p)
		}
	}
	data, _ := corevalue.NewMap(fields)
	return &ScriptError{Code: v.Get("code").Text(), Message: v.Get("message").Text(), Data: Value{data}}
}
