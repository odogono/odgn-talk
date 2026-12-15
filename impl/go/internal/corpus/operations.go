package corpus

import (
	"fmt"
	"strconv"
	"time"

	talk "northtalk.org/go"
	corevalue "northtalk.org/go/internal/value"
)

type operationReplay struct {
	crossing    func(string)
	values      *replayValues
	calls       map[talk.CallID]*talk.Call
	defs        map[string]*talk.CapabilityDef
	stubs       map[string][]map[string]Field
	effectStubs map[string][]map[string]Field
	// startFailures holds a recorded suspending call's failure as it started,
	// by call id, for a Session Trace replayed without a person.
	startFailures map[string]Field
	declarations  talk.GrantDecls
	// strict makes a missing lifecycle Stub a malformed case, as in the TS
	// replay Host, rather than an unknown outcome.
	strict    bool
	malformed error
	// callers is the execution's Caller Identities by delivery id, which
	// `peer.caller` gives (chapter 11, Stubs).
	callers map[string]talk.Value
	// coordinators holds each case `coordinator` name's Segment Coordinator;
	// coordinator is the name of the Grant being created.
	coordinators map[string]*talk.SegmentLifecycle
	coordinator  string
	// musicalClock is the case's musical clock, which the Group, not a
	// Grant, supplies (chapter 9, The musical clock).
	musicalClock *talk.CapabilityDef
}

// groupOptions gives the Group the case's musical clock, if it has one.
func (o *operationReplay) groupOptions() []talk.GroupOption {
	if o.musicalClock == nil {
		return nil
	}
	return []talk.GroupOption{talk.WithMusicalClock(o.musicalClock)}
}

