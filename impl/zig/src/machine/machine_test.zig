//! Unit tests for the Zig Core Machine (`machine.zig`).
const std = @import("std");
const Allocator = std.mem.Allocator;
const model = @import("../value.zig");
const display = @import("../display.zig");
const lower = @import("../lower/lower.zig");
const machine = @import("machine.zig");
const capabilities = machine.capabilities;
const Value = model.Value;
const Group = machine.Group;
const Library = machine.Library;
const Script = machine.Script;
const Delivery = machine.Delivery;
const Run = machine.Run;
const LoadOptions = machine.LoadOptions;
const Frame = machine.Frame;
const compileLibrary = machine.compileLibrary;
const literalKey = machine.literalKey;
const keyOperand = machine.keyOperand;
const nothing = machine.nothing;
const definitionIndex = machine.definitionIndex;

test "literal key operands read as display.parse reads them" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_][]const u8{ "\"vx\"", "\"\"", "\"a b\\c~{}\"", "\"id\"" }) |shown| {
        try std.testing.expectEqualStrings(try keyOperand(a, shown), literalKey(shown).?);
        try std.testing.expectEqualStrings((try display.parse(a, shown, .{})).data.text, literalKey(shown).?);
    }
    // Other forms are parsed.
    for ([_][]const u8{ "\"caf\u{e9}\"", "\"a\" & quote & \"b\"", "tab", "\"", "x" }) |shown| try std.testing.expect(literalKey(shown) == null);
    try std.testing.expectEqualStrings("a\"b", try keyOperand(a, "\"a\" & quote & \"b\""));
}

test "Delivery completion follows path copies and distinguishes Script sends with id zero" {
    const t = std.testing;
    var g: Group = .init(t.allocator, null);
    defer g.deinit();
    const original = try g.newDelivery("message", &.{}, "sender/r1", 0);
    defer g.releaseDelivery(original);
    const copy = try g.copyDelivery(original);
    defer g.releaseDelivery(copy);
    const other = try g.newDelivery("message", &.{}, "sender/r1", 0);
    defer g.releaseDelivery(other);
    try t.expectEqual(@as(u64, 0), original.id);
    try t.expectEqual(original.id, other.id);
    try t.expectEqual(original.completion, copy.completion);
    try t.expect(!original.completion.?.ended);
    try g.endDelivery(copy, .{ .failed = .{ .reason = "unhandled" } }, .{});
    try t.expectError(error.DeliveryAlreadyEnded, g.endDelivery(original, .{ .failed = .{ .reason = "stopped" } }, .{}));
    try g.endDelivery(other, .{ .failed = .{ .reason = "stopped" } }, .{});
    try t.expectEqual(@as(u32, 0), g.results.count());
}

test "Delivery completion rejects duplicate success and failure without replacing Host results" {
    const t = std.testing;
    var g: Group = .init(t.allocator, null);
    defer g.deinit();
    try g.queueDelivery("receiver", .{ .id = 1, .message = "message", .args = &.{}, .request = true });
    try g.queueDelivery("receiver", .{ .id = 2, .message = "message", .args = &.{}, .request = true });
    const success = g.inputs.items[0].deliver.delivery;
    const failure = g.inputs.items[1].deliver.delivery;
    try g.endDelivery(success, .{ .returned = try model.text(t.allocator, "answer") }, .{});
    try t.expectError(error.DeliveryAlreadyEnded, g.endDelivery(success, .{ .failed = .{ .reason = "cancelled" } }, .{}));
    try t.expectEqualStrings("answer", g.results.get(1).?.data.text);
    try g.endDelivery(failure, .{ .failed = .{ .reason = "stopped" } }, .{});
    try t.expectError(error.DeliveryAlreadyEnded, g.endDelivery(failure, .{ .failed = .{ .reason = "unhandled" } }, .{}));
    try t.expect(g.results.get(2).?.data == .nothing);
}

