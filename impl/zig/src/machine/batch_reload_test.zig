const std = @import("std");
const t = std.testing;
const machine = @import("machine.zig");
const caps = machine.capabilities;
const Value = @import("../value.zig").Value;
const batch = @import("batch_reload.zig");

const Attempts = batch.Attempts;
const old = "script variable n = 57\non go\nreturn n\nend go\n";
const fresh = "script variable n = 150\nscript variable extra = 3\non go\nreturn n + extra\nend go\n";
const edits = [_]batch.Candidate{ .{ .name = "weather", .source = fresh }, .{ .name = "doors", .source = fresh } };

test "Batch Reload installs in place with no allocator capacity, even across release pauses" {
    const Host = struct {
        events: [4]u8 = undefined,
        count: usize = 0,

        fn release(ctx: ?*anyopaque, gc: *const caps.GrantContext) void {
            const h: *@This() = @ptrCast(@alignCast(ctx.?));
            const group: *machine.Group = @ptrCast(@alignCast(gc.group.?));
            std.debug.assert(gc.reason == .reload);
            std.debug.assert(std.mem.eql(u8, group.script("doors").?.source, old));
            if (group.deliver("doors", "go", &.{}, false)) |_| unreachable else |err| std.debug.assert(err == error.ReloadBusy);
            h.events[h.count] = gc.grant[0];
            h.count += 1;
            group.pauseForRelease();
        }
    };
    var host: Host = .{};
    var cap: caps.Capability = .{ .name = "resource", .operations = &.{}, .release = .{ .call = Host.release, .context = &host } };
    var grant: caps.Grant = .{ .capability = &cap, .operations = &.{} };
    var failing: t.FailingAllocator = .init(t.allocator, .{});
    const a = failing.allocator();
    var trace: [4096]u8 = undefined;
    var out = std.Io.Writer.fixed(&trace);
    var g: machine.Group = .init(a, &out);
    defer g.deinit();
    const doors = (try g.load("doors", old, .{ .grants = &.{ .{ .name = "z", .grant = &grant }, .{ .name = "a", .grant = &grant } } })).loaded;
    const weather = (try g.load("weather", old, .{ .grants = &.{ .{ .name = "y", .grant = &grant }, .{ .name = "b", .grant = &grant } } })).loaded;
    const original = doors.variables[0];
    const id = try g.deliver("doors", "go", &.{}, true);
    const start = out.end;
    try prepare(&g, "commit", &edits);
    try t.expectEqual(start, out.end);
    try t.expectEqualStrings(old, doors.source);

    // Another Group uses the last allocation on the shared heap.
    var other: machine.Group = .init(a, null);
    defer other.deinit();
    failing.fail_index = failing.alloc_index + 1;
    try other.cancelDeliveryInput(1);
    try t.expectEqual(failing.fail_index, failing.alloc_index);
    failing.resize_fail_index = failing.resize_index;
    while (!try Attempts.resolve(&g, "commit", .publish)) {
        try t.expect(g.releasePaused());
        try t.expectError(error.ConflictingDecision, Attempts.resolve(&g, "commit", .abort));
        try t.expectEqualStrings(old, weather.source);
        g.clearReleasePause();
    }
    try t.expect(try Attempts.resolve(&g, "commit", .publish));
    const reports = &(try g.reload_attempts.query("commit")).published;
    try t.expect(!failing.has_induced_failure);
    try t.expectEqualStrings("azby", &host.events);
    try t.expectEqualStrings(fresh, weather.source);
    try t.expectEqualStrings(fresh, doors.source);
    try t.expect(doors.variables[0] == original);
    try t.expectEqual(@as(usize, 2), doors.variables.len);
    try t.expectEqual(id, g.inputs.items[0].deliver.delivery.id);
    try t.expectEqual(@as(usize, 2), reports.list.items.len);
    try t.expectEqualStrings("doors", reports.list.items[0].stop.script);
    try t.expectEqualStrings("weather", reports.list.items[1].stop.script);
    const written = out.buffered()[start..];
    try t.expect(std.mem.startsWith(u8, written, "> request "));
    try t.expectEqual(@as(usize, 1), std.mem.count(u8, written, "> batch-reload "));
    try t.expect(std.mem.endsWith(u8, written, "stopped doors reason=\"reload\"\nstopped weather reason=\"reload\"\n"));
}