func setupOperations(core *talk.Core, setup Setup) (*operationReplay, error) {
	out := &operationReplay{values: newReplayValues(), calls: map[talk.CallID]*talk.Call{}, defs: map[string]*talk.CapabilityDef{}, stubs: map[string][]map[string]Field{}, declarations: talk.GrantDecls{}, callers: map[string]talk.Value{}}
	out.effectStubs = map[string][]map[string]Field{}
	out.startFailures = map[string]Field{}
	out.coordinators = map[string]*talk.SegmentLifecycle{}
	byName := map[string][]talk.Operation{}
	rawOps, _ := setup["operations"].([]any)
	for _, raw := range rawOps {
		row := raw.(Setup)
		name := row["capability"].(string)
		op := talk.Operation{Name: row["name"].(string)}
		op.SegmentBound, _ = row["segmentBound"].(bool)
		op.Metering, _ = row["metering"].(string)
		op.Command, _ = row["command"].(bool)
		op.Ask, _ = row["ask"].(string)
		if labels, ok := row["labels"].([]any); ok {
			for _, label := range labels {
				text, ok := label.(string)
				if !ok {
					return nil, fmt.Errorf("invalid labels")
				}
				op.Labels = append(op.Labels, text)
			}
		}
		switch row["mode"] {
		case "immediate":
			op.Mode = talk.Immediate
		case "suspending":
			op.Mode = talk.Suspending
		case "fire-and-forget":
			op.Mode = talk.FireAndForget
		default:
			return nil, fmt.Errorf("invalid mode")
		}
		args, _ := row["args"].([]any)
		for _, arg := range args {
			s, e := setupShape(arg)
			if e != nil {
				return nil, e
			}
			op.Args = append(op.Args, s)
		}
		if raw, ok := row["result"]; ok {
			s, e := setupShape(raw)
			if e != nil {
				return nil, e
			}
			op.Result = s
		}
		if cost, ok := row["cost"].(Setup); ok {
			op.Cost.Fuel, _ = cost["fuel"].(int64)
			op.Cost.Alloc, _ = cost["alloc"].(int64)
		}
		if raw, ok := row["errors"].([]any); ok {
			op.Errors = []talk.ErrorDecl{}
			for _, entry := range raw {
				e := entry.(Setup)
				op.Errors = append(op.Errors, talk.ErrorDecl{Code: e["code"].(string)})
			}
		}
		if ms, ok := row["maxPending"].(int64); ok {
			op.MaxPending = time.Duration(ms) * time.Millisecond
		}
		if scope, ok := row["scope"].(Setup); ok {
			op.Scope = &talk.ScopeDecl{}
			op.Scope.Opens, _ = scope["opens"].(string)
			op.Scope.Closes, _ = scope["closes"].(string)
			op.Scope.Abandon, _ = scope["abandon"].(string)
		}
		key := name + "." + op.Name
		invoke := func(c *talk.Call, args []talk.Value) (talk.Value, error) {
			for _, arg := range args {
				out.values.receive(arg)
			}
			return out.invoke(key, op.Mode, c)
		}
		switch op.Mode {
		case talk.Immediate:
			op.Do = invoke
		case talk.FireAndForget:
			op.Fire = func(c *talk.Call, args []talk.Value) error { _, e := invoke(c, args); return e }
		case talk.Suspending:
			op.Start = func(c *talk.Call, args []talk.Value) error {
				out.calls[c.ID()] = c
				for _, arg := range args {
					out.values.receive(arg)
				}
				if len(out.stubs[key]) > 0 {
					_, err := invoke(c, args)
					return err
				}
				if out.crossing != nil {
					out.crossing(string(c.ID()))
				}
				return nil
			}
		}
		byName[name] = append(byName[name], op)
	}
	standards, _ := setup["standard"].([]any)
	seen := map[string]bool{}
	for _, raw := range standards {
		row := raw.(Setup)
		name := row["capability"].(string)
		if seen[name] || len(byName[name]) > 0 {
			return nil, &talk.HostError{Code: talk.InvalidValue, Detail: "duplicate Standard Capability"}
		}
		seen[name] = true
		var names []string
		switch name {
		case "clock":
			names = []string{"now"}
		case "timer":
			names = []string{"schedule", "cancel"}
		case "console":
			names = []string{"write", "read"}
		case "calendar":
			names = []string{"today", "now", "toCivil", "toInstant", "offset", "zone"}
		case "store":
			names = []string{"get", "set", "delete", "keys", "increment", "swap", "watch", "unwatch"}
		case "sqlite":
			names = []string{"query", "change", "begin", "commit", "rollback"}
		case "locale":
			names = []string{"compare", "rank", "upper", "lower", "numberSymbols", "monthNames", "dayNames", "tag"}
		case "user":
			names = []string{"confirm", "choose", "enter", "notify"}
		case "http":
			names = []string{"serve", "unserve", "respond", "fetch"}
		case "peer":
			names = []string{"expose", "unexpose", "reach", "post", "call", "caller"}
		case "musical-clock":
			names = []string{"wait"}
		}
		costs, costErr := setupStandardCosts(row, names)
		if costErr != nil {
			return nil, costErr
		}
		var def *talk.CapabilityDef
		var err error
		switch name {
		case "clock":
			def, err = core.ClockCapability(costs)
			out.declarations[name] = map[string]talk.OperationCheck{"now": {Mode: talk.Immediate, Ask: "for"}}
		case "timer":
			// A Grant naming a coordinator gets the Segment-bound form (ADR 0205).
			if namesCoordinator(setup, "timer") {
				def, err = core.CoordinatedTimerCapability(replayTimer{out}, costs, out.coordinate)
			} else {
				def, err = core.TimerCapability(replayTimer{out}, costs)
			}
			out.declarations[name] = map[string]talk.OperationCheck{
				"schedule": {Mode: talk.FireAndForget, Args: []talk.Shape{talk.TextShape, talk.InstantShape, talk.TextShape, talk.ListOf(talk.AnyShape)}},
				"cancel":   {Mode: talk.FireAndForget, Args: []talk.Shape{talk.TextShape}},
			}
		case "console":
			def, err = core.ConsoleCapability(replayConsole{out}, costs)
			out.declarations[name] = map[string]talk.OperationCheck{
				"write": {Mode: talk.FireAndForget, Args: []talk.Shape{talk.ValueShape}},
				"read":  {Mode: talk.Suspending},
			}
		case "calendar":
			def, err = core.CalendarCapability(replayCalendar{out}, costs)
			optionalText := talk.Optional(talk.TextShape)
			out.declarations[name] = map[string]talk.OperationCheck{
				"today":     {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{optionalText}},
				"now":       {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{optionalText}},
				"toCivil":   {Mode: talk.Immediate, Args: []talk.Shape{talk.InstantShape, optionalText}},
				"toInstant": {Mode: talk.Immediate, Args: []talk.Shape{talk.CivilDateShape, optionalText, optionalText}},
				"offset":    {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{talk.InstantShape, optionalText}},
				"zone":      {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{optionalText}},
			}
		case "store":
			def, err = core.StoreCapability(replayStore{out}, costs)
			// A Script Load rechecks imported calls against the factory's exact
			// number-or-Quantity Shape; there is no public any-Quantity Shape.
			out.declarations[name] = map[string]talk.OperationCheck{
				"watch":     {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, talk.TextShape, talk.Optional(talk.TextShape)}},
				"unwatch":   {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape}},
				"get":       {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, talk.Optional(talk.AnyShape)}},
				"set":       {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, talk.AnyShape}},
				"delete":    {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape}},
				"keys":      {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{talk.Optional(talk.TextShape)}},
				"increment": {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, talk.Optional(talk.AnyShape)}},
				"swap":      {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, talk.AnyShape, talk.AnyShape}},
			}
		case "user":
			def, err = core.UserCapability(replayUser{out}, costs)
			optionalText := talk.Optional(talk.TextShape)
			options := func(fields ...talk.Field) talk.Shape { return talk.Optional(talk.MapShape(fields...)) }
			out.declarations[name] = map[string]talk.OperationCheck{
				"confirm": {Mode: talk.Suspending, Args: []talk.Shape{talk.TextShape}},
				"choose": {Mode: talk.Suspending, Args: []talk.Shape{talk.ListOf(talk.TextShape), options(
					talk.Field{Key: "prompt", Shape: optionalText, Optional: true},
					talk.Field{Key: "multiple", Shape: talk.Optional(talk.BoolShape), Optional: true},
				)}},
				"enter":  {Mode: talk.Suspending, Args: []talk.Shape{talk.TextShape, options(talk.Field{Key: "default", Shape: optionalText, Optional: true})}},
				"notify": {Mode: talk.FireAndForget, Args: []talk.Shape{talk.TextShape, options(talk.Field{Key: "title", Shape: optionalText, Optional: true})}},
			}
		case "http":
			// The case's costs say which Operations its Host offers.
			_, client := costs["fetch"]
			var server talk.HTTPImpl
			out.declarations[name] = map[string]talk.OperationCheck{}
			if len(costs) > 1 || !client {
				server = replayHTTP{out}
				out.declarations[name]["serve"] = talk.OperationCheck{Mode: talk.Suspending}
				out.declarations[name]["unserve"] = talk.OperationCheck{Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape}}
				out.declarations[name]["respond"] = talk.OperationCheck{Mode: talk.Immediate}
			}
			var fetcher talk.HTTPFetchImpl
			if client {
				fetcher = replayHTTP{out}
				out.declarations[name]["fetch"] = talk.OperationCheck{Mode: talk.Suspending}
			}
			def, err = core.HTTPCapabilityWith(server, fetcher, costs)
		case "peer":
			def, err = core.PeerCapability(replayPeer{out}, costs)
			peer := talk.ObjectShape(core.PeerKind())
			sent := []talk.Shape{peer, talk.TextShape, talk.ListOf(talk.AnyShape)}
			out.declarations[name] = map[string]talk.OperationCheck{
				"expose":   {Mode: talk.Suspending, Args: []talk.Shape{talk.Optional(talk.TextShape)}},
				"unexpose": {Mode: talk.Immediate, Args: []talk.Shape{talk.OneOf(talk.TextShape, peer)}},
				"reach":    {Mode: talk.Suspending, Args: []talk.Shape{talk.TextShape}},
				"post":     {Mode: talk.FireAndForget, Args: sent},
				"call":     {Mode: talk.Suspending, Args: sent},
				"caller":   {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{}},
			}
		case "sqlite":
			if _, old := row["perRow"]; old {
				return nil, &talk.HostError{Code: talk.InvalidValue, Detail: "sqlite perRow is replaced by perStep"}
			}
			perStep := int64(0)
			if raw, present := row["perStep"]; present {
				n, ok := raw.(int64)
				if !ok {
					return nil, &talk.HostError{Code: talk.InvalidValue, Detail: "invalid sqlite perStep"}
				}
				perStep = n
			}
			def, err = core.SqliteCapability(&replaySqlite{replay: out, databases: map[string]*talk.SegmentLifecycle{}}, costs, perStep)
			statement := []talk.Shape{talk.TextShape, talk.AnyShape, talk.Optional(talk.NumberShape)}
			out.declarations[name] = map[string]talk.OperationCheck{
				"query":    {Mode: talk.Immediate, Args: statement},
				"change":   {Mode: talk.Immediate, Args: statement},
				"begin":    {Mode: talk.Immediate},
				"commit":   {Mode: talk.Immediate},
				"rollback": {Mode: talk.Immediate},
			}
		case "musical-clock":
			out.musicalClock, err = core.MusicalClockCapability(replayMusicalClock{out}, costs)
		case "locale":
			def, err = core.LocaleCapability(replayLocale{out}, costs)
			collation := talk.Optional(talk.OneOf(talk.MapShape(talk.Field{Key: "sensitivity", Shape: talk.TextShape, Optional: true}, talk.Field{Key: "numeric", Shape: talk.BoolShape, Optional: true}), talk.TextShape))
			names := talk.Optional(talk.OneOf(talk.MapShape(talk.Field{Key: "width", Shape: talk.TextShape, Optional: true}, talk.Field{Key: "form", Shape: talk.TextShape, Optional: true}), talk.TextShape))
			tag := talk.Optional(talk.TextShape)
			out.declarations[name] = map[string]talk.OperationCheck{
				"compare":       {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, talk.TextShape, collation, tag}},
				"rank":          {Mode: talk.Immediate, Args: []talk.Shape{talk.ListOf(talk.TextShape), collation, tag}},
				"upper":         {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, tag}},
				"lower":         {Mode: talk.Immediate, Args: []talk.Shape{talk.TextShape, tag}},
				"numberSymbols": {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{tag}},
				"monthNames":    {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{names, tag}},
				"dayNames":      {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{names, tag}},
				"tag":           {Mode: talk.Immediate, Ask: "for", Args: []talk.Shape{tag}},
			}
		default:
			return nil, fmt.Errorf("unsupported Standard Capability %s", name)
		}
		if err != nil {
			return nil, err
		}
		if def != nil {
			out.defs[name] = def
		}
	}
	for name, ops := range byName {
		out.declarations[name] = map[string]talk.OperationCheck{}
		for _, op := range ops {
			out.declarations[name][op.Name] = talk.OperationCheck{Mode: op.Mode, Ask: op.Ask, Args: op.Args, Command: op.Command, Labels: op.Labels}
		}
		var d *talk.CapabilityDef
		var e error
		bound := false
		for _, op := range ops {
			bound = bound || op.SegmentBound
		}
		options := make([]talk.CapabilityOption, len(ops))
		for i, op := range ops {
			options[i] = op
		}
		if bound {
			d, e = core.DefineCoordinatedCapability(name, out.coordinate, options...)
		} else {
			d, e = core.DefineCapability(name, options...)
		}
		if e != nil {
			return nil, e
		}
		out.defs[name] = d
	}
	return out, nil
}

