//! Callback-return ordering from chapter 9 and paused-crossing-inputs.md (#962).
const std = @import("std");
const machine = @import("machine.zig");
const caps = @import("capabilities.zig");
const objects = @import("objects.zig");
const model = @import("../value.zig");
const t = std.testing;
pub const clock: model.dates.Instant = .{ .seconds = 0, .micros = 0 };
pub const Crossing = enum { immediate, suspending, get, set };
pub const Control = enum { none, stop, cancel, rewind };
pub const Return = enum { value, wrong_shape, failure, invalid_failure, duplicate_failure, broken, started, refused };

pub fn source(crossing: Crossing) []const u8 {
    const prefix = "script variable n = 0\nscript variable cleaned = 0\non go o\ntry\nput 9 into n\n";
    const suffix = "put 8 into n\nfinally\nput 3 into cleaned\nend try\nreturn n\nend go\n";
    return switch (crossing) {
        .immediate => prefix ++ "ask api to read\n" ++ suffix,
        .suspending => prefix ++ "ask api to read and wait\n" ++ suffix,
        .get => prefix ++ "get the size of o\n" ++ suffix,
        .set => prefix ++ "set the size of o to 7\n" ++ suffix,
    };
}

pub fn cleanupSource(crossing: Crossing) []const u8 {
    return switch (crossing) {
        .immediate => "on go o\ntry\nwait 1 s\nfinally\nask api to read\nend try\nend go\n",
        .get => "on go o\ntry\nwait 1 s\nfinally\nget the size of o\nend try\nend go\n",
        .set => "on go o\ntry\nwait 1 s\nfinally\nset the size of o to 7\nend try\nend go\n",
        .suspending => unreachable,
    };
}

pub const Host = struct {
    g: *machine.Group,
    control: Control,
    result: Return,
    calls: usize = 0,
    target: ?[]const u8 = null,
    scope_abandoned: usize = 0,
    skip_first: bool = false,
    charged: u64 = 0,

    pub fn queue(h: *Host) !void {
        switch (h.control) {
            .none => {},
            .stop => try h.g.stopInput(h.target orelse "s", "crossing"),
            .cancel => try h.g.cancelRunInput(h.target orelse "s/r1"),
            .rewind => try h.g.rewindRunInput(h.target orelse "s/r1"),
        }
    }

    pub fn call(context: ?*anyopaque, c: *caps.Call, _: []const *model.Value) caps.Outcome {
        const h: *Host = @ptrCast(@alignCast(context.?));
        if (c.automatic) {
            h.scope_abandoned += 1;
            return .{ .value = model.scalar(c.gpa, .nothing) catch return .broken };
        }
        h.calls += 1;
        if (h.skip_first and h.calls == 1) return .{ .value = model.scalar(c.gpa, .{ .number = .fromInt(7) }) catch return .broken };
        h.queue() catch return .broken;
        if (h.charged > 0) _ = c.charge(h.charged);
        if (h.result == .refused) {
            _ = c.charge(5);
            _ = c.charge(9_000_000_000);
        } else if (h.result == .started) return .started;
        return h.outcome(c.gpa) catch .broken;
    }

    pub fn outcome(h: *Host, gpa: std.mem.Allocator) !caps.Outcome {
        return switch (h.result) {
            .value => .{ .value = try model.scalar(gpa, .{ .number = .fromInt(7) }) },
            .wrong_shape, .refused => .{ .value = try model.scalar(gpa, .{ .bool = true }) },
            .broken, .started => .broken,
            .failure, .invalid_failure, .duplicate_failure => .{ .failed = .{
                .code = try gpa.dupe(u8, if (h.result == .invalid_failure) "timeout" else "oops"),
                .message = null,
                .data = if (h.result == .duplicate_failure) try failureData(gpa) else null,
            } },
        };
    }

    fn failureData(gpa: std.mem.Allocator) !*model.Value {
        const code = try model.text(gpa, "duplicate");
        defer code.release();
        return model.map(gpa, &.{.{ .key = "code", .value = code }});
    }

    fn prop(h: *Host, gpa: std.mem.Allocator) objects.Result {
        h.calls += 1;
        h.queue() catch return .broken;
        return switch (h.outcome(gpa) catch return .broken) {
            .value => |v| .{ .value = v },
            .failed => |f| .{ .failed = f },
            else => .broken,
        };
    }

    pub fn get(context: ?*anyopaque, gpa: std.mem.Allocator, _: *objects.Object) objects.Result {
        const h: *Host = @ptrCast(@alignCast(context.?));
        return h.prop(gpa);
    }
    pub fn set(context: ?*anyopaque, gpa: std.mem.Allocator, _: *objects.Object, _: *const model.Value) objects.Result {
        const h: *Host = @ptrCast(@alignCast(context.?));
        return h.prop(gpa);
    }
};