/// Host inputs for a Run-lifetime allocation sweep. Loading and initial
/// admission succeed; every allocation from the first Pump onward is refused
/// in turn, including later admission, settlement and terminal cleanup.
const RunSweep = struct {
    const Step = union(enum) {
        deliver: bool,
        pump: struct { seconds: i64 = 0, cap: u64 = 0 },
        cancel: []const u8,
        stop,
        rewind: []const u8,
        answer: []const u8,
        charge: []const u8,
    };
    const Host = struct {
        stop_during_call: bool = false,
        fn call(context: ?*anyopaque, c: *capabilities.Call, _: []const *Value) capabilities.Outcome {
            const h: *@This() = @ptrCast(@alignCast(context.?));
            if (h.stop_during_call) {
                const g: *Group = @ptrCast(@alignCast(c.owner.?));
                g.stopInput("s", "requested") catch return .broken;
                return .{ .value = nothing(c.gpa) catch return .broken };
            }
            return .started;
        }
    };

    fn inputs(g: *Group, steps: []const Step, failing: *std.testing.FailingAllocator, fail_at: usize) !void {
        var pumping = false;
        for (steps) |step| switch (step) {
            .deliver => |request| _ = try g.deliver("s", "go", &.{}, request),
            .pump => |p| {
                if (!pumping) {
                    failing.fail_index = failing.alloc_index + fail_at;
                    failing.resize_fail_index = failing.resize_index;
                    pumping = true;
                }
                try g.pumpWith(.{ .seconds = p.seconds, .micros = 0 }, 0, p.cap);
            },
            .cancel => |id| try g.cancelRunInput(id),
            .stop => try g.stopInput("s", "requested"),
            .rewind => |id| try g.rewindRunInput(id),
            .answer => |id| {
                const v = try nothing(g.gpa);
                g.settle(id, .{ .answer = .{ .value = v, .fuel = 0 } }) catch |e| {
                    v.release();
                    return e;
                };
            },
            .charge => |id| _ = try g.requestCharge(id, 1001),
        };
        try std.testing.expect(pumping);
    }

    fn check(source: []const u8, steps: []const Step, stop_during_call: bool) !void {
        const t = std.testing;
        var fail_at: usize = 0;
        while (true) : (fail_at += 1) {
            // Bound an accidentally nonterminating sweep without restricting
            // the allocation counts exercised by any of these small Scripts.
            try t.expect(fail_at < 10_000);
            var failing: t.FailingAllocator = .init(t.allocator, .{});
            {
                var host: Host = .{ .stop_during_call = stop_during_call };
                var shape: capabilities.Shape = .{ .allocator = t.allocator, .data = .{ .kind = .any } };
                var ops = [_]capabilities.Operation{.{ .name = "fetch", .args = &.{}, .result = &shape, .mode = if (stop_during_call) .immediate else .suspending, .metering = if (stop_during_call) null else .read_only, .host = .{ .call = Host.call, .context = &host } }};
                var capability: capabilities.Capability = .{ .name = "resource", .operations = &ops };
                var allowed = [_]bool{true};
                var grant: capabilities.Grant = .{ .capability = &capability, .operations = &allowed };
                var g: Group = .init(failing.allocator(), null);
                defer g.deinit();
                const loaded = try g.load("s", source, .{ .grants = &.{.{ .name = "api", .grant = &grant }}, .limits = .{ .fuel_per_run = 1000 } });
                try t.expect(loaded == .loaded);
                if (inputs(&g, steps, &failing, fail_at)) |_| {
                    if (!failing.has_induced_failure) {
                        try t.expectEqual(@as(usize, 0), loaded.loaded.live.items.len);
                        try t.expectEqual(@as(usize, 0), loaded.loaded.work.items.len);
                        // Every Request in these sequences must settle.
                        var id: u64 = 0;
                        for (steps) |step| if (step == .deliver) {
                            id += 1;
                            if (step.deliver) try t.expect(g.results.contains(id));
                        };
                    }
                } else |err| {
                    if (!failing.has_induced_failure) return err;
                    try t.expectEqual(error.OutOfMemory, err);
                }
            }
            if (failing.allocated_bytes != failing.freed_bytes) {
                std.debug.print("Run sweep failed at allocation {d}: {s}\n", .{ fail_at, source });
            }
            try t.expectEqual(failing.allocated_bytes, failing.freed_bytes);
            if (!failing.has_induced_failure) {
                try t.expect(fail_at > 0);
                break;
            }
        }
    }
};