// namesCoordinator reports whether any Script's Grant of capability names a
// coordinator.
func namesCoordinator(setup Setup, capability string) bool {
	scripts, _ := setup["scripts"].([]any)
	for _, raw := range scripts {
		script, _ := raw.(Setup)
		grants, _ := script["grants"].(Setup)
		for name, g := range grants {
			row, _ := g.(Setup)
			named := name
			if n, ok := row["capability"].(string); ok {
				named = n
			}
			if _, ok := row["coordinator"].(string); ok && named == capability {
				return true
			}
		}
	}
	return false
}

// coordinate maps a Grant to its case `coordinator`, or, without one, to a
// coordinator of its own.
func (o *operationReplay) coordinate(any) *talk.SegmentLifecycle {
	if c := o.coordinators[o.coordinator]; c != nil {
		return c
	}
	c := &talk.SegmentLifecycle{Begin: o.effect("begin"), Commit: o.effect("commit"), Rollback: o.effect("rollback")}
	if o.coordinator != "" {
		o.coordinators[o.coordinator] = c
	}
	return c
}

func (o *operationReplay) grants(setup Setup) (map[string]*talk.Grant, error) {
	out := map[string]*talk.Grant{}
	grants, _ := setup["grants"].(Setup)
	for name, raw := range grants {
		row := raw.(Setup)
		o.coordinator, _ = row["coordinator"].(string)
		defName := name
		if n, ok := row["capability"].(string); ok {
			defName = n
		}
		d := o.defs[defName]
		if d == nil {
			return nil, fmt.Errorf("unknown Capability %s", defName)
		}
		binding := row["binding"]
		if d.Name() == "sqlite" {
			binding = sqliteBindingOf(binding)
		}
		if row["ops"] == "all" {
			g := d.GrantAll(binding)
			if g == nil {
				return nil, &talk.HostError{Code: talk.InvalidValue, Detail: "the binding has no Segment Coordinator"}
			}
			out[name] = g
			continue
		}
		var ops []string
		for _, op := range row["ops"].([]any) {
			ops = append(ops, op.(string))
		}
		g, e := d.Grant(ops, binding)
		if e != nil {
			return nil, e
		}
		out[name] = g
	}
	return out, nil
}
func setupShape(raw any) (talk.Shape, error) {
	if name, ok := raw.(string); ok {
		shapes := map[string]talk.Shape{"any": talk.AnyShape, "value": talk.ValueShape, "nothing": talk.NothingShape, "boolean": talk.BoolShape, "number": talk.NumberShape, "text": talk.TextShape, "bytes": talk.BytesShape, "instant": talk.InstantShape, "range": talk.RangeShape, "path": talk.PathShape, "civil date": talk.CivilDateShape, "pattern": talk.PatternShape, "function": talk.FunctionShape}
		if s, ok := shapes[name]; ok {
			return s, nil
		}
		return talk.Shape{}, fmt.Errorf("unknown Shape %s", name)
	}
	m := raw.(Setup)
	if x, ok := m["quantity"].(string); ok {
		return talk.QuantityOf(x), nil
	}
	if x, ok := m["unitKind"].(string); ok {
		return talk.QuantityKind(x), nil
	}
	if x, ok := m["literal"].(string); ok {
		v, err := corevalue.ParseDisplay(x, nil)
		if err != nil {
			return talk.Shape{}, err
		}
		tv, err := construct(v)
		if err != nil {
			return talk.Shape{}, err
		}
		return talk.Literal(tv), nil
	}
	for _, key := range []string{"optional", "list"} {
		if x, ok := m[key]; ok {
			s, e := setupShape(x)
			if e != nil {
				return s, e
			}
			if key == "optional" {
				return talk.Optional(s), nil
			}
			return talk.ListOf(s), nil
		}
	}
	if xs, ok := m["oneOf"].([]any); ok {
		var ss []talk.Shape
		for _, x := range xs {
			s, e := setupShape(x)
			if e != nil {
				return s, e
			}
			ss = append(ss, s)
		}
		return talk.OneOf(ss...), nil
	}
	for _, key := range []string{"map", "openMap"} {
		if xs, ok := m[key].([]any); ok {
			var fields []talk.Field
			for _, x := range xs {
				f := x.(Setup)
				s, e := setupShape(f["shape"])
				if e != nil {
					return s, e
				}
				optional, _ := f["optional"].(bool)
				fields = append(fields, talk.Field{Key: f["key"].(string), Shape: s, Optional: optional})
			}
			if key == "map" && m["open"] != true {
				return talk.MapShape(fields...), nil
			}
			return talk.OpenMap(fields...), nil
		}
	}
	return talk.Shape{}, fmt.Errorf("unsupported Shape %v", raw)
}