fn prepare(g: *machine.Group, id: []const u8, candidates: []const batch.Candidate) !void {
    var result = try Attempts.preflight(g, candidates);
    defer result.evidence.deinit();
    const plan = result.plan orelse {
        for (result.evidence.findings.items) |finding| switch (finding.kind) {
            .unknown => return error.UnknownScript,
            .duplicate => return error.DuplicateScript,
            .load => return error.LoadRefused,
            .invocation => return error.PendingInvocation,
            .@"live run" => return error.LiveRun,
            else => {},
        };
        return error.TestUnexpectedResult;
    };
    if (try Attempts.prepare(g, id, plan)) |stale| {
        var current = stale;
        current.deinit();
        return error.TestUnexpectedResult;
    }
}

fn prepareAndDrop(g: *machine.Group) !void {
    var staged = try batch.Stage.build(g, &edits, null);
    defer staged.deinit();
    try staged.reserve();
}

test "Batch Reload releases partial staging at every allocation boundary" {
    var failing: t.FailingAllocator = .init(t.allocator, .{});
    var trace: [2048]u8 = undefined;
    var out = std.Io.Writer.fixed(&trace);
    var g: machine.Group = .init(failing.allocator(), &out);
    defer g.deinit();
    const doors = (try g.load("doors", old, .{})).loaded;
    const weather = (try g.load("weather", old, .{})).loaded;
    const start = out.end;
    const baseline = failing.allocated_bytes - failing.freed_bytes;
    for (0..10_000) |offset| {
        failing.fail_index = failing.alloc_index + offset;
        failing.has_induced_failure = false;
        prepareAndDrop(&g) catch |err| {
            try t.expectEqual(error.OutOfMemory, err);
            try t.expect(failing.has_induced_failure);
        };
        try t.expectEqualStrings(old, doors.source);
        try t.expectEqualStrings(old, weather.source);
        try t.expectEqual(@as(u64, 2), g.generations);
        try t.expectEqual(start, out.end);
        try t.expectEqual(baseline, failing.allocated_bytes - failing.freed_bytes);
        if (!failing.has_induced_failure) return;
    }
    return error.TestUnexpectedResult;
}

test "Batch Reload refuses a bad later Script, aborts and retries with the original Request" {
    var out: std.Io.Writer.Allocating = .init(t.allocator);
    defer out.deinit();
    var g: machine.Group = .init(t.allocator, &out.writer);
    defer g.deinit();
    const doors = (try g.load("doors", old, .{})).loaded;
    _ = (try g.load("weather", old, .{})).loaded;
    const id = try g.deliver("doors", "go", &.{}, true);
    const start = out.written().len;
    try t.expectError(error.LoadRefused, prepare(&g, "bad", &.{ edits[1], .{ .name = "weather", .source = "on" } }));
    try prepareAndDrop(&g);
    try t.expectEqual(start, out.written().len);
    try t.expectEqualStrings(old, doors.source);
    try t.expectEqual(@as(u64, 2), g.generations);
    try t.expect(!g.results.contains(id));
    for ([_][]const u8{ fresh, fresh ++ "-- again\n" }) |source| {
        var stage = try batch.Stage.build(&g, &.{.{ .name = "doors", .source = source }}, null);
        defer stage.deinit();
        try stage.reserve();
        try t.expect(stage.publish());
        try t.expect(!g.results.contains(id));
    }
    try g.pump(.{ .seconds = 0, .micros = 0 });
    const shown = try @import("../display.zig").string(t.allocator, g.results.get(id).?);
    defer t.allocator.free(shown);
    try t.expectEqualStrings("60", shown);
    try t.expectEqual(@as(usize, 1), std.mem.count(u8, out.written(), "> request "));
    try t.expectEqual(@as(usize, 2), std.mem.count(u8, out.written(), "> batch-reload "));
}