const Fixture = struct {
    shape: *caps.Shape,
    nothing_shape: *caps.Shape,
    operations: [2]caps.Operation = undefined,
    capability: caps.Capability = undefined,
    allowed: [2]bool = .{ true, true },
    grant: caps.Grant = undefined,
    props: [1]objects.Prop = undefined,
    kind: objects.Kind = undefined,
    object: *objects.Object = undefined,
    script: *machine.Script = undefined,

    fn init(f: *Fixture, h: *Host, crossing: Crossing, text: []const u8) !void {
        f.allowed = .{ true, true };
        f.shape = try caps.Shape.kind(t.allocator, .number);
        errdefer f.shape.release();
        f.nothing_shape = try caps.Shape.kind(t.allocator, .nothing);
        errdefer f.nothing_shape.release();
        f.operations = .{
            .{ .name = "abandon", .args = &.{}, .result = f.nothing_shape, .mode = .immediate, .host = .{ .call = Host.call, .context = h } },
            .{ .name = "read", .args = &.{}, .result = f.shape, .mode = if (crossing == .suspending) .suspending else .immediate, .cost = .{ .fuel = 7 }, .host = .{ .call = Host.call, .context = h } },
        };
        f.capability = .{ .name = "api", .operations = &f.operations };
        f.grant = .{ .capability = &f.capability, .operations = &f.allowed };
        f.props = .{.{ .name = "size", .shape = f.shape, .get = .{ .call = Host.get, .context = h }, .set = .{ .call = Host.set, .context = h }, .get_cost = .{ .fuel = 7 }, .set_cost = .{ .fuel = 7 } }};
        f.kind = .{ .name = "thing", .props = &f.props };
        f.object = try h.g.object(&f.kind, "o", null);
        const loaded = try h.g.load("s", text, .{ .grants = &.{.{ .name = "api", .grant = &f.grant }} });
        try t.expect(loaded == .loaded);
        f.script = loaded.loaded;
    }
    fn deliver(f: *Fixture, g: *machine.Group) !void {
        var args = [_]*model.Value{f.object.value.retain()};
        _ = try g.deliver("s", "go", &args, false);
    }
    fn deinit(f: *Fixture) void {
        f.shape.release();
        f.nothing_shape.release();
    }
};

fn contains(trace: []const u8, needle: []const u8) !void {
    if (std.mem.indexOf(u8, trace, needle) == null) {
        std.debug.print("missing {s} in:\n{s}", .{ needle, trace });
        return error.TestExpectedEqual;
    }
}

fn noHostFailure(g: *machine.Group) !void {
    for (g.reports.list.items) |r| try t.expect(r != .call_failed);
}