// Standard Timer replay consumes ordinary fire-and-forget Stubs. Cases supply
// due Deliveries explicitly; the runner stores no durable timers.
type replayTimer struct{ replay *operationReplay }

func (t replayTimer) Schedule(c *talk.Call, name string, at talk.Value, message string, args talk.Value) error {
	t.replay.values.receive(args)
	_, err := t.replay.invoke("timer.schedule", talk.FireAndForget, c)
	return err
}
func (t replayTimer) Cancel(c *talk.Call, name string) error {
	_, err := t.replay.invoke("timer.cancel", talk.FireAndForget, c)
	return err
}
func (o *operationReplay) invoke(key string, mode talk.Mode, c *talk.Call) (talk.Value, error) {
	if o.crossing != nil {
		o.crossing(string(c.ID()))
	}
	if o.values != nil && o.values.madeBy != nil {
		if err := o.values.madeBy(key); err != nil {
			return talk.Nothing, err
		}
	}
	queue := o.stubs[key]
	if len(queue) == 0 {
		if mode == talk.FireAndForget {
			return talk.Nothing, nil
		}
		return talk.Nothing, fmt.Errorf("missing Stub for %s", key)
	}
	stub := queue[0]
	o.stubs[key] = queue[1:]
	if charge, ok := stub["charge"]; ok {
		n, _ := strconv.ParseInt(charge.Raw, 10, 64)
		if e := c.Charge(n); e != nil {
			return talk.Nothing, e
		}
	}
	// A refused increment, simulated with an amount no Run can cover.
	if _, refused := stub["charge-refused"]; refused {
		if e := c.Charge(9007199254740991); e != nil {
			return talk.Nothing, e
		}
	}
	if failed, ok := stub["error"]; ok {
		return talk.Nothing, o.failure(failed)
	}
	if value, ok := stub["value"]; ok {
		return o.values.construct(value.Value)
	}
	return talk.Nothing, nil
}

