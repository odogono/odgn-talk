package northtalk

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"northtalk.org/go/internal/generated"
	"northtalk.org/go/internal/shape"
	"northtalk.org/go/internal/syntax"
	corevalue "northtalk.org/go/internal/value"
)

type Mode int

const (
	Immediate Mode = iota
	Suspending
	FireAndForget
)

type Cost struct{ Fuel, Alloc int64 }
type ErrorDecl struct {
	Code   string
	Fields []Field
}
type ScopeDecl struct{ Opens, Abandon, Closes string }
type Operation struct {
	Name         string
	Args         []Shape
	Labels       []string // one Argument Label per argument after the first, or none (ADR 0115)
	Result       Shape
	Cost         Cost
	Mode         Mode
	Ask          string // "" (`to`) or "for" (`ask g for op`); immediate and suspending only (ADR 0185)
	MaxPending   time.Duration
	Errors       []ErrorDecl
	Scope        *ScopeDecl
	SegmentBound bool
	// Metering is empty, "read-only" or "segment-bound" (Metered Operations).
	// A suspending "read-only" Operation's Call may RequestCharge.
	Metering    string
	Command     bool     // also a Host Command, callable by its name alone (ADR 0094)
	Description string   // tooling only; nothing in the Core reads it (ADR 0076)
	Examples    []string // tooling only
	Do          func(c *Call, args []Value) (Value, error)
	Start       func(c *Call, args []Value) error
	Fire        func(c *Call, args []Value) error
}

// operationChecks are private refinements installed only by Standard factories.
// Ordinary Host declarations cannot opt into catalogue failures or Core checks.
type operationChecks struct {
	// named holds the call's capability and operation fields.
	arguments func(args []corevalue.Value, binding any, named []corevalue.Pair) *corevalue.Value
	result    func(corevalue.Value, []corevalue.Value) bool
	failure   func(string, corevalue.Value) bool
}

// ReleaseReason identifies the lifecycle boundary that releases a named Grant.
type ReleaseReason string

const (
	ReleaseStop    ReleaseReason = "stop"
	ReleaseReload  ReleaseReason = "reload"
	ReleaseRevoke  ReleaseReason = "revoke"
	ReleaseDisable ReleaseReason = "disable"
)

// GrantContext identifies one loaded Script's named Grant within its Group.
type GrantContext struct {
	Group      *Group
	ScriptName string
	GrantName  string
	Binding    any
	Now        time.Time
	Reason     ReleaseReason
}

type ReleaseHook func(GrantContext)

// CapabilityOption is an Operation declaration or a definition option.
// Operation implements it, so ordinary calls can pass Operations directly.
type CapabilityOption interface{ capabilityOption() }

func (Operation) capabilityOption() {}

type releaseOption struct{ hook ReleaseHook }

func (releaseOption) capabilityOption() {}

// WithReleaseHook installs synchronous, unmetered cleanup; a panic is ignored.
func WithReleaseHook(hook ReleaseHook) CapabilityOption { return releaseOption{hook} }

func capabilityOptions(options []CapabilityOption) ([]Operation, ReleaseHook, error) {
	var ops []Operation
	var release ReleaseHook
	for _, option := range options {
		switch o := option.(type) {
		case Operation:
			ops = append(ops, o)
		case releaseOption:
			if o.hook == nil || release != nil {
				return nil, nil, &HostError{Code: InvalidValue, Detail: "a single non-nil release hook is required"}
			}
			release = o.hook
		default:
			return nil, nil, &HostError{Code: InvalidValue, Detail: "invalid Capability option"}
		}
	}
	return ops, release, nil
}

type CapabilityDef struct {
	name      string
	release   ReleaseHook
	ops       map[string]Operation
	checks    map[string]operationChecks
	lifecycle *SegmentLifecycle
	// coordinate maps a binding to its Segment Coordinator at Grant creation.
	coordinate func(binding any) *SegmentLifecycle
	// musical marks a musical clock, whose one Operation is wait.
	musical bool
}
type Grant struct {
	definition *CapabilityDef
	operations map[string]bool
	binding    any
	// coordinator is compared by identity; nil until Load for a plain
	// lifecycle, which gives each named Grant its own.
	coordinator *SegmentLifecycle
}

func (d *CapabilityDef) Name() string { return d.name }

// Capability returns the definition the Grant was made from.
func (g *Grant) Capability() *CapabilityDef { return g.definition }

// Binding returns the Host value the Grant was bound to.
func (g *Grant) Binding() any { return g.binding }
func (c *Core) DefineCapability(name string, options ...CapabilityOption) (*CapabilityDef, error) {
	ops, release, err := capabilityOptions(options)
	if err != nil {
		return nil, err
	}
	d, err := c.defineCapability(name, nil, nil, ops...)
	if d != nil {
		d.release = release
	}
	return d, err
}