test "Run end sweep: finish as a Request and plain message, including refused completion (#1299, #1331)" {
    for ([_]bool{ false, true }) |request| for ([_][]const u8{
        "on go\nend go\n",
        "script variable n = 1\non go\nreturn n\nend go\n",
    }) |source| try RunSweep.check(source, &.{ .{ .deliver = request }, .{ .pump = .{} } }, false);
}

test "Run end sweep: cancelling a parked Run preserves the clause queue (#1063, #1331)" {
    try RunSweep.check("on go, queued\nwait 1 s\nend go\n", &.{
        .{ .deliver = true },           .{ .deliver = true },           .{ .deliver = true },
        .{ .pump = .{} },               .{ .cancel = "s/r2" },          .{ .pump = .{} },
        .{ .pump = .{ .seconds = 1 } }, .{ .pump = .{ .seconds = 2 } },
    }, false);
}

test "Run end sweep: Stop discards suspended Calls (#1331)" {
    try RunSweep.check("on go\nask api to fetch and wait\nend go\n", &.{
        .{ .deliver = true }, .{ .deliver = true }, .{ .pump = .{} }, .stop, .{ .pump = .{} },
    }, false);
}

test "Run end sweep: Stop lands during a Pump (#1331)" {
    try RunSweep.check("on go\nask api to fetch\nend go\n", &.{ .{ .deliver = true }, .{ .pump = .{} } }, true);
}

test "Run end sweep: rewind returns the message and releases the preempted Run (#1331)" {
    try RunSweep.check("on go\nreturn 42\nend go\n", &.{
        .{ .deliver = true }, .{ .pump = .{ .cap = 1 } }, .{ .rewind = "s/r1" }, .{ .pump = .{} }, .{ .pump = .{} },
    }, false);
}

test "Run end sweep: refused charge ends a suspended Run (#1331)" {
    try RunSweep.check("on go\nask api to fetch and wait\nend go\n", &.{
        .{ .deliver = true }, .{ .pump = .{} }, .{ .charge = "s/r1.c1" }, .{ .pump = .{} },
    }, false);
}

test "Run end sweep: deferred Call release (#1322, #1331)" {
    try RunSweep.check("on go\nask api to fetch and wait\nend go\n", &.{
        .{ .deliver = true }, .{ .pump = .{} }, .{ .answer = "s/r1.c1" }, .{ .pump = .{} },
        .{ .deliver = true }, .{ .pump = .{} }, .{ .answer = "s/r2.c1" }, .{ .pump = .{} },
    }, false);
}

test "Library diamond needs visit identities once and keep distinct equivalent calls (#1394)" {
    const testing = std.testing;
    const Build = struct {
        fn library(name: []const u8, source: []const u8, imports: []const *Library, shape: *capabilities.Shape) !*Library {
            const result = try compileLibrary(testing.allocator, name, "1", source, imports, &.{.{ .name = "io", .operations = &.{.{ .name = "read", .mode = .immediate, .args = &.{shape} }} }});
            try testing.expect(result == .library);
            return result.library;
        }
    };
    const number = try capabilities.Shape.kind(testing.allocator, .number);
    defer number.release();
    const source = "function fetch\n ask io to read 1\n ask io to read 1\n return it\nend fetch\n";
    const base = try Build.library("base", source, &.{}, number);
    defer base.destroy();
    // Separate compiled handles of the same code identity still share sites.
    const copy = try Build.library("base", source, &.{}, number);
    defer copy.destroy();
    const left = try Build.library("left", "use fetch from base\nfunction l\n return fetch()\nend l\n", &.{base}, number);
    defer left.destroy();
    const right = try Build.library("right", "use fetch from base\nfunction r\n return fetch()\nend r\n", &.{copy}, number);
    defer right.destroy();
    const top = try Build.library("top", "use l from left\nuse r from right\nprivate function unused\n ask io to read 99\n return it\nend unused\nfunction run\n return [l(),r()]\nend run\n", &.{ left, right }, number);
    defer top.destroy();
    try testing.expectEqual(@as(usize, 1), top.direct_needs);
    try testing.expectEqual(@as(usize, 3), top.needs.len);
    try testing.expectEqual(@as(usize, 1), top.operations.len);
}