// failure is the ScriptError a Stub's or record's `error` stands for.
func (o *operationReplay) failure(failed Field) error {
	v := failed.Value
	code := v.Get("code")
	if code.Text() == "" {
		return fmt.Errorf("Stub is not a ScriptError")
	}
	var entries []talk.Pair
	for _, p := range v.Entries() {
		if p.Key != "code" && p.Key != "message" {
			x, e := o.values.construct(p.Val)
			if e != nil {
				return e
			}
			entries = append(entries, talk.KV(p.Key, x))
		}
	}
	data, _ := talk.Map(entries...)
	return &talk.ScriptError{Code: code.Text(), Message: v.Get("message").Text(), Data: data}
}

func setupStandardCosts(row Setup, names []string) (talk.Costs, error) {
	costs := talk.Costs{}
	rows, _ := row["costs"].(Setup)
	for _, name := range names {
		raw, present := rows[name]
		if !present {
			continue
		} // The public factory refuses missing Operation entries.
		cost, ok := raw.(Setup)
		if !ok {
			return nil, &talk.HostError{Code: talk.InvalidValue, Detail: "invalid Standard Capability cost"}
		}
		var components [2]int64
		for i, key := range []string{"fuel", "alloc"} {
			if raw, present := cost[key]; present {
				component, ok := raw.(int64)
				if !ok {
					return nil, &talk.HostError{Code: talk.InvalidValue, Detail: "invalid Standard Capability cost component"}
				}
				components[i] = component
			}
		}
		costs[name] = talk.Cost{Fuel: components[0], Alloc: components[1]}
	}
	return costs, nil
}