test "callback controls precede rejecting Operation and property returns" {
    for (std.enums.values(Crossing)) |crossing| for ([_]Control{ .stop, .cancel, .rewind }) |control| for ([_]Return{ .value, .wrong_shape, .failure, .invalid_failure, .duplicate_failure, .broken, .started }) |result| {
        var trace: std.Io.Writer.Allocating = .init(t.allocator);
        defer trace.deinit();
        var g: machine.Group = .init(t.allocator, &trace.writer);

        var host: Host = .{ .g = &g, .control = control, .result = result };
        var fixture: Fixture = undefined;
        fixture.init(&host, crossing, source(crossing)) catch |e| {
            std.debug.print("{s}", .{trace.written()});
            g.deinit();
            return e;
        };
        defer fixture.deinit();
        defer g.deinit();
        try fixture.deliver(&g);
        try g.pump(clock);
        try t.expectEqual(@as(usize, 1), host.calls);
        try t.expectEqual(@as(i64, 0), try fixture.script.variables[0].data.number.integer(i64));
        try t.expectEqual(@as(i64, if (control == .cancel) 3 else 0), try fixture.script.variables[1].data.number.integer(i64));
        try noHostFailure(&g);
        if (control == .stop) try contains(trace.written(), "end=stop");
        if (control == .rewind) try t.expect(g.rewound);
        if (crossing == .suspending and (result == .started or result == .value or result == .wrong_shape)) {
            try t.expect(g.callById("s/r1.c1").?.abandoned.load(.acquire));
            if (control == .stop or control == .cancel) {
                const reason: @import("waits.zig").AbandonReason = if (control == .stop) .stopped else .cancelled;
                try t.expectEqual(reason, g.callById("s/r1.c1").?.abandon_reason.?);
            }
            try t.expectEqual(@as(usize, 0), g.waits.all().len);
            if (control == .stop) try contains(trace.written(), "abandoned=[s/r1.c1]");
            if (control == .cancel) try contains(trace.written(), "abandon s/r1.c1");
        }
        const crossing_at = std.mem.indexOf(u8, trace.written(), if (crossing == .get or crossing == .set) "prop " else "call ").?;
        const control_at = std.mem.indexOf(u8, trace.written(), switch (control) {
            .stop => "> stop ",
            .cancel => "> cancel-run ",
            .rewind => "> rewind-run ",
            .none => unreachable,
        }).?;
        try t.expect(crossing_at < control_at);
    };
}

test "cancellation cleanup still reports invalid results and Host failures" {
    for (std.enums.values(Crossing)) |crossing| for ([_]Return{ .failure, .wrong_shape, .invalid_failure, .duplicate_failure, .broken }) |result| {
        if (crossing == .suspending or (crossing == .set and result == .wrong_shape)) continue;
        var g: machine.Group = .init(t.allocator, null);

        var host: Host = .{ .g = &g, .control = .none, .result = result };
        var fixture: Fixture = undefined;
        const text = cleanupSource(crossing);
        fixture.init(&host, crossing, text) catch |e| {
            g.deinit();
            return e;
        };
        defer fixture.deinit();
        defer g.deinit();
        try fixture.deliver(&g);
        try g.pump(clock);
        try g.cancelRunInput("s/r1");
        try g.pump(clock);
        var found = false;
        for (g.reports.list.items) |r| if (r == .run_end) {
            found = true;
            try t.expectEqual(machine.report.Outcome.cancelled, r.run_end.outcome);
            try t.expectEqualStrings(if (result == .failure) "oops" else "host error", r.run_end.cleanup_failed.?.code);
        };
        try t.expect(found);
    };
}

test "callback Stop lands before a latched Charge refusal and retains accepted Fuel" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);

    var host: Host = .{ .g = &g, .control = .stop, .result = .refused };
    var fixture: Fixture = undefined;
    fixture.init(&host, .immediate, source(.immediate)) catch |e| {
        g.deinit();
        return e;
    };
    defer fixture.deinit();
    defer g.deinit();
    fixture.operations[1].metering = .read_only;
    try fixture.deliver(&g);
    try g.pump(clock);
    try contains(trace.written(), "charged=5 charge-refused=yes");
    try contains(trace.written(), "end=stop");
    try t.expect(std.mem.indexOf(u8, trace.written(), "fault ") == null);
    try t.expectEqualStrings("crossing", fixture.script.stopped.?);
    try t.expectEqual(@as(i64, 0), try fixture.script.variables[0].data.number.integer(i64));
    try noHostFailure(&g);
}