test "bound Library definitions reuse containers without allocating on later reads" {
    const testing = std.testing;
    const compiled = try compileLibrary(testing.allocator, "helper", "1",
        \\constant plain = [1, 2, 3]
        \\constant box = {f: given x: x + 1}
        \\function read
        \\  return box
        \\end read
        \\
    , &.{}, null);
    try testing.expect(compiled == .library);
    const library = compiled.library;
    defer library.destroy();
    var failing = testing.FailingAllocator.init(testing.allocator, .{});
    var g: Group = .init(failing.allocator(), null);
    defer g.deinit();
    try g.addLibrary(library);
    const loaded = try g.load("a", "use read from helper\n", .{});
    try testing.expect(loaded == .loaded);
    var run: Run = .{ .id = "", .script = loaded.loaded, .delivery = .{ .id = 0, .message = "", .args = &.{}, .request = false } };
    const frame: Frame = .{ .library = library, .body = 0, .pc = 0, .locals = &.{} };
    const values = try g.definitionsOf(&run, &frame);
    const box = definitionIndex(&library.unit, "box");
    const plain = definitionIndex(&library.unit, "plain");
    try testing.expect(values[box] != library.definitions[box]);
    try testing.expectEqual(library.definitions[plain], values[plain]);
    const callback = values[box].data.map.at(0).value;
    try testing.expectEqualStrings("a", callback.data.function.home);
    try testing.expect(g.codeOfValue(callback) != null);
    try testing.expect(g.codeOfValue(library.definitions[box].data.map.at(0).value) == null);

    // Refuse every new allocation: neither a plain container nor a bound
    // template container may rebuild the import closure or walk its children.
    failing.fail_index = failing.alloc_index;
    failing.resize_fail_index = failing.resize_index;
    for (0..100) |_| {
        const again = try g.definitionsOf(&run, &frame);
        try testing.expectEqual(values.ptr, again.ptr);
        try testing.expectEqual(values[box], again[box]);
        try testing.expectEqual(values[plain], again[plain]);
    }
    try testing.expect(!failing.has_induced_failure);
}

test "oversizedPatterns reports oversized literals and propagates OutOfMemory" {
    const testing = std.testing;
    const ops = [_]lower.Operand{.{ .int = 0 }};
    const code = [_]lower.Instruction{.{
        .op = .@"const",
        .operands = &ops,
        .position = .{ .line = 2, .column = 10 },
        .note = "",
    }};
    const values = [_]lower.Constant{.{ .pattern = "<1000 (1000 digits)>" }};
    const unit: lower.Unit = .{
        .name = "huge",
        .library = false,
        .constants = &.{"<1000 (1000 digits)>"},
        .values = &values,
        .definitions = &.{},
        .variables = &.{},
        .objects = &.{},
        .bodies = &.{},
        .code = &code,
        .unwind = &.{},
        .offers = &.{},
        .events = &.{},
    };

    const oversized = try machine.oversizedPatterns(testing.allocator, &unit, 50);
    defer testing.allocator.free(oversized);
    try testing.expectEqual(@as(usize, 1), oversized.len);
    try testing.expectEqual(@as(u32, 2), oversized[0].line);
    try testing.expectEqual(@as(u32, 10), oversized[0].column);

    var fail_at: usize = 0;
    while (true) : (fail_at += 1) {
        try testing.expect(fail_at < 100);
        var failing = testing.FailingAllocator.init(testing.allocator, .{ .fail_index = fail_at });
        if (machine.oversizedPatterns(failing.allocator(), &unit, 50)) |positions| {
            defer failing.allocator().free(positions);
            try testing.expect(!failing.has_induced_failure);
            try testing.expectEqual(@as(usize, 1), positions.len);
            break;
        } else |err| {
            try testing.expect(failing.has_induced_failure);
            try testing.expectEqual(error.OutOfMemory, err);
        }
    }
}