// replayMusicalClock keeps each musical wait for the Trace's `answer` or
// `fail` to end.
type replayMusicalClock struct{ replay *operationReplay }

func (h replayMusicalClock) Wait(c *talk.Call, _ talk.Value) error {
	h.replay.calls[c.ID()] = c
	if len(h.replay.stubs["musical-clock.wait"]) == 0 {
		return nil
	}
	_, err := h.replay.invoke("musical-clock.wait", talk.Suspending, c)
	return err
}

type replayConsole struct{ replay *operationReplay }

func (h replayConsole) Write(c *talk.Call, value talk.Value) error {
	h.replay.values.receive(value)
	_, err := h.replay.invoke("console.write", talk.FireAndForget, c)
	return err
}
func (h replayConsole) Read(c *talk.Call) error {
	h.replay.calls[c.ID()] = c
	if len(h.replay.stubs["console.read"]) == 0 {
		return nil
	}
	_, err := h.replay.invoke("console.read", talk.Suspending, c)
	return err
}

type replayCalendar struct{ replay *operationReplay }

func (h replayCalendar) Today(c *talk.Call, zone string) (talk.Value, error) {
	return h.replay.invoke("calendar.today", talk.Immediate, c)
}
func (h replayCalendar) Now(c *talk.Call, zone string) (talk.Value, error) {
	return h.replay.invoke("calendar.now", talk.Immediate, c)
}
func (h replayCalendar) ToCivil(c *talk.Call, instant talk.Value, zone string) (talk.Value, error) {
	return h.replay.invoke("calendar.toCivil", talk.Immediate, c)
}
func (h replayCalendar) ToInstant(c *talk.Call, civil talk.Value, disambiguation, zone string) (talk.Value, error) {
	return h.replay.invoke("calendar.toInstant", talk.Immediate, c)
}
func (h replayCalendar) Offset(c *talk.Call, instant talk.Value, zone string) (talk.Value, error) {
	return h.replay.invoke("calendar.offset", talk.Immediate, c)
}
func (h replayCalendar) Zone(c *talk.Call, zone string) (talk.Value, error) {
	return h.replay.invoke("calendar.zone", talk.Immediate, c)
}