func (c *Core) DefineSegmentCapability(name string, lifecycle SegmentLifecycle, options ...CapabilityOption) (*CapabilityDef, error) {
	if lifecycle.Begin == nil || lifecycle.Commit == nil || lifecycle.Rollback == nil {
		return nil, &HostError{Code: InvalidValue, Detail: "all Segment lifecycle hooks are required"}
	}
	ops, release, err := capabilityOptions(options)
	if err != nil {
		return nil, err
	}
	d, err := c.defineCapability(name, &lifecycle, nil, ops...)
	if d != nil {
		d.release = release
	}
	return d, err
}

// DefineCoordinatedCapability resolves each Grant's Segment Coordinator once,
// when the Grant is created; Grants mapped to one pointer share a participant.
func (c *Core) DefineCoordinatedCapability(name string, coordinator func(binding any) *SegmentLifecycle, options ...CapabilityOption) (*CapabilityDef, error) {
	if coordinator == nil {
		return nil, &HostError{Code: InvalidValue, Detail: "a Segment Coordinator mapping is required"}
	}
	ops, release, err := capabilityOptions(options)
	if err != nil {
		return nil, err
	}
	d, err := c.defineCapability(name, nil, coordinator, ops...)
	if d != nil {
		d.release = release
	}
	return d, err
}

func (c *Core) defineCapability(name string, lifecycle *SegmentLifecycle, coordinate func(any) *SegmentLifecycle, ops ...Operation) (*CapabilityDef, error) {
	return c.defineCapabilityAs(name, lifecycle, coordinate, false, ops...)
}

func (c *Core) defineCapabilityAs(name string, lifecycle *SegmentLifecycle, coordinate func(any) *SegmentLifecycle, musical bool, ops ...Operation) (*CapabilityDef, error) {
	d := &CapabilityDef{name: name, ops: map[string]Operation{}, lifecycle: lifecycle, coordinate: coordinate, musical: musical}
	for _, op := range ops {
		invalid := func(detail string) (*CapabilityDef, error) {
			return nil, &HostError{Code: InvalidValue, Detail: detail}
		}
		// Only a musical clock's Operation is wait, which no source calls.
		if op.Name == "" || slices.Contains([]string{"ask", "tell", "send", "wait", "end"}, op.Name) && !(musical && op.Name == "wait") {
			return invalid("invalid Operation name")
		}
		if _, ok := d.ops[op.Name]; ok {
			return invalid("duplicate Operation name")
		}
		// A Command Call can't start with a Reserved Word (ADR 0094).
		if op.Command && slices.Contains(generated.Grammar.Reserved, op.Name) {
			return invalid("`" + op.Name + "` is a Reserved Word, so it can't name a command")
		}
		// Labels are Argument Label words, one per argument after the first
		// (ADR 0115). An empty list is the same as none.
		if len(op.Labels) > 0 && len(op.Labels) != len(op.Args)-1 {
			return invalid("labels must have one entry per argument after the first")
		}
		for _, label := range op.Labels {
			if !syntax.IsLabel(label) {
				return invalid(label + " is not an Argument Label word")
			}
		}
		if len(op.Labels) == 0 {
			op.Labels = nil
		}
		op.Labels = slices.Clone(op.Labels)
		// The Ask Word (ADR 0185): `to` unless "for", and only where a call asks.
		if op.Ask != "" && (op.Ask != "for" || op.Mode == FireAndForget) {
			return invalid(`ask must be "for" on an immediate or suspending Operation, or empty`)
		}
		if op.Cost.Fuel < 0 || op.Cost.Alloc < 0 || op.Cost.Fuel > 9007199254740991 || op.Cost.Alloc > 9007199254740991 {
			return invalid("invalid Operation cost")
		}
		if op.SegmentBound && (op.Mode == Suspending || lifecycle == nil && coordinate == nil) {
			return invalid("Segment-bound Operations require immediate or fire-and-forget mode and lifecycle hooks")
		}
		switch op.Metering {
		case "":
		case "read-only":
			if op.Mode == FireAndForget || op.SegmentBound || op.Scope != nil {
				return invalid("read-only metering needs an immediate or suspending Operation without scope or SegmentBound")
			}
		case "segment-bound":
			if op.Mode != Immediate || !op.SegmentBound {
				return invalid("segment-bound metering needs an immediate SegmentBound Operation")
			}
		default:
			return invalid("metering must be read-only or segment-bound")
		}
		if op.Scope != nil {
			scope := *op.Scope
			if op.Mode != Immediate || !validScopeDecl(scope) {
				return invalid("invalid scope declaration")
			}
			op.Scope = &scope
		}
		if op.MaxPending < 0 || op.MaxPending%time.Millisecond != 0 || op.Mode != Suspending && op.MaxPending != 0 {
			return invalid("invalid maxPending")
		}
		if op.Mode == Immediate && (op.Do == nil || op.Start != nil || op.Fire != nil) || op.Mode == Suspending && (op.Start == nil || op.Do != nil || op.Fire != nil) || op.Mode == FireAndForget && (op.Fire == nil || op.Do != nil || op.Start != nil) || op.Mode < Immediate || op.Mode > FireAndForget {
			return invalid("Operation implementation does not match its mode")
		}
		for _, arg := range op.Args {
			if !validShape(arg.inner) {
				return invalid("invalid argument Shape")
			}
		}
		if op.Result.inner.Kind != "" && !validShape(op.Result.inner) {
			return invalid("invalid result Shape")
		}
		op.Args = slices.Clone(op.Args)
		if op.Errors != nil {
			op.Errors = append([]ErrorDecl{}, op.Errors...)
		}
		for i := range op.Errors {
			op.Errors[i].Fields = slices.Clone(op.Errors[i].Fields)
			for _, f := range op.Errors[i].Fields {
				if !validShape(f.Shape.inner) {
					return invalid("invalid error field Shape")
				}
			}
		}
		d.ops[op.Name] = op
	}
	abandons := map[string]string{}
	for _, op := range d.ops {
		if op.Scope == nil || op.Scope.Opens == "" {
			continue
		}
		s := op.Scope
		target, ok := d.ops[s.Abandon]
		if !ok || target.Scope == nil || target.Scope.Closes != s.Opens || target.Mode != Immediate || len(target.Args) != 0 || target.Result.inner.Kind != "kind" || target.Result.inner.Name != "nothing" {
			return nil, &HostError{Code: InvalidValue, Detail: "invalid scope abandonment Operation"}
		}
		if previous := abandons[s.Opens]; previous != "" && previous != s.Abandon {
			return nil, &HostError{Code: InvalidValue, Detail: "inconsistent scope abandonment Operations"}
		}
		abandons[s.Opens] = s.Abandon
	}
	scopeModes := map[string]bool{}
	for _, op := range d.ops {
		if op.Scope == nil {
			continue
		}
		name := op.Scope.Closes
		if op.Scope.Opens != "" {
			name = op.Scope.Opens
		}
		if bound, exists := scopeModes[name]; exists && bound != op.SegmentBound {
			return nil, &HostError{Code: InvalidValue, Detail: "inconsistent Segment-bound scope Operations"}
		}
		scopeModes[name] = op.SegmentBound
	}
	return d, nil
}