test "load and runtime make_pattern enforce pattern_size incrementally" {
    const testing = std.testing;
    var trace: std.Io.Writer.Allocating = .init(testing.allocator);
    defer trace.deinit();
    var g: Group = .init(testing.allocator, &trace.writer);
    defer g.deinit();

    // Load-time rejection of a large nested counted repetition at its `<`.
    const refused = try g.load("huge", "on go\n  return <1000 (1000 digits)>\nend go\n", .{ .limits = .{ .pattern_size = 50 } });
    try testing.expect(refused == .refused);
    try testing.expect(std.mem.indexOf(u8, trace.written(), "diag huge code=\"pattern too large\" pos=2:10") != null);

    // Runtime make_pattern: exact boundary completes, +1 and huge repetition fault with `pattern`.
    const source =
        \\script variable unit = <49 digits>
        \\on exact
        \\  return <${unit}>
        \\end exact
        \\on over
        \\  return <"x", ${unit}>
        \\end over
        \\on huge
        \\  return <1000000 ${unit}>
        \\end huge
        \\
    ;
    const loaded = try g.load("splice", source, .{ .limits = .{ .pattern_size = 50 } });
    try testing.expect(loaded == .loaded);

    trace.clearRetainingCapacity();
    _ = try g.deliver("splice", "exact", &.{}, false);
    try g.pumpWith(.{ .seconds = 0, .micros = 0 }, 0, 0);
    try testing.expect(std.mem.indexOf(u8, trace.written(), "run splice/r1 outcome=completed") != null);

    trace.clearRetainingCapacity();
    _ = try g.deliver("splice", "over", &.{}, false);
    try g.pumpWith(.{ .seconds = 0, .micros = 0 }, 0, 0);
    try testing.expect(std.mem.indexOf(u8, trace.written(), "fault splice/r2 limit=pattern") != null);
    try testing.expect(std.mem.indexOf(u8, trace.written(), "run splice/r2 outcome=limit-fault") != null);

    trace.clearRetainingCapacity();
    _ = try g.deliver("splice", "huge", &.{}, false);
    try g.pumpWith(.{ .seconds = 0, .micros = 0 }, 0, 0);
    try testing.expect(std.mem.indexOf(u8, trace.written(), "fault splice/r3 limit=pattern") != null);
    try testing.expect(std.mem.indexOf(u8, trace.written(), "run splice/r3 outcome=limit-fault") != null);
}

test "availableOffers checks combined Fuel before allocation atomically (ADR 0195)" {
    const testing = std.testing;
    const source =
        \\function inner
        \\  try
        \\    throw "boom"
        \\  offer skip
        \\    return "skip"
        \\  end try
        \\end inner
        \\on go
        \\  try
        \\    return inner()
        \\  catch "boom" before unwind
        \\    put availableOffers() into offers
        \\  catch "boom"
        \\    return offers
        \\  end try
        \\end go
        \\
    ;
    // Probe full run Fuel and alloc with generous limits, then verify exact Fuel-before-alloc fault.
    var probe_trace: std.Io.Writer.Allocating = .init(testing.allocator);
    defer probe_trace.deinit();
    var probe: Group = .init(testing.allocator, &probe_trace.writer);
    defer probe.deinit();
    try testing.expect((try probe.load("s", source, .{})) == .loaded);
    _ = try probe.deliver("s", "go", &.{}, false);
    try probe.pumpWith(.{ .seconds = 0, .micros = 0 }, 0, 0);
    try testing.expect(std.mem.indexOf(u8, probe_trace.written(), "value=[{name: \"skip\", arity: 0}]") != null);

    // Fault on alloc at availableOffers() to capture the exact Fuel spent before it.
    var alloc_trace: std.Io.Writer.Allocating = .init(testing.allocator);
    defer alloc_trace.deinit();
    var alloc_group: Group = .init(testing.allocator, &alloc_trace.writer);
    defer alloc_group.deinit();
    const base_alloc = probe.script("s").?.alloc_total;
    const base_fuel = probe.script("s").?.fuel_total;
    try testing.expect((try alloc_group.load("s", source, .{ .limits = .{ .fuel_per_run = base_fuel + 100, .alloc_per_run = base_alloc - 1 } })) == .loaded);
    _ = try alloc_group.deliver("s", "go", &.{}, false);
    try alloc_group.pumpWith(.{ .seconds = 0, .micros = 0 }, 0, 0);
    try testing.expect(std.mem.indexOf(u8, alloc_trace.written(), "fault s/r1 limit=alloc") != null);
    const fuel_before_avail = alloc_group.script("s").?.fuel_total;

    // Now set fuel_per_run = fuel_before_avail + 11 (availableOffers needs 3 base + 1 scanned + 8 lookup = 12 Fuel)
    // AND keep alloc_per_run = base_alloc - 1: must fault on fuel, not alloc, with no partial Fuel charge.
    var both_trace: std.Io.Writer.Allocating = .init(testing.allocator);
    defer both_trace.deinit();
    var both_group: Group = .init(testing.allocator, &both_trace.writer);
    defer both_group.deinit();
    try testing.expect((try both_group.load("s", source, .{ .limits = .{ .fuel_per_run = fuel_before_avail + 11, .alloc_per_run = base_alloc - 1 } })) == .loaded);
    _ = try both_group.deliver("s", "go", &.{}, false);
    try both_group.pumpWith(.{ .seconds = 0, .micros = 0 }, 0, 0);
    try testing.expect(std.mem.indexOf(u8, both_trace.written(), "fault s/r1 limit=fuel") != null);
    try testing.expectEqual(fuel_before_avail, both_group.script("s").?.fuel_total);
}