test "Batch Reload recovers lost replies, retains decisions and permanently retires ids" {
    var g: machine.Group = .init(t.allocator, null);
    defer g.deinit();
    const s = (try g.load("doors", old, .{})).loaded;
    const id = try g.deliver("doors", "go", &.{}, true);
    try t.expectError(error.UnknownScript, prepare(&g, "a", &edits));
    try t.expectError(error.UnknownAttempt, g.reload_attempts.query("a"));
    const snapshot = @import("snapshot.zig");
    const before = try snapshot.liveStateFingerprint(&g, t.allocator);
    try prepare(&g, "a", &.{edits[1]});
    try t.expectEqual(before, try snapshot.liveStateFingerprint(&g, t.allocator));
    try t.expectError(error.ReloadBusy, snapshot.save(&g, t.allocator, try g.groupFingerprint()));
    try t.expect((try g.reload_attempts.query("a")).* == .prepared);
    try t.expectError(error.ReloadBusy, Attempts.release(&g, "a"));
    try t.expectError(error.ReloadBusy, prepare(&g, "b", &.{}));
    try t.expectError(error.ReloadBusy, g.pump(.{ .seconds = 0, .micros = 0 }));
    try t.expectError(error.ReloadBusy, g.deliver("doors", "go", &.{}, true));
    try t.expectError(error.ReloadBusy, g.broadcast("go", &.{}, false));
    try t.expectError(error.ReloadBusy, g.cancelRunInput("doors/r1"));
    try t.expectError(error.ReloadBusy, g.stopInput("doors", "done"));
    try t.expectError(error.ReloadBusy, g.reload(s, fresh, true, true));
    try t.expectEqual(id, g.deliveries);
    try t.expectEqual(@as(u64, 0), g.broadcasts);
    try g.cancelDeliveryInput(id);
    try t.expectEqual(id, g.inputs.items[1].cancel_delivery);
    try t.expect(try Attempts.resolve(&g, "a", .abort));
    try t.expect(try Attempts.resolve(&g, "a", .abort));
    try t.expectError(error.ConflictingDecision, Attempts.resolve(&g, "a", .publish));
    try t.expectEqualStrings(old, s.source);
    try Attempts.release(&g, "a");
    try t.expectError(error.UnknownAttempt, g.reload_attempts.query("a"));
    try t.expectError(error.InvalidValue, prepare(&g, "a", &.{}));
    try prepare(&g, "b", &.{edits[1]});
    try t.expectError(error.UnknownAttempt, Attempts.resolve(&g, "a", .abort));
    try t.expect(try Attempts.resolve(&g, "b", .publish));
    try t.expectError(error.ConflictingDecision, Attempts.resolve(&g, "b", .abort));
    try t.expectEqualStrings(fresh, s.source);
    try t.expectEqual(@as(usize, 2), g.inputs.items.len);
    try Attempts.release(&g, "b");
    try prepare(&g, "c", &.{.{ .name = "doors", .source = old }});
    // Destruction owns the outstanding reservation.
}

test "Batch Reload isolated Function Values transfer only on publication and queued Calls block replacement" {
    var g: machine.Group = .init(t.allocator, null);
    defer g.deinit();
    const s = (try g.load("doors", old, .{})).loaded;
    const with_function = "script variable callback = given x: x + 1\non go\nreturn callback\nend go\n";
    const change = [_]batch.Candidate{.{ .name = "doors", .source = with_function }};
    try prepare(&g, "a", &change);
    try t.expectEqual(@as(usize, 0), g.functions.items.len);
    try t.expect(try Attempts.resolve(&g, "a", .abort));
    try t.expectEqual(@as(usize, 0), g.functions.items.len);
    try prepare(&g, "b", &change);
    try t.expect(try Attempts.resolve(&g, "b", .publish));
    try t.expect(g.codeOfValue(s.variables[0]) != null);
    _ = try g.callFunctionValue(s.variables[0], &.{});
    try t.expectError(error.PendingInvocation, prepare(&g, "c", &.{edits[1]}));
    try prepare(&g, "c", &change);
    try t.expect(try Attempts.resolve(&g, "c", .publish));
    try t.expectEqual(@as(usize, 0), (try g.reload_attempts.query("c")).published.list.items.len);
}