func validScopeDecl(s ScopeDecl) bool {
	word := func(name string) bool {
		l, err := syntax.NewLexer(name)
		if err != nil {
			return false
		}
		t, err := l.Next(syntax.Operand)
		return err == nil && t.Kind == syntax.Word && t.Raw == name
	}
	if s.Closes != "" {
		return s.Opens == "" && s.Abandon == "" && word(s.Closes)
	}
	return word(s.Opens) && word(s.Abandon)
}
func validShape(s shape.Shape) bool {
	if s.Kind == "" {
		return false
	}
	if (s.Kind == "list" || s.Kind == "optional") && len(s.Of) != 1 || s.Kind == "oneOf" && len(s.Of) == 0 {
		return false
	}
	for _, x := range s.Of {
		if !validShape(x) {
			return false
		}
	}
	seen := map[string]bool{}
	for _, f := range s.Fields {
		if seen[f.Key] || !validShape(f.Shape) {
			return false
		}
		seen[f.Key] = true
	}
	return true
}
func (d *CapabilityDef) Grant(ops []string, binding any) (*Grant, error) {
	g := &Grant{definition: d, operations: map[string]bool{}, binding: binding}
	for _, name := range ops {
		if _, ok := d.ops[name]; !ok {
			return nil, &HostError{Code: InvalidValue, Detail: "unknown Operation: " + name}
		}
		g.operations[name] = true
	}
	for name := range g.operations {
		if scope := d.ops[name].Scope; scope != nil && scope.Opens != "" && !g.operations[scope.Abandon] {
			return nil, &HostError{Code: InvalidValue, Detail: "Grant omits scope abandonment Operation"}
		}
	}
	if d.coordinate != nil {
		g.coordinator = d.coordinate(binding)
		if g.coordinator == nil || g.coordinator.Begin == nil || g.coordinator.Commit == nil || g.coordinator.Rollback == nil {
			return nil, &HostError{Code: InvalidValue, Detail: "the binding has no Segment Coordinator with all three hooks"}
		}
	}
	return g, nil
}