test "an initialiser's Shape check runs whole past the default Fuel per Run (#2523)" {
    const testing = std.testing;
    // 2^25 - 1 pairs, past Fuel per Run's 10,000,000: uncharged, it runs whole.
    const compiled = try compileLibrary(testing.allocator, "shared", "1",
        \\constant V0 = 1
        \\constant V1 = [V0, V0]
        \\constant V2 = [V1, V1]
        \\constant V3 = [V2, V2]
        \\constant V4 = [V3, V3]
        \\constant V5 = [V4, V4]
        \\constant V6 = [V5, V5]
        \\constant V7 = [V6, V6]
        \\constant V8 = [V7, V7]
        \\constant V9 = [V8, V8]
        \\constant V10 = [V9, V9]
        \\constant V11 = [V10, V10]
        \\constant V12 = [V11, V11]
        \\constant V13 = [V12, V12]
        \\constant V14 = [V13, V13]
        \\constant V15 = [V14, V14]
        \\constant V16 = [V15, V15]
        \\constant V17 = [V16, V16]
        \\constant V18 = [V17, V17]
        \\constant V19 = [V18, V18]
        \\constant V20 = [V19, V19]
        \\constant V21 = [V20, V20]
        \\constant V22 = [V21, V21]
        \\constant V23 = [V22, V22]
        \\constant V24 = [V23, V23]
        \\constant L0 = "number"
        \\constant L1 = {list: L0}
        \\constant L2 = {list: L1}
        \\constant L3 = {list: L2}
        \\constant L4 = {list: L3}
        \\constant L5 = {list: L4}
        \\constant L6 = {list: L5}
        \\constant L7 = {list: L6}
        \\constant L8 = {list: L7}
        \\constant L9 = {list: L8}
        \\constant L10 = {list: L9}
        \\constant L11 = {list: L10}
        \\constant L12 = {list: L11}
        \\constant L13 = {list: L12}
        \\constant L14 = {list: L13}
        \\constant L15 = {list: L14}
        \\constant L16 = {list: L15}
        \\constant L17 = {list: L16}
        \\constant L18 = {list: L17}
        \\constant L19 = {list: L18}
        \\constant L20 = {list: L19}
        \\constant L21 = {list: L20}
        \\constant L22 = {list: L21}
        \\constant L23 = {list: L22}
        \\constant L24 = {list: L23}
        \\constant fits = conforms(V24, L24)
        \\
    , &.{}, null);
    try testing.expect(compiled == .library);
    const library = compiled.library;
    defer library.destroy();
    const fits = library.definitions[definitionIndex(&library.unit, "fits")];
    try testing.expect(fits.data == .bool and fits.data.bool);
}