test "Batch Reload admits a suspended prompt answer and withdrawal under the Group cap" {
    const Host = struct {
        fn call(_: ?*anyopaque, _: *caps.Call, _: []const *Value) caps.Outcome {
            return .started;
        }
    };
    const Allocator = @import("group_allocator.zig").GroupAllocator;
    for ([_]Attempts.Decision{ .abort, .publish }) |decision| {
        var memory = Allocator.init(t.allocator, 0);
        defer memory.deinit();
        const a = memory.allocator();
        var shape: caps.Shape = .{ .allocator = a, .data = .{ .kind = .any } };
        var ops = [_]caps.Operation{.{ .name = "fetch", .args = &.{}, .result = &shape, .mode = .suspending, .metering = .read_only, .host = .{ .call = Host.call, .context = null } }};
        var capability: caps.Capability = .{ .name = "resource", .operations = &ops };
        var allowed = [_]bool{true};
        var grant: caps.Grant = .{ .capability = &capability, .operations = &allowed };
        var g: machine.Group = .init(a, null);
        defer g.deinit();
        _ = (try g.load("doors", old, .{})).loaded;
        _ = (try g.load("prompt", "on go\nask api to fetch and wait\nreturn 42\nend go\n", .{ .grants = &.{.{ .name = "api", .grant = &grant }} })).loaded;
        const id = try g.deliver("prompt", "go", &.{}, true);
        try g.pump(.{ .seconds = 0, .micros = 0 });
        const other = try g.deliver("doors", "go", &.{}, true);
        const answer = try machine.nothing(a);
        try prepare(&g, "attempt", &.{edits[1]});
        const cap = memory.cap;
        memory.cap = memory.used;
        try g.settle("prompt/r1.c1", .{ .answer = .{ .value = answer, .fuel = 0 } });
        try g.cancelDeliveryInput(other);
        try t.expect(g.inputs.items[1] == .settle);
        try t.expectEqual(other, g.inputs.items[2].cancel_delivery);
        try t.expect(try Attempts.resolve(&g, "attempt", decision));
        try t.expect(!memory.refused);
        try t.expect(!g.results.contains(id));
        memory.cap = cap;
        try g.pump(.{ .seconds = 1, .micros = 0 });
        try t.expectEqual(@as(i64, 42), try g.results.get(id).?.data.number.integer(i64));
    }
}

test "Batch Reload matching code preserves a live Run and leaves the Trace prefix pending" {
    var out: std.Io.Writer.Allocating = .init(t.allocator);
    defer out.deinit();
    var g: machine.Group = .init(t.allocator, &out.writer);
    defer g.deinit();
    const waiting = "on go\nwait 2 s\nreturn 7\nend go\n";
    const s = (try g.load("doors", waiting, .{})).loaded;
    const id = try g.deliver("doors", "go", &.{}, true);
    try g.pump(.{ .seconds = 0, .micros = 0 });
    const run = s.live.items[0];
    _ = try g.deliver("doors", "go", &.{}, false);
    const start = out.written().len;
    try t.expectError(error.LiveRun, prepare(&g, "a", &.{edits[1]}));
    try t.expectError(error.DuplicateScript, prepare(&g, "a", &.{ edits[1], edits[1] }));
    try prepare(&g, "a", &.{.{ .name = "doors", .source = waiting }});
    try t.expect(try Attempts.resolve(&g, "a", .publish));
    try t.expectEqual(run, s.live.items[0]);
    try t.expectEqual(start, out.written().len);
    try t.expectEqual(@as(usize, 0), g.traced_inputs);
    try g.pump(.{ .seconds = 2, .micros = 0 });
    try t.expectEqual(@as(i64, 7), try g.results.get(id).?.data.number.integer(i64));
}