test "a refused Charge remains latched when crossing cancellation starts cleanup" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    var host: Host = .{ .g = &g, .control = .cancel, .result = .refused };
    var fixture: Fixture = undefined;
    try fixture.init(&host, .immediate, source(.immediate));
    defer fixture.deinit();
    defer g.deinit();
    try fixture.deliver(&g);
    try g.pump(clock);
    try contains(trace.written(), "charged=5");
    try contains(trace.written(), "cleanup-failed s/r1 limit=cleanup");
    try contains(trace.written(), "outcome=cancelled");
    try t.expectEqual(@as(i64, 0), try fixture.script.variables[1].data.number.integer(i64));
    try noHostFailure(&g);
}

const Coordinator = struct {
    rollbacks: usize = 0,
    fn hook(context: ?*anyopaque, phase: caps.Phase, _: *const caps.SegmentContext) caps.EffectStatus {
        const h: *Coordinator = @ptrCast(@alignCast(context.?));
        if (phase == .rollback) h.rollbacks += 1;
        return .ok;
    }
};

fn otherRunTrace(crossing: Crossing, result: Return, control: Control, deferred: bool, finish: bool) ![]u8 {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    errdefer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    var host: Host = .{ .g = &g, .control = .none, .result = .value };
    var fixture: Fixture = undefined;
    fixture.init(&host, crossing, source(crossing)) catch |e| {
        g.deinit();
        return e;
    };
    defer fixture.deinit();
    defer g.deinit();
    var coordinator: Coordinator = .{};
    fixture.operations[1].mode = .immediate;
    fixture.operations[1].segment_bound = true;
    fixture.grant.coordinator = .{ .identity = 1, .hook = Coordinator.hook, .context = &coordinator };
    const victim = try g.load("a", "script variable n = 0\non hold\nput 9 into n\nask api to read\nrepeat forever\nend repeat\nend hold\n", .{ .grants = &.{.{ .name = "api", .grant = &fixture.grant }} });
    try t.expect(victim == .loaded);
    _ = try g.deliver("a", "hold", &.{}, false);
    try g.pumpWith(clock, 45, 0);
    try t.expectEqual(@as(usize, 1), host.calls);
    host.control = control;
    host.target = if (control == .stop) "a" else "a/r1";
    host.result = result;
    host.charged = 5;
    g.defer_crossings = deferred;
    try fixture.deliver(&g);
    try g.pumpWith(clock, 100, 0);
    if (!finish) {
        // An immediate Operation may first pause at its own begin hook.
        // Drop the Group only once the completed callback return is retained.
        var advances: usize = 0;
        while (fixture.script.live.items.len == 0 or (fixture.script.live.items[0].returned_op == null and fixture.script.live.items[0].returned_prop == null)) {
            try t.expect(g.pumpPaused());
            advances += 1;
            try t.expect(advances < 3);
            try g.resumePump();
        }
        try t.expect(g.pumpPaused());
        try t.expectEqual(@as(usize, 2), host.calls);
        return trace.toOwnedSlice();
    }
    var pauses: usize = 0;
    while (g.pumpPaused()) {
        pauses += 1;
        try t.expect(pauses < 10);
        try g.resumePump();
    }
    try t.expectEqual(@as(usize, 2), host.calls);
    try t.expectEqual(@as(usize, if (crossing == .immediate and result == .refused) 2 else 1), coordinator.rollbacks);
    if (deferred) try t.expect(pauses > 0);
    return trace.toOwnedSlice();
}

test "callback returns survive another Run's deferred cleanup without repeated calls or charges" {
    for ([_]Crossing{ .immediate, .get, .set }) |crossing| for ([_]Return{ .value, .wrong_shape, .failure, .invalid_failure, .duplicate_failure, .broken, .refused }) |result| for ([_]Control{ .stop, .cancel, .rewind }) |control| {
        const sync = try otherRunTrace(crossing, result, control, false, true);
        defer t.allocator.free(sync);
        const paused = try otherRunTrace(crossing, result, control, true, true);
        defer t.allocator.free(paused);
        try t.expectEqualStrings(sync, paused);
    };
}

test "dropping a callback return paused for other Run cleanup releases its Values" {
    for ([_]Crossing{ .immediate, .get, .set }) |crossing| for ([_]Return{ .value, .failure }) |result| {
        const trace = try otherRunTrace(crossing, result, .stop, true, false);
        defer t.allocator.free(trace);
    };
}