type replayLocale struct{ replay *operationReplay }

func (h replayLocale) Compare(c *talk.Call, a, b, opts talk.Value, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.compare", talk.Immediate, c)
}
func (h replayLocale) Rank(c *talk.Call, texts, opts talk.Value, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.rank", talk.Immediate, c)
}
func (h replayLocale) Upper(c *talk.Call, s talk.Value, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.upper", talk.Immediate, c)
}
func (h replayLocale) Lower(c *talk.Call, s talk.Value, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.lower", talk.Immediate, c)
}
func (h replayLocale) NumberSymbols(c *talk.Call, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.numberSymbols", talk.Immediate, c)
}
func (h replayLocale) MonthNames(c *talk.Call, opts talk.Value, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.monthNames", talk.Immediate, c)
}
func (h replayLocale) DayNames(c *talk.Call, opts talk.Value, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.dayNames", talk.Immediate, c)
}
func (h replayLocale) Tag(c *talk.Call, tag string) (talk.Value, error) {
	return h.replay.invoke("locale.tag", talk.Immediate, c)
}

// effect consumes lifecycle Stubs by Script and Grant, for both custom and
// Standard Segment participants.
func (o *operationReplay) effect(phase string) func(talk.SegmentContext) talk.EffectResult {
	return func(ctx talk.SegmentContext) talk.EffectResult {
		key := ctx.ScriptName + "." + ctx.GrantName + "." + phase
		queue := o.effectStubs[key]
		if len(queue) == 0 {
			if o.strict && o.malformed == nil {
				o.malformed = fmt.Errorf("No lifecycle Stub for %s.%s phase=%s", ctx.ScriptName, ctx.GrantName, phase)
			}
			return talk.EffectResult{Status: talk.EffectUnknown, Detail: "missing lifecycle Stub: " + key}
		}
		o.effectStubs[key] = queue[1:]
		return talk.EffectResult{Status: talk.EffectStatus(queue[0]["status"].Raw)}
	}
}

type replayStore struct{ replay *operationReplay }

func (h replayStore) Release(talk.GrantContext) {}
func (h replayStore) Watch(c *talk.Call, name, prefix, message string) error {
	v, e := h.replay.invoke("store.watch", talk.Immediate, c)
	if e == nil && v.Kind() != talk.KindNothing {
		return fmt.Errorf("store.watch Stub is not Nothing")
	}
	return e
}
func (h replayStore) Unwatch(c *talk.Call, name string) error {
	v, e := h.replay.invoke("store.unwatch", talk.Immediate, c)
	if e == nil && v.Kind() != talk.KindNothing {
		return fmt.Errorf("store.unwatch Stub is not Nothing")
	}
	return e
}

func (h replayStore) Begin(c talk.SegmentContext) talk.EffectResult {
	return h.replay.effect("begin")(c)
}
func (h replayStore) Commit(c talk.SegmentContext) talk.EffectResult {
	return h.replay.effect("commit")(c)
}
func (h replayStore) Rollback(c talk.SegmentContext) talk.EffectResult {
	return h.replay.effect("rollback")(c)
}
func (h replayStore) Get(c *talk.Call, key string, fallback talk.Value) (talk.Value, error) {
	h.replay.values.receive(fallback)
	return h.replay.invoke("store.get", talk.Immediate, c)
}
func (h replayStore) Set(c *talk.Call, key string, v talk.Value) error {
	h.replay.values.receive(v)
	_, e := h.replay.invoke("store.set", talk.Immediate, c)
	return e
}
func (h replayStore) Delete(c *talk.Call, key string) error {
	_, e := h.replay.invoke("store.delete", talk.Immediate, c)
	return e
}
func (h replayStore) Keys(c *talk.Call, prefix string) (talk.Value, error) {
	return h.replay.invoke("store.keys", talk.Immediate, c)
}
func (h replayStore) Increment(c *talk.Call, key string, by talk.Value) (talk.Value, error) {
	return h.replay.invoke("store.increment", talk.Immediate, c)
}
func (h replayStore) Swap(c *talk.Call, key string, expected, replacement talk.Value) (bool, error) {
	h.replay.values.receive(expected)
	h.replay.values.receive(replacement)
	v, e := h.replay.invoke("store.swap", talk.Immediate, c)
	if e != nil {
		return false, e
	}
	b, ok := v.AsBool()
	if !ok {
		return false, fmt.Errorf("store.swap Stub is not boolean")
	}
	return b, nil
}