test "Batch Reload Preflight collects independent findings in load order and detaches live evidence" {
    var g: machine.Group = .init(t.allocator, null);
    defer g.deinit();
    _ = (try g.load("doors", "on go\nwait 1 s\nend go\n", .{})).loaded;
    _ = (try g.load("weather", old, .{})).loaded;
    _ = try g.deliver("doors", "go", &.{}, true);
    try g.pump(.{ .seconds = 0, .micros = 0 });
    const unknown: batch.Candidate = .{ .name = "missing", .source = old };
    var result = try Attempts.preflight(&g, &.{ unknown, edits[0], .{ .name = "doors", .source = "on" }, edits[0], unknown });
    defer result.evidence.deinit();
    try t.expect(result.plan == null);
    const fs = result.evidence.findings.items;
    try t.expectEqual(@as(usize, 5), fs.len);
    try t.expect(fs[0].kind == .load and fs[0].diagnostic.?.line == 1);
    try t.expect(fs[1].kind == .@"live run" and fs[1].run.?.status == .suspended);
    try t.expect(fs[2].kind == .duplicate and fs[3].kind == .unknown and fs[4].kind == .duplicate);
    try g.pump(.{ .seconds = 1, .micros = 0 });
    try t.expectEqualStrings("doors/r1", fs[1].run.?.id);
}

test "Batch Reload freezes sources, revalidates current values, reuses aborted plans and consumes publication" {
    var g: machine.Group = .init(t.allocator, null);
    defer g.deinit();
    var other: machine.Group = .init(t.allocator, null);
    defer other.deinit();
    const s = (try g.load("doors", "script variable n = 63\non update\nput 57 into n\nend update\n", .{})).loaded;
    var src = fresh.*;
    var result = try Attempts.preflight(&g, &.{.{ .name = "doors", .source = &src }});
    const plan = result.plan.?;
    try t.expectEqualStrings("n", result.evidence.changes.items[0].carried[0]);
    try t.expectEqualStrings("extra", result.evidence.changes.items[0].added[0]);
    try t.expectEqualStrings("update", result.evidence.findings.items[0].name.?);
    result.evidence.deinit();
    @memset(&src, '!');
    try t.expectError(error.InvalidValue, Attempts.prepare(&other, "1", plan));
    _ = try g.deliver("doors", "update", &.{}, false);
    try g.pump(.{ .seconds = 0, .micros = 0 });
    try t.expect(try Attempts.prepare(&g, "1", plan) == null);
    try t.expectError(error.ReloadBusy, Attempts.discardPlan(&g, plan));
    try t.expect(try Attempts.resolve(&g, "1", .abort));
    try t.expect(try Attempts.prepare(&g, "2", plan) == null);
    try t.expect(try Attempts.resolve(&g, "2", .publish));
    try t.expectEqualStrings(fresh, s.source);
    try t.expectEqual(@as(i64, 57), try s.variables[0].data.number.integer(i64));
    try t.expectError(error.InvalidValue, Attempts.prepare(&g, "3", plan));
    try Attempts.discardPlan(&g, plan);
}