test "a successful opener is acknowledged and abandoned even when its result has the wrong Shape" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    var host: Host = .{ .g = &g, .control = .stop, .result = .wrong_shape };
    var fixture: Fixture = undefined;
    fixture.init(&host, .immediate, source(.immediate)) catch |e| {
        g.deinit();
        return e;
    };
    defer fixture.deinit();
    defer g.deinit();
    fixture.operations[0].mode = .immediate;
    fixture.operations[0].result = fixture.nothing_shape;
    fixture.operations[0].scope = .{ .closes = "resource" };
    fixture.operations[1].scope = .{ .opens = .{ .name = "resource", .abandon = "abandon" } };
    try fixture.deliver(&g);
    try g.pump(clock);
    try contains(trace.written(), "action=opened\n> stop s");
    try contains(trace.written(), "action=abandoned");
    try t.expectEqual(@as(usize, 1), host.scope_abandoned);
    try noHostFailure(&g);
}

test "a non-rewindable callback still classifies its invalid return" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    var host: Host = .{ .g = &g, .control = .rewind, .result = .wrong_shape };
    var fixture: Fixture = undefined;
    fixture.init(&host, .immediate, "script variable n = 0\non go o\nwait 0 s\nput 9 into n\nask api to read\nend go\n") catch |e| {
        g.deinit();
        return e;
    };
    defer fixture.deinit();
    defer g.deinit();
    try fixture.deliver(&g);
    try g.pump(clock);
    try g.pump(clock);
    try contains(trace.written(), "kind=not-rewindable");
    try contains(trace.written(), "call-failed s/r1.c1");
    try t.expectEqual(@as(i64, 9), try fixture.script.variables[0].data.number.integer(i64));
    try t.expect(!g.rewound);
}

test "successful closure is acknowledged before Stop despite an invalid result" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    var host: Host = .{ .g = &g, .control = .stop, .result = .wrong_shape, .skip_first = true };
    var fixture: Fixture = undefined;
    fixture.init(&host, .immediate, "on go o\nask api to read\nask api to abandon\nend go\n") catch |e| {
        g.deinit();
        return e;
    };
    defer fixture.deinit();
    defer g.deinit();
    fixture.operations[0].mode = .immediate;
    fixture.operations[0].result = fixture.nothing_shape;
    fixture.operations[0].scope = .{ .closes = "resource" };
    fixture.operations[1].scope = .{ .opens = .{ .name = "resource", .abandon = "abandon" } };
    try t.expect(fixture.capability.validScopes());
    try fixture.deliver(&g);
    try g.pump(clock);
    try contains(trace.written(), "action=closed\n> stop s");
    try t.expectEqual(@as(usize, 2), host.calls);
    try t.expectEqual(@as(usize, 0), host.scope_abandoned);
    try noHostFailure(&g);
}

// A `set` through a property's value (ADR 0135): a Stop made at the Get
// lands after the Set, not between them.
const StateHost = struct {
    g: *machine.Group,
    sets: usize = 0,

    fn get(context: ?*anyopaque, gpa: std.mem.Allocator, _: *objects.Object) objects.Result {
        const h: *StateHost = @ptrCast(@alignCast(context.?));
        h.g.stopInput("s", "crossing") catch return .broken;
        const locked = model.scalar(gpa, .{ .bool = false }) catch return .broken;
        defer locked.release();
        return .{ .value = model.map(gpa, &.{.{ .key = "isLocked", .value = locked }}) catch return .broken };
    }
    fn set(context: ?*anyopaque, gpa: std.mem.Allocator, _: *objects.Object, _: *const model.Value) objects.Result {
        const h: *StateHost = @ptrCast(@alignCast(context.?));
        h.sets += 1;
        return .{ .value = model.scalar(gpa, .nothing) catch return .broken };
    }
};