type replayUser struct{ replay *operationReplay }

// prompt starts a suspending user call, which a Stub fails at once, or an
// `answer` line settles later.
func (h replayUser) prompt(operation string, c *talk.Call) error {
	if failed, ok := h.replay.startFailures[string(c.ID())]; ok {
		if h.replay.crossing != nil {
			h.replay.crossing(string(c.ID()))
		}
		return h.replay.failure(failed)
	}
	h.replay.calls[c.ID()] = c
	if len(h.replay.stubs[operation]) == 0 {
		return nil
	}
	_, err := h.replay.invoke(operation, talk.Suspending, c)
	return err
}
func (h replayUser) Confirm(c *talk.Call, _ string) error { return h.prompt("user.confirm", c) }
func (h replayUser) Choose(c *talk.Call, _ []string, _ string, _ bool) error {
	return h.prompt("user.choose", c)
}
func (h replayUser) Enter(c *talk.Call, _ string, _ string) error { return h.prompt("user.enter", c) }
func (h replayUser) Notify(c *talk.Call, _ string, _ string) error {
	_, err := h.replay.invoke("user.notify", talk.FireAndForget, c)
	return err
}

// replayPeer plays the other side of one Remote Send per case (chapter 11,
// Stubs): expose, reach and call wait for `answer` and `fail` lines, post
// takes fire-and-forget Stubs, unexpose a Stub that gives Nothing, and
// caller the Caller Identity of the line whose Delivery started the Run.
type replayPeer struct{ replay *operationReplay }

func (h replayPeer) Expose(c *talk.Call, _ string) error { return h.making("peer.expose", c) }
func (h replayPeer) Reach(c *talk.Call, _ string) error  { return h.making("peer.reach", c) }

// making makes the Peers case.toml says the Operation makes, then waits as
// any suspending call does, for the `answer` line that gives one.
func (h replayPeer) making(operation string, c *talk.Call) error {
	if h.replay.values != nil && h.replay.values.madeBy != nil {
		if err := h.replay.values.madeBy(operation); err != nil {
			return err
		}
	}
	return replayUser(h).prompt(operation, c)
}
func (h replayPeer) Call(c *talk.Call, _ *talk.Object, _ string, _ []talk.Value) error {
	return replayUser(h).prompt("peer.call", c)
}
func (h replayPeer) Post(c *talk.Call, _ *talk.Object, _ string, _ []talk.Value) error {
	_, err := h.replay.invoke("peer.post", talk.FireAndForget, c)
	return err
}
func (h replayPeer) Unexpose(c *talk.Call, _ string, _ *talk.Object) error {
	return replayHTTP(h).nothing("peer.unexpose", c)
}
func (h replayPeer) Caller(c *talk.Call) (talk.Value, error) {
	if h.replay.crossing != nil {
		h.replay.crossing(string(c.ID()))
	}
	if caller, ok := h.replay.callers[c.Delivery()]; ok && c.Delivery() != "" {
		return caller, nil
	}
	return talk.Nothing, nil
}

type replayHTTP struct{ replay *operationReplay }

// Serve starts a suspending call, which a Stub fails at once, or an `answer`
// line settles later.
func (h replayHTTP) Serve(c *talk.Call, _, _, _ string, _ talk.Value) error {
	return replayUser(h).prompt("http.serve", c)
}

// Fetch makes no request: it waits for an answer, as Serve does.
func (h replayHTTP) Fetch(c *talk.Call, _ string, _ talk.Value) error {
	return replayUser(h).prompt("http.fetch", c)
}
func (h replayHTTP) Unserve(c *talk.Call, _ string) error {
	return h.nothing("http.unserve", c)
}
func (h replayHTTP) Respond(c *talk.Call, _ *talk.Object, _ talk.Value) error {
	return h.nothing("http.respond", c)
}
func (h replayHTTP) nothing(operation string, c *talk.Call) error {
	v, e := h.replay.invoke(operation, talk.Immediate, c)
	if e == nil && v.Kind() != talk.KindNothing {
		return fmt.Errorf("%s Stub is not Nothing", operation)
	}
	return e
}