// named copies a Grant template for one granted name. A plain lifecycle
// gives each named Grant, aliases included, its own coordinator.
func (t *Grant) named() *Grant {
	g := &Grant{definition: t.definition, operations: map[string]bool{}, binding: t.binding, coordinator: t.coordinator}
	if g.coordinator == nil && t.definition.lifecycle != nil {
		lifecycle := *t.definition.lifecycle
		g.coordinator = &lifecycle
	}
	return g
}
func (d *CapabilityDef) GrantAll(binding any) *Grant {
	names := make([]string, 0, len(d.ops))
	for name := range d.ops {
		names = append(names, name)
	}
	g, _ := d.Grant(names, binding)
	return g
}

var ErrLimit error = errors.New("the Run cannot cover this charge")

type Call struct {
	mu               sync.Mutex
	group            *Group
	scriptName       string
	runID            RunID
	grantName        string
	binding          any
	id               CallID
	segmentID        string
	now              time.Time
	context          context.Context
	starting         bool
	reached          bool
	charged          int64
	charge           func(int64) bool // valid only during this Host crossing
	fuelLeft         func() (int64, bool)
	scopeName        string
	delivery         string
	automatic        bool
	invalidAutomatic bool
}

func (c *Call) ID() CallID         { return c.id }
func (c *Call) ScriptName() string { return c.scriptName }
func (c *Call) Group() *Group      { return c.group }
func (c *Call) RunID() RunID       { return c.runID }
func (c *Call) GrantName() string  { return c.grantName }
func (c *Call) SegmentID() string  { return c.segmentID }
func (c *Call) ScopeName() string  { return c.scopeName }
func (c *Call) Automatic() bool    { return c.automatic }

// Delivery is the id of the Host Delivery that started the Run; empty when
// none did (ADR 0125).
func (c *Call) Delivery() string         { return c.delivery }
func (c *Call) Binding() any             { return c.binding }
func (c *Call) Now() time.Time           { return c.now }
func (c *Call) Context() context.Context { return c.context }
func (c *Call) Charge(fuel int64) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.starting {
		return &HostError{Code: InvalidValue, Detail: "Charge must be a nonnegative safe integer while starting"}
	}
	if c.automatic {
		c.invalidAutomatic = true
		return &HostError{Code: InvalidValue, Detail: "Charge is unavailable for automatic abandonment"}
	}
	if fuel < 0 || fuel > 9007199254740991 {
		return &HostError{Code: InvalidValue, Detail: "Charge must be a nonnegative safe integer while starting"}
	}
	if !c.charge(fuel) {
		c.reached = true
		return ErrLimit
	}
	c.charged += fuel
	return nil
}
func (c *Call) finish() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.starting = false
	c.charge = nil
	c.fuelLeft = nil
}
func (s *Script) Grants() map[string][]string {
	return s.group.grantNames(s)
}
func (s *Script) Revoke(grantName string) error {
	return s.group.control(s, "revoke", map[string]any{"grant": grantName})
}

func modeName(m Mode) string { return []string{"immediate", "suspending", "fire-and-forget"}[m] }

// Answer queues a suspending call's settlement for the next Pump.
// A foreign Group's Value panics with WrongGroup without queuing an input.
func (c *Call) Answer(v Value) { c.AnswerWithCost(v, 0) }

// AnswerWithCost charges late Fuel with result conversion on resumption.
// Like Answer, it panics with WrongGroup for foreign Values before queuing.
func (c *Call) AnswerWithCost(v Value, fuel int64) {
	c.refuseAutomaticSettlement()
	if fuel < 0 || fuel > 9007199254740991 {
		panic(&HostError{Code: InvalidValue, Detail: "invalid late Fuel"})
	}
	c.queueSettlement("answer", v, nil, fuel)
}

// Fail queues a copied ScriptError; nil fails as host error.
// Foreign Values in Data panic with WrongGroup without queuing an input.
func (c *Call) Fail(e *ScriptError) {
	c.refuseAutomaticSettlement()
	var copy *ScriptError
	if e != nil {
		clone := *e
		copy = &clone
	}
	c.queueSettlement("fail", Nothing, copy, 0)
}
func (c *Call) refuseAutomaticSettlement() {
	if c.automatic {
		c.mu.Lock()
		if c.starting {
			c.invalidAutomatic = true
		}
		c.mu.Unlock()
		panic(&HostError{Code: InvalidValue, Detail: "automatic abandonment cannot settle"})
	}
}
func (c *Call) queueSettlement(kind string, v Value, e *ScriptError, fuel int64) {
	g := c.group
	g.settleCall(c, kind, v, e, fuel)
	return
}