test "a Stop made at a set's Get lands after its Set" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    defer g.deinit();
    var host: StateHost = .{ .g = &g };
    const shape = try caps.Shape.kind(t.allocator, .map);
    defer shape.release();
    var props = [_]objects.Prop{.{ .name = "state", .shape = shape, .get = .{ .call = StateHost.get, .context = &host }, .set = .{ .call = StateHost.set, .context = &host } }};
    var kind: objects.Kind = .{ .name = "box", .props = &props };
    const object = try g.object(&kind, "b", null);
    const loaded = try g.load("s", "on go o\n  set the isLocked of the state of o to true\nend go\n", .{});
    try t.expect(loaded == .loaded);
    var args = [_]*model.Value{object.value.retain()};
    _ = try g.deliver("s", "go", &args, false);
    try g.pump(clock);
    try t.expectEqual(@as(usize, 1), host.sets);
    const written = trace.written();
    const set_at = std.mem.indexOf(u8, written, "op=set").?;
    const stop_at = std.mem.indexOf(u8, written, "> stop ").?;
    try t.expect(stop_at > set_at);
}

const DeferredPropHost = struct {
    g: *machine.Group,
    calls: usize = 0,
    answer: ?objects.Result = null,

    fn get(context: ?*anyopaque, _: std.mem.Allocator, _: *objects.Object) objects.Result {
        const h: *DeferredPropHost = @ptrCast(@alignCast(context.?));
        h.calls += 1;
        if (h.answer) |r| {
            h.answer = null;
            h.g.answerTaken();
            return r;
        }
        return .deferred;
    }
};

const DeferredPropFixture = struct {
    trace: std.Io.Writer.Allocating = undefined,
    g: machine.Group = undefined,
    host: DeferredPropHost = undefined,
    shape: *caps.Shape = undefined,
    props: [1]objects.Prop = undefined,
    kind: objects.Kind = undefined,
    object: *objects.Object = undefined,
    script: *machine.Script = undefined,

    fn init(f: *DeferredPropFixture, code: []const u8) !void {
        f.trace = .init(t.allocator);
        errdefer f.trace.deinit();
        f.g = .init(t.allocator, &f.trace.writer);
        errdefer f.g.deinit();
        f.host = .{ .g = &f.g };
        f.shape = try caps.Shape.kind(t.allocator, .number);
        errdefer f.shape.release();
        f.props = .{.{ .name = "size", .shape = f.shape, .get = .{ .call = DeferredPropHost.get, .context = &f.host } }};
        f.kind = .{ .name = "box", .props = &f.props };
        f.object = try f.g.object(&f.kind, "b", null);
        const loaded = try f.g.load("s", code, .{});
        f.script = switch (loaded) {
            .loaded => |s| s,
            else => return error.TestUnexpectedResult,
        };
        var args = [_]*model.Value{f.object.value.retain()};
        _ = try f.g.deliver("s", "go", &args, false);
        try f.g.pump(clock);
        try t.expect(f.g.pumpPaused());
    }

    fn deinit(f: *DeferredPropFixture) void {
        if (f.host.answer) |r| r.deinit(t.allocator);
        f.shape.release();
        f.g.deinit();
        f.trace.deinit();
    }
};

test "CallbackPause holds admitted Trace records behind the resumed crossing" {
    var f: DeferredPropFixture = .{};
    try f.init("on go o\n  return the size of o\nend go\n");
    defer f.deinit();
    try t.expect(!f.g.isPumping());

    const pause = f.g.enterCallbackPause(.{});
    try t.expect(f.g.isPumping());
    // A refused input during the pause writes to the held Trace, not the outer writer yet.
    try t.expectError(error.ParentCycle, f.g.setParent(f.object, f.object));
    try t.expect(std.mem.indexOf(u8, f.trace.written(), "refused code=\"parent cycle\"") == null);
    f.g.leaveCallbackPause(pause);
    try t.expect(!f.g.isPumping());

    f.host.answer = .{ .value = try model.scalar(t.allocator, .{ .number = .fromInt(7) }) };
    try f.g.resumePumpAnswering();
    try t.expect(!f.g.pumpPaused());
    try t.expectEqual(@as(usize, 2), f.host.calls);
    try t.expect(f.host.answer == null);

    const written = f.trace.written();
    const prop_at = std.mem.indexOf(u8, written, "op=get value=7").?;
    const refused_at = std.mem.indexOf(u8, written, "refused code=\"parent cycle\"").?;
    try t.expect(refused_at > prop_at);
}