test "Batch Reload new message warnings and changed identities stale a plan without claiming its id" {
    var g: machine.Group = .init(t.allocator, null);
    defer g.deinit();
    const s = (try g.load("doors", old, .{})).loaded;
    var first = try Attempts.preflight(&g, &.{edits[1]});
    defer first.evidence.deinit();
    _ = try g.deliver("doors", "go", &.{}, true);
    var stale = (try Attempts.prepare(&g, "retry", first.plan.?)).?;
    defer stale.deinit();
    const message = stale.findings.items[0];
    try t.expect(message.kind == .message and message.queue.? == .input);
    try t.expectEqualStrings("d1", message.id.?);
    try t.expectEqual(@as(usize, 1), message.before.?.clauses.len);
    try t.expectError(error.UnknownAttempt, g.reload_attempts.query("retry"));
    try t.expectError(error.InvalidValue, Attempts.prepare(&g, "retry", first.plan.?));
    var second = try Attempts.preflight(&g, &.{edits[1]});
    defer second.evidence.deinit();
    try t.expect(try g.reload(s, old ++ "-- comment\n", true, true) == .reloaded);
    var changed = (try Attempts.prepare(&g, "retry", second.plan.?)).?;
    defer changed.deinit();
    try t.expect(changed.findings.items[0].kind == .identity);
    try prepare(&g, "retry", &.{edits[1]});
    try t.expect(try Attempts.resolve(&g, "retry", .publish));
}

test "Batch Reload distinguishes nested Function Value locations, including queued argument paths" {
    const model = @import("../value.zig");
    var g: machine.Group = .init(t.allocator, null);
    defer g.deinit();
    const home = (try g.load("doors", "script variable cb = given x: x + 1\n", .{})).loaded;
    const owner = (try g.load("weather", old, .{})).loaded;
    const wrapped = try model.list(t.allocator, &.{home.variables[0]});
    defer wrapped.release();
    owner.variables[0].release();
    owner.variables[0] = try model.map(t.allocator, &.{.{ .key = "nested", .value = wrapped }});
    var before = try Attempts.preflight(&g, &.{edits[1]});
    defer before.evidence.deinit();
    const warning = before.evidence.findings.items[1];
    try t.expect(warning.kind == .function);
    try t.expectEqualStrings("variable [\"weather\",\"n\"][\"nested\"][1]", warning.location.?);
    var args = [_]*Value{wrapped.retain()};
    _ = try g.deliver("weather", "other", &args, false);
    var current = (try Attempts.prepare(&g, "attempt", before.plan.?)).?;
    defer current.deinit();
    try t.expectEqual(@as(usize, 3), current.findings.items.len);
    try t.expectEqualStrings("message [\"d1\",\"other\"].args.0[1]", current.findings.items[2].location.?);
}

test "Batch Reload publishes pending charge refusals once before queued inputs" {
    for ([_]bool{ false, true }) |read_first| {
        var failing = t.FailingAllocator.init(t.allocator, .{});
        var trace: [4096]u8 = undefined;
        var out = std.Io.Writer.fixed(&trace);
        var g = machine.Group.init(failing.allocator(), &out);
        defer g.deinit();
        _ = (try g.load("doors", old, .{})).loaded;
        const start = out.end;
        try t.expectError(error.UnknownCall, g.requestCharge("missing", 7));
        _ = try g.deliver("doors", "go", &.{}, true);
        try prepare(&g, "noop", &.{.{ .name = "doors", .source = old }});
        try t.expect(try Attempts.resolve(&g, "noop", .publish));
        try prepare(&g, "abort", &.{edits[1]});
        try t.expect(try Attempts.resolve(&g, "abort", .abort));
        try prepare(&g, "publish", &.{edits[1]});
        try t.expectEqual(start, out.end);
        if (read_first) g.flushChargeRefusals();
        failing.fail_index = failing.alloc_index;
        failing.resize_fail_index = failing.resize_index;
        try t.expect(try Attempts.resolve(&g, "publish", .publish));
        try t.expect(try Attempts.resolve(&g, "publish", .publish));
        g.flushChargeRefusals();
        const written = out.buffered()[start..];
        try t.expect(std.mem.startsWith(u8, written, "> charge-request missing fuel=7\nrefused code=\"unknown call\"\n> request "));
        try t.expectEqual(1, std.mem.count(u8, written, "> charge-request "));
        try t.expectEqual(1, std.mem.count(u8, written, "> batch-reload "));
        try t.expect(!failing.has_induced_failure);
    }
}