test "CallbackPause with inline_admitting delays records without starting a Trace hold" {
    var trace: std.Io.Writer.Allocating = .init(t.allocator);
    defer trace.deinit();
    var g: machine.Group = .init(t.allocator, &trace.writer);
    defer g.deinit();
    try t.expect(g.held_trace == null);

    const inline_pause = g.enterCallbackPause(.{ .pumping = true, .inline_admitting = true });
    try t.expect(g.isPumping());
    try t.expect(g.inline_admitting);
    try t.expect(g.held_trace == null);
    try t.expect(g.delaysRecords());
    try g.stopInput("s", "inline");
    try t.expectEqual(@as(usize, 1), g.landing.items.len);
    try t.expect(g.landing.items[0].delayed);
    try t.expect(!g.landing.items[0].written);
    try t.expect(std.mem.indexOf(u8, trace.written(), "> stop s reason=\"inline\"") == null);
    g.leaveCallbackPause(inline_pause);
    try t.expect(!g.inline_admitting);
    try t.expect(!g.isPumping());
    try t.expect(!g.delaysRecords());

    // By contrast, a non-inline pause starts a Trace hold immediately.
    const held_pause = g.enterCallbackPause(.{ .pumping = true, .inline_admitting = false });
    try t.expect(!g.inline_admitting);
    try t.expect(g.held_trace != null);
    try t.expect(!g.delaysRecords());
    g.leaveCallbackPause(held_pause);
    try t.expect(!g.isPumping());
}

test "Stop queued during CallbackPause lands after the crossing record" {
    var f: DeferredPropFixture = .{};
    try f.init("script variable n = 0\non go o\n  put 9 into n\n  get the size of o\n  put 8 into n\nend go\n");
    defer f.deinit();

    const pause = f.g.enterCallbackPause(.{});
    try f.g.stopInput("s", "paused");
    f.g.leaveCallbackPause(pause);

    f.host.answer = .{ .value = try model.scalar(t.allocator, .{ .number = .fromInt(7) }) };
    try f.g.resumePumpAnswering();
    try t.expect(!f.g.pumpPaused());
    try t.expectEqual(@as(usize, 2), f.host.calls);
    try t.expect(f.host.answer == null);
    // Stop landed at the crossing, discarding the Run and rolling back its uncommitted Segment.
    try t.expectEqual(@as(i64, 0), try f.script.variables[0].data.number.integer(i64));

    const written = f.trace.written();
    const prop_at = std.mem.indexOf(u8, written, "op=get value=7").?;
    const stop_at = std.mem.indexOf(u8, written, "> stop s reason=\"paused\"").?;
    try t.expect(stop_at > prop_at);
}

test "resumePumpAnswering clears answering state when an answer is unconsumed" {
    var f: DeferredPropFixture = .{};
    try f.init("on go o\n  return the size of o\nend go\n");
    defer f.deinit();

    // A release pause prevents the resumed Pump from re-entering the callback,
    // leaving the answer unconsumed while still clearing `answering_crossing`.
    f.g.pauseForRelease();
    f.host.answer = .{ .value = try model.scalar(t.allocator, .{ .number = .fromInt(7) }) };
    try f.g.resumePumpAnswering();
    try t.expect(f.g.pumpPaused());
    try t.expectEqual(@as(usize, 1), f.host.calls);
    try t.expect(f.host.answer != null);
    try t.expect(!f.g.answering_crossing);
    f.host.answer.?.deinit(t.allocator);
    f.host.answer = null;

    // After the release pause clears, supplying a fresh answer completes the Pump.
    f.g.clearReleasePause();
    f.host.answer = .{ .value = try model.scalar(t.allocator, .{ .number = .fromInt(7) }) };
    try f.g.resumePumpAnswering();
    try t.expect(!f.g.pumpPaused());
    try t.expectEqual(@as(usize, 2), f.host.calls);
    try t.expect(f.host.answer == null);
    try t.expect(!f.g.answering_crossing);
}
