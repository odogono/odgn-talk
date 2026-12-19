//! Unit tests for the Message Layer (`message.zig`).
const std = @import("std");
const model = @import("../value.zig");
const display = @import("../display.zig");
const encoding = @import("../encoding.zig");
const machine = @import("../machine/machine.zig");
const caps = machine.capabilities;
const objects = machine.objects;
const talk = @import("../talk.zig");
const standard = @import("../machine/standard.zig");
const sqlite = @import("../machine/sqlite.zig");
const analysis = @import("../analysis.zig");
const rp = @import("../request_pump.zig");
const exchange = @import("../exchange.zig");
const envelope = @import("../generated/envelope.zig");
const message = @import("../message.zig");

const Allocator = std.mem.Allocator;
const Value = model.Value;
const Json = std.json.Value;
const Direct = talk.direct;

const Session = message.Session;
const GroupEntry = message.GroupEntry;
const Exchange = message.Exchange;
const Out = message.Out;
const PropContext = message.PropContext;
const Target = message.Target;
const Answer = message.Answer;
const Invalid = message.Invalid;
const handle = message.handle;
const freeReply = message.freeReply;
const hostError = message.hostError;
const field = message.field;
const admit = message.admit;
const binReport = message.binReport;
const defineCapabilityReply = message.defineCapabilityReply;
const defineObjectKindReply = message.defineObjectKindReply;
const diagnosticMessage = message.diagnosticMessage;
const propNeed = message.propNeed;
const releaseHook = message.releaseHook;
const writeInspection = message.writeInspection;
const writeReport = message.writeReport;

const Client = struct {
    s: *Session,
    arena: std.heap.ArenaAllocator,

    fn init(s: *Session) Client {
        return .{ .s = s, .arena = .init(std.testing.allocator) };
    }
    fn deinit(c: *Client) void {
        c.arena.deinit();
    }
    /// Sends a frame whose first format argument is its ref.
    fn send(c: *Client, comptime fmt: []const u8, args: anytype) !Json {
        return c.common(args[0], fmt, args);
    }
    /// Sends a result under a paused Pump's ref.
    fn sendRef(c: *Client, ref: i64, comptime fmt: []const u8, args: anytype) !Json {
        return c.common(ref, fmt, args);
    }
    fn common(c: *Client, r: i64, comptime fmt: []const u8, args: anytype) !Json {
        const a = c.arena.allocator();
        const frame = try std.fmt.allocPrint(a, fmt, args);
        const reply = handle(c.s, frame);
        defer freeReply(c.s.gpa, reply);
        const parsed = std.json.parseFromSlice(Json, a, reply, .{}) catch |e| {
            std.debug.print("unparsable reply to {s}: {s}\n", .{ frame, reply });
            return e;
        };
        try std.testing.expectEqual(@as(i64, r), parsed.value.object.get("ref").?.integer);
        return parsed.value;
    }
};

fn okOf(reply: Json) !Json {
    return reply.object.get("ok") orelse unexpected(reply);
}
fn errKind(reply: Json) ![]const u8 {
    const e = reply.object.get("err") orelse return unexpected(reply);
    return e.object.get("kind").?.string;
}
/// Fails a test, printing the reply it didn't expect.
fn unexpected(reply: Json) error{TestUnexpectedResult} {
    std.debug.print("unexpected reply: {f}\n", .{std.json.fmt(reply, .{})});
    return error.TestUnexpectedResult;
}
fn runEnd(reply: Json) !Json {
    const reports = (try okOf(reply)).object.get("reports").?.array.items;
    for (reports) |r| if (std.mem.eql(u8, r.object.get("kind").?.string, "run end")) return r;
    return unexpected(reply);
}

/// JSON containers around one leaf; the envelope adds another level.
fn nestedJson(a: Allocator, depth: usize, objects_only: bool) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    defer out.deinit();
    for (0..depth) |_| try out.writer.writeAll(if (objects_only) "{\"a\":" else "[");
    try out.writer.writeByte('1');
    for (0..depth) |_| try out.writer.writeAll(if (objects_only) "}" else "]");
    return out.toOwnedSlice();
}

test "untraced Pump skips machine Trace formatting but keeps Reports" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"name\":\"g\",\"trace\":false}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on ping n\\n return n + 1\\nend ping\\n\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"ping\",\"args\":[41]}}}}", .{4}));
    const entry = s.groupNamed("g").?;
    var capture: std.Io.Writer.Allocating = .init(std.testing.allocator);
    defer capture.deinit();
    const trace = entry.group.group.setTrace(&capture.writer);
    defer _ = entry.group.group.setTrace(trace);
    const reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-17T12:00:00Z\"}}", .{5});
    const ended = try runEnd(reply);
    try std.testing.expectEqual(@as(i64, 42), ended.object.get("result").?.integer);
    try std.testing.expectEqual(@as(usize, 0), capture.written().len);
    try std.testing.expectEqual(@as(?*std.Io.Writer, &capture.writer), entry.group.group.setTrace(&capture.writer));
}

test "failed workers end the exchange instead of retaining an inline release owner (#1493)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"name\":\"g\"}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\nend go\\n\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-22T12:00:00Z\"}}", .{3}));
    const failed = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-21T12:00:00Z\"}}", .{4});
    try std.testing.expectEqualStrings("clock backwards", failed.object.get("err").?.object.get("code").?.string);
    try std.testing.expectEqual(Exchange.Route.drop, s.x.route(true));
    const refused = try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"reset variables\",\"source\":\"on\"}}", .{5});
    try std.testing.expectEqualStrings("load error", try errKind(refused));
    try std.testing.expectEqual(Exchange.Route.drop, s.x.route(true));
}

test "worker failures send queued releases before their final error (#1493)" {
    const Worker = enum { pump, binary_pump, reload_oom, replace_error, refused };
    for (std.enums.values(Worker)) |worker| {
        const s = Session.init(std.testing.allocator).?;
        defer s.deinit();
        var c = Client.init(s);
        defer c.deinit();
        const binary = worker == .binary_pump;
        if (binary) _ = try okOf(try binHello(&c, 0, rp.feature_fields));
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"name\":\"g\",\"trace\":true}}", .{1}));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\nend go\\n\"}}", .{2}));
        _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-22T12:00:00Z\"}}", .{3}));
        const entry = s.groupNamed("g").?;
        const library = if (worker == .replace_error)
            (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"user\",\"source\":\"function one\\nreturn 1\\nend one\\n\"}}", .{10}))).object.get("identity").?.object.get("$bytes").?.string
        else
            "";
        // Inject the callbacks a worker queued before it failed. The
        // Session allocator stays usable even if the Group cannot allocate.
        for ([_][]const u8{ "a", "b" }) |grant| releaseHook(s, &.{
            .group = &entry.group.group,
            .script = "s",
            .grant = grant,
            .binding = null,
            .now = entry.group.group.clock,
            .reason = .reload,
        });
        if (worker == .reload_oom) entry.group.memory.refused = true;
        if (worker == .replace_error) entry.group.group.fatal = true;
        var reply = switch (worker) {
            .binary_pump => try binReply(&c, try binRequest(c.arena.allocator(), .request_pump, 4, 77, "s", "go", &.{}, now_2026)),
            .pump => try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-21T12:00:00Z\"}}", .{4}),
            .refused, .reload_oom => try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"reset variables\",\"source\":\"on\"}}", .{4}),
            .replace_error => try c.send("{{\"m\":\"replace-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}},\"carry\":\"reset variables\"}}", .{ 4, library }),
        };
        for ([_][]const u8{ "a", "b" }) |grant| {
            const need = reply.object.get("need") orelse return unexpected(reply);
            try std.testing.expectEqualStrings("release", need.object.get("m").?.string);
            try std.testing.expectEqualStrings(grant, need.object.get("grant").?.string);
            try std.testing.expect(s.x.open() and s.x.releases.items.len > 0);
            reply = try binReply(&c, "{\"m\":\"release-result\",\"ref\":4,\"group\":\"g\"}");
        }
        if (worker == .refused) {
            try std.testing.expectEqualStrings("load error", try errKind(reply));
        } else {
            const code = reply.object.get("err").?.object.get("code").?.string;
            try std.testing.expectEqualStrings(switch (worker) {
                .pump, .binary_pump => "clock backwards",
                .reload_oom => "out of memory",
                .replace_error => "effect state unknown",
                .refused => unreachable,
            }, code);
        }
        try std.testing.expect(!s.x.open() and s.x.entry == null and s.x.releases.items.len == 0);
        if (binary) {
            try std.testing.expectEqual(@as(i64, 77), reply.object.get("token").?.integer);
            try std.testing.expect(reply.object.get("delivery") != null);
            try std.testing.expect(s.x.bin == null and s.bindings.items.len == 0);
        }
    }
}

test "queued-inputs reads the owning Group without execution or Trace" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"g\"}}", .{1})));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"queued-inputs-v1\",\"group-exchanges-v1\"]}}", .{2}));
    for ([_]bool{ false, true }) |traced| {
        const name: []const u8 = if (traced) "traced" else "silent";
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"{s}\",\"trace\":{s}}}", .{ 3, name, if (traced) "true" else "false" }));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"{s}\",\"name\":\"s\",\"source\":\"on go\\n return 7\\nend go\"}}", .{ 4, name }));
        const empty = try okOf(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"{s}\"}}", .{ 5, name }));
        try std.testing.expect(!empty.object.get("queued").?.bool);
        try std.testing.expect(empty.object.get("trace") == null);
        _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"{s}\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{ 6, name }));
        for (0..2) |_| {
            const queued = try okOf(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"{s}\"}}", .{ 7, name }));
            try std.testing.expect(queued.object.get("queued").?.bool);
            try std.testing.expect(queued.object.get("trace") == null);
        }
        // A refused Pump must leave the queued input observable.
        try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"{s}\",\"now\":\"2026-10-10T12:00:00Z\",\"fuelCap\":-1}}", .{ 8, name })));
        const retained = try okOf(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"{s}\"}}", .{ 9, name }));
        try std.testing.expect(retained.object.get("queued").?.bool);
        _ = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"{s}\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{ 10, name }));
        const drained = try okOf(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"{s}\"}}", .{ 11, name }));
        try std.testing.expect(!drained.object.get("queued").?.bool);
        try std.testing.expect(drained.object.get("trace") == null);
    }
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"silent\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{12}));
    const other = try okOf(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"traced\"}}", .{13}));
    try std.testing.expect(!other.object.get("queued").?.bool);
    const own = try okOf(try c.send("{{\"m\":\"queued-inputs\",\"ref\":{d},\"group\":\"silent\"}}", .{14}));
    try std.testing.expect(own.object.get("queued").?.bool);
}

test "backwards Pump preserves queued work and the first Clock may predate Unix" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\n return 7\\nend go\\n\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"0001-01-01T00:00:00Z\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T00:00:00.000002Z\"}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{6}));
    const seven = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T00:00:00.0000030Z\"}}", .{9});
    try std.testing.expectEqualStrings("invalid value", seven.object.get("err").?.object.get("code").?.string);
    const refused = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T00:00:00.000001Z\"}}", .{7});
    try std.testing.expectEqualStrings("host error", try errKind(refused));
    try std.testing.expectEqualStrings("clock backwards", refused.object.get("err").?.object.get("code").?.string);
    const done = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T00:00:00.000002Z\"}}", .{8});
    try std.testing.expectEqual(@as(i64, 7), (try runEnd(done)).object.get("result").?.integer);
    const lines = (try okOf(done)).object.get("trace").?.array.items;
    try std.testing.expectEqualStrings("refused code=\"clock backwards\"", lines[1].string);
    try std.testing.expect(std.mem.startsWith(u8, lines[2].string, "> request "));
}

test "worker refusals during a paused callback keep Trace after its return" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"live-runs-v1\"]}}", .{12}));
    _ = try pausedFixture(&c, "immediate", "on go\n ask api to read\n return it\nend go", false);
    const inputs = [_][]const u8{
        "{\"m\":\"pump\",\"ref\":7,\"group\":\"g\",\"now\":\"2026-10-14T12:00:00Z\"}",
        "{\"m\":\"load\",\"ref\":8,\"group\":\"g\",\"name\":\"nested\",\"source\":\"\"}",
        "{\"m\":\"inspect\",\"ref\":9,\"group\":\"g\"}",
        "{\"m\":\"save\",\"ref\":10,\"group\":\"g\"}",
        "{\"m\":\"live-runs\",\"ref\":11,\"group\":\"g\"}",
    };
    for (inputs, 7..) |input, ref| {
        const refused = try c.common(@intCast(ref), "{s}", .{input});
        try std.testing.expectEqualStrings("reentrant call", refused.object.get("err").?.object.get("code").?.string);
        try std.testing.expect(refused.object.get("trace") == null);
    }
    const completed = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"result\":42}}", .{});
    const done = try okOf(completed);
    var called = false;
    var refused_count: usize = 0;
    for (done.object.get("trace").?.array.items) |line| {
        if (std.mem.startsWith(u8, line.string, "call s/r1.c1")) called = true;
        if (std.mem.eql(u8, line.string, "refused code=\"reentrant call\"")) {
            try std.testing.expect(called);
            refused_count += 1;
        }
        try std.testing.expect(!std.mem.startsWith(u8, line.string, "> save"));
    }
    try std.testing.expectEqual(@as(usize, 3), refused_count);
    try std.testing.expectEqual(@as(i64, 42), (try runEnd(completed)).object.get("result").?.integer);
}

test "property Host failure reports retain setter input without a call-failed Trace record" {
    for ([_]bool{ false, true }) |set| {
        const s = Session.init(std.testing.allocator).?;
        defer s.deinit();
        var c = Client.init(s);
        defer c.deinit();
        _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"box\",\"props\":[{{\"name\":\"value\",\"shape\":\"number\"}}]}}", .{1}));
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{2}));
        _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"box\",\"id\":\"one\"}}", .{3}));
        const source = if (set) "on go o\n set the value of o to 7\nend go" else "on go o\n return the value of o\nend go";
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":{f}}}", .{ 4, std.json.fmt(source, .{}) }));
        _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[{{\"$object\":[\"box\",\"one\"]}}]}}}}", .{5}));
        _ = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-14T12:00:00Z\"}}", .{6});
        const done = try okOf(try c.sendRef(6, "{{\"m\":\"prop-result\",\"group\":\"g\",\"ref\":6,\"hostError\":\"broken\"}}", .{}));
        var failures: usize = 0;
        for (done.object.get("reports").?.array.items) |r| {
            if (!std.mem.eql(u8, r.object.get("kind").?.string, "call failed")) continue;
            failures += 1;
            try std.testing.expectEqualStrings("s", r.object.get("script").?.string);
            try std.testing.expectEqualStrings("", r.object.get("call").?.string);
            try std.testing.expectEqualStrings("box", r.object.get("operation").?.object.get("capability").?.string);
        }
        try std.testing.expectEqual(@as(usize, 1), failures);
        var recorded = false;
        for (done.object.get("trace").?.array.items) |line| {
            try std.testing.expect(!std.mem.startsWith(u8, line.string, "call-failed"));
            if (std.mem.startsWith(u8, line.string, "prop ")) {
                recorded = true;
                if (set) try std.testing.expect(std.mem.indexOf(u8, line.string, "op=set value=7 error={}") != null);
            }
        }
        try std.testing.expect(recorded);
    }
}

test "incoming frames have no nesting cap and preserve the Session" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    for ([_]bool{ false, true }) |objects_only| {
        for ([_]usize{ 63, 64, 10_000, 100_000 }) |depth| {
            const nested = try nestedJson(gpa, depth, objects_only);
            defer gpa.free(nested);
            const reply = try c.common(1, "{{\"m\":\"hello\",\"ref\":1,\"protocol\":1,\"ignored\":{s}}}", .{nested});
            _ = try okOf(reply);
            const decoded = try okOf(try c.send("{{\"m\":\"add\",\"ref\":{d},\"a\":{s},\"b\":1}}", .{ 2, nested }));
            try std.testing.expectEqualStrings("wrong kind", decoded.object.get("fail").?.object.get("code").?.string);
            _ = try okOf(try c.send("{{\"m\":\"add\",\"ref\":{d},\"a\":20,\"b\":22}}", .{3}));
        }
    }
    // Brackets, escaped quotes and backslashes inside a string are text.
    const text = try nestedJson(gpa, 1000, false);
    defer gpa.free(text);
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"ignored\":\"{s}\\\"\\\\\"}}", .{ 4, text }));
}

test "causal cancellation requires paused inputs and early abandonment in the same hello" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"abandoned-before-needs-v1\"]}}", .{1}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"cancel-causal-work-v1\",\"paused-inputs-v1\"]}}", .{2})));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"cancel-causal-work-v1\",\"abandoned-before-needs-v1\"]}}", .{3})));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"cancel-causal-work\",\"ref\":{d},\"group\":\"g\",\"ids\":[]}}", .{4})));
    try std.testing.expect(!s.causal_work);
}

test "each hello requesting Target Holds must also request paused inputs" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"target-holds-v1\"]}}", .{1})));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"target-holds-v1\",\"paused-inputs-v1\"]}}", .{2}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"target-holds-v1\"]}}", .{3})));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"restore-bindings-v1\"]}}", .{4}));
    try std.testing.expect(s.target_holds);
}

test "a sealed cancellation before a saved hold does not hide a later delivery" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"target-holds-v1\",\"paused-inputs-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"room\",\"props\":[]}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"a\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on ping\\n return 42\\nend ping\\n\"}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"decide\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"ping\"}}}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"cancel-delivery\",\"ref\":{d},\"group\":\"g\",\"delivery\":\"d1\"}}", .{8}));
    _ = try okOf(try c.send("{{\"m\":\"hold-target\",\"ref\":{d},\"group\":\"g\",\"object\":{{\"$object\":[\"room\",\"a\"]}}}}", .{9}));
    const saved = try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{10}));
    for (saved.object.get("trace").?.array.items) |line| try std.testing.expect(!std.mem.startsWith(u8, line.string, "> cancel-delivery "));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"ping\"}}}}", .{11}));
    const done = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{12}));
    try std.testing.expectEqualStrings("> deliver d2 to=s message=ping", done.object.get("trace").?.array.items[0].string);
}

test "hello, framing refusals, and a Pump with no Operations" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{1}));
    try std.testing.expectEqualStrings("zig/0.0.0", hello.object.get("core").?.string);
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":2}}", .{2})));
    for ([_][]const u8{ "{", "[]", "{\"m\":\"nope\",\"ref\":9}", "{\"ref\":9}" }) |frame| {
        const reply = handle(s, frame);
        defer freeReply(gpa, reply);
        try std.testing.expect(std.mem.indexOf(u8, reply, "\"protocol error\"") != null);
    }
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on ping\\nreturn 42\\nend ping\\n\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"ping\"}}}}", .{5}));
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6}));
    try std.testing.expectEqualStrings("completed", end.object.get("outcome").?.string);
    try std.testing.expectEqual(@as(i64, 42), end.object.get("result").?.integer);
    const add = try okOf(try c.send("{{\"m\":\"add\",\"ref\":{d},\"a\":20,\"b\":22}}", .{7}));
    try std.testing.expectEqual(@as(i64, 42), add.object.get("value").?.integer);
    const refused = try okOf(try c.send("{{\"m\":\"add\",\"ref\":{d},\"a\":[],\"b\":1}}", .{8}));
    try std.testing.expectEqualStrings("wrong kind", refused.object.get("fail").?.object.get("code").?.string);
}

/// A small real transport fixture for paused-input tests; refs 1..6 set up
/// and start the Pump, and callback inputs use their own refs.
fn pausedFixture(c: *Client, mode: []const u8, source: []const u8, metered: bool) !Json {
    const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{0}));
    try std.testing.expectEqualStrings("paused-inputs-v1", hello.object.get("features").?.array.items[0].string);
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"{s}\",\"result\":\"number\"{s}}}]}}", .{ 1, mode, if (metered) ",\"metering\":\"read-only\"" else "" }));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":{f}}}", .{ 4, grant.object.get("grant").?.integer, std.json.fmt(source, .{}) }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
    return pumped.object.get("need") orelse unexpected(pumped);
}

test "paused callback inputs land after the callback record and before conversion" {
    for ([_][]const u8{ "\"result\":7", "\"result\":\"bad\"", "\"hostError\":\"broken\"", "\"fail\":{\"code\":\"bad\",\"data\":{}}" }) |answer| {
        const s = Session.init(std.testing.allocator).?;
        defer s.deinit();
        var c = Client.init(s);
        defer c.deinit();
        _ = try pausedFixture(&c, "immediate", "script variable n=0\non go\n put 9 into n\n ask api to read\n put 8 into n\n return n\nend go", false);
        const admitted = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"crossing\"}}", .{7}));
        try std.testing.expect(admitted.object.get("trace") == null);
        const done = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,{s}}}", .{answer}));
        try std.testing.expectEqualStrings("stopped", done.object.get("state").?.string);
        var called = false;
        var stopped = false;
        for (done.object.get("trace").?.array.items) |line| {
            if (std.mem.startsWith(u8, line.string, "call s/r1.c1")) called = true;
            if (std.mem.startsWith(u8, line.string, "> stop s")) {
                try std.testing.expect(called);
                stopped = true;
            }
            try std.testing.expect(!std.mem.startsWith(u8, line.string, "call-failed"));
        }
        try std.testing.expect(stopped);
        const inspected = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{8}));
        const vars = inspected.object.get("scripts").?.array.items[0].object.get("vars").?.array.items;
        try std.testing.expectEqual(@as(i64, 0), vars[0].array.items[1].integer);
    }
}

test "an Answer and metered charge during Start wait for the next Pump" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const need = try pausedFixture(&c, "suspending", "on go\n ask api to read and wait\n return it\nend go", true);
    const id = need.object.get("call").?.string;
    const charged = try okOf(try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"fuel\":1}}", .{ 7, id }));
    try std.testing.expectEqualStrings("q1", charged.object.get("request").?.string);
    _ = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"value\":7}}", .{ 8, id }));
    const parked = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"started\":true}}", .{}));
    for (parked.object.get("reports").?.array.items) |r| try std.testing.expect(!std.mem.eql(u8, r.object.get("kind").?.string, "run end"));
    const done = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{9});
    const end = try runEnd(done);
    try std.testing.expectEqual(@as(i64, 7), end.object.get("result").?.integer);
    const reports = (try okOf(done)).object.get("reports").?.array.items;
    try std.testing.expectEqualStrings("charge result", reports[0].object.get("kind").?.string);
    try std.testing.expectEqualStrings("accepted", reports[0].object.get("status").?.string);
}

test "settled deferred calls leave nothing behind and a late answer is still ignored (#1322)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"abandoned-before-needs-v1\",\"crossing-trace-v1\"]}}", .{0}));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"suspending\",\"result\":\"number\"}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go\\n ask api to read and wait\\n return it + 1\\nend go\"}}", .{ 4, grant.object.get("grant").?.integer }));
    const entry = s.groupNamed("g").?;
    for (0..50) |_| {
        _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
        const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
        const id = (pumped.object.get("need") orelse return unexpected(pumped)).object.get("call").?.string;
        _ = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"started\":true}}", .{}));
        _ = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"value\":41}}", .{ 7, id }));
        const done = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8});
        try std.testing.expectEqual(@as(i64, 42), (try runEnd(done)).object.get("result").?.integer);
    }
    // The Host has heard every call settle, so the Group keeps none of them.
    try std.testing.expectEqual(@as(usize, 0), entry.started.items.len);
    try std.testing.expect(entry.group.group.waits.retired_calls.items.len <= 1);
    try std.testing.expect(entry.group.group.waits.call_index.count() <= 1);
    // Every Run made the same one call, so their issued ids share one Span.
    try std.testing.expectEqual(@as(usize, 0), entry.group.group.waits.issued_calls.runs.count());
    try std.testing.expectEqual(@as(usize, 1), entry.group.group.waits.issued_calls.spans.get("s/r").?.items.len);
    // A late answer to a released call is still known, and ignored.
    _ = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"s/r1.c1\",\"value\":1}}", .{9}));
    const late = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10});
    try std.testing.expectEqualStrings("idle", (try okOf(late)).object.get("state").?.string);
    // A call the Group never issued is still unknown.
    const unknown = try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"s/r999.c1\",\"value\":1}}", .{11});
    try std.testing.expect(unknown.object.get("err") != null);
}

test "paused cancellation and Rewind retain rollback and accounting" {
    for ([_][]const u8{ "cancel-run", "rewind-run", "stop" }) |control| {
        for ([_][]const u8{ "immediate", "suspending" }) |mode| {
            const s = Session.init(std.testing.allocator).?;
            defer s.deinit();
            var c = Client.init(s);
            defer c.deinit();
            const suspending = std.mem.eql(u8, mode, "suspending");
            const source = if (suspending) "script variable n=0\non go\n put 9 into n\n ask api to read and wait\n put 8 into n\n return n\nend go" else "script variable n=0\non go\n put 9 into n\n ask api to read\n put 8 into n\n return n\nend go";
            _ = try pausedFixture(&c, mode, source, false);
            _ = try okOf(try c.sendRef(7, "{{\"m\":\"{s}\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"run\":\"s/r1\",\"reason\":\"crossing\"}}", .{ control, 7 }));
            const done = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,{s}}}", .{if (suspending) "\"started\":true" else "\"result\":7"}));
            const rewind = std.mem.eql(u8, control, "rewind-run");
            try std.testing.expectEqualStrings(if (rewind) "rewound" else if (std.mem.eql(u8, control, "stop")) "stopped" else "idle", done.object.get("state").?.string);
            const inspected = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{8}));
            const script = inspected.object.get("scripts").?.array.items[0];
            try std.testing.expectEqual(@as(i64, 0), script.object.get("vars").?.array.items[0].array.items[1].integer);
            if (rewind) try std.testing.expectEqual(@as(usize, 1), script.object.get("mailbox").?.array.items.len);
        }
    }
}

test "a different Run's deferred cleanup retains the original Host return until release" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"resource\",\"segmentLifecycle\":true,\"release\":true,\"ops\":[{{\"name\":\"open\",\"mode\":\"immediate\",\"result\":\"nothing\",\"segmentBound\":true,\"scope\":{{\"opens\":\"file\",\"abandon\":\"close\"}}}},{{\"name\":\"close\",\"mode\":\"immediate\",\"result\":\"nothing\",\"segmentBound\":true,\"scope\":{{\"closes\":\"file\"}}}}]}}", .{1}));
    const resource = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"resource\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\"}}]}}", .{3}));
    const api = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{4}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"other\",\"grants\":{{\"r\":{d}}},\"source\":\"on hold\\n ask r to open\\n repeat forever\\n end repeat\\nend hold\"}}", .{ 6, resource }));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"script variable n=0\\non go\\n ask api to read\\n put 8 into n\\n return n\\nend go\"}}", .{ 7, api }));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"other\"}},\"message\":{{\"name\":\"hold\"}}}}", .{8}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{9}));
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\",\"fuelSlice\":20}}", .{10});
    try std.testing.expectEqualStrings("begin", reply.object.get("need").?.object.get("phase").?.string);
    reply = try c.sendRef(10, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":10,\"status\":\"ok\"}}", .{});
    try std.testing.expectEqualStrings("open", reply.object.get("need").?.object.get("operation").?.string);
    reply = try c.sendRef(10, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":10,\"result\":null}}", .{});
    try std.testing.expectEqualStrings("read", reply.object.get("need").?.object.get("operation").?.string);
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"other\",\"reason\":\"cleanup\"}}", .{11}));
    reply = try c.sendRef(10, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":10,\"result\":7}}", .{});
    try std.testing.expectEqualStrings("close", reply.object.get("need").?.object.get("operation").?.string);
    reply = try c.sendRef(10, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":10,\"result\":null}}", .{});
    try std.testing.expectEqualStrings("rollback", reply.object.get("need").?.object.get("phase").?.string);
    reply = try c.sendRef(10, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":10,\"status\":\"ok\"}}", .{});
    try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
    // A callback-generated Stop must be admitted before s executes its next instruction.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"release\"}}", .{12}));
    const done = try okOf(try c.sendRef(10, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":10}}", .{}));
    var calls: usize = 0;
    for (done.object.get("trace").?.array.items) |line| if (std.mem.startsWith(u8, line.string, "call s/r1.c1")) {
        calls += 1;
    };
    try std.testing.expectEqual(@as(usize, 1), calls);
    const inspected = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{13}));
    const script = inspected.object.get("scripts").?.array.items[1];
    try std.testing.expectEqual(@as(i64, 0), script.object.get("vars").?.array.items[0].array.items[1].integer);
}

test "property callbacks admit Stop before valid or invalid return conversion" {
    for ([_]bool{ false, true }) |set| {
        for ([_][]const u8{ "\"value\":7", "\"value\":\"wrong\"", "\"hostError\":\"broken\"", "\"fail\":{\"code\":\"bad\",\"data\":17}", "\"fail\":{}" }) |outcome| {
            const s = Session.init(std.testing.allocator).?;
            defer s.deinit();
            var c = Client.init(s);
            defer c.deinit();
            _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"box\",\"props\":[{{\"name\":\"value\",\"shape\":\"number\"}}]}}", .{1}));
            _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{2}));
            _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"box\",\"id\":\"one\"}}", .{3}));
            const source = if (set) "script variable n=0\non go o\n put 9 into n\n set the value of o to 7\n put 8 into n\nend go" else "script variable n=0\non go o\n put 9 into n\n put the value of o into n\n put 8 into n\nend go";
            _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":{f}}}", .{ 4, std.json.fmt(source, .{}) }));
            _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[{{\"$object\":[\"box\",\"one\"]}}]}}}}", .{5}));
            const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
            try std.testing.expectEqualStrings("prop", pumped.object.get("need").?.object.get("m").?.string);
            _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"box\",\"id\":\"two\"}}", .{7}));
            const refused = try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{8});
            try std.testing.expectEqualStrings("reentrant call", refused.object.get("err").?.object.get("code").?.string);
            _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"property\"}}", .{9}));
            const done = try okOf(try c.sendRef(6, "{{\"m\":\"prop-result\",\"group\":\"g\",\"ref\":6,{s}}}", .{outcome}));
            try std.testing.expectEqualStrings("stopped", done.object.get("state").?.string);
            const inspected = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{10}));
            try std.testing.expectEqual(@as(i64, 0), inspected.object.get("scripts").?.array.items[0].object.get("vars").?.array.items[0].array.items[1].integer);
        }
    }
}

test "an immediate op pauses the Pump and resumes on its result" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"double\",\"mode\":\"immediate\",\"args\":[\"number\"],\"result\":\"number\",\"cost\":{{\"fuel\":7}}}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"limits\":{{\"fuelPerRun\":1000}},\"source\":\"on double n\\n  ask api to double n\\n  return it + 1\\nend double\\n\"}}", .{ 4, grant.object.get("grant").?.integer }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"double\",\"args\":[20]}}}}", .{5}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
    const need = pumped.object.get("need").?;
    try std.testing.expectEqualStrings("op", need.object.get("m").?.string);
    try std.testing.expectEqualStrings("double", need.object.get("operation").?.string);
    try std.testing.expectEqual(@as(i64, 20), need.object.get("args").?.array.items[0].integer);
    const left = need.object.get("fuelLeft").?.integer;
    try std.testing.expect(left > 0 and left < 1000);
    // The Run's Host Delivery reaches the Host (ADR 0125).
    try std.testing.expectEqualStrings("d1", need.object.get("delivery").?.string);
    // A wrong ref and another message are refused; the Pump stays parked.
    const stray = try c.sendRef(99, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":40}}", .{99});
    try std.testing.expectEqualStrings("protocol error", try errKind(stray));
    const other = try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{7});
    try std.testing.expectEqualStrings("protocol error", try errKind(other));
    const nested = try nestedJson(gpa, 100_000, false);
    defer gpa.free(nested);
    const rejected = try c.common(0, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"result\":{s}", .{nested});
    try std.testing.expectEqualStrings("protocol error", try errKind(rejected));
    const done = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":40,\"charged\":3}}", .{6});
    const end = try runEnd(done);
    try std.testing.expectEqualStrings("completed", end.object.get("outcome").?.string);
    try std.testing.expectEqual(@as(i64, 41), end.object.get("result").?.integer);
    var charged_seen = false;
    for ((try okOf(done)).object.get("trace").?.array.items) |line| {
        if (std.mem.indexOf(u8, line.string, "charged=3") != null) charged_seen = true;
    }
    try std.testing.expect(charged_seen);
}

test "a suspending op starts, is answered, and completes on the next Pump" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"suspending\",\"result\":\"number\",\"maxPending\":5000}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on fetch\\n  ask api to fetch and wait\\n  return it\\nend fetch\\n\"}}", .{ 4, grant.object.get("grant").?.integer }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"fetch\"}}}}", .{5}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
    const need = pumped.object.get("need").?;
    try std.testing.expectEqualStrings("suspending", need.object.get("mode").?.string);
    const call = need.object.get("call").?.string;
    const parked = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"started\":true}}", .{6}));
    // Parked, the Run has started but not ended.
    for (parked.object.get("reports").?.array.items) |r|
        try std.testing.expect(!std.mem.eql(u8, "run end", r.object.get("kind").?.string));
    _ = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"value\":37}}", .{ 7, call }));
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8}));
    try std.testing.expectEqual(@as(i64, 37), end.object.get("result").?.integer);
}

test "a Result Target holds a resumed answer and is untouched when the ask raises (ADR 0112)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"suspending\",\"result\":\"number\",\"maxPending\":5000}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    const source = "script variable last = 5\non got\n  put 1 into got\n  try\n    ask api to fetch into got and wait\n  catch e\n    return got\n  end try\n  return got\nend got\non keep\n  ask api to fetch into last and wait\nend keep\non peek\n  return last\nend peek\n";
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":{f}}}", .{ 4, grant.object.get("grant").?.integer, std.json.fmt(source, .{}) }));
    var ref: i64 = 5;
    // Each case: the Handler, the call's settlement, and the target's value
    // after: `got` returns its local, `peek` reads `keep`'s Script Variable.
    for ([_]struct { []const u8, []const u8, i64 }{
        .{ "got", "\"m\":\"answer\",\"value\":37", 37 },
        .{ "got", "\"m\":\"fail\",\"error\":{\"code\":\"nope\"}", 1 },
        .{ "keep", "\"m\":\"answer\",\"value\":9", 9 },
        .{ "keep", "\"m\":\"fail\",\"error\":{\"code\":\"nope\"}", 9 },
    }) |case| {
        _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"{s}\"}}}}", .{ ref, case[0] }));
        const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{ref + 1});
        const call = pumped.object.get("need").?.object.get("call").?.string;
        _ = try okOf(try c.sendRef(ref + 1, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"started\":true}}", .{ref + 1}));
        _ = try okOf(try c.sendRef(ref + 2, "{{{s},\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\"}}", .{ case[1], ref + 2, call }));
        var end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{ref + 3}));
        if (std.mem.eql(u8, case[0], "keep")) {
            _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"peek\"}}}}", .{ref + 4}));
            end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{ref + 5}));
        }
        try std.testing.expectEqual(case[2], end.object.get("result").?.integer);
        ref += 6;
    }
}

test "prop needs release partial texts on allocation failure (#1494)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"name\":\"g\"}}", .{1}));
    var kind_name = "thing".*;
    var prop_name = "size".*;
    const kind: objects.Kind = .{ .name = &kind_name, .props = &.{} };
    const object = try objects.Object.make(gpa, &kind, "t1", null);
    defer object.destroy(gpa);
    var pc: PropContext = .{ .session = s, .kind = &kind_name, .prop = &prop_name };
    const value = try model.text(gpa, "setter input");
    defer value.release();

    for ([_]bool{ false, true }) |setting| {
        // Refuse each of the three text copies, then allow all of them.
        for (0..4) |fail_index| {
            var failing = std.testing.FailingAllocator.init(gpa, .{ .fail_index = fail_index });
            s.gpa = failing.allocator();
            defer s.gpa = gpa;
            s.x.start(s.groupNamed("g").?, .pump);
            defer s.x.stop(s.gpa);
            const result = propNeed(s, &pc, object, if (setting) value else null);
            if (fail_index < 3) {
                try std.testing.expect(result == .broken);
                try std.testing.expect(s.x.running.?.need == null);
                try std.testing.expectEqual(@as(usize, 1), value.references);
            } else {
                try std.testing.expect(result == .deferred);
                const need = s.x.crossing();
                try std.testing.expectEqualStrings("thing", need.object_kind);
                try std.testing.expectEqualStrings("t1", need.object_id);
                try std.testing.expectEqualStrings("size", need.prop);
                try std.testing.expectEqual(if (setting) value else null, need.value);
                try std.testing.expectEqual(@as(usize, if (setting) 2 else 1), value.references);
            }
            s.x.stop(s.gpa);
            try std.testing.expectEqual(@as(usize, 1), value.references);
            try std.testing.expectEqual(failing.allocated_bytes, failing.freed_bytes);
        }
    }
}

test "a prop need, a load error's diagnostics, and a fault that loses nothing" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"thing\",\"props\":[{{\"name\":\"size\",\"shape\":\"number\",\"readOnly\":true}}]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"thing\",\"id\":\"t1\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on probe o\\n  return the size of o\\nend probe\\non spin\\n  repeat forever\\n  end repeat\\nend spin\\n\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"probe\",\"args\":[{{\"$object\":[\"thing\",\"t1\"]}}]}}}}", .{5}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
    const need = pumped.object.get("need").?;
    try std.testing.expectEqualStrings("prop", need.object.get("m").?.string);
    try std.testing.expectEqualStrings("size", need.object.get("prop").?.string);
    const done = try c.sendRef(6, "{{\"m\":\"prop-result\",\"group\":\"g\",\"ref\":{d},\"value\":9}}", .{6});
    try std.testing.expectEqual(@as(i64, 9), (try runEnd(done)).object.get("result").?.integer);
    // Deeply nested source is a load error with its diagnostic.
    const deep = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"deep\",\"source\":\"on deep\\nreturn ((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((1))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))\\nend deep\\n\"}}", .{7});
    const errj = deep.object.get("err").?;
    try std.testing.expectEqualStrings("load error", errj.object.get("kind").?.string);
    try std.testing.expectEqualStrings("source nesting too deep", errj.object.get("diagnostics").?.array.items[0].object.get("code").?.string);
    // A runaway Script faults on Fuel; the instance answers afterwards.
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"spin\"}}}}", .{8}));
    const spun = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{9}));
    try std.testing.expectEqualStrings("limit fault", spun.object.get("outcome").?.string);
    try std.testing.expectEqualStrings("fuel", spun.object.get("limit").?.string);
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{10}));
}

test "a load error's diagnostics and an analysis problem carry their range (#2334)" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"analysis-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{2}));
    const Want = struct { code: []const u8, line: i64, col: i64, end_line: i64, end_col: i64 };
    const expect = struct {
        fn one(reply: std.json.Value, want: Want) !void {
            const ds = reply.object.get("err").?.object.get("diagnostics").?.array.items;
            try t.expectEqual(@as(usize, 1), ds.len);
            const d = ds[0].object;
            try t.expectEqualStrings(want.code, d.get("code").?.string);
            try t.expectEqual(want.line, d.get("line").?.integer);
            try t.expectEqual(want.col, d.get("col").?.integer);
            try t.expectEqual(want.end_line, d.get("endLine").?.integer);
            try t.expectEqual(want.end_col, d.get("endCol").?.integer);
        }
    };
    // A Script's, from its `diag` records: the token, and an empty range at
    // the end of the source.
    try expect.one(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\n  return zed\\nend go\\n\"}}", .{3}), .{ .code = "unknown name", .line = 2, .col = 10, .end_line = 2, .end_col = 13 });
    try expect.one(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\n  put 1 into\"}}", .{4}), .{ .code = "unexpected token", .line = 2, .col = 13, .end_line = 2, .end_col = 13 });
    // A Library's, from its talk.h diagnostics.
    try expect.one(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"bad\",\"version\":\"1\",\"source\":\"function f\\n  put 1 into 3\\nend f\\n\"}}", .{5}), .{ .code = "not a container", .line = 2, .col = 14, .end_line = 2, .end_col = 15 });
    try expect.one(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"bad\",\"version\":\"1\",\"source\":\"constant x = 1 / 0\\n\"}}", .{6}), .{ .code = "initialiser failed", .line = 1, .col = 16, .end_line = 1, .end_col = 17 });
    // An Entry's first syntax error.
    const entry = try okOf(try c.send("{{\"m\":\"analyze-entry\",\"ref\":{d},\"source\":\"put 1 into \\\"\\u00e9\\ud83d\\ude00\\\"\"}}", .{7}));
    const p = entry.object.get("problem").?.object;
    try t.expectEqualStrings("not a container", p.get("code").?.string);
    try t.expectEqual(@as(i64, 12), p.get("col").?.integer);
    try t.expectEqual(@as(i64, 1), p.get("endLine").?.integer);
    try t.expectEqual(@as(i64, 16), p.get("endCol").?.integer);
    const source = try okOf(try c.send("{{\"m\":\"analyze-source\",\"ref\":{d},\"source\":\"function f\\n\"}}", .{8}));
    const q = source.object.get("problem").?.object;
    try t.expectEqual(q.get("line").?.integer, q.get("endLine").?.integer);
    try t.expectEqual(q.get("col").?.integer, q.get("endCol").?.integer);
}

test "a later unknown name in a Whose condition suggests `it's` (#1937)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{1}));
    const source = "on look things\\nput every item of things whose it is not nothing and container is nothing into items\\nreturn [items, region]\\nend look\\n";
    for ([_]i64{ 2, 3 }) |ref| {
        // A second refusal of the same Script keeps one hint, not two.
        const refused = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"" ++ source ++ "\"}}", .{ref});
        const diagnostics = refused.object.get("err").?.object.get("diagnostics").?.array.items;
        try std.testing.expectEqual(@as(usize, 2), diagnostics.len);
        try std.testing.expectEqualStrings("unknown name", diagnostics[0].object.get("code").?.string);
        try std.testing.expectEqualStrings("unknown name: container; only a Whose condition's first name is a key, so write `it's container`", diagnostics[0].object.get("message").?.string);
        try std.testing.expectEqualStrings(diagnosticMessage("unknown name"), diagnostics[1].object.get("message").?.string);
    }
    try std.testing.expectEqual(@as(usize, 1), s.groups.values()[0].group.group.whose_hints.items.len);
}

test "object-elements-v1: a collection declaration and its prop needs (#1143)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const kind = "{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"page\",\"props\":[],\"elements\":{{\"shape\":{{\"object\":\"rect\"}},\"countCost\":{{\"fuel\":1}},\"atCost\":{{\"fuel\":1}},\"findCost\":{{\"fuel\":2}}}}}}";
    // Without opt-in, a collection is refused rather than stripped.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send(kind, .{1})));
    const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"object-elements-v1\"]}}", .{2}));
    var offered = false;
    for (hello.object.get("features").?.array.items) |f| offered = offered or std.mem.eql(u8, f.string, "object-elements-v1");
    try std.testing.expect(offered);
    _ = try okOf(try c.send(kind, .{3}));
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"rect\",\"props\":[]}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"page\",\"id\":\"p\"}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"rect\",\"id\":\"r\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on probe o\\n  return [the number of elements of o, element -1 of o, element \\\"a\\\" of o]\\nend probe\\n\"}}", .{8}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"probe\",\"args\":[{{\"$object\":[\"page\",\"p\"]}}]}}}}", .{9}));
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10});
    var need = reply.object.get("need").?;
    try std.testing.expectEqualStrings("elements", need.object.get("prop").?.string);
    try std.testing.expectEqualStrings("count", need.object.get("op").?.string);
    try std.testing.expect(need.object.get("selector") == null);
    reply = try c.sendRef(10, "{{\"m\":\"prop-result\",\"group\":\"g\",\"ref\":{d},\"value\":1}}", .{10});
    need = reply.object.get("need").?;
    try std.testing.expectEqualStrings("at", need.object.get("op").?.string);
    try std.testing.expectEqual(@as(i64, -1), need.object.get("selector").?.integer);
    reply = try c.sendRef(10, "{{\"m\":\"prop-result\",\"group\":\"g\",\"ref\":{d},\"value\":{{\"$object\":[\"rect\",\"r\"]}}}}", .{10});
    need = reply.object.get("need").?;
    try std.testing.expectEqualStrings("find", need.object.get("op").?.string);
    try std.testing.expectEqualStrings("a", need.object.get("selector").?.string);
    const done = try c.sendRef(10, "{{\"m\":\"prop-result\",\"group\":\"g\",\"ref\":{d},\"value\":null}}", .{10});
    const end = try runEnd(done);
    try std.testing.expectEqualStrings("completed", end.object.get("outcome").?.string);
    const items = end.object.get("result").?.array.items;
    try std.testing.expectEqual(@as(i64, 1), items[0].integer);
    try std.testing.expect(items[2] == .null);
}

test "define-capability carries Operation documentation and refuses other kinds" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    // Documentation of the wrong kind is refused (chapter 9, ADR 0076).
    const invalid = [_][]const u8{
        "\"description\":null", "\"description\":42",      "\"description\":[]",
        "\"examples\":null",    "\"examples\":\"source\"", "\"examples\":[null]",
        "\"examples\":[1]",
    };
    for (invalid, 0..) |fields, i| {
        const reply = try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"bad{d}\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"cost\":{{\"fuel\":0}},{s}}}]}}", .{ @as(i64, @intCast(i + 1)), i, fields });
        try std.testing.expect(reply.object.get("ok") == null);
    }
    // Empty is none; the text is carried unparsed for the Host Manifest.
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"empty\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"cost\":{{\"fuel\":0}},\"description\":\"\",\"examples\":[]}}]}}", .{90}));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"cost\":{{\"fuel\":0}},\"description\":\"plain *text*\",\"examples\":[\"not parsed as NorthTalk\",\"\"]}}]}}", .{91}));
    const op = s.capabilityNamed("api").?.operations[0];
    try std.testing.expectEqualStrings("plain *text*", op.description);
    try std.testing.expectEqual(@as(usize, 2), op.examples.len);
    try std.testing.expectEqualStrings("not parsed as NorthTalk", op.examples[0]);
    try std.testing.expectEqualStrings("", op.examples[1]);
    const undocumented = s.capabilityNamed("empty").?.operations[0];
    try std.testing.expectEqualStrings("", undocumented.description);
    try std.testing.expectEqual(@as(usize, 0), undocumented.examples.len);
}

test "counters, cancel-delivery, revoke and stop" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"double\",\"mode\":\"immediate\",\"args\":[\"number\"],\"result\":\"number\"}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on ping\\nreturn 42\\nend ping\\non double n\\n  ask api to double n\\n  return it\\nend double\\n\"}}", .{ 4, grant.object.get("grant").?.integer }));
    // Counters naming no Group this instance holds is a protocol error,
    // as the shared reactor harness (tools/wasi/check.py) holds both
    // reactors to.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"counters\",\"ref\":{d},\"group\":\"nope\",\"script\":\"s\"}}", .{5})));
    // A Delivery cancelled in the mailbox never runs: it is reported
    // cancelled, with no Run.
    const queued = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"ping\"}}}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"cancel-delivery\",\"ref\":{d},\"group\":\"g\",\"delivery\":\"{s}\"}}", .{ 7, queued.object.get("delivery").?.string }));
    const cancelled = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8}));
    try std.testing.expectEqualStrings("cancelled", cancelled.object.get("outcome").?.string);
    // A completed Run is counted.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"ping\"}}}}", .{9}));
    _ = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10}));
    const counters = try okOf(try c.send("{{\"m\":\"counters\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\"}}", .{11}));
    try std.testing.expectEqual(@as(i64, 1), counters.object.get("runs").?.integer);
    try std.testing.expect(counters.object.get("fuelTotal").?.integer > 0);
    try std.testing.expectEqual(@as(i64, 0), counters.object.get("faults").?.integer);
    try std.testing.expectEqual(@as(i64, 0), counters.object.get("mailboxLen").?.integer);
    // A revoked Grant's calls fail in the Run, with no need.
    _ = try okOf(try c.send("{{\"m\":\"revoke\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"grant\":\"api\"}}", .{12}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"double\",\"args\":[1]}}}}", .{13}));
    const revoked = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{14}));
    try std.testing.expectEqualStrings("errored", revoked.object.get("outcome").?.string);
    try std.testing.expectEqualStrings("capability revoked", revoked.object.get("error").?.object.get("code").?.string);
    // Stop lands at the next Pump, with its report.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"done\"}}", .{15}));
    const stopped = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{16}));
    var saw_stop = false;
    for (stopped.object.get("reports").?.array.items) |r| {
        if (std.mem.eql(u8, "stop", r.object.get("kind").?.string)) {
            try std.testing.expectEqualStrings("done", r.object.get("reason").?.string);
            saw_stop = true;
        }
    }
    try std.testing.expect(saw_stop);
}

fn startedRun(reply: Json) ![]const u8 {
    const reports = (try okOf(reply)).object.get("reports").?.array.items;
    for (reports) |r| if (std.mem.eql(u8, r.object.get("kind").?.string, "run started")) return r.object.get("run").?.string;
    return error.TestUnexpectedResult;
}

test "rewind-run restarts a sliced Run and cancel-run ends it" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on spin\\n  repeat forever\\n  end repeat\\nend spin\\n\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"spin\"}}}}", .{3}));
    // A small Fuel Slice preempts the Run in its first Segment.
    const sliced = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\",\"fuelSlice\":500}}", .{4});
    try std.testing.expectEqualStrings("sliced", (try okOf(sliced)).object.get("state").?.string);
    const run = try startedRun(sliced);
    // Rewinding it puts its message back: the Pump that lands the
    // rewind returns rewound at once, and the next starts a new Run
    // for the message, and slices again.
    _ = try okOf(try c.send("{{\"m\":\"rewind-run\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"run\":\"{s}\"}}", .{ 5, run }));
    const rewound = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\",\"fuelSlice\":500}}", .{6});
    try std.testing.expectEqualStrings("rewound", (try okOf(rewound)).object.get("state").?.string);
    const resliced = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\",\"fuelSlice\":500}}", .{7});
    try std.testing.expectEqualStrings("sliced", (try okOf(resliced)).object.get("state").?.string);
    const rerun = try startedRun(resliced);
    try std.testing.expect(!std.mem.eql(u8, run, rerun));
    const counters = try okOf(try c.send("{{\"m\":\"counters\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\"}}", .{8}));
    try std.testing.expectEqual(@as(i64, 2), counters.object.get("runs").?.integer);
    // Cancelling the restarted Run ends it cancelled at the next Pump.
    _ = try okOf(try c.send("{{\"m\":\"cancel-run\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"run\":\"{s}\"}}", .{ 9, rerun }));
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10}));
    try std.testing.expectEqualStrings("cancelled", end.object.get("outcome").?.string);
}

test "Host Objects route Deliveries to their owner, take parents, and stop it when disposed" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"room\",\"props\":[]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"hall\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"lamp\"}}", .{4}));
    // An unknown handle is refused before the Core sees it.
    const unknown = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"owner\":{{\"$object\":[\"room\",\"nowhere\"]}},\"source\":\"\"}}", .{5});
    try std.testing.expectEqualStrings("host error", try errKind(unknown));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"owner\":{{\"$object\":[\"room\",\"hall\"]}},\"objects\":{{\"lamp\":{{\"$object\":[\"room\",\"lamp\"]}}}},\"source\":\"on ping\\n  return the id of lamp\\nend ping\\n\"}}", .{6}));
    // The lamp, parented to the hall, routes to the hall's Owning Script.
    _ = try okOf(try c.send("{{\"m\":\"set-parent\",\"ref\":{d},\"group\":\"g\",\"object\":{{\"$object\":[\"room\",\"lamp\"]}},\"parent\":{{\"$object\":[\"room\",\"hall\"]}}}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"object\":{{\"$object\":[\"room\",\"lamp\"]}}}},\"message\":{{\"name\":\"ping\"}}}}", .{9}));
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10}));
    try std.testing.expectEqualStrings("completed", end.object.get("outcome").?.string);
    try std.testing.expectEqualStrings("s", end.object.get("script").?.string);
    try std.testing.expectEqualStrings("lamp", end.object.get("result").?.string);
    // With the parent applied, the reverse is a cycle at admission.
    const cycle = try c.send("{{\"m\":\"set-parent\",\"ref\":{d},\"group\":\"g\",\"object\":{{\"$object\":[\"room\",\"hall\"]}},\"parent\":{{\"$object\":[\"room\",\"lamp\"]}}}}", .{8});
    try std.testing.expectEqualStrings("parent cycle", cycle.object.get("err").?.object.get("code").?.string);
    // `to` names one target.
    const both = try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\",\"object\":{{\"$object\":[\"room\",\"hall\"]}}}},\"message\":{{\"name\":\"ping\"}}}}", .{11});
    try std.testing.expectEqualStrings("host error", try errKind(both));
    // Disposing the owner stops its Owning Script.
    _ = try okOf(try c.send("{{\"m\":\"dispose\",\"ref\":{d},\"group\":\"g\",\"object\":{{\"$object\":[\"room\",\"hall\"]}}}}", .{12}));
    const pumped = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{13}));
    var stopped = false;
    for (pumped.object.get("reports").?.array.items) |r| {
        if (std.mem.eql(u8, "stop", r.object.get("kind").?.string)) stopped = true;
    }
    try std.testing.expect(stopped);
}

test "an object made with a parent routes to the parent's owner at once, and a disposed or unknown parent is refused" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"room\",\"props\":[]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"hall\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"owner\":{{\"$object\":[\"room\",\"hall\"]}},\"source\":\"on ping\\n  return the id of the target\\nend ping\\n\"}}", .{4}));
    // No set-parent and no Pump in between: the parent is already there.
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"lamp\",\"parent\":{{\"$object\":[\"room\",\"hall\"]}}}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"object\":{{\"$object\":[\"room\",\"lamp\"]}}}},\"message\":{{\"name\":\"ping\"}}}}", .{6}));
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{7}));
    try std.testing.expectEqualStrings("completed", end.object.get("outcome").?.string);
    try std.testing.expectEqualStrings("lamp", end.object.get("result").?.string);
    const unknown = try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"a\",\"parent\":{{\"$object\":[\"room\",\"nowhere\"]}}}}", .{8});
    try std.testing.expectEqualStrings("wrong group", unknown.object.get("err").?.object.get("code").?.string);
    _ = try okOf(try c.send("{{\"m\":\"dispose\",\"ref\":{d},\"group\":\"g\",\"object\":{{\"$object\":[\"room\",\"lamp\"]}}}}", .{9}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{10}));
    const gone = try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"a\",\"parent\":{{\"$object\":[\"room\",\"lamp\"]}}}}", .{11});
    try std.testing.expectEqualStrings("invalid value", gone.object.get("err").?.object.get("code").?.string);
    // A refused call makes no object, so the id stays free.
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"a\"}}", .{12}));
}

test "a Broadcast, Decisions to a Script, an object and every Script, and a Pump's next deadline" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"room\",\"props\":[]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"hall\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"owner\":{{\"$object\":[\"room\",\"hall\"]}},\"source\":\"script variable heard = 0\\non hello\\n  put heard + 1 into heard\\nend hello\\non enter, deciding\\n  veto \\\"locked\\\"\\nend enter\\non nap\\n  wait 2 s\\nend nap\\n\"}}", .{4}));
    const sent = try okOf(try c.send("{{\"m\":\"broadcast\",\"ref\":{d},\"group\":\"g\",\"message\":{{\"name\":\"hello\"}}}}", .{5}));
    try std.testing.expectEqualStrings("b", sent.object.get("broadcast").?.string[0..1]);
    // A Broadcast has no `to`.
    const aimed = try c.send("{{\"m\":\"broadcast\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"hello\"}}}}", .{6});
    try std.testing.expectEqualStrings("host error", try errKind(aimed));
    const to_script = try okOf(try c.send("{{\"m\":\"decide\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"enter\"}}}}", .{7}));
    const to_object = try okOf(try c.send("{{\"m\":\"decide\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"object\":{{\"$object\":[\"room\",\"hall\"]}}}},\"message\":{{\"name\":\"enter\"}}}}", .{8}));
    const to_all = try okOf(try c.send("{{\"m\":\"decide\",\"ref\":{d},\"group\":\"g\",\"broadcast\":true,\"message\":{{\"name\":\"enter\"}}}}", .{9}));
    try std.testing.expectEqualStrings("b", to_all.object.get("broadcast").?.string[0..1]);
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"nap\"}}}}", .{10}));
    const pumped = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{11}));
    var vetoed: usize = 0;
    var ids: [3][]const u8 = undefined;
    for (pumped.object.get("reports").?.array.items) |r| {
        if (!std.mem.eql(u8, "decided", r.object.get("kind").?.string)) continue;
        try std.testing.expectEqualStrings("vetoed", r.object.get("verdict").?.string);
        ids[vetoed] = if (r.object.get("broadcast")) |b| b.string else r.object.get("delivery").?.string;
        vetoed += 1;
    }
    try std.testing.expectEqual(@as(usize, 3), vetoed);
    try std.testing.expectEqualStrings(to_script.object.get("delivery").?.string, ids[0]);
    try std.testing.expectEqualStrings(to_object.object.get("delivery").?.string, ids[1]);
    try std.testing.expectEqualStrings(to_all.object.get("broadcast").?.string, ids[2]);
    // The napping Run's wait is the next deadline; with none left it is null.
    try std.testing.expectEqualStrings("2026-10-10T12:00:02Z", pumped.object.get("nextDeadline").?.string);
    const woke = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:02Z\"}}", .{12}));
    try std.testing.expect(woke.object.get("nextDeadline").? == .null);
}

test "reload carries or resets variables, extend adds a handler, and a refused source is a load error" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"script variable n = 5\\non bump\\n  put n + 1 into n\\n  return n\\nend bump\\n\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"bump\"}}}}", .{3}));
    const first = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{4});
    try std.testing.expectEqual(@as(i64, 6), (try runEnd(first)).object.get("result").?.integer);
    // The Pump returns its ended Run's accounting row itself, not a later
    // reply after its reports are freed.
    var accounted = false;
    for ((try okOf(first)).object.get("reports").?.array.items) |r| {
        if (std.mem.eql(u8, "run accounting", r.object.get("kind").?.string)) {
            try std.testing.expectEqualStrings("s", r.object.get("script").?.string);
            accounted = true;
        }
    }
    if (!accounted) return unexpected(first);
    // Carried, n stays 6 under the new code; reset, it starts again at 5.
    const reloaded = try okOf(try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"carry variables\",\"source\":\"script variable n = 5\\non bump\\n  put n + 10 into n\\n  return n\\nend bump\\n\"}}", .{5}));
    if (reloaded.object.get("reports").? != .array) return unexpected(reloaded);
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"bump\"}}}}", .{6}));
    try std.testing.expectEqual(@as(i64, 16), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{7}))).object.get("result").?.integer);
    _ = try okOf(try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"reset variables\",\"keepMailbox\":true,\"source\":\"script variable n = 5\\non bump\\n  put n + 10 into n\\n  return n\\nend bump\\n\"}}", .{8}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"bump\"}}}}", .{9}));
    try std.testing.expectEqual(@as(i64, 15), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:02Z\"}}", .{10}))).object.get("result").?.integer);
    // An unknown carry and a source that doesn't compile are refused.
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"keep\",\"source\":\"\"}}", .{11})));
    const broken = try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"reset variables\",\"source\":\"on bump\\n\"}}", .{12});
    try std.testing.expectEqualStrings("load error", try errKind(broken));
    if (broken.object.get("err").?.object.get("diagnostics").?.array.items.len == 0) return unexpected(broken);
    // Extend adds a handler beside the code it has.
    const extended = try okOf(try c.send("{{\"m\":\"extend\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"source\":\"on peek\\n  return n\\nend peek\\n\"}}", .{13}));
    if (extended.object.get("reports") != null) return unexpected(extended);
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"peek\"}}}}", .{14}));
    try std.testing.expectEqual(@as(i64, 15), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:03Z\"}}", .{15}))).object.get("result").?.integer);
}

test "compile-library gives identity and needs, add-library serves a load, and replace-library reloads its users" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const v1 = try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"util\",\"version\":\"1\",\"source\":\"function scale n\\n  return n * 2\\nend scale\\n\"}}", .{1}));
    try std.testing.expectEqual(@as(usize, 0), v1.object.get("needs").?.array.items.len);
    const id1 = v1.object.get("identity").?.object.get("$bytes").?.string;
    const v2 = try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"util\",\"version\":\"2\",\"source\":\"function scale n\\n  return n * 3\\nend scale\\n\"}}", .{2}));
    const id2 = v2.object.get("identity").?.object.get("$bytes").?.string;
    try std.testing.expect(!std.mem.eql(u8, id1, id2));
    // A declared Grant's Operation used by the Library is one of its needs.
    const asks = try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"asks\",\"version\":\"1\",\"declarations\":{{\"api\":{{\"double\":{{\"mode\":\"immediate\",\"args\":[\"number\"]}}}}}},\"source\":\"function twice n\\n  ask api to double n\\n  return it\\nend twice\\n\"}}", .{3}));
    const needs = asks.object.get("needs").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), needs.len);
    try std.testing.expectEqualStrings("double", needs[0].object.get("operation").?.string);
    // Only "for" may be written as an Ask Word, never "" (ADR 0185).
    for ([_][]const u8{ "\"\"", "\"to\"", "1" }) |word| {
        try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"asks\",\"version\":\"1\",\"declarations\":{{\"api\":{{\"double\":{{\"mode\":\"immediate\",\"ask\":{s},\"args\":[\"number\"]}}}}}},\"source\":\"function twice n\\n  ask api to double n\\n  return it\\nend twice\\n\"}}", .{ 90, word })));
    }
    const broken = try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"bad\",\"version\":\"1\",\"source\":\"function f\\n\"}}", .{4});
    try std.testing.expectEqualStrings("load error", try errKind(broken));
    try std.testing.expect(broken.object.get("err").?.object.get("diagnostics").?.array.items.len > 0);
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"x\",\"version\":\"1\",\"imports\":[{{\"$bytes\":\"AAAA\"}}],\"source\":\"\"}}", .{5})));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 7, id1 }));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"use scale from util\\non go\\n  return scale(5)\\nend go\\n\"}}", .{8}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{9}));
    try std.testing.expectEqual(@as(i64, 10), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10}))).object.get("result").?.integer);
    // `keepMailbox` is an optional boolean.
    const bad = try c.send("{{\"m\":\"replace-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}},\"carry\":\"carry variables\",\"keepMailbox\":\"yes\"}}", .{ 14, id2 });
    try std.testing.expectEqualStrings("invalid value", bad.object.get("err").?.object.get("code").?.string);
    const replaced = try okOf(try c.send("{{\"m\":\"replace-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}},\"carry\":\"carry variables\",\"keepMailbox\":true}}", .{ 11, id2 }));
    try std.testing.expect(replaced.object.get("reports").? == .array);
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{12}));
    try std.testing.expectEqual(@as(i64, 15), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{13}))).object.get("result").?.integer);
}

test "libraries lists the Group's Libraries in add order, with a replacement's recompiled dependant" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const base = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"base\",\"version\":\"1\",\"source\":\"function f\\n  return 1\\nend f\\n\"}}", .{1}))).object.get("identity").?.object.get("$bytes").?.string;
    const next = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"base\",\"version\":\"1\",\"source\":\"function f\\n  return 2\\nend f\\n\"}}", .{2}))).object.get("identity").?.object.get("$bytes").?.string;
    const wrapper = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"wrapper\",\"version\":\"1\",\"imports\":[{{\"$bytes\":\"{s}\"}}],\"source\":\"use f from base\\nfunction g\\n  return f()\\nend g\\n\"}}", .{ 3, base }))).object.get("identity").?.object.get("$bytes").?.string;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{4}));
    try std.testing.expectEqual(@as(usize, 0), (try okOf(try c.send("{{\"m\":\"libraries\",\"ref\":{d},\"group\":\"g\"}}", .{5}))).object.get("libraries").?.array.items.len);
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 6, base }));
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 7, wrapper }));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"use g from wrapper\\non go\\n  return g()\\nend go\\n\"}}", .{8}));
    const before = try okOf(try c.send("{{\"m\":\"libraries\",\"ref\":{d},\"group\":\"g\"}}", .{9}));
    try std.testing.expect(before.object.get("trace") == null);
    const held = before.object.get("libraries").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), held.len);
    try std.testing.expectEqualStrings("base", held[0].object.get("name").?.string);
    try std.testing.expectEqualStrings(base, held[0].object.get("identity").?.object.get("$bytes").?.string);
    try std.testing.expectEqualStrings("wrapper", held[1].object.get("name").?.string);
    try std.testing.expectEqualStrings(wrapper, held[1].object.get("identity").?.object.get("$bytes").?.string);
    _ = try okOf(try c.send("{{\"m\":\"replace-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}},\"carry\":\"carry variables\"}}", .{ 10, next }));
    const after = (try okOf(try c.send("{{\"m\":\"libraries\",\"ref\":{d},\"group\":\"g\"}}", .{11}))).object.get("libraries").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), after.len);
    try std.testing.expectEqualStrings(next, after[0].object.get("identity").?.object.get("$bytes").?.string);
    try std.testing.expectEqualStrings("wrapper", after[1].object.get("name").?.string);
    const recompiled = after[1].object.get("identity").?.object.get("$bytes").?.string;
    try std.testing.expect(!std.mem.eql(u8, wrapper, recompiled));
    // A restore names the recompiled one by its identity.
    const saved = (try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{12}))).object.get("save").?.object.get("$bytes").?.string;
    _ = try okOf(try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"r\",\"name\":\"r\",\"save\":{{\"$bytes\":\"{s}\"}},\"libraries\":[{{\"$bytes\":\"{s}\"}},{{\"$bytes\":\"{s}\"}}]}}", .{ 13, saved, next, recompiled }));
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"libraries\",\"ref\":{d},\"group\":\"nope\"}}", .{14})));
}

test "inspect shows variables, a suspended Run and the mailbox, and grants lists kept Operations" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"zap\",\"mode\":\"immediate\",\"result\":\"nothing\"}},{{\"name\":\"add\",\"mode\":\"immediate\",\"result\":\"nothing\"}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"script variable n = 7\\non nap x, queued\\n  wait 2 s\\nend nap\\n\"}}", .{ 4, grant.object.get("grant").?.integer }));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"nap\",\"args\":[1]}}}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"nap\",\"args\":[2]}}}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{7}));
    const seen = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{8}));
    const scripts = seen.object.get("scripts").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), scripts.len);
    const view = scripts[0];
    try std.testing.expectEqualStrings("s", view.object.get("name").?.string);
    try std.testing.expect(view.object.get("disabledGrants") == null);
    const vars = view.object.get("vars").?.array.items;
    try std.testing.expectEqualStrings("n", vars[0].array.items[0].string);
    try std.testing.expectEqual(@as(i64, 7), vars[0].array.items[1].integer);
    // The second `queued` message's Run starts and parks behind the first.
    const runs = view.object.get("runs").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), runs.len);
    try std.testing.expectEqualStrings("suspended", runs[0].object.get("status").?.string);
    try std.testing.expectEqualStrings("nap", runs[0].object.get("handler").?.string);
    try std.testing.expectEqualStrings("2026-10-10T12:00:02Z", runs[0].object.get("until").?.string);
    try std.testing.expectEqualStrings("parked", runs[1].object.get("status").?.string);
    try std.testing.expect(runs[1].object.get("until") == null);
    try std.testing.expectEqual(@as(usize, 0), view.object.get("mailbox").?.array.items.len);
    // Behind a Run a Fuel Slice preempted, a message waits in the mailbox.
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"t\",\"source\":\"on spin\\n  repeat 100 times\\n  end repeat\\nend spin\\non ping x\\nend ping\\n\"}}", .{11}));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"t\"}},\"message\":{{\"name\":\"spin\"}}}}", .{12}));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"t\"}},\"message\":{{\"name\":\"ping\",\"args\":[\"hi\"]}}}}", .{13}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\",\"fuelSlice\":5}}", .{14}));
    const later = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{15}));
    const t = later.object.get("scripts").?.array.items[1];
    try std.testing.expectEqualStrings("preempted", t.object.get("runs").?.array.items[0].object.get("status").?.string);
    const mailbox = t.object.get("mailbox").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), mailbox.len);
    try std.testing.expectEqualStrings("d4", mailbox[0].object.get("delivery").?.string);
    try std.testing.expect(mailbox[0].object.get("from") == null);
    try std.testing.expectEqualStrings("ping", mailbox[0].object.get("message").?.object.get("name").?.string);
    try std.testing.expectEqualStrings("hi", mailbox[0].object.get("message").?.object.get("args").?.array.items[0].string);
    const grants = try okOf(try c.send("{{\"m\":\"grants\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\"}}", .{9}));
    const ops = grants.object.get("api").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), ops.len);
    try std.testing.expectEqualStrings("add", ops[0].string);
    try std.testing.expectEqualStrings("zap", ops[1].string);
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"grants\",\"ref\":{d},\"group\":\"g\",\"script\":\"nobody\"}}", .{16})));
}

test "restore asks the Host to resolve Grants and objects, then settle answers a pending call" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"suspending\",\"args\":[\"number\"],\"result\":\"number\",\"maxPending\":5000}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"room\",\"props\":[]}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"room\",\"id\":\"hall\"}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"owner\":{{\"$object\":[\"room\",\"hall\"]}},\"grants\":{{\"api\":{d}}},\"source\":\"on fetch\\n  ask api to fetch 9 and wait\\n  return it\\nend fetch\\n\"}}", .{ 6, grant }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"fetch\"}}}}", .{7}));
    _ = (try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8})).object.get("need").?;
    _ = try okOf(try c.sendRef(8, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"started\":true}}", .{8}));
    // Later Pumps must not replace the pending Call's original Clock.
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00.5Z\"}}", .{80}));
    const save = (try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{9}))).object.get("save").?.object.get("$bytes").?.string;

    // The Core asks for the Script's Grant and its owner.
    const asked = try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"g2\",\"name\":\"g\",\"save\":{{\"$bytes\":\"{s}\"}}}}", .{ 10, save });
    const need = asked.object.get("need") orelse return unexpected(asked);
    try std.testing.expectEqualStrings("resolve", need.object.get("m").?.string);
    const grants = need.object.get("grants").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), grants.len);
    try std.testing.expectEqualStrings("s", grants[0].array.items[0].string);
    try std.testing.expectEqualStrings("api", grants[0].array.items[1].string);
    const objs = need.object.get("objects").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), objs.len);
    try std.testing.expectEqualStrings("hall", objs[0].array.items[1].string);
    // Group work stays blocked, while a fresh declaration and Grant can
    // be registered for this restore without changing its public name.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{11})));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"handle\":\"new-api\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"suspending\",\"args\":[\"number\"],\"result\":\"number\",\"maxPending\":5000}}]}}", .{90}));
    const rebound = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"new-api\",\"ops\":\"all\"}}", .{91}))).object.get("grant").?.integer;
    const restored = try okOf(try c.sendRef(10, "{{\"m\":\"resolve-result\",\"ref\":{d},\"grants\":[{d}],\"objects\":[true]}}", .{ 10, rebound }));
    try std.testing.expect(restored.object.get("variablesOnly").?.bool == false);
    try std.testing.expectEqual(@as(usize, 0), restored.object.get("disposed").?.array.items.len);
    const pending = restored.object.get("pending").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), pending.len);
    try std.testing.expectEqualStrings("s", pending[0].object.get("script").?.string);
    try std.testing.expectEqualStrings("api", pending[0].object.get("grant").?.string);
    try std.testing.expectEqualStrings("fetch", pending[0].object.get("operation").?.string);
    try std.testing.expectEqualStrings("s/r1", pending[0].object.get("run").?.string);
    try std.testing.expectEqualStrings("s/r1.s1", pending[0].object.get("segment").?.string);
    try std.testing.expectEqualStrings("2026-10-10T12:00:00Z", pending[0].object.get("now").?.string);
    try std.testing.expectEqualStrings("api", pending[0].object.get("capability").?.string);
    try std.testing.expectEqualStrings("s", restored.object.get("scripts").?.array.items[0].string);
    try std.testing.expectEqualStrings("hall", restored.object.get("objects").?.array.items[0].array.items[1].string);
    try std.testing.expectEqual(@as(i64, 9), pending[0].object.get("args").?.array.items[0].integer);
    const call = pending[0].object.get("call").?.string;
    _ = try okOf(try c.send("{{\"m\":\"settle\",\"ref\":{d},\"group\":\"g2\",\"call\":\"{s}\",\"settlement\":{{\"answer\":42}}}}", .{ 12, call }));
    // Settled once only.
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"settle\",\"ref\":{d},\"group\":\"g2\",\"call\":\"{s}\",\"settlement\":{{\"answer\":1}}}}", .{ 13, call })));
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g2\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{14}));
    try std.testing.expectEqual(@as(i64, 42), end.object.get("result").?.integer);

    // Reissued Start keeps its Call and pauses until the Host acknowledges it.
    const restore_again = try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"reissued\",\"name\":\"g\",\"save\":{{\"$bytes\":\"{s}\"}}}}", .{ 30, save });
    _ = restore_again.object.get("need").?;
    const again = try okOf(try c.sendRef(30, "{{\"m\":\"resolve-result\",\"ref\":30,\"grants\":[{d}],\"objects\":[true]}}", .{grant}));
    const reissued = again.object.get("pending").?.array.items[0].object.get("call").?.string;
    const settled_again = try okOf(try c.send("{{\"m\":\"settle\",\"ref\":{d},\"group\":\"reissued\",\"call\":\"{s}\",\"settlement\":{{\"reissue\":true}}}}", .{ 31, reissued }));
    _ = settled_again;
    const starting = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"reissued\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{32});
    const start_need = starting.object.get("need") orelse return unexpected(starting);
    try std.testing.expectEqualStrings("op", start_need.object.get("m").?.string);
    try std.testing.expectEqualStrings(call, start_need.object.get("call").?.string);
    const waiting = try okOf(try c.sendRef(32, "{{\"m\":\"op-result\",\"group\":\"reissued\",\"ref\":32,\"started\":true}}", .{}));
    for (waiting.object.get("reports").?.array.items) |r| try std.testing.expect(!std.mem.eql(u8, r.object.get("kind").?.string, "run end"));
    const answer_again = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"reissued\",\"call\":\"{s}\",\"value\":42}}", .{ 33, reissued }));
    _ = answer_again;
    const answered_again = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"reissued\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{34});
    try std.testing.expectEqual(@as(i64, 42), (try runEnd(answered_again)).object.get("result").?.integer);

    // An object the Host doesn't resolve restores disposed; a failed
    // settlement ends the Run with its error.
    _ = (try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"g3\",\"name\":\"g\",\"save\":{{\"$bytes\":\"{s}\"}}}}", .{ 15, save })).object.get("need").?;
    const lost = try okOf(try c.sendRef(15, "{{\"m\":\"resolve-result\",\"ref\":{d},\"grants\":[{d}],\"objects\":[false]}}", .{ 15, grant }));
    const disposed = lost.object.get("disposed").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), disposed.len);
    try std.testing.expectEqualStrings("room", disposed[0].array.items[0].string);
    const call3 = lost.object.get("pending").?.array.items[0].object.get("call").?.string;
    _ = try okOf(try c.send("{{\"m\":\"settle\",\"ref\":{d},\"group\":\"g3\",\"call\":\"{s}\",\"settlement\":{{\"fail\":{{\"code\":\"nope\",\"message\":\"no\"}}}}}}", .{ 16, call3 }));
    const failed = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g3\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{17}));
    try std.testing.expectEqualStrings("errored", failed.object.get("outcome").?.string);
    try std.testing.expectEqualStrings("nope", failed.object.get("error").?.object.get("code").?.string);

    // A Group with nothing to resolve restores at once, its Variables kept.
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"plain\",\"name\":\"plain\"}}", .{19}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"plain\",\"name\":\"p\",\"source\":\"script variable n = 3\\non peek\\n  return n\\nend peek\\n\"}}", .{20}));
    const plain = (try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"plain\"}}", .{21}))).object.get("save").?.object.get("$bytes").?.string;
    const direct = try okOf(try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"plain2\",\"name\":\"plain\",\"save\":{{\"$bytes\":\"{s}\"}}}}", .{ 22, plain }));
    try std.testing.expectEqual(@as(usize, 0), direct.object.get("pending").?.array.items.len);
    // The State Fingerprint: the save's, the source Group's and the
    // restored Group's agree, though each save takes a new save id.
    const live = (try okOf(try c.send("{{\"m\":\"state-fingerprint\",\"ref\":{d},\"group\":\"plain\"}}", .{40}))).object.get("stateFingerprint").?.object.get("$bytes").?.string;
    const of_save = (try okOf(try c.send("{{\"m\":\"save-state-fingerprint\",\"ref\":{d},\"save\":{{\"$bytes\":\"{s}\"}}}}", .{ 41, plain }))).object.get("stateFingerprint").?.object.get("$bytes").?.string;
    try std.testing.expectEqualStrings(live, of_save);
    const restored_print = (try okOf(try c.send("{{\"m\":\"state-fingerprint\",\"ref\":{d},\"group\":\"plain2\"}}", .{42}))).object.get("stateFingerprint").?.object.get("$bytes").?.string;
    try std.testing.expectEqualStrings(live, restored_print);
    const unreadable = try c.send("{{\"m\":\"save-state-fingerprint\",\"ref\":{d},\"save\":{{\"$bytes\":\"AAAA\"}}}}", .{43});
    try std.testing.expectEqualStrings("invalid save", unreadable.object.get("err").?.object.get("code").?.string);
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"plain2\",\"to\":{{\"script\":\"p\"}},\"message\":{{\"name\":\"peek\"}}}}", .{23}));
    try std.testing.expectEqual(@as(i64, 3), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"plain2\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{24}))).object.get("result").?.integer);

    // A save the Core can't read is refused, with no need.
    const bad = try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"g4\",\"save\":{{\"$bytes\":\"AAAA\"}}}}", .{18});
    try std.testing.expectEqualStrings("invalid save", bad.object.get("err").?.object.get("code").?.string);
}

test "Function Values cross as $function tokens, are called with call, and stay in their Group" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on make n\\n  return given x: x + n\\nend make\\n\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"make\",\"args\":[5]}}}}", .{3}));
    const made = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{4}));
    const tag = made.object.get("result").?.object.get("$function") orelse return unexpected(made);
    const parts = tag.array.items;
    try std.testing.expectEqual(@as(usize, 3), parts.len);
    try std.testing.expectEqualStrings("s", parts[0].string);
    try std.testing.expect(parts[2].string.len > 0);
    var fn_json: std.Io.Writer.Allocating = .init(gpa);
    defer fn_json.deinit();
    try fn_json.writer.print("{f}", .{std.json.fmt(made.object.get("result").?, .{})});
    // Called, it runs in its Home Script with its capture.
    _ = try okOf(try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{s},\"args\":[3]}}", .{ 5, fn_json.written() }));
    const called = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{6}));
    try std.testing.expectEqualStrings("completed", called.object.get("outcome").?.string);
    try std.testing.expectEqual(@as(i64, 8), called.object.get("result").?.integer);
    // Inside a message's arguments it crosses back as the same value.
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"t\",\"source\":\"on use f\\n  f(10) and wait\\n  return it\\nend use\\n\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"t\"}},\"message\":{{\"name\":\"use\",\"args\":[{s}]}}}}", .{ 8, fn_json.written() }));
    const used = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:02Z\"}}", .{9}));
    try std.testing.expectEqual(@as(i64, 15), used.object.get("result").?.integer);
    // Another Group refuses it, and a token this layer didn't write is invalid.
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"h\",\"name\":\"h\"}}", .{10}));
    const other = try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"h\",\"fn\":{s}}}", .{ 11, fn_json.written() });
    try std.testing.expectEqualStrings("wrong group", other.object.get("err").?.object.get("code").?.string);
    const forged = try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{{\"$function\":[\"s\",\"x\",\"bm9wZQ==\"]}}}}", .{12});
    try std.testing.expectEqualStrings("invalid value", forged.object.get("err").?.object.get("code").?.string);
}

test "restore reads an optional boolean keepMailbox" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":false}}", .{2}));
    const save = (try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{3}))).object.get("save").?.object.get("$bytes").?.string;
    const bad = try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"h\",\"name\":\"h\",\"save\":{{\"$bytes\":\"{s}\"}},\"libraries\":[],\"mismatch\":\"reload changed\",\"keepMailbox\":\"yes\",\"trace\":false}}", .{ 4, save });
    try std.testing.expectEqualStrings("invalid value", bad.object.get("err").?.object.get("code").?.string);
    _ = try okOf(try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"h\",\"name\":\"h\",\"save\":{{\"$bytes\":\"{s}\"}},\"libraries\":[],\"mismatch\":\"reload changed\",\"keepMailbox\":true,\"trace\":false}}", .{ 5, save }));
}

test "a restored Group refuses a Function Value token from before the restore, even under its old handle" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":false}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"script variable kept = nothing\\non make n\\n  put given x: x + n into kept\\n  return kept\\nend make\\n\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"make\",\"args\":[5]}}}}", .{4}));
    const made = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{5}));
    var fn_json: std.Io.Writer.Allocating = .init(gpa);
    defer fn_json.deinit();
    try fn_json.writer.print("{f}", .{std.json.fmt(made.object.get("result").?, .{})});
    const save = (try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{6}))).object.get("save").?.object.get("$bytes").?.string;
    _ = try okOf(try c.send("{{\"m\":\"drop-group\",\"ref\":{d},\"group\":\"g\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"save\":{{\"$bytes\":\"{s}\"}},\"libraries\":[],\"mismatch\":\"reject\",\"trace\":false}}", .{ 8, save }));
    const stale = try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{s},\"args\":[3]}}", .{ 9, fn_json.written() });
    try std.testing.expectEqualStrings("wrong group", stale.object.get("err").?.object.get("code").?.string);
    // The restored value, written again, is this instance's and calls.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"make\",\"args\":[7]}}}}", .{10}));
    const again = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}}", .{11}));
    var fresh: std.Io.Writer.Allocating = .init(gpa);
    defer fresh.deinit();
    try fresh.writer.print("{f}", .{std.json.fmt(again.object.get("result").?, .{})});
    _ = try okOf(try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{s},\"args\":[3]}}", .{ 12, fresh.written() }));
    const called = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:02Z\"}}", .{13}));
    try std.testing.expectEqual(@as(i64, 10), called.object.get("result").?.integer);
}

test "Function error during retains the original opaque token and arguments" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\"}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"script variable caught\\non make n\\n return given x\\n  throw {{code: \\\"mine\\\", value: n + x}}\\n end given\\nend make\\non error e, during msg\\n put msg into caught\\nend error\\n\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"make\",\"args\":[11]}}}}", .{3}));
    const made = (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{4}))).object.get("result").?;
    const fn_json = try std.fmt.allocPrint(c.arena.allocator(), "{f}", .{std.json.fmt(made, .{})});
    _ = try okOf(try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{s},\"args\":[7]}}", .{ 5, fn_json }));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6}));
    const view = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{7}));
    const caught = view.object.get("scripts").?.array.items[0].object.get("vars").?.array.items[0].array.items[1];
    try std.testing.expectEqual(@as(usize, 2), caught.object.count());
    const retained = caught.object.get("fn") orelse return unexpected(caught);
    try std.testing.expectEqualStrings(made.object.get("$function").?.array.items[2].string, retained.object.get("$function").?.array.items[2].string);
    try std.testing.expectEqual(@as(i64, 7), caught.object.get("args").?.array.items[0].integer);
    // The field is still a callable token, rather than a reconstructed display.
    const retained_json = try std.fmt.allocPrint(c.arena.allocator(), "{f}", .{std.json.fmt(retained, .{})});
    _ = try okOf(try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{s},\"args\":[7]}}", .{ 8, retained_json }));
    const failed = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{9}));
    try std.testing.expectEqualStrings("errored", failed.object.get("outcome").?.string);
    try std.testing.expectEqual(@as(i64, 18), failed.object.get("error").?.object.get("value").?.integer);
}

test "core-message-v1 marks Core-raised error maps as $coreError" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\"}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on raised\\n try\\n return 1 / 0\\n catch e\\n return e\\n end try\\nend raised\\non thrown\\n return {{code: \\\"x\\\", message: \\\"mine\\\"}}\\nend thrown\\non echo x\\n return x\\nend echo\"}}", .{2}));
    const raised = "{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"raised\"}}}}";
    const pump = "{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}";
    _ = try okOf(try c.send(raised, .{3}));
    const plain = (try runEnd(try c.send(pump, .{4}))).object.get("result").?;
    try std.testing.expectEqualStrings("division by zero", plain.object.get("code").?.string);
    try std.testing.expect(plain.object.get("message") != null);
    const unnegotiated = try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"echo\",\"args\":[{{\"$coreError\":[[\"code\",\"x\"],[\"message\",\"m\"]]}}]}}}}", .{5});
    try std.testing.expect(unnegotiated.object.get("err") != null);
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"core-message-v1\"]}}", .{6}));
    _ = try okOf(try c.send(raised, .{7}));
    const marked = (try runEnd(try c.send(pump, .{8}))).object.get("result").?.object.get("$coreError").?.array.items;
    try std.testing.expectEqualStrings("code", marked[0].array.items[0].string);
    try std.testing.expectEqualStrings("division by zero", marked[0].array.items[1].string);
    // A Script's own `message` is data, so its map stays plain.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"thrown\"}}}}", .{9}));
    const own = (try runEnd(try c.send(pump, .{10}))).object.get("result").?;
    try std.testing.expectEqualStrings("mine", own.object.get("message").?.string);
    // The mark survives the Host sending the map back.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"echo\",\"args\":[{{\"$coreError\":[[\"code\",\"x\"],[\"message\",\"m\"]]}}]}}}}", .{11}));
    const echoed = (try runEnd(try c.send(pump, .{12}))).object.get("result").?;
    try std.testing.expect(echoed.object.get("$coreError") != null);
    // A `$coreError` without a text `message` is refused.
    const bare = try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"echo\",\"args\":[{{\"$coreError\":[[\"code\",\"x\"]]}}]}}}}", .{13});
    try std.testing.expect(bare.object.get("err") != null);
}

test "function-metadata-v1 adds names and arities without changing opaque tokens" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\"}}", .{1}));
    // The last Lambda captures a Function, so its token must also stay stable
    // when metadata is enabled for nested Function Values.
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"script variable fs\\nfunction double n, m = 1\\n return n * 2\\nend double\\non make\\n put double into f\\n put [f, given [x, y], z: x + y + z, given: 1, given n: f(n)] into fs\\n return fs\\nend make\\non echo x\\n return x\\nend echo\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"make\"}}}}", .{3}));
    const legacy = (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{4}))).object.get("result").?.array.items;
    const unnegotiated = try c.send("{{\"m\":\"script-units\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\"}}", .{40});
    try std.testing.expectEqualStrings("protocol error", try errKind(unnegotiated));
    const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"function-metadata-v1\"]}}", .{5}));
    var advertised = false;
    for (hello.object.get("features").?.array.items) |f| {
        if (std.mem.eql(u8, f.string, "function-metadata-v1")) advertised = true;
    }
    try std.testing.expect(advertised);
    const sources = try okOf(try c.send("{{\"m\":\"script-units\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\"}}", .{41}));
    try std.testing.expect(sources.object.get("trace") == null);
    const units = sources.object.get("units").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), units.len);
    try std.testing.expectEqualStrings("s", units[0].object.get("name").?.string);
    try std.testing.expect(std.mem.indexOf(u8, units[0].object.get("source").?.string, "function double") != null);
    const seen = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{6}));
    const functions = seen.object.get("scripts").?.array.items[0].object.get("vars").?.array.items[0].array.items[1].array.items;
    for (functions, legacy, 0..) |f, old, i| {
        const parts = f.object.get("$function").?.array.items;
        try std.testing.expectEqual(@as(usize, 7), parts.len);
        try std.testing.expectEqualStrings(units[0].object.get("identity").?.object.get("$bytes").?.string, parts[6].object.get("$bytes").?.string);
        try std.testing.expectEqualStrings(old.object.get("$function").?.array.items[2].string, parts[2].string);
        if (i == 0) {
            try std.testing.expectEqualStrings("double", parts[3].string);
        } else try std.testing.expect(parts[3] == .null);
        try std.testing.expectEqual(([_]i64{ 1, 2, 0, 1 })[i], parts[4].integer);
        try std.testing.expectEqual(([_]i64{ 2, 2, 0, 1 })[i], parts[5].integer);
    }
    var json: std.Io.Writer.Allocating = .init(std.testing.allocator);
    defer json.deinit();
    try json.writer.print("{f}", .{std.json.fmt(functions[0], .{})});
    // Both the original three-item form and the extended form remain valid
    // Host inputs.
    _ = try okOf(try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{s},\"args\":[3]}}", .{ 7, json.written() }));
    const called = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8}));
    try std.testing.expectEqual(@as(i64, 6), called.object.get("result").?.integer);
    const token = legacy[0].object.get("$function").?.array.items[2].string;
    _ = try okOf(try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{{\"$function\":[\"s\",\"ignored\",\"{s}\"]}},\"args\":[3]}}", .{ 9, token }));
    const original = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10}));
    try std.testing.expectEqual(@as(i64, 6), original.object.get("result").?.integer);
    // Returned metadata cannot change the Function identified by a token.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"echo\",\"args\":[{{\"$function\":[\"s\",\"ignored\",\"{s}\",null,0,0]}}]}}}}", .{ 11, token }));
    const echoed = (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{12}))).object.get("result").?.object.get("$function").?.array.items;
    try std.testing.expectEqualStrings("double", echoed[3].string);
    try std.testing.expectEqual(@as(i64, 1), echoed[4].integer);
    try std.testing.expectEqual(@as(i64, 2), echoed[5].integer);
    for ([_][]const u8{ "true,1,1", "null,-1,1", "null,2,1", "null,1.5,2", "null,1,1,1" }) |metadata| {
        const refused = try c.send("{{\"m\":\"call\",\"ref\":{d},\"group\":\"g\",\"fn\":{{\"$function\":[\"s\",\"ignored\",\"{s}\",{s}]}}}}", .{ 13, token, metadata });
        try std.testing.expectEqualStrings("invalid value", refused.object.get("err").?.object.get("code").?.string);
    }
}

test "a Host Command's `command` flag is declared, validated and called through frames" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{0}));
    // Only a Boolean, and never on a Reserved Word.
    for ([_][]const u8{ "{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\",\"command\":\"yes\"}", "{\"name\":\"if\",\"mode\":\"immediate\",\"result\":\"number\",\"command\":true}" }) |op| {
        const refused = try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"bad\",\"ops\":[{s}]}}", .{ 1, op });
        try std.testing.expectEqualStrings("invalid value", refused.object.get("err").?.object.get("code").?.string);
    }
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\",\"command\":true}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go\\n read\\n return it\\nend go\"}}", .{ 4, grant.object.get("grant").?.integer }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
    _ = pumped.object.get("need") orelse return unexpected(pumped);
    const end = try runEnd(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"result\":7}}", .{}));
    try std.testing.expectEqual(@as(i64, 7), end.object.get("result").?.integer);
    // A Library resolves it against its declarations, which carry the flag.
    const frame = "{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"{s}\",\"version\":\"1\",\"source\":\"function f\\n  read\\n  return it\\nend f\\n\",\"declarations\":{{\"api\":{{\"read\":{{\"mode\":\"immediate\",\"command\":{s}}}}}}}}}";
    _ = try okOf(try c.send(frame, .{ 7, "util", "true" }));
    const bad = try c.send(frame, .{ 8, "other", "1" });
    try std.testing.expectEqualStrings("invalid value", bad.object.get("err").?.object.get("code").?.string);
}

test "Argument Labels are declared, validated and checked through frames (ADR 0115)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{0}));
    // Only a list of Argument Label words, one per argument after the first.
    for ([_][]const u8{ "\"to\"", "[\"to\",\"by\"]", "[\"otherwise\"]", "[\"if\"]", "[1]", "[\"a b\"]" }) |labels| {
        const refused = try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"bad\",\"ops\":[{{\"name\":\"move\",\"mode\":\"immediate\",\"args\":[\"text\",\"text\"],\"result\":\"text\",\"labels\":{s}}}]}}", .{ 1, labels });
        try std.testing.expectEqualStrings("invalid value", refused.object.get("err").?.object.get("code").?.string);
    }
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"none\",\"ops\":[{{\"name\":\"move\",\"mode\":\"immediate\",\"args\":[\"text\",\"text\"],\"result\":\"text\",\"labels\":[]}}]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"world\",\"ops\":[{{\"name\":\"move\",\"mode\":\"immediate\",\"args\":[\"text\",\"text\"],\"result\":\"text\",\"labels\":[\"to\"]}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"world\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    const broken = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"bad\",\"grants\":{{\"world\":{d}}},\"source\":\"on go\\n  ask world to move 1 at \\\"b\\\"\\nend go\"}}", .{ 4, grant });
    const diagnostics = broken.object.get("err").?.object.get("diagnostics").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), diagnostics.len);
    try std.testing.expectEqualStrings("wrong argument", diagnostics[0].object.get("code").?.string);
    try std.testing.expectEqualStrings("wrong labels", diagnostics[1].object.get("code").?.string);
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"world\":{d}}},\"source\":\"on go\\n  ask world to move \\\"a\\\" to \\\"b\\\"\\n  return it\\nend go\"}}", .{ 5, grant }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{6}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{7});
    // The op need is positional, as for `move "a", "b"`.
    const need = pumped.object.get("need") orelse return unexpected(pumped);
    try std.testing.expectEqual(@as(usize, 2), need.object.get("args").?.array.items.len);
    const end = try runEnd(try c.sendRef(7, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":7,\"result\":\"moved\"}}", .{}));
    try std.testing.expectEqualStrings("moved", end.object.get("result").?.string);
    // A Library is checked against its declarations' labels, and they must
    // be valid.
    const frame = "{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"{s}\",\"version\":\"1\",\"source\":\"on route a, b\\n  ask world to move a to b\\n  return it\\nend route\\n\",\"declarations\":{{\"world\":{{\"move\":{{\"mode\":\"immediate\",\"args\":[\"text\",\"text\"],\"labels\":{s}}}}}}}}}";
    _ = try okOf(try c.send(frame, .{ 8, "router", "[\"to\"]" }));
    const refused = try c.send(frame, .{ 9, "other", "[\"toward\"]" });
    try std.testing.expect(refused.object.get("err").?.object.get("diagnostics").?.array.items.len == 1);
    const invalid = try c.send(frame, .{ 10, "third", "[\"otherwise\"]" });
    try std.testing.expectEqualStrings("invalid value", invalid.object.get("err").?.object.get("code").?.string);
}

test "the Ask Word is declared, validated and checked through frames (ADR 0185)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{0}));
    // Only "for", and only where a call asks.
    for ([_][]const u8{ "\"to\"", "\"For\"", "true", "[\"for\"]" }) |ask| {
        const refused = try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"bad\",\"ops\":[{{\"name\":\"now\",\"mode\":\"immediate\",\"ask\":{s},\"result\":\"number\"}}]}}", .{ 1, ask });
        try std.testing.expectEqualStrings("invalid value", refused.object.get("err").?.object.get("code").?.string);
    }
    const told = try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"bad\",\"ops\":[{{\"name\":\"log\",\"mode\":\"fire-and-forget\",\"ask\":\"for\"}}]}}", .{1});
    try std.testing.expectEqualStrings("invalid value", told.object.get("err").?.object.get("code").?.string);
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"clock\",\"ops\":[{{\"name\":\"now\",\"mode\":\"immediate\",\"ask\":\"for\",\"result\":\"number\"}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"clock\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    const broken = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"bad\",\"grants\":{{\"clock\":{d}}},\"source\":\"on go\\n  ask clock to now\\nend go\"}}", .{ 4, grant });
    const diagnostics = broken.object.get("err").?.object.get("diagnostics").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), diagnostics.len);
    try std.testing.expectEqualStrings("wrong ask word", diagnostics[0].object.get("code").?.string);
    try std.testing.expectEqual(@as(i64, 13), diagnostics[0].object.get("col").?.integer);
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"clock\":{d}}},\"source\":\"on go\\n  ask clock for now\\n  return it\\nend go\"}}", .{ 5, grant }));
    // A Library is checked against its declarations' Ask Word, which must
    // be "for" when given.
    const frame = "{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"{s}\",\"version\":\"1\",\"source\":\"function f\\n  ask clock for now\\n  return it\\nend f\\n\",\"declarations\":{{\"clock\":{{\"now\":{{\"mode\":\"immediate\"{s}}}}}}}}}";
    _ = try okOf(try c.send(frame, .{ 8, "util", ",\"ask\":\"for\"" }));
    const refused = try c.send(frame, .{ 9, "other", "" });
    const lib_diagnostics = refused.object.get("err").?.object.get("diagnostics").?.array.items;
    try std.testing.expectEqualStrings("wrong ask word", lib_diagnostics[0].object.get("code").?.string);
    const invalid = try c.send(frame, .{ 10, "third", ",\"ask\":\"to\"" });
    try std.testing.expectEqualStrings("invalid value", invalid.object.get("err").?.object.get("code").?.string);
}

test "a use line reports each diagnostic of a Library call, naming its site (#2395)" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{0}));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"feed\",\"ops\":[{{\"name\":\"post\",\"mode\":\"fire-and-forget\",\"args\":[\"text\"]}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"feed\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    // Compiled against a `post` it asks for with no argument.
    const news = try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"news\",\"version\":\"1\",\"declarations\":{{\"feed\":{{\"post\":{{\"mode\":\"immediate\",\"ask\":\"for\",\"args\":[]}}}}}},\"source\":\"on share\\n  ask feed for post\\nend share\\n\\non again\\n  ask feed for post\\nend again\\n\"}}", .{3}));
    const id = news.object.get("identity").?.object.get("$bytes").?.string;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 5, id }));
    const broken = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"feed\":{d}}},\"source\":\"\\nuse share from news\"}}", .{ 6, grant });
    const diagnostics = broken.object.get("err").?.object.get("diagnostics").?.array.items;
    // Each call is both `wrong argument count` and `wrong mode`, in the
    // catalogue's order at the one position.
    const expected = [_][2][]const u8{
        .{ "wrong argument count", "wrong argument count: feed.post at news:2:3" },
        .{ "wrong argument count", "wrong argument count: feed.post at news:6:3" },
        .{ "wrong mode", "wrong mode: feed.post at news:2:3" },
        .{ "wrong mode", "wrong mode: feed.post at news:6:3" },
    };
    try std.testing.expectEqual(expected.len, diagnostics.len);
    for (expected, diagnostics) |e, d| {
        try std.testing.expectEqualStrings(e[0], d.object.get("code").?.string);
        try std.testing.expectEqualStrings(e[1], d.object.get("message").?.string);
        try std.testing.expectEqual(@as(i64, 2), d.object.get("line").?.integer);
        try std.testing.expectEqual(@as(i64, 1), d.object.get("col").?.integer);
    }
    // Each literal argument that breaks its Shape is a diagnostic of its own.
    const pair = try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"pair\",\"version\":\"1\",\"declarations\":{{\"feed\":{{\"post\":{{\"mode\":\"fire-and-forget\",\"args\":[\"number\",\"number\"]}}}}}},\"source\":\"on both\\n  tell feed to post 1, 2\\nend both\\n\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 8, pair.object.get("identity").?.object.get("$bytes").?.string }));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"duo\",\"ops\":[{{\"name\":\"post\",\"mode\":\"fire-and-forget\",\"args\":[\"text\",\"text\"]}}]}}", .{9}));
    const duo = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"duo\",\"ops\":\"all\"}}", .{9}))).object.get("grant").?.integer;
    const shapes = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"t\",\"grants\":{{\"feed\":{d}}},\"source\":\"use both from pair\"}}", .{ 9, duo });
    const wrong = shapes.object.get("err").?.object.get("diagnostics").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), wrong.len);
    for (wrong) |d| try std.testing.expectEqualStrings("wrong argument: feed.post at pair:2:3", d.object.get("message").?.string);
    // A call is named before a call inside its Lambda argument: source order.
    const outer = try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"outer\",\"version\":\"1\",\"declarations\":{{\"feed\":{{\"post\":{{\"mode\":\"fire-and-forget\",\"args\":[\"any\"]}}}}}},\"source\":\"on wrap\\n  tell feed to post given\\n    tell feed to post 1\\n  end given\\nend wrap\\n\"}}", .{10}));
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 11, outer.object.get("identity").?.object.get("$bytes").?.string }));
    const bare = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"u\",\"source\":\"use wrap from outer\"}}", .{12});
    const missing = bare.object.get("err").?.object.get("diagnostics").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), missing.len);
    try std.testing.expectEqualStrings("missing grant: feed.post at outer:2:3", missing[0].object.get("message").?.string);
}

test "export-manifest writes the Host Manifest's bytes, the same each time" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"double\",\"mode\":\"immediate\",\"args\":[\"number\"],\"result\":\"number\",\"description\":\"Doubles.\"}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"room\",\"props\":[]}}", .{3}));
    const lib = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"util\",\"version\":\"1\",\"source\":\"function one\\n  return 1\\nend one\\n\"}}", .{4}))).object.get("identity").?.object.get("$bytes").?.string;
    const frame = "{{\"m\":\"export-manifest\",\"ref\":{d},\"kind\":\"door\",\"version\":\"2\",\"grants\":{{\"api\":{d}}},\"libraries\":[{{\"$bytes\":\"{s}\"}}],\"messages\":[{{\"name\":\"open\",\"args\":[\"text\"],\"receivers\":[\"room\"],\"description\":\"Opens the door.\",\"examples\":[\"open \\\"now\\\"\"]}}],\"objectKinds\":[\"room\"],\"objects\":{{\"here\":\"room\"}},\"ownerKind\":\"room\"}}";
    const first = (try okOf(try c.send(frame, .{ 5, grant, lib }))).object.get("manifest").?.object.get("$bytes").?.string;
    const second = (try okOf(try c.send(frame, .{ 6, grant, lib }))).object.get("manifest").?.object.get("$bytes").?.string;
    try std.testing.expectEqualStrings(first, second);
    const codec = std.base64.standard.Decoder;
    const raw = try gpa.alloc(u8, try codec.calcSizeForSlice(first));
    defer gpa.free(raw);
    try codec.decode(raw, first);
    const manifest = try std.json.parseFromSlice(Json, gpa, raw, .{});
    defer manifest.deinit();
    const m = manifest.value.object;
    try std.testing.expectEqualStrings("door", m.get("kind").?.string);
    try std.testing.expectEqualStrings("2", m.get("version").?.string);
    try std.testing.expectEqualStrings("api", m.get("grants").?.array.items[0].object.get("name").?.string);
    try std.testing.expectEqualStrings("util", m.get("libraries").?.array.items[0].object.get("name").?.string);
    try std.testing.expectEqualStrings("open", m.get("messages").?.array.items[0].object.get("name").?.string);
    try std.testing.expectEqualStrings("room", m.get("objectKinds").?.array.items[0].object.get("name").?.string);
    try std.testing.expectEqualStrings("here", m.get("objects").?.array.items[0].object.get("name").?.string);
    try std.testing.expectEqualStrings("room", m.get("ownerKind").?.string);
    try std.testing.expect(std.mem.indexOf(u8, raw, "Doubles.") != null);
    const open = m.get("messages").?.array.items[0].object;
    try std.testing.expectEqualStrings("Opens the door.", open.get("description").?.string);
    try std.testing.expectEqualStrings("open \"now\"", open.get("examples").?.array.items[0].string);
    const unknown = try c.send("{{\"m\":\"export-manifest\",\"ref\":{d},\"kind\":\"door\",\"version\":\"2\",\"objectKinds\":[\"nowhere\"]}}", .{7});
    try std.testing.expectEqualStrings("host error", try errKind(unknown));
    const unlisted = try c.send("{{\"m\":\"export-manifest\",\"ref\":{d},\"kind\":\"door\",\"version\":\"2\",\"ownerKind\":\"room\"}}", .{8});
    try std.testing.expectEqualStrings("host error", try errKind(unlisted));
}

test "standard-capability: the Core answers clock, and console reaches the Host as op needs" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    // Every Operation needs its cost.
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"standard-capability\",\"ref\":{d},\"name\":\"console\",\"costs\":{{\"write\":{{\"fuel\":1}}}}}}", .{1})));
    _ = try okOf(try c.send("{{\"m\":\"standard-capability\",\"ref\":{d},\"name\":\"clock\",\"costs\":{{\"now\":{{\"fuel\":1}}}}}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"standard-capability\",\"ref\":{d},\"name\":\"console\",\"costs\":{{\"write\":{{\"fuel\":2}},\"read\":{{\"fuel\":2}}}}}}", .{3}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"standard-capability\",\"ref\":{d},\"name\":\"sqlite\",\"costs\":{{}}}}", .{4})));
    const clock = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"clock\",\"ops\":\"all\"}}", .{5}))).object.get("grant").?.integer;
    const console = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"console\",\"ops\":\"all\"}}", .{6}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"clock\":{d},\"console\":{d}}},\"source\":\"on go\\n  say \\\"hi\\\"\\n  ask clock for now\\n  return it\\nend go\\n\"}}", .{ 8, clock, console }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{9}));
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10});
    const need = pumped.object.get("need") orelse return unexpected(pumped);
    try std.testing.expectEqualStrings("console", need.object.get("capability").?.string);
    try std.testing.expectEqualStrings("write", need.object.get("operation").?.string);
    try std.testing.expectEqualStrings("hi", need.object.get("args").?.array.items[0].string);
    const mode = need.object.get("mode").?.string;
    const answer = if (std.mem.eql(u8, mode, "fire-and-forget")) "\"done\":true" else "\"result\":null";
    const done = try c.sendRef(10, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},{s}}}", .{ 10, answer });
    const end = try runEnd(done);
    try std.testing.expectEqualStrings("completed", end.object.get("outcome").?.string);
    try std.testing.expectEqualStrings("2026-10-10T12:00:00Z", end.object.get("result").?.object.get("$instant").?.string);
}

test "Segment lifecycle and scope abandonment reach the Host as effect and op needs, and a Stop's releases go first" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    // `capabilities/effect-completion`'s resource, with its release hook.
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"resource\",\"segmentLifecycle\":true,\"release\":true,\"ops\":[" ++
        "{{\"name\":\"open\",\"mode\":\"immediate\",\"result\":\"nothing\",\"cost\":{{\"fuel\":1}},\"scope\":{{\"opens\":\"file\",\"abandon\":\"close\"}},\"segmentBound\":true}}," ++
        "{{\"name\":\"close\",\"mode\":\"immediate\",\"result\":\"nothing\",\"cost\":{{\"fuel\":1}},\"scope\":{{\"closes\":\"file\"}},\"segmentBound\":true}}," ++
        "{{\"name\":\"write\",\"mode\":\"immediate\",\"result\":\"nothing\",\"cost\":{{\"fuel\":1}},\"segmentBound\":true}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"resource\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"r\":{d}}},\"source\":\"script variable count = 0\\non go\\nask r to open\\nask r to write\\nput 2 into count\\nend go\\n\"}}", .{ 4, grant }));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
    // begin, open, write, the automatic close, then commit.
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-02T00:00:00Z\"}}", .{6});
    var need = reply.object.get("need") orelse return unexpected(reply);
    try std.testing.expectEqualStrings("effect", need.object.get("m").?.string);
    try std.testing.expectEqualStrings("begin", need.object.get("phase").?.string);
    try std.testing.expectEqualStrings("r", need.object.get("grants").?.array.items[0].string);
    // An effect need takes only an effect-result.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}", .{6})));
    reply = try c.sendRef(6, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}", .{6});
    for ([_][]const u8{ "open", "write", "close" }) |op| {
        need = reply.object.get("need") orelse return unexpected(reply);
        try std.testing.expectEqualStrings("op", need.object.get("m").?.string);
        try std.testing.expectEqualStrings(op, need.object.get("operation").?.string);
        try std.testing.expectEqual(std.mem.eql(u8, op, "close"), need.object.get("automatic").?.bool);
        reply = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}", .{6});
    }
    need = reply.object.get("need") orelse return unexpected(reply);
    try std.testing.expectEqualStrings("commit", need.object.get("phase").?.string);
    const done = try okOf(try c.sendRef(6, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}", .{6}));
    // The Trace is the corpus case's, byte for byte.
    const expected = [_][]const u8{
        "effect s/r1.s1 grant=r phase=begin status=ok",
        "call s/r1.c1 op=r.open args=[] result=nothing",
        "scope s/r1.c1 grant=r name=file action=opened",
        "call s/r1.c2 op=r.write args=[] result=nothing",
        "call s/r1.c3 op=r.close args=[] result=nothing automatic=yes",
        "scope s/r1.c3 grant=r name=file action=abandoned",
        "effect s/r1.s1 grant=r phase=commit status=ok",
        "seg s/r1 start delivery=d1 handler=go clause=1 fuel=36 alloc=16 state=16 end=return",
        "run s/r1 outcome=completed delivery=d1 handler=go fuel=36 alloc=16",
        "pumped state=idle fuel=36",
    };
    var seen: std.ArrayList([]const u8) = .empty;
    defer seen.deinit(gpa);
    for (done.object.get("trace").?.array.items) |line| if (!std.mem.startsWith(u8, line.string, ">")) try seen.append(gpa, line.string);
    try std.testing.expectEqual(expected.len, seen.items.len);
    for (expected, seen.items) |want, got| try std.testing.expectEqualStrings(want, got);
    // A Stop releases the Grant before the Pump's reply.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"done\"}}", .{7}));
    reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-02T00:00:01Z\"}}", .{8});
    need = reply.object.get("need") orelse return unexpected(reply);
    try std.testing.expectEqualStrings("release", need.object.get("m").?.string);
    try std.testing.expectEqualStrings("r", need.object.get("grant").?.string);
    try std.testing.expectEqualStrings("stop", need.object.get("reason").?.string);
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{9})));
    const stopped = try okOf(try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":{d}}}", .{8}));
    var stop_seen = false;
    for (stopped.object.get("reports").?.array.items) |r| {
        if (std.mem.eql(u8, "stop", r.object.get("kind").?.string)) stop_seen = true;
    }
    try std.testing.expect(stop_seen);
}

test "a reload's lifecycle crossings reach the Host as needs before its reply" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    // `capabilities/effect-reload-carry`'s resource and Script.
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"resource\",\"segmentLifecycle\":true,\"ops\":[" ++
        "{{\"name\":\"open\",\"mode\":\"immediate\",\"result\":\"nothing\",\"cost\":{{\"fuel\":1}},\"scope\":{{\"opens\":\"file\",\"abandon\":\"close\"}},\"segmentBound\":true}}," ++
        "{{\"name\":\"close\",\"mode\":\"immediate\",\"result\":\"nothing\",\"cost\":{{\"fuel\":1}},\"scope\":{{\"closes\":\"file\"}},\"segmentBound\":true}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"resource\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"r\":{d}}},\"source\":\"script variable count = 0\\non go\\nask r to open\\nput 2 into count\\nrepeat forever\\nend repeat\\nend go\\n\"}}", .{ 4, grant }));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
    // The Run opens its scope and is preempted mid-Segment.
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-02T00:00:00Z\",\"fuelSlice\":40}}", .{6});
    reply = try c.sendRef(6, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}", .{6});
    const sliced = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}", .{6}));
    try std.testing.expectEqualStrings("sliced", sliced.object.get("state").?.string);
    // Reloading it abandons the scope and rolls the Segment back first.
    reply = try c.send("{{\"m\":\"reload\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"carry\":\"carry variables\",\"source\":\"script variable count = 0\\non go\\nreturn count\\nend go\"}}", .{7});
    var need = reply.object.get("need") orelse return unexpected(reply);
    try std.testing.expectEqualStrings("close", need.object.get("operation").?.string);
    try std.testing.expect(need.object.get("automatic").?.bool);
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{8})));
    reply = try c.sendRef(7, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}", .{7});
    need = reply.object.get("need") orelse return unexpected(reply);
    try std.testing.expectEqualStrings("effect", need.object.get("m").?.string);
    try std.testing.expectEqualStrings("rollback", need.object.get("phase").?.string);
    const reloaded = try okOf(try c.sendRef(7, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}", .{7}));
    try std.testing.expect(reloaded.object.get("reports").? == .array);
    // The Trace is the corpus case's from the abandonment to the stop.
    const expected = [_][]const u8{
        "call s/r1.c2 op=r.close args=[] result=nothing automatic=yes",
        "scope s/r1.c2 grant=r name=file action=abandoned",
        "effect s/r1.s1 grant=r phase=rollback status=ok",
        "stopped s reason=\"reload\" discarded=[s/r1]",
    };
    var seen: std.ArrayList([]const u8) = .empty;
    defer seen.deinit(gpa);
    for (reloaded.object.get("trace").?.array.items) |line| if (!std.mem.startsWith(u8, line.string, ">")) try seen.append(gpa, line.string);
    try std.testing.expectEqual(expected.len, seen.items.len);
    for (expected, seen.items) |want, got| try std.testing.expectEqualStrings(want, got);
    // The new code runs, its Variable carried.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{9}));
    try std.testing.expectEqual(@as(i64, 0), (try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-02T00:00:00Z\"}}", .{10}))).object.get("result").?.integer);
}

test "Library replacement finishes after the importer's release hook" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"release\":true,\"ops\":[{{\"name\":\"touch\",\"mode\":\"immediate\",\"result\":\"nothing\"}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    const old = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"user\",\"source\":\"function one\\nreturn 1\\nend one\\n\"}}", .{3}))).object.get("identity").?.object.get("$bytes").?.string;
    const fresh = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"user\",\"source\":\"function one\\nreturn 2\\nend one\\n\"}}", .{4}))).object.get("identity").?.object.get("$bytes").?.string;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 6, old }));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"use one from user\\non go\\nask api to touch\\nreturn one()\\nend go\\n\"}}", .{ 7, grant }));
    const reply = try c.send("{{\"m\":\"replace-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}},\"carry\":\"reset variables\"}}", .{ 8, fresh });
    try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
    try std.testing.expectEqualStrings("reload", reply.object.get("need").?.object.get("reason").?.string);
    const done = try okOf(try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":{d}}}", .{8}));
    try std.testing.expect(done.object.get("reports").? == .array);
    // The importer was reloaded against the new Library, not left stopped.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{9}));
    var pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10});
    try std.testing.expectEqualStrings("touch", pumped.object.get("need").?.object.get("operation").?.string);
    pumped = try c.sendRef(10, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}", .{10});
    try std.testing.expectEqual(@as(i64, 2), (try runEnd(pumped)).object.get("result").?.integer);
}

test "fatal Library replacement waits for release and returns effect state unknown" {
    for ([_][]const u8{ "failed", "unknown" }) |status| {
        const s = Session.init(std.testing.allocator).?;
        defer s.deinit();
        var c = Client.init(s);
        defer c.deinit();
        _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"resource\",\"segmentLifecycle\":true,\"release\":true,\"ops\":[{{\"name\":\"write\",\"mode\":\"immediate\",\"result\":\"nothing\",\"segmentBound\":true}}]}}", .{1}));
        const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"resource\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
        const old = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"user\",\"source\":\"function one\\nreturn 1\\nend one\\n\"}}", .{3}))).object.get("identity").?.object.get("$bytes").?.string;
        const fresh = (try okOf(try c.send("{{\"m\":\"compile-library\",\"ref\":{d},\"name\":\"user\",\"source\":\"function one\\nreturn 2\\nend one\\n\"}}", .{4}))).object.get("identity").?.object.get("$bytes").?.string;
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{5}));
        _ = try okOf(try c.send("{{\"m\":\"add-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}}}}", .{ 6, old }));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"r\":{d}}},\"source\":\"use one from user\\non go\\nask r to write\\nrepeat forever\\nend repeat\\nend go\\n\"}}", .{ 7, grant }));
        _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{8}));
        var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-02T00:00:00Z\",\"fuelSlice\":40}}", .{9});
        try std.testing.expectEqualStrings("begin", reply.object.get("need").?.object.get("phase").?.string);
        reply = try c.sendRef(9, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}", .{9});
        try std.testing.expectEqualStrings("write", reply.object.get("need").?.object.get("operation").?.string);
        _ = try okOf(try c.sendRef(9, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}", .{9}));
        reply = try c.send("{{\"m\":\"replace-library\",\"ref\":{d},\"group\":\"g\",\"identity\":{{\"$bytes\":\"{s}\"}},\"carry\":\"carry variables\"}}", .{ 10, fresh });
        try std.testing.expectEqualStrings("rollback", reply.object.get("need").?.object.get("phase").?.string);
        reply = try c.sendRef(10, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"{s}\"}}", .{ 10, status });
        try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
        const failed = try c.sendRef(10, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":{d}}}", .{10});
        try std.testing.expectEqualStrings("host error", try errKind(failed));
        try std.testing.expectEqualStrings("effect state unknown", failed.object.get("err").?.object.get("code").?.string);
        // The Group keeps its original Library; replacement did not succeed.
        try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"next\",\"source\":\"on go\\nend go\\n\"}}", .{11})));
    }
}

test "store reaches the Host as op and effect needs, its Trace the corpus case's" {
    const gpa = std.testing.allocator;
    const io = std.testing.io;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    // `capabilities/standard-store`, answered as its stubs are.
    const source = try std.Io.Dir.cwd().readFileAlloc(io, "../../corpus/capabilities/standard-store/s.talk", gpa, .unlimited);
    defer gpa.free(source);
    var source_json: std.Io.Writer.Allocating = .init(gpa);
    defer source_json.deinit();
    try std.json.Stringify.value(source, .{}, &source_json.writer);
    _ = try okOf(try c.send("{{\"m\":\"standard-capability\",\"ref\":{d},\"name\":\"store\",\"costs\":{{\"watch\":{{\"fuel\":4}},\"unwatch\":{{\"fuel\":2}},\"get\":{{\"fuel\":2}},\"keys\":{{\"fuel\":2}},\"set\":{{\"fuel\":4}},\"delete\":{{\"fuel\":4}},\"increment\":{{\"fuel\":4}},\"swap\":{{\"fuel\":4,\"alloc\":3}}}}}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"store\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"st\":{d}}},\"source\":{s}}}", .{ 4, grant, source_json.written() }));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"save\",\"args\":[\"ann\",9]}}}}", .{5}));
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-07T12:00:00Z\"}}", .{6});
    const answers = [_]struct { need: []const u8, answer: []const u8 }{
        .{ .need = "get", .answer = "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":7}}" },
        .{ .need = "begin", .answer = "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}" },
        .{ .need = "set", .answer = "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":null}}" },
        .{ .need = "increment", .answer = "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":1}}" },
        .{ .need = "increment", .answer = "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":{{\"$quantity\":[\"2.5\",\"km\"]}}}}" },
        .{ .need = "swap", .answer = "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"result\":true}}" },
        .{ .need = "commit", .answer = "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":{d},\"status\":\"ok\"}}" },
    };
    inline for (answers) |step| {
        const need = reply.object.get("need") orelse return unexpected(reply);
        const named = need.object.get("operation") orelse need.object.get("phase").?;
        try std.testing.expectEqualStrings(step.need, named.string);
        reply = try c.sendRef(6, step.answer, .{6});
    }
    const done = try okOf(reply);
    const expected = [_][]const u8{
        "call s/r1.c1 op=st.get args=[\"best\", 0] result=7",
        "effect s/r1.s1 grant=st phase=begin status=ok",
        "call s/r1.c2 op=st.set args=[\"best\", 9] result=nothing",
        "call s/r1.c3 op=st.increment args=[\"plays\"] result=1",
        "call s/r1.c4 op=st.increment args=[\"distance\", 2.5 km] result=2.5 km",
        "call s/r1.c5 op=st.swap args=[\"first\", nothing, \"ann\"] result=true",
        "effect s/r1.s1 grant=st phase=commit status=ok",
        "seg s/r1 start delivery=d1 handler=save clause=1 fuel=103 alloc=75 state=8 end=return",
        "run s/r1 outcome=completed delivery=d1 handler=save fuel=103 alloc=75",
        "pumped state=idle fuel=103",
    };
    var seen: std.ArrayList([]const u8) = .empty;
    defer seen.deinit(gpa);
    for (done.object.get("trace").?.array.items) |line| if (!std.mem.startsWith(u8, line.string, ">")) try seen.append(gpa, line.string);
    try std.testing.expectEqual(expected.len, seen.items.len);
    for (expected, seen.items) |want, got| try std.testing.expectEqualStrings(want, got);
    // Its release hook reaches the Host as a stop releases the Grant.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"done\"}}", .{7}));
    reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-07T12:00:01Z\"}}", .{8});
    const release = reply.object.get("need") orelse return unexpected(reply);
    try std.testing.expectEqualStrings("release", release.object.get("m").?.string);
    try std.testing.expectEqualStrings("st", release.object.get("grant").?.string);
    _ = try okOf(try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":{d}}}", .{8}));
}

test "hello opt-in publishes abandonment on release before a held final reply" {
    for ([_]bool{ false, true }) |early| {
        const session_instance = Session.init(std.testing.allocator).?;
        defer session_instance.deinit();
        var c = Client.init(session_instance);
        defer c.deinit();
        // A refused feature list must not partially enable its valid prefix.
        const refused = try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"abandoned-before-needs-v1\",\"unknown\"]}}", .{0});
        try std.testing.expectEqualStrings("protocol error", try errKind(refused));
        if (early) {
            const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"abandoned-before-needs-v1\"]}}", .{0}));
            var advertised = false;
            for (hello.object.get("features").?.array.items) |feature| if (std.mem.eql(u8, feature.string, "abandoned-before-needs-v1")) {
                advertised = true;
            };
            try std.testing.expect(advertised);
            // Version refresh does not revoke an already activated feature.
            _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{0}));
        }
        const defined = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"release\":true,\"ops\":[{{\"name\":\"read\",\"mode\":\"suspending\",\"result\":\"number\"}}]}}", .{1}));
        _ = defined;
        const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
        const created = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
        _ = created;
        const loaded = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go\\n ask api to read and wait\\nend go\"}}", .{ 4, grant.object.get("grant").?.integer }));
        _ = loaded;
        const requested = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
        _ = requested;
        const started = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T12:00:00Z\"}}", .{6});
        const call = started.object.get("need").?.object.get("call").?.string;
        _ = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"started\":true}}", .{}));
        const stopped = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"done\"}}", .{7}));
        _ = stopped;
        const releasing = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T12:00:00Z\"}}", .{8});
        try std.testing.expectEqualStrings("release", releasing.object.get("need").?.object.get("m").?.string);
        if (early) {
            const ids = releasing.object.get("abandoned").?.array.items;
            try std.testing.expectEqual(@as(usize, 1), ids.len);
            try std.testing.expectEqualStrings(call, ids[0].string);
        } else try std.testing.expect(releasing.object.get("abandoned") == null);
        const wrong = try c.sendRef(9, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":9}}", .{});
        try std.testing.expectEqualStrings("protocol error", try errKind(wrong));
        try std.testing.expect(wrong.object.get("abandoned") == null);
        const done = try okOf(try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":8}}", .{}));
        const final_ids = done.object.get("abandoned").?.array.items;
        try std.testing.expectEqual(@as(usize, if (early) 0 else 1), final_ids.len);
        if (!early) try std.testing.expectEqualStrings(call, final_ids[0].string);
    }
}

test "a started call the Core abandons is listed once in abandoned; an answered one never" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"suspending\",\"result\":\"number\",\"maxPending\":1000}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on fetch\\n  ask api to fetch and wait\\n  return it\\nend fetch\\n\"}}", .{ 4, grant }));
    // Two calls, both started.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"fetch\"}}}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"fetch\"}}}}", .{6}));
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{7});
    var calls: [2][]const u8 = undefined;
    for (&calls) |*id| {
        const need = reply.object.get("need") orelse return unexpected(reply);
        id.* = need.object.get("call").?.string;
        reply = try c.sendRef(7, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"started\":true}}", .{7});
    }
    try std.testing.expectEqual(@as(usize, 0), (try okOf(reply)).object.get("abandoned").?.array.items.len);
    // The second is answered; the first outlives its maxPending.
    _ = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"value\":1}}", .{ 8, calls[1] }));
    const timed_out = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:02Z\"}}", .{9}));
    const abandoned = timed_out.object.get("abandoned").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), abandoned.len);
    try std.testing.expectEqualStrings(calls[0], abandoned[0].string);
    // Listed once.
    const after = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:03Z\"}}", .{10}));
    try std.testing.expectEqual(@as(usize, 0), after.object.get("abandoned").?.array.items.len);
}

fn startMetered(c: *Client, immediate: bool) ![]const u8 {
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"{s}\",\"metering\":\"read-only\",\"result\":\"number\",\"maxPending\":5000}}]}}", .{ 1, if (immediate) "immediate" else "suspending" }));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"limits\":{{\"fuelPerRun\":1000}},\"source\":\"on fetch\\n  ask api to fetch{s}\\n  return it\\nend fetch\\n\"}}", .{ 4, grant.object.get("grant").?.integer, if (immediate) "" else " and wait" }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"fetch\"}}}}", .{5}));
    const reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{6});
    const call = reply.object.get("need").?.object.get("call").?.string;
    if (!immediate) _ = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"started\":true}}", .{6}));
    return call;
}
fn chargeReport(reply: Json) !Json {
    const ok = try okOf(reply);
    for (ok.object.get("reports").?.array.items) |r| if (std.mem.eql(u8, "charge result", r.object.get("kind").?.string)) return r;
    return unexpected(reply);
}

test "request-charge enqueues only; validates amounts and overlap; reports accepted, limit, inactive" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const call = try startMetered(&c, false);
    const saved = try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{7});
    try std.testing.expectEqualStrings("effects pending", saved.object.get("err").?.object.get("code").?.string);
    for ([_][]const u8{ "-1", "1.5", "9007199254740992", "null", "\"invalid\"" }) |fuel| {
        const invalid = try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"fuel\":{s}}}", .{ 8, call, fuel });
        try std.testing.expectEqualStrings("invalid value", invalid.object.get("err").?.object.get("code").?.string);
    }
    const enqueue = try okOf(try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"fuel\":19}}", .{ 9, call }));
    try std.testing.expectEqualStrings("q1", enqueue.object.get("request").?.string);
    const overlap = try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"fuel\":0}}", .{ 10, call });
    try std.testing.expectEqualStrings("invalid value", overlap.object.get("err").?.object.get("code").?.string);
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{11});
    const accepted = try chargeReport(pumped);
    try std.testing.expectEqualStrings("accepted", accepted.object.get("status").?.string);
    try std.testing.expectEqual(@as(i64, 19), accepted.object.get("fuel").?.integer);
    try std.testing.expectEqual(@as(i64, 19), (try okOf(pumped)).object.get("fuelUsed").?.integer);
    _ = try okOf(try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"fuel\":1000}}", .{ 12, call }));
    const refused = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{13});
    try std.testing.expectEqualStrings("limit", (try chargeReport(refused)).object.get("status").?.string);
    try std.testing.expectEqualStrings("limit fault", (try runEnd(refused)).object.get("outcome").?.string);
    try std.testing.expectEqual(@as(usize, 1), (try okOf(refused)).object.get("abandoned").?.array.items.len);
    for ((try okOf(refused)).object.get("trace").?.array.items) |line| try std.testing.expect(!std.mem.startsWith(u8, line.string, "seg "));
    _ = try okOf(try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"fuel\":3}}", .{ 14, call }));
    const inactive = try chargeReport(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{15}));
    try std.testing.expectEqualStrings("inactive", inactive.object.get("status").?.string);
    const unknown = try c.send("{{\"m\":\"request-charge\",\"ref\":{d},\"group\":\"g\",\"call\":\"never.c1\",\"fuel\":3}}", .{16});
    try std.testing.expectEqualStrings("unknown call", unknown.object.get("err").?.object.get("code").?.string);
    _ = try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{17}));
}

test "op-result limit overrides a supplied result and retains its charged prefix" {
    for ([_]i64{ 0, 23 }) |prefix| {
        const s = Session.init(std.testing.allocator).?;
        defer s.deinit();
        var c = Client.init(s);
        defer c.deinit();
        _ = try startMetered(&c, true);
        const reply = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"limit\":true,\"charged\":{d},\"result\":42}}", .{ 6, prefix });
        const end = try runEnd(reply);
        try std.testing.expectEqualStrings("limit fault", end.object.get("outcome").?.string);
        var refused_seen = false;
        for ((try okOf(reply)).object.get("trace").?.array.items) |line| if (std.mem.startsWith(u8, line.string, "call ")) {
            try std.testing.expect(std.mem.indexOf(u8, line.string, "charge-refused=yes") != null);
            try std.testing.expect(std.mem.indexOf(u8, line.string, "result=") == null);
            refused_seen = true;
        };
        try std.testing.expect(refused_seen);
    }
}

const crossing_test = @import("../machine/crossing_test.zig");

/// Compare native callback controls with wire inputs admitted while actual
/// Message Layer Operation and property needs are outstanding.
const CrossingScenario = enum { ordinary, cleanup, other_run };

fn crossingParity(crossing: crossing_test.Crossing, control: crossing_test.Control, result: crossing_test.Return, transported: bool, scenario: CrossingScenario) ![]u8 {
    const cleanup = scenario == .cleanup;
    const other_run = scenario == .other_run;
    const t = std.testing;
    const a = t.allocator;
    const s = Session.init(a).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"{s}\",\"result\":\"number\",\"cost\":{{\"fuel\":7}}}}]}}", .{ 1, if (crossing == .suspending) @as([]const u8, "suspending") else "immediate" }));
    const granted = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"thing\",\"props\":[{{\"name\":\"size\",\"shape\":\"number\",\"getCost\":{{\"fuel\":7}},\"setCost\":{{\"fuel\":7}}}}]}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"thing\",\"id\":\"o\"}}", .{5}));
    const src = try std.json.Stringify.valueAlloc(a, if (cleanup) crossing_test.cleanupSource(crossing) else crossing_test.source(crossing), .{});
    defer a.free(src);
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":{s}}}", .{ 6, granted.object.get("grant").?.integer, src }));
    const entry = s.groups.values()[0];
    const g = &entry.group.group;
    if (other_run) {
        _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"work\",\"segmentLifecycle\":true,\"ops\":[{{\"name\":\"touch\",\"mode\":\"immediate\",\"result\":\"number\",\"segmentBound\":true}}]}}", .{12}));
        const work = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"work\",\"ops\":\"all\"}}", .{13}));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"a\",\"grants\":{{\"work\":{d}}},\"source\":\"script variable n = 0\\non hold\\nput 9 into n\\nask work to touch\\nrepeat forever\\nend repeat\\nend hold\\n\"}}", .{ 14, work.object.get("grant").?.integer }));
        _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"a\"}},\"message\":{{\"name\":\"hold\"}}}}", .{15}));
        if (!transported) {
            const NativeWork = struct {
                fn call(_: ?*anyopaque, call_: *caps.Call, _: []const *Value) caps.Outcome {
                    return .{ .value = model.scalar(call_.gpa, .{ .number = .fromInt(7) }) catch return .broken };
                }
                fn hook(_: ?*anyopaque, _: caps.Phase, _: *const caps.SegmentContext) caps.EffectStatus {
                    return .ok;
                }
            };
            s.capabilityNamed("work").?.operations[0].host = .{ .call = NativeWork.call };
            s.grants.items[1].coordinator.?.hook = NativeWork.hook;
        }
        var warm = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"1970-01-01T00:00:00Z\",\"fuelSlice\":45}}", .{16});
        var needs: usize = 0;
        while (warm.object.get("need")) |need| {
            needs += 1;
            try t.expect(needs <= 2);
            warm = if (std.mem.eql(u8, need.object.get("m").?.string, "effect"))
                try c.sendRef(16, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":16,\"status\":\"ok\"}}", .{})
            else
                try c.sendRef(16, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":16,\"result\":7}}", .{});
        }
        _ = try okOf(warm);
    }
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[{{\"$object\":[\"thing\",\"o\"]}}]}}}}", .{7}));
    var host: crossing_test.Host = .{ .g = g, .control = control, .result = result, .target = if (other_run) (if (control == .stop) "a" else "a/r1") else null };
    const Native = struct {
        host: *crossing_test.Host,
        entry: *GroupEntry,
        fn call(context: ?*anyopaque, call_: *caps.Call, args: []const *Value) caps.Outcome {
            const n: *@This() = @ptrCast(@alignCast(context.?));
            const outcome = crossing_test.Host.call(n.host, call_, args);
            if (outcome == .started) n.entry.track(call_.id);
            return outcome;
        }
    };
    var native: Native = .{ .host = &host, .entry = entry };
    if (!transported) {
        s.capabilityNamed("api").?.operations[0].host = .{ .call = Native.call, .context = &native };
        const prop = &g.objects.items[0].kind.props[0];
        prop.get = .{ .call = crossing_test.Host.get, .context = &host };
        prop.set = .{ .call = crossing_test.Host.set, .context = &host };
    }
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"1970-01-01T00:00:00Z\"}}", .{8});
    if (cleanup) {
        _ = try okOf(reply);
        _ = try okOf(try c.send("{{\"m\":\"cancel-run\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"run\":\"s/r1\"}}", .{11}));
        reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"1970-01-01T00:00:00Z\"}}", .{8});
    }
    if (transported) {
        const need = reply.object.get("need").?;
        if (control != .none) {
            const name: []const u8 = switch (control) {
                .stop => "stop",
                .cancel => "cancel-run",
                .rewind => "rewind-run",
                .none => unreachable,
            };
            _ = try okOf(try c.sendRef(17, "{{\"m\":\"{s}\",\"ref\":17,\"group\":\"g\",\"script\":\"{s}\",\"run\":\"{s}/r1\",\"reason\":\"crossing\"}}", .{ name, if (other_run) @as([]const u8, "a") else "s", if (other_run) @as([]const u8, "a") else "s" }));
        }
        const is_prop = crossing == .get or crossing == .set;
        const outcome: []const u8 = switch (result) {
            .value => if (crossing == .set) "\"ok\":true" else if (is_prop) "\"value\":7" else "\"result\":7",
            .wrong_shape => if (is_prop) "\"value\":true" else "\"result\":true",
            .started => "\"started\":true",
            .failure => "\"fail\":{\"code\":\"oops\"}",
            .invalid_failure => "\"fail\":{\"code\":\"timeout\"}",
            .duplicate_failure => "\"fail\":{\"code\":\"oops\",\"data\":{\"code\":\"duplicate\"}}",
            .broken => "\"hostError\":true",
            .refused => unreachable,
        };
        try t.expectEqualStrings(if (is_prop) "prop" else "op", need.object.get("m").?.string);
        reply = try c.sendRef(8, "{{\"m\":\"{s}-result\",\"ref\":8,\"group\":\"g\",{s}}}", .{ if (is_prop) @as([]const u8, "prop") else "op", outcome });
    }
    var releases: usize = 0;
    while (reply.object.get("need")) |need| {
        releases += 1;
        try t.expect(releases <= 2);
        if (std.mem.eql(u8, need.object.get("m").?.string, "effect")) {
            try t.expect(other_run);
            reply = try c.sendRef(8, "{{\"m\":\"effect-result\",\"group\":\"g\",\"ref\":8,\"status\":\"ok\"}}", .{});
        } else {
            try t.expectEqualStrings("release", need.object.get("m").?.string);
            reply = try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":8}}", .{});
        }
    }
    _ = try okOf(reply);
    // Include state, complete Reports/accounting/abandonment, exact Trace,
    // and cumulative Fuel/allocation counters in the comparison.
    const view = try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{9});
    const counters = try c.send("{{\"m\":\"counters\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\"}}", .{10});
    return std.json.Stringify.valueAlloc(a, .{ reply, view, counters }, .{});
}

test "callback return landing has native and Message Layer parity" {
    const t = std.testing;
    for (std.enums.values(crossing_test.Crossing)) |crossing| for (std.enums.values(crossing_test.Control)) |control| for ([_]crossing_test.Return{ .value, .wrong_shape, .failure, .invalid_failure, .duplicate_failure, .broken, .started }) |result| {
        if (crossing == .suspending and (result == .value or result == .wrong_shape)) continue;
        if (crossing != .suspending and result == .started) continue;
        const native = try crossingParity(crossing, control, result, false, .ordinary);
        defer t.allocator.free(native);
        const transported = try crossingParity(crossing, control, result, true, .ordinary);
        defer t.allocator.free(transported);
        try t.expectEqualStrings(native, transported);
    };
}

test "cancellation cleanup failures have native and Message Layer parity" {
    const t = std.testing;
    for ([_]crossing_test.Crossing{ .immediate, .get, .set }) |crossing| for ([_]crossing_test.Return{ .value, .wrong_shape, .failure, .invalid_failure, .duplicate_failure, .broken }) |result| {
        const native = try crossingParity(crossing, .none, result, false, .cleanup);
        defer t.allocator.free(native);
        const transported = try crossingParity(crossing, .none, result, true, .cleanup);
        defer t.allocator.free(transported);
        try t.expectEqualStrings(native, transported);
    };
}

test "callback return through another Run's rollback has native and Message Layer parity" {
    const t = std.testing;
    for (std.enums.values(crossing_test.Crossing)) |crossing| for ([_]crossing_test.Control{ .stop, .cancel, .rewind }) |control| for ([_]crossing_test.Return{ .value, .wrong_shape, .failure, .duplicate_failure, .broken, .started }) |result| {
        if (crossing == .suspending and (result == .value or result == .wrong_shape)) continue;
        if (crossing != .suspending and result == .started) continue;
        const native = try crossingParity(crossing, control, result, false, .other_run);
        defer t.allocator.free(native);
        const transported = try crossingParity(crossing, control, result, true, .other_run);
        defer t.allocator.free(transported);
        try t.expectEqualStrings(native, transported);
    };
}

/// Replay the max-join-minimum pattern through actual Operation and Trace needs.
/// Return all Pump records, whose order and accounting must not depend on opt-in.
fn joinLimitTrace(observe: bool, limit: usize, members: usize) ![]u8 {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":{s}}}", .{ 0, if (observe) @as([]const u8, "[\"crossing-trace-v1\"]") else "[]" }));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"feed\",\"ops\":[{{\"name\":\"fetch\",\"mode\":\"suspending\",\"args\":[\"number\"],\"result\":\"number\"}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"feed\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"fanout\",\"limits\":{{\"maxJoin\":{d}}},\"grants\":{{\"feed\":{d}}},\"source\":\"on fan k\\n  wait for all\\n    repeat for each i in 1..k\\n      ask feed to fetch i and wait\\n    end repeat\\n  end wait\\n  return it\\nend fan\\n\"}}", .{ 4, limit, grant }));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"fanout\"}},\"message\":{{\"name\":\"fan\",\"args\":[{d}]}}}}", .{ 5, members }));
    var out: std.Io.Writer.Allocating = .init(t.allocator);
    defer out.deinit();
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"1970-01-01T00:00:00Z\"}}", .{6});
    var calls: usize = 0;
    var observations: usize = 0;
    while (true) {
        const body = reply.object.get("ok") orelse reply;
        if (body.object.get("trace")) |lines| for (lines.array.items) |line| try out.writer.print("{s}\n", .{line.string});
        const need = reply.object.get("need") orelse break;
        if (std.mem.eql(u8, need.object.get("m").?.string, "trace")) {
            observations += 1;
            try t.expect(observe and observations <= calls);
            reply = try c.sendRef(6, "{{\"m\":\"trace-result\",\"group\":\"g\",\"ref\":6}}", .{});
        } else {
            try t.expectEqualStrings("op", need.object.get("m").?.string);
            calls += 1;
            try t.expect(calls <= @min(limit, members));
            try t.expectEqual(@as(i64, @intCast(calls)), need.object.get("args").?.array.items[0].integer);
            reply = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"started\":true}}", .{});
        }
    }
    const done = try okOf(reply);
    try t.expectEqual(@min(limit, members), calls);
    try t.expectEqual(if (observe) calls else 0, observations);
    if (members > limit) {
        const end = try runEnd(reply);
        try t.expectEqualStrings("limit fault", end.object.get("outcome").?.string);
        try t.expectEqualStrings("join", end.object.get("limit").?.string);
    } else {
        for (done.object.get("reports").?.array.items) |report| {
            if (std.mem.eql(u8, report.object.get("kind").?.string, "run end")) return unexpected(reply);
        }
        try t.expect(std.mem.indexOf(u8, out.written(), "end=join-end") != null);
    }
    // Chapter 6's conformance minimum, including the issue's Fuel figures.
    if (limit == 256 and members >= limit) {
        try t.expectEqual(@as(i64, if (members == limit) 3873 else 3864), done.object.get("fuelUsed").?.integer);
    }
    return out.toOwnedSlice();
}

test "crossing Trace observation preserves the exact Join limit" {
    // Limit 2 covers each boundary; 256 pins the issue's Fuel figures.
    for ([_][2]usize{ .{ 2, 1 }, .{ 2, 2 }, .{ 2, 3 }, .{ 256, 256 }, .{ 256, 257 } }) |case| {
        const limit, const members = case;
        const ordinary = try joinLimitTrace(false, limit, members);
        defer std.testing.allocator.free(ordinary);
        const observed = try joinLimitTrace(true, limit, members);
        defer std.testing.allocator.free(observed);
        try std.testing.expectEqualStrings(ordinary, observed);
    }
}

test "opt-in Operation Trace observation admits controls before result conversion" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"crossing-trace-v1\"]}}", .{0}));
    const need = try pausedFixture(&c, "immediate", "script variable n = 0\non go\n put 8 into n\n ask api to read\n return n\nend go", false);
    _ = need;
    const observed = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"result\":\"wrong Shape\"}}", .{});
    try std.testing.expectEqualStrings("trace", observed.object.get("need").?.object.get("m").?.string);
    const lines = observed.object.get("trace").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), lines.len);
    try std.testing.expect(std.mem.startsWith(u8, lines[0].string, "call s/r1.c1"));
    const wrong = try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"result\":1}}", .{});
    try std.testing.expectEqualStrings("protocol error", wrong.object.get("err").?.object.get("kind").?.string);
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"Trace sink\"}}", .{7}));
    const done = try c.sendRef(6, "{{\"m\":\"trace-result\",\"group\":\"g\",\"ref\":6}}", .{});
    for ((try okOf(done)).object.get("reports").?.array.items) |r| {
        try std.testing.expect(!std.mem.eql(u8, r.object.get("kind").?.string, "call failed"));
    }
    const inspected = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{8}));
    const vars = inspected.object.get("scripts").?.array.items[0].object.get("vars").?.array.items;
    try std.testing.expectEqual(@as(i64, 0), vars[0].array.items[1].integer);
}

test "opt-in error replies carry their own Trace before another input" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"crossing-trace-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T12:00:00Z\"}}", .{3}));
    const refused = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-14T12:00:00Z\"}}", .{4});
    try std.testing.expectEqualStrings("clock backwards", refused.object.get("err").?.object.get("code").?.string);
    const lines = refused.object.get("trace").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), lines.len);
    try std.testing.expectEqualStrings("refused code=\"clock backwards\"", lines[1].string);
    const after = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{5}));
    try std.testing.expectEqual(@as(usize, 1), after.object.get("trace").?.array.items.len);
}

test "an enqueued answer keeps cancellation observable until its Run consumes it" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"abandoned-before-needs-v1\"]}}", .{0}));
    const need = try pausedFixture(&c, "suspending", "on go\n ask api to read and wait\nend go", false);
    const id = need.object.get("call").?.string;
    _ = try okOf(try c.sendRef(6, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":6,\"started\":true}}", .{}));
    _ = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"value\":1}}", .{ 7, id }));
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"s\",\"reason\":\"done\"}}", .{8}));
    const done = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{9}));
    const ids = done.object.get("abandoned").?.array.items;
    try std.testing.expectEqual(@as(usize, 1), ids.len);
    try std.testing.expectEqualStrings(id, ids[0].string);
    const after = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10}));
    try std.testing.expectEqual(@as(usize, 0), after.object.get("abandoned").?.array.items.len);
}

test "inline input admission observes complete records before the producer advances" {
    const Host = struct {
        var events: std.ArrayList([]u8) = .empty;
        var stopped: bool = false;
        fn exchange(event: []const u8) ?[]const u8 {
            const own = std.testing.allocator.dupe(u8, event) catch return null;
            events.append(std.testing.allocator, own) catch {
                std.testing.allocator.free(own);
                return null;
            };
            if (!stopped and std.mem.indexOf(u8, event, "> pump clock=") != null) {
                stopped = true;
                return "{\"m\":\"stop\",\"ref\":80,\"group\":\"g\",\"script\":\"s\",\"reason\":\"sink\"}";
            }
            return "null";
        }
    };
    Host.events = .empty;
    Host.stopped = false;
    defer {
        for (Host.events.items) |event| std.testing.allocator.free(event);
        Host.events.deinit(std.testing.allocator);
    }
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    s.inline_io = Host.exchange;
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"inline-inputs-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\n return 7\\nend go\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{4}));
    const pumped = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-15T12:00:00Z\"}}", .{5}));
    try std.testing.expectEqualStrings("stopped", pumped.object.get("state").?.string);
    const want = [_][]const u8{ "> load ", "> request ", "> pump ", "seg ", "run ", "> stop ", "stopped ", "pumped " };
    var at: usize = 0;
    var replies: usize = 0;
    for (Host.events.items) |event| {
        const parsed = try std.json.parseFromSlice(Json, std.testing.allocator, event, .{});
        defer parsed.deinit();
        if (parsed.value.object.get("reply")) |reply| {
            try std.testing.expectEqual(@as(i64, 80), reply.object.get("ref").?.integer);
            _ = try okOf(reply);
            replies += 1;
        }
        if (parsed.value.object.get("trace")) |lines| for (lines.array.items) |line| {
            try std.testing.expect(at < want.len);
            try std.testing.expect(std.mem.startsWith(u8, line.string, want[at]));
            at += 1;
        };
    }
    try std.testing.expectEqual(want.len, at);
    try std.testing.expectEqual(@as(usize, 1), replies);
    // A worker refused by the binding during an export stays refused even
    // when its frame is serviced at the export's completed boundary.
    const late = try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"late\",\"source\":\"\",\"refuseWorker\":true}}", .{6});
    try std.testing.expectEqualStrings("reentrant call", late.object.get("err").?.object.get("code").?.string);
    try std.testing.expect(Direct.groupScript(s.groupNamed("g").?.group, "late", 4) == null);
}

test "analysis-v1 serves Session language analysis after opt-in" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    // Closed until the Host asks for it.
    try t.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"analyze-entry\",\"ref\":{d},\"source\":\"1\"}}", .{0})));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"analysis-v1\"]}}", .{1}));
    const put = try okOf(try c.send("{{\"m\":\"analyze-entry\",\"ref\":{d},\"source\":\"greet total\",\"handlers\":[\"greet\"],\"bound\":[]}}", .{2}));
    try t.expectEqualStrings("statement", put.object.get("kind").?.string);
    try t.expectEqualStrings("none", put.object.get("doc").?.string);
    const roots = try okOf(try c.send("{{\"m\":\"analyze-entry\",\"ref\":{d},\"source\":\"put 1 into total\",\"bound\":[\"count\"]}}", .{3}));
    try t.expectEqualStrings("total", roots.object.get("implicit").?.array.items[0].string);
    const open = try okOf(try c.send("{{\"m\":\"analyze-entry\",\"ref\":{d},\"source\":\"--| Doubles.\\nfunction double x\"}}", .{4}));
    try t.expectEqualStrings("attached", open.object.get("doc").?.string);
    try t.expect(open.object.get("problem").?.object.get("incomplete").?.bool);
    const decls = try okOf(try c.send("{{\"m\":\"analyze-source\",\"ref\":{d},\"source\":\"--| Doubles.\\nfunction double x\\n  return x * 2\\nend double\\n\"}}", .{5}));
    const d = decls.object.get("declarations").?.array.items[0].object;
    try t.expectEqualStrings("function double x", d.get("signature").?.string);
    try t.expectEqualStrings("Doubles.", d.get("doc").?.string);
    try t.expectEqual(@as(i64, 4), d.get("span").?.object.get("endLine").?.integer);
    const catalogue = try okOf(try c.send("{{\"m\":\"analysis-catalogue\",\"ref\":{d}}}", .{6}));
    try t.expect(catalogue.object.get("builtins").?.array.items.len > 0);
    try t.expect(catalogue.object.get("libraries").?.array.items.len > 0);
    try t.expect(std.mem.indexOf(u8, catalogue.object.get("inspectReader").?.string, "entry0") != null);
    const named = try okOf(try c.send("{{\"m\":\"message-name\",\"ref\":{d},\"name\":\"move:to:\",\"arity\":2}}", .{7}));
    try t.expect(named.object.get("valid").?.bool);
    try t.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"analyze-entry\",\"ref\":{d},\"source\":\"1\",\"bound\":[1]}}", .{8})));
}

test "every analysis exchange requires opt-in and validates its fields" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const requests = [_][]const u8{
        "\"m\":\"analyze-entry\",\"source\":\"1\"",
        "\"m\":\"analyze-source\",\"source\":\"\"",
        "\"m\":\"analysis-catalogue\"",
        "\"m\":\"message-name\",\"name\":\"go\",\"arity\":0",
    };
    // An ordinary hello advertises the feature but does not open it.
    const hello = try okOf(try c.send("{{\"ref\":{d},\"m\":\"hello\",\"protocol\":1}}", .{1}));
    var advertised = false;
    for (hello.object.get("features").?.array.items) |f| {
        if (std.mem.eql(u8, f.string, "analysis-v1")) advertised = true;
    }
    try t.expect(advertised);
    for (requests) |request| {
        try t.expectEqualStrings("protocol error", try errKind(try c.send("{{\"ref\":{d},{s}}}", .{ 2, request })));
    }
    _ = try okOf(try c.send("{{\"ref\":{d},\"m\":\"hello\",\"protocol\":1,\"features\":[\"analysis-v1\"]}}", .{3}));
    const malformed = [_][]const u8{
        "\"m\":\"analyze-entry\"",
        "\"m\":\"analyze-entry\",\"source\":1",
        "\"m\":\"analyze-entry\",\"source\":\"1\",\"handlers\":null",
        "\"m\":\"analyze-entry\",\"source\":\"1\",\"handlers\":[false]",
        "\"m\":\"analyze-entry\",\"source\":\"1\",\"bound\":\"x\"",
        "\"m\":\"analyze-entry\",\"source\":\"1\",\"bound\":[1]",
        "\"m\":\"analyze-source\"",
        "\"m\":\"analyze-source\",\"source\":[]",
        "\"m\":\"message-name\",\"arity\":0",
        "\"m\":\"message-name\",\"name\":1,\"arity\":0",
        "\"m\":\"message-name\",\"name\":\"go\"",
        "\"m\":\"message-name\",\"name\":\"go\",\"arity\":-1",
        "\"m\":\"message-name\",\"name\":\"go\",\"arity\":1.5",
    };
    for (malformed) |request| {
        const reply = try c.send("{{\"ref\":{d},{s}}}", .{ 4, request });
        try t.expectEqualStrings("host error", try errKind(reply));
        try t.expectEqualStrings("invalid value", reply.object.get("err").?.object.get("code").?.string);
    }
    // Refusals leave every exchange usable, without creating a Group or Trace.
    for (requests) |request| {
        const reply = try c.send("{{\"ref\":{d},{s}}}", .{ 5, request });
        _ = try okOf(reply);
        if (reply.object.get("trace")) |lines| try t.expectEqual(@as(usize, 0), lines.array.items.len);
    }
    try t.expectEqual(@as(usize, 0), s.groups.count());
}

test "analysis reports positioned syntax errors and ordered implicit bindings" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"ref\":{d},\"m\":\"hello\",\"protocol\":1,\"features\":[\"analysis-v1\"]}}", .{1}));
    const entry_error = try okOf(try c.send("{{\"ref\":{d},\"m\":\"analyze-entry\",\"source\":\"if true then\\nput 1 into\"}}", .{2}));
    const p = entry_error.object.get("problem").?.object;
    try t.expect(p.get("code").?.string.len > 0);
    try t.expectEqual(@as(i64, 2), p.get("line").?.integer);
    try t.expectEqual(@as(i64, 11), p.get("col").?.integer);
    try t.expect(p.get("incomplete").?.bool);
    try t.expect(!p.get("trailing").?.bool);
    const source_error = try okOf(try c.send("{{\"ref\":{d},\"m\":\"analyze-source\",\"source\":\"constant x = 1\\nconstant y = )\"}}", .{3}));
    const q = source_error.object.get("problem").?.object;
    try t.expectEqual(@as(i64, 2), q.get("line").?.integer);
    try t.expectEqual(@as(i64, 14), q.get("col").?.integer);
    try t.expect(!q.get("incomplete").?.bool);
    try t.expect(source_error.object.get("declarations") == null);
    const roots = try okOf(try c.send("{{\"ref\":{d},\"m\":\"analyze-entry\",\"source\":\"if true then\\n put 1 into z\\n put 2 into existing\\n put 3 into a\\n put 4 into z\\nend if\",\"bound\":[\"existing\"]}}", .{4}));
    const names = roots.object.get("implicit").?.array.items;
    try t.expectEqual(@as(usize, 2), names.len);
    try t.expectEqualStrings("z", names[0].string);
    try t.expectEqualStrings("a", names[1].string);
    const trailing = try okOf(try c.send("{{\"ref\":{d},\"m\":\"analyze-entry\",\"source\":\"1 2\"}}", .{5}));
    try t.expect(trailing.object.get("problem").?.object.get("trailing").?.bool);
    const pending = try okOf(try c.send("{{\"ref\":{d},\"m\":\"analyze-entry\",\"source\":\"--| Documentation.\"}}", .{6}));
    try t.expectEqualStrings("empty", pending.object.get("kind").?.string);
    try t.expectEqualStrings("pending", pending.object.get("doc").?.string);
}

test "message-name validates names, labels and argument counts" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"ref\":{d},\"m\":\"hello\",\"protocol\":1,\"features\":[\"analysis-v1\"]}}", .{1}));
    for ([_]struct { name: []const u8, arity: usize, valid: bool }{
        .{ .name = "go", .arity = 0, .valid = true },
        .{ .name = "go", .arity = 3, .valid = true },
        .{ .name = "move:to:", .arity = 2, .valid = true },
        .{ .name = "move:to:", .arity = 1, .valid = false },
        .{ .name = "move:", .arity = 1, .valid = false },
        .{ .name = "move:to", .arity = 2, .valid = false },
        .{ .name = "", .arity = 0, .valid = false },
        .{ .name = "two words", .arity = 0, .valid = false },
        .{ .name = "if", .arity = 0, .valid = false },
    }) |case| {
        const reply = try okOf(try c.send("{{\"ref\":{d},\"m\":\"message-name\",\"name\":\"{s}\",\"arity\":{d}}}", .{ 2, case.name, case.arity }));
        try t.expectEqual(case.valid, reply.object.get("valid").?.bool);
    }
}

test "group-exchanges-v1 pauses each Group's Pump on its own and drop-group frees an idle Group" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\"]}}", .{1}));
    var offered = false;
    for (hello.object.get("features").?.array.items) |f| offered = offered or std.mem.eql(u8, f.string, "group-exchanges-v1");
    try std.testing.expect(offered);
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"double\",\"mode\":\"immediate\",\"args\":[\"number\"],\"result\":\"number\"}}]}}", .{2}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{3}))).object.get("grant").?.integer;
    inline for (.{ "a", "b" }, 0..) |g, i| {
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"" ++ g ++ "\",\"name\":\"" ++ g ++ "\",\"trace\":false}}", .{10 + i}));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"" ++ g ++ "\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on double n\\n  ask api to double n\\n  return it + 1\\nend double\\n\"}}", .{ 20 + i, grant }));
        _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"" ++ g ++ "\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"double\",\"args\":[{d}]}}}}", .{ 30 + i, 10 * (i + 1) }));
    }
    // Both Groups pause at their crossings at once.
    const a = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"a\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{40});
    try std.testing.expectEqual(@as(i64, 10), a.object.get("need").?.object.get("args").?.array.items[0].integer);
    const b = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"b\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{41});
    try std.testing.expectEqual(@as(i64, 20), b.object.get("need").?.object.get("args").?.array.items[0].integer);
    // The paused Group refuses another worker; Core-level frames carry on;
    // a restore and dropping a paused Group wait for every exchange.
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"a\"}}", .{42})));
    _ = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{43}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"restore\",\"ref\":{d},\"name\":\"r\",\"save\":{{\"$bytes\":\"\"}},\"libraries\":[],\"mismatch\":\"reject\",\"trace\":false}}", .{44})));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"drop-group\",\"ref\":{d},\"group\":\"a\"}}", .{45})));
    // Results land in the exchange their Group names, in either order.
    const done_b = try c.sendRef(41, "{{\"m\":\"op-result\",\"ref\":{d},\"group\":\"b\",\"result\":40}}", .{41});
    try std.testing.expectEqual(@as(i64, 41), (try runEnd(done_b)).object.get("result").?.integer);
    const done_a = try c.sendRef(40, "{{\"m\":\"op-result\",\"ref\":{d},\"group\":\"a\",\"result\":20}}", .{40});
    try std.testing.expectEqual(@as(i64, 21), (try runEnd(done_a)).object.get("result").?.integer);
    // An idle Group drops; its handle is then unknown, and reusable.
    _ = try okOf(try c.send("{{\"m\":\"drop-group\",\"ref\":{d},\"group\":\"a\"}}", .{50}));
    try std.testing.expectEqualStrings("host error", try errKind(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"a\"}}", .{51})));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"a\",\"name\":\"a\",\"trace\":false}}", .{52}));
    _ = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"b\"}}", .{53}));
}

test "without group-exchanges-v1 one paused Pump holds every Group and drop-group is unknown" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"double\",\"mode\":\"immediate\",\"args\":[\"number\"],\"result\":\"number\"}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"drop-group\",\"ref\":{d},\"group\":\"a\"}}", .{3})));
    inline for (.{ "a", "b" }, 0..) |g, i| {
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"" ++ g ++ "\",\"name\":\"" ++ g ++ "\",\"trace\":false}}", .{10 + i}));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"" ++ g ++ "\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on double n\\n  ask api to double n\\n  return it + 1\\nend double\\n\"}}", .{ 20 + i, grant }));
        _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"" ++ g ++ "\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"double\",\"args\":[1]}}}}", .{30 + i}));
    }
    _ = (try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"a\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{40})).object.get("need").?;
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"b\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{41})));
    _ = try runEnd(try c.sendRef(40, "{{\"m\":\"op-result\",\"group\":\"a\",\"ref\":{d},\"result\":2}}", .{40}));
}

// ------------------------------------- binary Request/Pump exchange tests

/// Views a binary reply as JSON: records by their field names, Reports
/// with their JSON `kind`, and Value items other than scalars as
/// `{"$raw": bytes}`. A JSON reply is parsed as it is.
fn binReply(c: *Client, frame: []const u8) !Json {
    const a = c.arena.allocator();
    const sent = handle(c.s, frame);
    defer freeReply(c.s.gpa, sent);
    const reply = try a.dupe(u8, sent);
    if (!std.mem.startsWith(u8, reply, rp.prefix)) return (try std.json.parseFromSlice(Json, a, reply, .{})).value;
    try std.testing.expectEqual(rp.layout_fields, reply[rp.prefix.len]);
    var r: rp.Reader = .{ .data = reply[rp.prefix.len + 1 ..] };
    var v: Json = undefined;
    if (reply[rp.prefix.len + 1] >= @backingInt(rp.Callback.op)) {
        // A callback need, viewed as its JSON envelope.
        const c_ = std.enums.fromInt(rp.Callback, try r.byte()) orelse return error.TestUnexpectedResult;
        var need = try viewRecord(a, &r, rp.fields(c_));
        try std.testing.expect(r.done());
        v = .{ .object = .empty };
        for ([_][]const u8{ "ref", "abandoned", "settled", "trace" }) |k| if (need.object.fetchSwapRemove(k)) |kv| try v.object.put(a, k, kv.value);
        try need.object.put(a, "m", .{ .string = @tagName(c_) });
        try v.object.put(a, "need", need);
        try v.object.put(a, "binary", .{ .string = "need" });
        return v;
    }
    const m = std.enums.fromInt(rp.Message, try r.byte()) orelse return error.TestUnexpectedResult;
    v = try viewRecord(a, &r, rp.fields(m));
    try v.object.put(a, "binary", .{ .string = if (m == .admission) "admission" else "completion" });
    try std.testing.expect(r.done());
    return v;
}

fn viewRecord(a: Allocator, r: *rp.Reader, names: []const []const u8) anyerror!Json {
    if (try r.byte() != rp.tag.list or try r.uint() != names.len) return error.TestUnexpectedResult;
    var obj: std.json.ObjectMap = .empty;
    for (names) |n| {
        const v = try viewItem(a, r, std.mem.eql(u8, n, "reports"));
        if (v != .null) try obj.put(a, n, v);
    }
    return .{ .object = obj };
}

fn viewItem(a: Allocator, r: *rp.Reader, positional_reports: bool) anyerror!Json {
    const start = r.at;
    switch (try r.byte()) {
        0x00 => return .null,
        0x01 => return .{ .bool = false },
        0x02 => return .{ .bool = true },
        0x03 => return .{ .integer = @intCast(try r.uint()) },
        0x10 => return .{ .integer = -@as(i64, @intCast(try r.uint())) },
        0x04, 0x05, 0x12 => return .{ .string = try r.bytes() },
        0x0b => {
            const u = try r.uint();
            return .{ .integer = @as(i64, @intCast(u >> 1)) ^ -@as(i64, @intCast(u & 1)) };
        },
        0x06 => {
            var xs = std.json.Array.init(a);
            for (0..try r.uint()) |_| {
                if (positional_reports) {
                    const kind = std.enums.fromInt(rp.Report, try r.byte()) orelse return error.TestUnexpectedResult;
                    var rec = try viewRecord(a, r, rp.fields(kind));
                    try rec.object.put(a, "kind", .{ .string = kind.kind() });
                    try xs.append(rec);
                } else try xs.append(try viewItem(a, r, false));
            }
            return .{ .array = xs };
        },
        0x07 => {
            var obj: std.json.ObjectMap = .empty;
            for (0..try r.uint()) |_| {
                if (try r.byte() != rp.tag.text) return error.TestUnexpectedResult;
                const k = try r.bytes();
                try obj.put(a, k, try viewItem(a, r, false));
            }
            return .{ .object = obj };
        },
        else => {
            r.at = start;
            var obj: std.json.ObjectMap = .empty;
            try obj.put(a, "$raw", .{ .string = try r.skip() });
            return .{ .object = obj };
        },
    }
}

/// Starts a binary input frame.
fn binInput(w: *rp.Writer, m: rp.Message, ref: i64, group: []const u8) !void {
    try w.header();
    try w.byte(@backingInt(m));
    try w.begin(rp.fields(m), true);
    try w.key("ref");
    try w.int(ref);
    try w.key("group");
    try w.ptext(group);
}

/// A Request or request-pump input, with the Script, message and arguments.
fn binRequest(a: Allocator, m: rp.Message, ref: i64, token: u64, script: []const u8, name: []const u8, args: []const i64, now_s: i64) ![]u8 {
    return binRequestTo(a, m, ref, "g", token, script, name, args, now_s);
}

fn binRequestTo(a: Allocator, m: rp.Message, ref: i64, group: []const u8, token: u64, script: []const u8, name: []const u8, args: []const i64, now_s: i64) ![]u8 {
    var w = rp.Writer.init(a);
    defer w.deinit();
    try binInput(&w, m, ref, group);
    if (token != 0) {
        try w.key("token");
        try w.int(token);
    }
    try w.key("to");
    try w.begin(&.{}, false);
    try w.key("script");
    try w.ptext(script);
    try w.end();
    try w.key("message");
    try w.begin(&.{}, false);
    try w.key("name");
    try w.ptext(name);
    try w.key("args");
    try w.list(args.len);
    for (args) |n| try w.int(n);
    try w.end();
    if (m.pumps()) {
        try w.key("now");
        try w.instant(.{ .seconds = now_s, .micros = 0 });
    }
    try w.end();
    return w.finish();
}

fn binPump(a: Allocator, ref: i64, now_s: i64) ![]u8 {
    var w = rp.Writer.init(a);
    defer w.deinit();
    try binInput(&w, .pump, ref, "g");
    try w.key("now");
    try w.instant(.{ .seconds = now_s, .micros = 0 });
    try w.end();
    return w.finish();
}

fn binHello(c: *Client, ref: i64, feature: []const u8) !Json {
    return c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"crossing-trace-v1\",\"function-metadata-v1\",\"core-message-v1\",\"group-exchanges-v1\",\"{s}\"]}}", .{ ref, feature });
}

fn reportOf(reply: Json, kind: []const u8) !Json {
    const ok = reply.object.get("ok") orelse reply;
    for (ok.object.get("reports").?.array.items) |r| if (std.mem.eql(u8, r.object.get("kind").?.string, kind)) return r;
    return unexpected(reply);
}

const now_2026: i64 = 1791633600;

/// A binary callback result, with an integer `value` if any.
fn binResult(a: Allocator, c: rp.Callback, ref: i64, outcome: ?[]const u8, value: ?i64) ![]u8 {
    return binResultGroup(a, c, ref, "g", outcome, value);
}

fn binResultGroup(a: Allocator, c: rp.Callback, ref: i64, group: ?[]const u8, outcome: ?[]const u8, value: ?i64) ![]u8 {
    var w = rp.Writer.init(a);
    defer w.deinit();
    try w.header();
    try w.byte(@backingInt(c));
    try w.begin(rp.fields(c), true);
    try w.key("ref");
    try w.int(ref);
    if (group) |g| {
        try w.key("group");
        try w.ptext(g);
    }
    if (outcome) |o| {
        try w.key(if (c == .effect_result) "status" else "outcome");
        try w.ptext(o);
    }
    if (value) |n| {
        try w.key("value");
        try w.int(n);
    }
    try w.end();
    return w.finish();
}

/// A refused result must leave the need available for its corrected frame.
fn resultGroupRefusals(c: *Client, ref: i64, kind: exchange.Result, binary: bool) !void {
    const a = c.arena.allocator();
    var other: []const u8 = "";
    for ([_]?[]const u8{ "other", "unknown", null }) |group| {
        const frame = if (binary) blk: {
            const callback: rp.Callback = switch (kind) {
                .op => .op_result,
                .prop => .prop_result,
                .effect => .effect_result,
                .release => .release_result,
                .trace => unreachable,
            };
            break :blk try binResultGroup(a, callback, ref, group, if (kind == .release) null else if (kind == .effect) "ok" else if (kind == .prop) "value" else "result", if (kind == .op or kind == .prop) 42 else null);
        } else blk: {
            const group_field = if (group) |g| try std.fmt.allocPrint(a, ",\"group\":\"{s}\"", .{g}) else "";
            break :blk try std.fmt.allocPrint(a, "{{\"m\":\"{s}-result\",\"ref\":{d}{s},\"result\":42,\"value\":42,\"status\":\"ok\"}}", .{ @tagName(kind), ref, group_field });
        };
        const reply = try binReply(c, frame);
        try std.testing.expectEqualStrings("protocol error", try errKind(reply));
        // An unknown Group is refused as another Group is, in both layouts (#1569).
        const g = group orelse continue;
        if (std.mem.eql(u8, g, "other")) other = try refusalOf(reply) else try std.testing.expectEqualStrings(other, try refusalOf(reply));
    }
    if (!binary) for ([_][]const u8{ "null", "7", "{}" }) |group| {
        const frame = try std.fmt.allocPrint(a, "{{\"m\":\"{s}-result\",\"ref\":{d},\"group\":{s},\"result\":42,\"value\":42,\"status\":\"ok\"}}", .{ @tagName(kind), ref, group });
        try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(c, frame)));
    };
}

test "callback result Groups are checked with and without group-exchanges-v1 (#1492)" {
    for ([_]bool{ false, true }) |per_group| {
        for ([_]bool{ false, true }) |binary| {
            const s = Session.init(std.testing.allocator).?;
            defer s.deinit();
            var c = Client.init(s);
            defer c.deinit();
            const a = c.arena.allocator();
            const features = try std.fmt.allocPrint(a, "\"callbacks-fields-v1\",\"crossing-trace-v1\"{s}", .{if (per_group) ",\"group-exchanges-v1\"" else ""});
            try exchangeFixture(&c, features);
            _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"other\"}}", .{7}));
            _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"t\",\"reason\":\"done\"}}", .{8}));
            var reply = try binReply(&c, "{\"m\":\"pump\",\"ref\":9,\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}");
            // A release can pause the worker before its first callback.
            try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
            try resultGroupRefusals(&c, 9, .release, binary);
            reply = try binReply(&c, try binResult(a, .release_result, 9, null, null));
            for (0..2) |_| {
                try std.testing.expectEqualStrings("op", reply.object.get("need").?.object.get("m").?.string);
                try resultGroupRefusals(&c, 9, .op, binary);
                reply = try binReply(&c, try binResult(a, .op_result, 9, "result", 7));
                try std.testing.expectEqualStrings("trace", reply.object.get("need").?.object.get("m").?.string);
                try resultGroupRefusals(&c, 9, .trace, false);
                reply = try binReply(&c, "{\"m\":\"trace-result\",\"ref\":9,\"group\":\"g\"}");
            }
            try std.testing.expectEqual(@as(i64, 7), (try runEnd(reply)).object.get("result").?.integer);
            // A release can also hold the final reply after the worker ends.
            _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"u\",\"reason\":\"done\"}}", .{10}));
            reply = try binReply(&c, "{\"m\":\"pump\",\"ref\":11,\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}");
            try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
            try resultGroupRefusals(&c, 11, .release, binary);
            _ = try okOf(try binReply(&c, try binResult(a, .release_result, 11, null, null)));
            _ = try okOf(try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g\"}}", .{12}));
        }
    }
}

test "property and effect result Groups are checked in both layouts (#1492)" {
    for ([_]bool{ false, true }) |per_group| {
        for ([_]bool{ false, true }) |binary| {
            const s = Session.init(std.testing.allocator).?;
            defer s.deinit();
            var c = Client.init(s);
            defer c.deinit();
            const a = c.arena.allocator();
            _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"callbacks-fields-v1\"{s}]}}", .{ 0, if (per_group) ",\"group-exchanges-v1\"" else "" }));
            _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"segmentLifecycle\":true,\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\",\"segmentBound\":true}}]}}", .{1}));
            const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
            _ = try okOf(try c.send("{{\"m\":\"define-object-kind\",\"ref\":{d},\"name\":\"box\",\"props\":[{{\"name\":\"value\",\"shape\":\"number\"}}]}}", .{3}));
            inline for (.{ "g", "other" }) |group| {
                _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"" ++ group ++ "\"}}", .{4}));
            }
            _ = try okOf(try c.send("{{\"m\":\"object\",\"ref\":{d},\"group\":\"g\",\"kind\":\"box\",\"id\":\"one\"}}", .{5}));
            _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go o\\n ask api to read\\n return the value of o\\nend go\"}}", .{ 6, grant }));
            _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[{{\"$object\":[\"box\",\"one\"]}}]}}}}", .{7}));
            var reply = try binReply(&c, "{\"m\":\"pump\",\"ref\":8,\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}");
            for ([_]exchange.Result{ .effect, .op, .prop, .effect }) |kind| {
                try std.testing.expectEqualStrings(@tagName(kind), reply.object.get("need").?.object.get("m").?.string);
                try resultGroupRefusals(&c, 8, kind, binary);
                const callback: rp.Callback = switch (kind) {
                    .effect => .effect_result,
                    .op => .op_result,
                    .prop => .prop_result,
                    else => unreachable,
                };
                const frame = if (binary)
                    try binResult(a, callback, 8, if (kind == .effect) "ok" else if (kind == .prop) "value" else "result", if (kind == .effect) null else 7)
                else
                    try std.fmt.allocPrint(a, "{{\"m\":\"{s}-result\",\"ref\":8,\"group\":\"g\",\"result\":7,\"value\":7,\"status\":\"ok\"}}", .{@tagName(kind)});
                reply = try binReply(&c, frame);
            }
            try std.testing.expectEqual(@as(i64, 7), (try runEnd(reply)).object.get("result").?.integer);
        }
    }
}

test "callbacks-fields-v1: op and release needs and their results cross in binary (#1311)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    // A result before negotiation is a protocol error.
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binResult(a, .op_result, 1, "result", 1))));
    const hello = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"callbacks-fields-v1\",\"crossing-trace-v1\",\"abandoned-before-needs-v1\"]}}", .{1}));
    var offered = false;
    for (hello.object.get("features").?.array.items) |f| offered = offered or std.mem.eql(u8, f.string, rp.feature_callbacks);
    try std.testing.expect(offered and s.callbacks and !s.request_pump);
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"args\":[\"number\",\"text\"],\"result\":\"number\"}}],\"release\":true}}", .{2}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go n\\n ask api to read n, \\\"x\\\"\\n return it\\nend go\"}}", .{ 5, grant.object.get("grant").?.integer }));
    for (0..2) |round| {
        _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[4]}}}}", .{6}));
        const pumped = try binReply(&c, "{\"m\":\"pump\",\"ref\":7,\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}");
        errdefer std.debug.print("need: {f}\n", .{std.json.fmt(pumped, .{})});
        try std.testing.expectEqualStrings("need", pumped.object.get("binary").?.string);
        try std.testing.expectEqual(@as(i64, 7), pumped.object.get("ref").?.integer);
        try std.testing.expect(pumped.object.get("abandoned").? == .array and pumped.object.get("settled").? == .array);
        const need = pumped.object.get("need").?;
        try std.testing.expectEqualStrings("op", need.object.get("m").?.string);
        try std.testing.expectEqualStrings("read", need.object.get("operation").?.string);
        try std.testing.expectEqualStrings("immediate", need.object.get("mode").?.string);
        try std.testing.expectEqual(@as(i64, 4), need.object.get("args").?.array.items[0].integer);
        try std.testing.expectEqualStrings("x", need.object.get("args").?.array.items[1].string);
        try std.testing.expectEqual(@as(i64, 1791633600000000), need.object.get("now").?.integer);
        try std.testing.expectEqual(false, need.object.get("automatic").?.bool);
        // A mismatched result or another ref is refused; the need stays open.
        try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binResult(a, .prop_result, 7, "value", 1))));
        try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binResult(a, .op_result, 8, "result", 1))));
        try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binResult(a, .op_result, 7, "nonsense", 1))));
        // The binary result resumes it; the JSON form still does, too.
        var done = if (round == 0)
            try binReply(&c, try binResult(a, .op_result, 7, "result", 41))
        else
            try binReply(&c, "{\"m\":\"op-result\",\"ref\":7,\"group\":\"g\",\"result\":41}");
        while (done.object.get("need")) |n| {
            try std.testing.expectEqualStrings("trace", n.object.get("m").?.string);
            done = try binReply(&c, "{\"m\":\"trace-result\",\"ref\":7,\"group\":\"g\"}");
        }
        try std.testing.expectEqual(@as(i64, 41), (try reportOf(done, "run end")).object.get("result").?.integer);
    }
    // A Stop's Grant release is a binary need, answered in binary.
    _ = try okOf(try binReply(&c, "{\"m\":\"stop\",\"ref\":8,\"group\":\"g\",\"script\":\"s\",\"reason\":\"done\"}"));
    const stopped = try binReply(&c, "{\"m\":\"pump\",\"ref\":9,\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}");
    errdefer std.debug.print("stop: {f}\n", .{std.json.fmt(stopped, .{})});
    const release = stopped.object.get("need") orelse return unexpected(stopped);
    try std.testing.expectEqualStrings("release", release.object.get("m").?.string);
    try std.testing.expectEqualStrings("api", release.object.get("grant").?.string);
    try std.testing.expectEqualStrings("stop", release.object.get("reason").?.string);
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binResult(a, .op_result, 9, "result", 1))));
    _ = try okOf(try binReply(&c, try binResult(a, .release_result, 9, null, null)));
}

/// A protocol error's detail.
fn refusalOf(reply: Json) ![]const u8 {
    try std.testing.expectEqualStrings("protocol error", try errKind(reply));
    return reply.object.get("err").?.object.get("detail").?.string;
}

/// Scripts `s`, which asks `api` twice, and `t` and `u`, whose Grants'
/// releases a Stop queues, in traced Group `g`; refs 1..6 set up.
fn exchangeFixture(c: *Client, features: []const u8) !void {
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[{s}]}}", .{ 1, features }));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"release\":true,\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\"}}]}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{3}));
    for ([_][]const u8{ "s", "t", "u" }) |name| {
        const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{4}))).object.get("grant").?.integer;
        const source = if (std.mem.eql(u8, name, "s")) "on go\\n ask api to read\\n ask api to read\\n return it\\nend go" else "on idle\\nend idle";
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"{s}\",\"grants\":{{\"api\":{d}}},\"source\":\"{s}\"}}", .{ 5, name, grant, source }));
    }
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{6}));
}

test "a paused JSON exchange's refusals, and Pumps paused for Grant releases (#1481)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    try exchangeFixture(&c, "\"crossing-trace-v1\"");
    // A Stop between exchanges runs in the Pump, whose Grant release
    // pauses it before its first need.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"t\",\"reason\":\"done\"}}", .{7}));
    var reply = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8});
    errdefer std.debug.print("last: {f}\n", .{std.json.fmt(reply, .{})});
    try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
    // Awaiting the release: other results are refused, and other inputs
    // go through paused admission.
    try std.testing.expectEqualStrings("a Grant release is waiting for its release-result", try refusalOf(try c.sendRef(8, "{{\"m\":\"op-result\",\"ref\":8,\"result\":1}}", .{})));
    try std.testing.expectEqualStrings("the worker ref is reserved for its result", try refusalOf(try c.sendRef(8, "{{\"m\":\"deliver\",\"ref\":8,\"group\":\"g\",\"to\":{{\"script\":\"t\"}},\"message\":{{\"name\":\"idle\"}}}}", .{})));
    try std.testing.expectEqualStrings("a paused input must address the worker's Group", try refusalOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1}}", .{9})));
    try std.testing.expectEqualStrings("a Grant release is waiting for its release-result", try refusalOf(try c.send("{{\"m\":\"release-result\",\"ref\":{d},\"group\":\"g\"}}", .{9})));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"t\"}},\"message\":{{\"name\":\"idle\"}}}}", .{9}));
    reply = try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":8}}", .{});
    try std.testing.expectEqualStrings("op", reply.object.get("need").?.object.get("m").?.string);
    // Awaiting the op's result: a result under another ref is refused.
    try std.testing.expectEqualStrings("a Pump is waiting for its result", try refusalOf(try c.send("{{\"m\":\"op-result\",\"ref\":{d},\"group\":\"g\",\"result\":1}}", .{9})));
    try std.testing.expectEqualStrings("a Pump is waiting for its result", try refusalOf(try c.send("{{\"m\":\"op-result\",\"ref\":{d},\"result\":1}}", .{9})));
    try std.testing.expectEqualStrings("the result does not match the need", try refusalOf(try c.sendRef(8, "{{\"m\":\"prop-result\",\"ref\":8,\"value\":1}}", .{})));
    try std.testing.expectEqualStrings("the result does not match the need", try refusalOf(try c.sendRef(8, "{{\"m\":\"effect-result\",\"ref\":8,\"status\":\"ok\"}}", .{})));
    for ([_][]const u8{ "release-result", "trace-result" }) |m| {
        try std.testing.expectEqualStrings("a Pump is waiting for its result", try refusalOf(try c.sendRef(8, "{{\"m\":\"{s}\",\"ref\":8,\"group\":\"g\"}}", .{m})));
    }
    try std.testing.expectEqualStrings("the worker ref is reserved for its result", try refusalOf(try c.sendRef(8, "{{\"m\":\"deliver\",\"ref\":8,\"group\":\"g\"}}", .{})));
    // A Stop admitted while paused runs when the Pump goes on, after the
    // crossing's Trace, and its release pauses the Pump again.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"u\",\"reason\":\"done\"}}", .{10}));
    reply = try c.sendRef(8, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":8,\"result\":1}}", .{});
    // Awaiting the crossing's Trace.
    try std.testing.expectEqualStrings("trace", reply.object.get("need").?.object.get("m").?.string);
    try std.testing.expectEqualStrings("a crossing is waiting for trace-result", try refusalOf(try c.sendRef(8, "{{\"m\":\"op-result\",\"ref\":8,\"result\":1}}", .{})));
    try std.testing.expectEqualStrings("a crossing is waiting for trace-result", try refusalOf(try c.send("{{\"m\":\"trace-result\",\"ref\":{d},\"group\":\"g\"}}", .{9})));
    reply = try c.sendRef(8, "{{\"m\":\"trace-result\",\"ref\":8,\"group\":\"g\"}}", .{});
    try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
    try std.testing.expectEqualStrings("u", reply.object.get("need").?.object.get("script").?.string);
    try std.testing.expectEqualStrings("a Grant release is waiting for its release-result", try refusalOf(try c.sendRef(8, "{{\"m\":\"op-result\",\"ref\":8,\"result\":1}}", .{})));
    reply = try c.sendRef(8, "{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":8}}", .{});
    try std.testing.expectEqualStrings("op", reply.object.get("need").?.object.get("m").?.string);
    reply = try c.sendRef(8, "{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":8,\"result\":2}}", .{});
    while (reply.object.get("need")) |n| {
        try std.testing.expectEqualStrings("trace", n.object.get("m").?.string);
        reply = try c.sendRef(8, "{{\"m\":\"trace-result\",\"ref\":8,\"group\":\"g\"}}", .{});
    }
    try std.testing.expectEqual(@as(i64, 2), (try runEnd(reply)).object.get("result").?.integer);
    // With nothing open, a result is not a message the Session knows.
    try std.testing.expectEqualStrings("unknown or unsupported message", try refusalOf(try c.sendRef(8, "{{\"m\":\"op-result\",\"ref\":8,\"result\":2}}", .{})));
}

test "a paused binary exchange refuses results as JSON does (#1496)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    try exchangeFixture(&c, "\"callbacks-fields-v1\",\"crossing-trace-v1\"");
    var reply = try binReply(&c, "{\"m\":\"pump\",\"ref\":7,\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}");
    errdefer std.debug.print("last: {f}\n", .{std.json.fmt(reply, .{})});
    try std.testing.expectEqualStrings("op", reply.object.get("need").?.object.get("m").?.string);
    // Awaiting the op's result: the ref is checked before the kind.
    try std.testing.expectEqualStrings("a Pump is waiting for its result", try refusalOf(try binReply(&c, try binResult(a, .op_result, 8, "result", 1))));
    try std.testing.expectEqualStrings("a Pump is waiting for its result", try refusalOf(try binReply(&c, try binResult(a, .prop_result, 8, "value", 1))));
    try std.testing.expectEqualStrings("the result does not match the need", try refusalOf(try binReply(&c, try binResult(a, .prop_result, 7, "value", 1))));
    try std.testing.expectEqualStrings("the result does not match the need", try refusalOf(try binReply(&c, try binResult(a, .effect_result, 7, "ok", null))));
    try std.testing.expectEqualStrings("a Pump is waiting for its result", try refusalOf(try binReply(&c, try binResult(a, .release_result, 7, null, null))));
    reply = try binReply(&c, try binResult(a, .op_result, 7, "result", 1));
    // Awaiting the crossing's Trace, which only JSON answers.
    try std.testing.expectEqualStrings("trace", reply.object.get("need").?.object.get("m").?.string);
    try std.testing.expectEqualStrings("a crossing is waiting for trace-result", try refusalOf(try binReply(&c, try binResult(a, .op_result, 7, "result", 1))));
    try std.testing.expectEqualStrings("a crossing is waiting for trace-result", try refusalOf(try binReply(&c, try binResult(a, .op_result, 8, "result", 1))));
    reply = try binReply(&c, "{\"m\":\"trace-result\",\"ref\":7,\"group\":\"g\"}");
    try std.testing.expectEqualStrings("op", reply.object.get("need").?.object.get("m").?.string);
    reply = try binReply(&c, try binResult(a, .op_result, 7, "result", 2));
    while (reply.object.get("need")) |n| {
        try std.testing.expectEqualStrings("trace", n.object.get("m").?.string);
        reply = try binReply(&c, "{\"m\":\"trace-result\",\"ref\":7,\"group\":\"g\"}");
    }
    _ = try okOf(reply);
    // A final reply held behind a Grant release: only its result is taken.
    _ = try okOf(try c.send("{{\"m\":\"stop\",\"ref\":{d},\"group\":\"g\",\"script\":\"t\",\"reason\":\"done\"}}", .{8}));
    reply = try binReply(&c, "{\"m\":\"pump\",\"ref\":9,\"group\":\"g\",\"now\":\"2026-10-10T12:00:01Z\"}");
    try std.testing.expectEqualStrings("release", reply.object.get("need").?.object.get("m").?.string);
    for ([_]i64{ 9, 10 }) |ref| {
        try std.testing.expectEqualStrings("a Grant release is waiting for its release-result", try refusalOf(try binReply(&c, try binResult(a, .op_result, ref, "result", 1))));
        try std.testing.expectEqualStrings("a Grant release is waiting for its release-result", try refusalOf(try binReply(&c, try binResult(a, .release_result, ref + 1, null, null))));
    }
    _ = try okOf(try binReply(&c, try binResult(a, .release_result, 9, null, null)));
    // With nothing open, a binary result is not a message the Session knows.
    try std.testing.expectEqualStrings("unknown or unsupported message", try refusalOf(try binReply(&c, try binResult(a, .op_result, 9, "result", 1))));
}

test "a waiting restore refuses a result before checking its Group, in both layouts (#1569)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"callbacks-fields-v1\",\"group-exchanges-v1\"]}}", .{1}));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\"}}]}}", .{2}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{3}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go\\n  ask api to read\\nend go\\n\"}}", .{ 5, grant }));
    const save = (try okOf(try c.send("{{\"m\":\"save\",\"ref\":{d},\"group\":\"g\"}}", .{6}))).object.get("save").?.object.get("$bytes").?.string;
    const asked = try c.send("{{\"m\":\"restore\",\"ref\":{d},\"group\":\"g2\",\"name\":\"g\",\"save\":{{\"$bytes\":\"{s}\"}}}}", .{ 7, save });
    try std.testing.expectEqualStrings("resolve", (asked.object.get("need") orelse return unexpected(asked)).object.get("m").?.string);
    for ([_][]const u8{ "g", "unknown" }) |group| {
        const waiting = "a restore is waiting for its resolve-result";
        try std.testing.expectEqualStrings(waiting, try refusalOf(try binReply(&c, try binResultGroup(a, .op_result, 8, group, "result", 1))));
        try std.testing.expectEqualStrings(waiting, try refusalOf(try c.send("{{\"m\":\"op-result\",\"ref\":{d},\"group\":\"{s}\",\"result\":1}}", .{ 8, group })));
    }
    _ = try okOf(try c.sendRef(7, "{{\"m\":\"resolve-result\",\"ref\":{d},\"grants\":[{d}],\"objects\":[]}}", .{ 7, grant }));
}

/// A settle-pump with one settlement of `call`, or with `outcome` malformed.
fn binSettlePump(a: Allocator, ref: i64, call: []const u8, outcome: []const u8, value: i64) ![]u8 {
    var w = rp.Writer.init(a);
    defer w.deinit();
    try binInput(&w, .settle_pump, ref, "g");
    try w.key("now");
    try w.instant(.{ .seconds = now_2026, .micros = 0 });
    try w.key("settlements");
    try w.list(1);
    try w.begin(rp.settlement_fields, true);
    try w.key("call");
    try w.ptext(call);
    try w.key("outcome");
    try w.ptext(outcome);
    try w.key("value");
    try w.int(value);
    try w.end();
    try w.end();
    return w.finish();
}

/// A `queue-fields-v1` input to `script`, or to all with `script` null.
fn binQueued(a: Allocator, m: rp.Message, ref: i64, script: ?[]const u8, name: []const u8, broadcast: ?bool) ![]u8 {
    var w = rp.Writer.init(a);
    defer w.deinit();
    try binInput(&w, m, ref, "g");
    if (script) |sc| {
        try w.key("to");
        try w.begin(&.{}, false);
        try w.key("script");
        try w.ptext(sc);
        try w.end();
    }
    try w.key("message");
    try w.begin(&.{}, false);
    try w.key("name");
    try w.ptext(name);
    try w.key("args");
    try w.list(0);
    try w.end();
    if (broadcast) |b| {
        try w.key("broadcast");
        try w.byte(if (b) rp.tag.true_ else rp.tag.false_);
    }
    try w.end();
    return w.finish();
}

test "queue-fields-v1: queued Deliveries, Broadcasts and Decisions admit in binary (#1374)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    // It needs the fields layout, and the inputs need it negotiated.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"queue-fields-v1\"]}}", .{1})));
    _ = try okOf(try binHello(&c, 2, "request-pump-fields-v1"));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on ping\\n return 1\\nend ping\"}}", .{4}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binQueued(a, .deliver, 5, "s", "ping", null))));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"crossing-trace-v1\",\"function-metadata-v1\",\"core-message-v1\",\"group-exchanges-v1\",\"request-pump-fields-v1\",\"queue-fields-v1\"]}}", .{6}));
    try std.testing.expect(s.queue_fields);

    const delivered = try binReply(&c, try binQueued(a, .deliver, 7, "s", "ping", null));
    errdefer std.debug.print("delivered: {f}\n", .{std.json.fmt(delivered, .{})});
    try std.testing.expectEqualStrings("admission", delivered.object.get("binary").?.string);
    const id = delivered.object.get("delivery").?.string;
    const pumped = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{8});
    try std.testing.expectEqualStrings(id, (try reportOf(pumped, "run end")).object.get("delivery").?.string);

    // A Broadcast's admission names the Broadcast id.
    const broadcast = try binReply(&c, try binQueued(a, .broadcast, 9, null, "ping", null));
    errdefer std.debug.print("broadcast: {f}\n", .{std.json.fmt(broadcast, .{})});
    const all = try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{10});
    try std.testing.expectEqualStrings(broadcast.object.get("delivery").?.string, (try reportOf(all, "run end")).object.get("broadcast").?.string);

    // Decisions, to a Script and to all, are admitted with their ids.
    const decided = try binReply(&c, try binQueued(a, .decide, 11, "s", "ping", null));
    try std.testing.expect(decided.object.get("delivery") != null);
    const to_all = try binReply(&c, try binQueued(a, .decide, 12, null, "ping", true));
    try std.testing.expect(to_all.object.get("delivery") != null);

    // Refusals keep their JSON codes, in the admission reply.
    for ([_]struct { []const u8, ?[]const u8, ?bool }{
        .{ "unknown Script", "nobody", null },
        .{ "a Broadcast Decision with a target", "s", true },
        .{ "a Decision with no target", null, false },
    }) |case| {
        errdefer std.debug.print("case: {s}\n", .{case[0]});
        const refused = try binReply(&c, try binQueued(a, .decide, 13, case[1], "ping", case[2]));
        try std.testing.expectEqualStrings("invalid value", refused.object.get("err").?.object.get("code").?.string);
    }
}

test "settlements-fields-v1: a settle-pump applies its settlements, then Pumps (#1320)" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    // It needs the fields layout, and a settle-pump needs it negotiated.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"settlements-fields-v1\"]}}", .{1})));
    _ = try okOf(try binHello(&c, 2, "request-pump-fields-v1"));
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binSettlePump(a, 3, "x", "answer", 1))));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"crossing-trace-v1\",\"function-metadata-v1\",\"core-message-v1\",\"request-pump-fields-v1\",\"settlements-fields-v1\"]}}", .{4}));
    try std.testing.expect(s.settlements);
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"suspending\",\"args\":[],\"result\":\"number\"}}]}}", .{5}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go\\n ask api to read and wait\\n return it + 1\\nend go\"}}", .{ 8, grant.object.get("grant").?.integer }));
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[]}}}}", .{9}));
    const pumped = try binReply(&c, "{\"m\":\"pump\",\"ref\":10,\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}");
    const need = pumped.object.get("need") orelse return unexpected(pumped);
    const call = need.object.get("call").?.string;
    _ = try binReply(&c, "{\"m\":\"op-result\",\"ref\":10,\"group\":\"g\",\"started\":true}");
    // A malformed settlement is a protocol error, and an unknown call
    // refuses the Pump; neither applies anything.
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binSettlePump(a, 11, call, "nonsense", 41))));
    const refused = try binReply(&c, try binSettlePump(a, 12, "s.r9.c1", "answer", 41));
    errdefer std.debug.print("refused: {f}\n", .{std.json.fmt(refused, .{})});
    try std.testing.expectEqualStrings("unknown call", refused.object.get("err").?.object.get("code").?.string);
    _ = try okOf(try binHello(&c, 20, "broadcast-drained-v1"));
    _ = try okOf(try binReply(&c,
        \\{"m":"broadcast","ref":21,"group":"g","message":{"name":"missing"}}
    ));
    const done = try binReply(&c, try binSettlePump(a, 13, call, "answer", 41));
    errdefer std.debug.print("done: {f}\n", .{std.json.fmt(done, .{})});
    try std.testing.expectEqualStrings("b1", (try reportOf(done, "broadcast drained")).object.get("broadcast").?.string);
    try std.testing.expectEqual(@as(i64, 42), (try reportOf(done, "run end")).object.get("result").?.integer);
    // A later Pump releases the retired call. Its id remains known, so a
    // late binary answer is accepted and ignored just like a JSON answer.
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{14}));
    try std.testing.expect(s.groupNamed("g").?.group.group.callById("s/r1.c1") == null);
    const late = try binReply(&c, try binSettlePump(a, 15, "s/r1.c1", "answer", 1));
    try std.testing.expectEqualStrings("idle", late.object.get("state").?.string);
}

test "request-pump negotiation is required, and the map layout is unknown" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{1}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binPump(a, 2, now_2026))));
    // The retired map layout is refused as any unknown feature is.
    const unknown = try binHello(&c, 3, "request-pump-nonsense-v1");
    const map = try binHello(&c, 3, "request-pump-map-v1");
    try std.testing.expectEqualStrings("protocol error", try errKind(map));
    try std.testing.expectEqualStrings(try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(unknown, .{})}), try std.fmt.allocPrint(a, "{f}", .{std.json.fmt(map, .{})}));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"request-pump-fields-v1\",\"binary-frames-v1\"]}}", .{4})));
    try std.testing.expect(!s.request_pump);
    const hello = try okOf(try binHello(&c, 5, "request-pump-fields-v1"));
    var offered: usize = 0;
    for (hello.object.get("features").?.array.items) |f| {
        if (std.mem.eql(u8, f.string, rp.feature_fields)) offered += 1;
        try std.testing.expect(!std.mem.eql(u8, f.string, "request-pump-map-v1"));
    }
    try std.testing.expectEqual(@as(usize, 1), offered);
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[]}}", .{8}));
    try std.testing.expect(s.request_pump);
    // Layout byte 00, another version and a lone prefix are refused.
    const map_frame = try binPump(a, 9, now_2026);
    map_frame[rp.prefix.len] = 0x00;
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, map_frame)));
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, "NTB\x02\x00\x00")));
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, "NTB\x01")));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"cancel-correlated\",\"ref\":{d},\"group\":\"g\",\"token\":1}}", .{10})));
    // The fields layout still works.
    try std.testing.expectEqualStrings("completion", (try binReply(&c, try binPump(a, 11, now_2026))).object.get("binary").?.string);
}

test "binary Requests, Pumps and combined Requests" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    _ = try okOf(try binHello(&c, 1, rp.feature_fields));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\",\"trace\":true}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on inc n\\n  return n + 1\\nend inc\\n\"}}", .{3}));
    // An ordinary Request is admitted.
    const admitted = try binReply(&c, try binRequest(a, .request, 4, 0, "s", "inc", &.{-3}, 0));
    const adm = admitted;
    try std.testing.expectEqualStrings("d1", adm.object.get("delivery").?.string);
    // Its Pump ends in a binary completion carrying typed Reports.
    const pumped = try binReply(&c, try binPump(a, 5, now_2026));
    try std.testing.expectEqual(@as(i64, 5), pumped.object.get("ref").?.integer);
    const ok = pumped;
    try std.testing.expectEqualStrings("idle", ok.object.get("state").?.string);
    try std.testing.expect(pumped.object.get("delivery") == null and pumped.object.get("token") == null);
    try std.testing.expectEqual(@as(usize, 0), pumped.object.get("abandoned").?.array.items.len);
    const end = try reportOf(pumped, "run end");
    try std.testing.expectEqualStrings("d1", end.object.get("delivery").?.string);
    try std.testing.expectEqual(@as(i64, -2), end.object.get("result").?.integer);
    // A combined Request admits once, Pumps once, and carries its token.
    const both = try binReply(&c, try binRequest(a, .request_pump, 6, 41, "s", "inc", &.{1}, now_2026 + 1));
    errdefer std.debug.print("combined reply: {f}\n", .{std.json.fmt(both, .{})});
    try std.testing.expectEqualStrings("d2", both.object.get("delivery").?.string);
    try std.testing.expectEqual(@as(i64, 41), both.object.get("token").?.integer);
    try std.testing.expectEqual(@as(i64, 2), (try reportOf(both, "run end")).object.get("result").?.integer);
    var traced_request = false;
    const trace = both.object.get("trace").?.array.items;
    for (trace) |line| {
        if (std.mem.startsWith(u8, line.string, "> request d2 to=s")) traced_request = true;
        try std.testing.expect(!std.mem.containsAtLeast(u8, line.string, 1, "request-pump"));
    }
    try std.testing.expect(traced_request);
    // Its token is retired with its final reply.
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"cancel-correlated\",\"ref\":{d},\"group\":\"g\",\"token\":41}}", .{7})));
    try std.testing.expectEqual(@as(usize, 0), s.bindings.items.len);
    // A Function Value crosses back into call-pump as its own item.
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"m\",\"source\":\"on make n\\n  return given x: x + n\\nend make\\n\"}}", .{8}));
    const made = try binReply(&c, try binRequest(a, .request_pump, 9, 42, "m", "make", &.{5}, now_2026 + 2));
    const raw = (try reportOf(made, "run end")).object.get("result").?.object.get("$raw").?.string;
    try std.testing.expectEqual(@as(u8, 0x13), raw[0]);
    var w = rp.Writer.init(a);
    try binInput(&w, .call_pump, 10, "g");
    try w.key("token");
    try w.int(43);
    try w.key("fn");
    try w.raw(raw);
    try w.key("args");
    try w.list(1);
    try w.int(3);
    try w.key("now");
    try w.instant(.{ .seconds = now_2026 + 3, .micros = 0 });
    try w.end();
    const called = try binReply(&c, try w.finish());
    try std.testing.expectEqualStrings("d4", called.object.get("delivery").?.string);
    try std.testing.expectEqual(@as(i64, 8), (try reportOf(called, "run end")).object.get("result").?.integer);
}

test "malformed binary frames are JSON protocol errors and change nothing" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    _ = try okOf(try binHello(&c, 1, rp.feature_fields));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"name\":\"g\"}}", .{2}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on inc n\\n  return n + 1\\nend inc\\n\"}}", .{3}));
    const good = try binRequest(a, .request_pump, 4, 9, "s", "inc", &.{1}, now_2026);
    const extra = try std.mem.concat(a, u8, &.{ good, &.{0} });
    const wrong_tag = try a.dupe(u8, good);
    wrong_tag[rp.prefix.len + 1] = 0x81;
    const short = good[0 .. good.len - 1];
    const bad_count = try a.dupe(u8, good);
    bad_count[rp.prefix.len + 3] -= 1;
    for ([_][]const u8{ extra, wrong_tag, short, bad_count, "NTB\x01\x01\x7f" }) |frame| {
        const reply = try binReply(&c, frame);
        try std.testing.expectEqualStrings("protocol error", try errKind(reply));
    }
    // A duplicate or zero token, before admission.
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binRequest(a, .request_pump, 5, 0, "s", "inc", &.{1}, now_2026))));
    // A refused admission neither Pumps nor binds its token.
    const refused = try binReply(&c, try binRequest(a, .request_pump, 6, 9, "nobody", "inc", &.{1}, now_2026));
    try std.testing.expectEqualStrings("admission", refused.object.get("binary").?.string);
    try std.testing.expectEqualStrings("invalid value", refused.object.get("err").?.object.get("code").?.string);
    try std.testing.expectEqual(@as(usize, 0), s.bindings.items.len);
    // Nothing consumed a delivery id.
    const both = try binReply(&c, good);
    try std.testing.expectEqualStrings("d1", both.object.get("delivery").?.string);
}

test "a combined exchange pauses at JSON needs, takes token cancellation and ends in binary" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    _ = try okOf(try binHello(&c, 0, rp.feature_fields));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"ops\":[{{\"name\":\"read\",\"mode\":\"immediate\",\"result\":\"number\"}}]}}", .{1}));
    const grant = try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}));
    for ([_][]const u8{ "g", "h" }) |group| {
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"{s}\",\"name\":\"{s}\",\"trace\":true}}", .{ 3, group, group }));
        _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"{s}\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"on go\\n ask api to read\\n return it\\nend go\\non inc n\\n return n + 1\\nend inc\"}}", .{ 4, group, grant.object.get("grant").?.integer }));
    }
    // Earlier work stays ahead: the combined input waits behind it.
    _ = try okOf(try c.send("{{\"m\":\"request\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\"}}}}", .{5}));
    const need = try binReply(&c, try binRequest(a, .request_pump, 6, 77, "s", "inc", &.{1}, now_2026));
    try std.testing.expectEqualStrings("op", need.object.get("need").?.object.get("m").?.string);
    try std.testing.expectEqual(@as(usize, 1), s.bindings.items.len);
    // The token is active: a duplicate is refused, another Group can't use it.
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, try binRequestTo(a, .request_pump, 7, "h", 77, "s", "inc", &.{}, now_2026))));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"cancel-correlated\",\"ref\":{d},\"group\":\"h\",\"token\":77}}", .{8})));
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"cancel-correlated\",\"ref\":{d},\"group\":\"g\",\"token\":78}}", .{9})));
    // A competing Pump, ordinary or combined, is refused before admission.
    const competing = try binReply(&c, try binPump(a, 10, now_2026));
    try std.testing.expectEqualStrings("reentrant call", competing.object.get("err").?.object.get("code").?.string);
    const competing_both = try binReply(&c, try binRequest(a, .request_pump, 11, 79, "s", "inc", &.{}, now_2026));
    try std.testing.expectEqualStrings("reentrant call", competing_both.object.get("err").?.object.get("code").?.string);
    try std.testing.expectEqual(@as(usize, 1), s.bindings.items.len);
    // Cancellation by token is admitted while the worker waits at its need.
    _ = try okOf(try c.send("{{\"m\":\"cancel-correlated\",\"ref\":{d},\"group\":\"g\",\"token\":77}}", .{12}));
    // The JSON result resumes it; the final reply is binary, carrying the token.
    var done = try binReply(&c, "{\"m\":\"op-result\",\"ref\":6,\"group\":\"g\",\"result\":7}");
    // Crossing Trace pauses add further JSON continuations.
    while (done.object.get("need")) |n| {
        try std.testing.expectEqualStrings("trace", n.object.get("m").?.string);
        done = try binReply(&c, "{\"m\":\"trace-result\",\"ref\":6,\"group\":\"g\"}");
    }
    try std.testing.expectEqualStrings("d2", done.object.get("delivery").?.string);
    try std.testing.expectEqual(@as(i64, 77), done.object.get("token").?.integer);
    try std.testing.expectEqual(@as(i64, 7), (try reportOf(done, "run end")).object.get("result").?.integer);
    try std.testing.expectEqual(@as(usize, 0), s.bindings.items.len);
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"cancel-correlated\",\"ref\":{d},\"group\":\"g\",\"token\":77}}", .{13})));
    // A later JSON Pump replies in JSON. As cancel-delivery, the queued
    // cancellation lands at its drain, with cancel-delivery's own record.
    const next = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{14}));
    var cancelled = false;
    for (next.object.get("trace").?.array.items) |line| {
        if (std.mem.eql(u8, line.string, "> cancel-delivery d2")) cancelled = true;
    }
    if (!cancelled) return unexpected(next);
}

test "drop-group and lookup stay exact with many live Groups" {
    const t = std.testing;
    const gpa = t.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\"]}}", .{1}));
    const n = 600;
    var ref: i64 = 10;
    for (0..n) |i| {
        ref += 1;
        _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g{d}\",\"name\":\"g{d}\",\"trace\":false}}", .{ ref, i, i }));
    }
    // Drop the first, the last and every third Group between, last first.
    var i: usize = n;
    while (i > 0) {
        i -= 1;
        if (i % 3 != 0 and i != n - 1) continue;
        ref += 1;
        _ = try okOf(try c.send("{{\"m\":\"drop-group\",\"ref\":{d},\"group\":\"g{d}\"}}", .{ ref, i }));
    }
    // Every survivor still answers to its handle; every dropped handle is
    // unknown and free to reuse.
    for (0..n) |k| {
        const dropped = k % 3 == 0 or k == n - 1;
        ref += 1;
        const reply = try c.send("{{\"m\":\"inspect\",\"ref\":{d},\"group\":\"g{d}\"}}", .{ ref, k });
        if (dropped) try t.expectEqualStrings("host error", try errKind(reply)) else _ = try okOf(reply);
        ref += 1;
        const again = try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g{d}\",\"name\":\"g{d}\",\"trace\":false}}", .{ ref, k, k });
        if (dropped) _ = try okOf(again) else try t.expectEqualStrings("host error", try errKind(again));
    }
    try t.expectEqual(@as(usize, n), s.groups.count());
}

fn binLoadFrame(a: Allocator, ref: i64, name: []const u8, source: []const u8, create: bool) ![]u8 {
    var w = rp.Writer.init(a);
    defer w.deinit();
    try binInput(&w, .load, ref, "g");
    try w.key("name");
    try w.ptext(name);
    try w.key("source");
    try w.ptext(source);
    if (create) {
        try w.key("newGroup");
        try w.begin(&.{}, false);
        try w.key("name");
        try w.ptext("tenant");
        try w.key("trace");
        try w.boolean(true);
        try w.end();
    }
    try w.end();
    return w.finish();
}

test "load-fields-v1 creates once, keeps refused-load diagnostics and recovers from malformed frames" {
    const a = std.testing.allocator;
    const s = Session.init(a) orelse return error.OutOfMemory;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const source = "on ping\n return 1\nend ping\n";
    const first = try binLoadFrame(a, 2, "s", source, true);
    defer a.free(first);
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, first)));
    try std.testing.expectEqual(@as(usize, 0), s.groups.count());
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"load-fields-v1\",\"crossing-trace-v1\",\"group-exchanges-v1\"]}}", .{1}));
    _ = try okOf(try binReply(&c, first));
    try std.testing.expectEqual(@as(usize, 1), s.groups.count());
    try std.testing.expectEqualStrings("host error", try errKind(try binReply(&c, first)));
    const broken = try binLoadFrame(a, 3, "broken", "on x\n return (\nend x\n", false);
    defer a.free(broken);
    const refused = try binReply(&c, broken);
    try std.testing.expectEqualStrings("load error", try errKind(refused));
    try std.testing.expect((field(refused, "trace") orelse return error.TestUnexpectedResult).array.items.len > 0);
    const later = try binLoadFrame(a, 4, "later", source, false);
    defer a.free(later);
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, later[0 .. later.len - 1])));
    const invalid = try binLoadFrame(a, 5, "invalid", &.{0xff}, false);
    defer a.free(invalid);
    try std.testing.expectEqualStrings("protocol error", try errKind(try binReply(&c, invalid)));
    _ = try okOf(try binReply(&c, later));
    try std.testing.expect(Direct.groupScript(s.groupNamed("g").?.group, "later", 5) != null);
}

/// A Report of each kind with every optional field it can carry.
fn reportSample(a: Allocator, comptime kind: std.meta.Tag(machine.report.Report)) !machine.report.Report {
    const R = machine.report;
    const ancestry: R.Ancestry = .{ .root = "d1", .parent_run = "r1", .parent_call = "c1" };
    return switch (kind) {
        .broadcast_drained => .{ .broadcast_drained = .{ .broadcast = "b1", .recipients = &.{ "d3", "d4" } } },
        .broadcast_cancelled => .{ .broadcast_cancelled = "b1" },
        .charge_result => .{ .charge_result = .{ .request = "q1", .call = "c1", .fuel = 7, .status = .accepted } },
        .run_end => .{ .run_end = .{
            .script = "s",
            .run = "r1",
            .delivery = "d1",
            .broadcast = "b1",
            .handler = "ping",
            .fallback = true,
            .climbed = true,
            .outcome = .effect_failure,
            .effect = .{ .script = "s", .run = "r1", .grant = "g", .segment = "1", .phase = "commit", .status = "unknown", .scope = "run" },
            .cleanup_failed = .{ .limit = "fuel" },
            .result = try model.text(a, "done"),
            .err = try model.map(a, try a.dupe(model.Pair, &.{.{ .key = "code", .value = try model.text(a, "boom") }})),
            .limit = "fuel",
            .at = .{ .unit = "s", .line = 3, .column = 5, .handler = "ping", .pc = 9 },
            .fuel = 11,
            .alloc = 13,
        } },
        .stop => .{ .stop = .{ .script = "s", .reason = "stop", .discarded_runs = &.{ "r1", "r2" }, .dropped_messages = &.{"d2"}, .pending_calls = &.{} } },
        .unhandled => .{ .unhandled = .{ .delivery = "d1", .message = "ping", .args = try a.dupe(*Value, &.{ try model.text(a, "x"), try model.text(a, "y") }) } },
        .call_failed => .{ .call_failed = .{ .script = "s", .call = "c1", .capability = "Clock", .operation = "now", .detail = "broken" } },
        .effect_failure => .{ .effect_failure = .{ .script = "s", .run = "r1", .grant = "g", .segment = "1", .phase = "commit", .status = "unknown", .scope = "run" } },
        .decided => .{ .decided = .{
            .broadcast = "b1",
            .verdict = .vetoed,
            .vetoes = try a.dupe(R.Veto, &.{.{ .script = "s", .run = "r1", .reason = try model.text(a, "no") }}),
            .undecided = &.{.{ .script = "t", .run = "r2", .outcome = .errored }},
        } },
        .host_error => .{ .host_error = .{ .code = "mailbox full", .detail = "s" } },
        .run_started => .{ .run_started = .{ .ancestry = ancestry, .script = "s", .run = "r1", .delivery = "d1", .selector = "ping", .args = try a.dupe(*Value, &.{try model.text(a, "x")}) } },
        .run_discarded => .{ .run_discarded = .{ .ancestry = ancestry, .script = "s", .run = "r1", .reason = "reload" } },
        .run_accounting => .{ .run_accounting = .{ .ancestry = ancestry, .script = "s", .run = "r1", .fuel = 5, .state = .terminal } },
        .causal_work => .{ .causal_work = .{ .root = "d1", .live_runs = 1, .queued_messages = 2, .discarded_messages = 3 } },
    };
}

test "every Report decodes to the same fields in the JSON and fields layouts" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    inline for (@typeInfo(machine.report.Report).@"union".field_names) |name| {
        const report = try reportSample(a, @field(std.meta.Tag(machine.report.Report), name));
        errdefer std.debug.print("Report: {s}\n", .{name});
        var o = Out.init(a);
        try writeReport(&o, report, true);
        const json = try o.finish();
        const tree = (try std.json.parseFromSlice(Json, a, json, .{ .parse_numbers = false })).value;
        var w = rp.Writer.init(a);
        try binReport(&w, s, report, true);
        try @import("../envelope_vectors_test.zig").checkReport(a, w.out.items, tree);
    }
}

test "the Inspect reply walks the catalogue's views and writes the shared inspection vector" {
    const gpa = std.testing.allocator;
    var arena = std.heap.ArenaAllocator.init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const Vector = struct { name: []const u8, view: ?[]const u8 = null, tree: []const u8 };
    const vectors = try std.json.parseFromSliceLeaky([]Vector, a, @embedFile("envelope-frames"), .{ .ignore_unknown_fields = true });
    const want = for (vectors) |v| {
        if (std.mem.eql(u8, v.name, "inspection")) break v.tree;
    } else return error.NoInspectionVector;
    const parsed = try std.json.parseFromSliceLeaky(Json, a, want, .{ .parse_numbers = false });
    var held_values: std.ArrayList(*Value) = .empty;
    defer {
        for (held_values.items) |v| v.release();
        held_values.deinit(a);
    }
    const Decode = struct {
        fn of(al: Allocator, held: *std.ArrayList(*Value), j: Json) !*Value {
            const v = try encoding.decodeParsed(gpa, j, .{});
            try held.append(al, v);
            return v;
        }
    };
    const s0 = parsed.object.get("scripts").?.array.items[0];
    const vars = s0.object.get("vars").?.array.items;
    const pairs = [_]talk.Pair{
        .{ .key = "count", .key_len = 5, .value = try Decode.of(a, &held_values, vars[0].array.items[1]) },
        .{ .key = "label", .key_len = 5, .value = try Decode.of(a, &held_values, vars[1].array.items[1]) },
    };
    const calls = [_]talk.Id{.{ .data = "c1", .len = 2 }};
    const until = try model.dates.parseInstant("2026-10-19T12:00:00.25Z");
    const runs = [_]talk.RunView{
        .{ .id = "r1", .id_len = 2, .status = .suspended, .handler = "ping", .handler_len = 4, .wait = "call", .wait_len = 4, .has_until = true, .until_seconds = until.seconds, .until_micros = until.micros, .calls = &calls, .calls_len = 1 },
        .{ .id = "r2", .id_len = 2, .status = .ready, .handler = "tick", .handler_len = 4 },
    };
    const args = s0.object.get("mailbox").?.array.items[0].object.get("message").?.object.get("args").?.array.items;
    const ping_args = [_]*Value{ try Decode.of(a, &held_values, args[0]), try Decode.of(a, &held_values, args[1]) };
    const mailbox = [_]talk.MessageView{
        .{ .delivery = "d1", .delivery_len = 2, .from = "t", .from_len = 1, .message = .{ .name = "ping", .name_len = 4, .args = &ping_args, .args_len = 2 } },
        .{ .delivery = "", .delivery_len = 0, .from = "", .from_len = 0, .message = .{ .name = "tick", .name_len = 4, .args = null, .args_len = 0 } },
    };
    const disabled = [_]talk.Id{.{ .data = "api", .len = 3 }};
    const scripts = [_]talk.ScriptView{
        .{ .disabled_grants = &disabled, .disabled_grants_len = 1, .name = "s", .name_len = 1, .vars = &pairs, .vars_len = 2, .runs = &runs, .runs_len = 2, .mailbox = &mailbox, .mailbox_len = 2, .forbid_suspension = true },
        .{ .disabled_grants = &.{}, .disabled_grants_len = 0, .name = "t", .name_len = 1, .vars = &.{}, .vars_len = 0, .runs = &.{}, .runs_len = 0, .mailbox = &.{}, .mailbox_len = 0 },
    };
    const inspection: talk.Inspection = .{ .scripts = &scripts, .scripts_len = 2 };
    var o = Out.init(gpa);
    defer o.deinit();
    try o.raw("{");
    try writeInspection(&o, gpa, &inspection);
    try o.raw("}");
    try std.testing.expectEqualStrings(want, o.buf.written());
}

test "defineObjectKindReply releases props on invalid parentKinds and defineCapabilityReply preserves declaration name with handle" {
    const gpa = std.testing.allocator;
    const s = Session.init(gpa).?;
    defer s.deinit();

    // Invalid parentKinds item must not leak previously decoded props.
    {
        var parsed = try std.json.parseFromSlice(Json, gpa, "{\"type\":\"defineObjectKind\",\"ref\":1,\"name\":\"page\",\"props\":[{\"name\":\"title\",\"shape\":\"text\"}],\"parentKinds\":[\"doc\",123]}", .{});
        defer parsed.deinit();
        const reply = defineObjectKindReply(s, parsed.value, 1);
        defer gpa.free(reply);
        try std.testing.expect(std.mem.indexOf(u8, reply, "\"code\":\"invalid value\"") != null);
        try std.testing.expect(s.core.findKind("page") == null);
    }

    // Explicit wire handle allows two capabilities with the same declaration name.
    {
        var first = try std.json.parseFromSlice(Json, gpa, "{\"type\":\"defineCapability\",\"ref\":2,\"name\":\"api\",\"handle\":\"api#1\",\"ops\":[{\"name\":\"ping\",\"mode\":\"immediate\",\"args\":[],\"result\":\"nothing\"}]}", .{});
        defer first.deinit();
        const r1 = defineCapabilityReply(s, first.value, 2);
        defer gpa.free(r1);
        try std.testing.expect(std.mem.indexOf(u8, r1, "\"ok\":{") != null);

        var second = try std.json.parseFromSlice(Json, gpa, "{\"type\":\"defineCapability\",\"ref\":3,\"name\":\"api\",\"handle\":\"api#2\",\"ops\":[{\"name\":\"ping\",\"mode\":\"immediate\",\"args\":[],\"result\":\"nothing\"}]}", .{});
        defer second.deinit();
        const r2 = defineCapabilityReply(s, second.value, 3);
        defer gpa.free(r2);
        try std.testing.expect(std.mem.indexOf(u8, r2, "\"ok\":{") != null);

        const d1 = s.capabilityNamed("api#1").?;
        const d2 = s.capabilityNamed("api#2").?;
        try std.testing.expect(d1 != d2);
        try std.testing.expectEqualStrings("api", d1.name);
        try std.testing.expectEqualStrings("api", d2.name);
    }
}

test "Live Runs negotiate independently, retain Trace and recover from allocation failure" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"name\":\"g\",\"trace\":true}}", .{1}));
    const query = "{{\"m\":\"live-runs\",\"ref\":{d},\"group\":\"g\"}}";
    try std.testing.expectEqualStrings("protocol error", try errKind(try c.send(query, .{2})));
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"live-runs-v1\",\"crossing-trace-v1\"]}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"source\":\"on go\\n wait 1 s\\nend go\"}}", .{4}));
    _ = try okOf(try c.send("{{\"m\":\"deliver\",\"ref\":{d},\"group\":\"g\",\"to\":{{\"script\":\"s\"}},\"message\":{{\"name\":\"go\",\"args\":[]}}}}", .{5}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-17T12:00:00Z\"}}", .{6}));
    const entry = s.groupNamed("g").?;
    try entry.pending_trace.append(s.gpa, try s.gpa.dupe(u8, "held across read"));
    const original = s.core.gpa;
    {
        defer s.core.gpa = original;
        var fail_at: usize = 0;
        while (true) : (fail_at += 1) {
            var failing = std.testing.FailingAllocator.init(std.testing.allocator, .{ .fail_index = fail_at });
            s.core.gpa = failing.allocator();
            var list: ?*talk.LiveRunList = undefined;
            const code = Direct.liveRuns(entry.group, &list);
            if (code == .ok) {
                Direct.liveRunListRelease(list);
                break;
            }
            try std.testing.expectEqual(talk.HostErrorCode.out_of_memory, code);
            try std.testing.expect(list == null);
        }
        var failing = std.testing.FailingAllocator.init(std.testing.allocator, .{ .fail_index = 0 });
        s.core.gpa = failing.allocator();
        const failed = try c.send(query, .{7});
        try std.testing.expectEqualStrings("protocol error", try errKind(failed));
        try std.testing.expectEqualStrings("out of memory", failed.object.get("err").?.object.get("detail").?.string);
        try std.testing.expect(failed.object.get("ok") == null and failed.object.get("trace") == null);
    }
    const reply = try c.send(query, .{8});
    const runs = (try okOf(reply)).object.get("runs").?.array.items;
    try std.testing.expectEqual(1, runs.len);
    try std.testing.expectEqualStrings("s/r1", runs[0].object.get("id").?.string);
    try std.testing.expect(runs[0].object.get("target") == null and reply.object.get("trace") == null);
    try std.testing.expectEqual(1, entry.pending_trace.items.len);
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-17T12:00:01Z\"}}", .{9}));
    try std.testing.expectEqual(0, (try okOf(try c.send(query, .{10}))).object.get("runs").?.array.items.len);
}

test "Broadcast drain opt-in is atomic and sticky across JSON and fields Pumps" {
    const s = Session.init(std.testing.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const a = c.arena.allocator();
    _ = try okOf(try binHello(&c, 1, "request-pump-fields-v1"));
    _ = try okOf(try binReply(&c,
        \\{"m":"new-group","ref":2,"group":"g","name":"g"}
    ));
    const invalid = try binReply(&c,
        \\{"m":"hello","protocol":1,"ref":3,"features":["broadcast-drained-v1","unknown"]}
    );
    try std.testing.expectEqualStrings("protocol error", try errKind(invalid));
    for ([_]bool{ false, true }) |enabled| {
        if (enabled) _ = try okOf(try binHello(&c, 4, "broadcast-drained-v1"));
        _ = try okOf(try binReply(&c,
            \\{"m":"hello","protocol":1,"ref":5}
        ));
        for ([_]bool{ false, true }) |binary| {
            _ = try okOf(try binReply(&c,
                \\{"m":"decide","ref":6,"group":"g","broadcast":true,"message":{"name":"missing"}}
            ));
            const ok = if (binary) try binReply(&c, try binPump(a, 7, now_2026)) else try okOf(try binReply(&c,
                \\{"m":"pump","ref":7,"group":"g","now":"2026-10-10T12:00:00Z"}
            ));
            const rows = ok.object.get("reports").?.array.items;
            try std.testing.expectEqual(@as(usize, if (enabled) 2 else 1), rows.len);
            if (enabled) {
                try std.testing.expectEqualStrings("broadcast drained", rows[0].object.get("kind").?.string);
                try std.testing.expectEqual(0, rows[0].object.get("recipients").?.array.items.len);
            }
            try std.testing.expectEqualStrings("decided", rows[rows.len - 1].object.get("kind").?.string);
        }
    }
}

fn batchFixture(c: *Client) !void {
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\",\"batch-reload-v1\"]}}", .{0}));
    _ = try okOf(try c.send("{{\"m\":\"define-capability\",\"ref\":{d},\"name\":\"api\",\"release\":true,\"ops\":[{{\"name\":\"touch\",\"mode\":\"immediate\",\"result\":\"nothing\"}}]}}", .{1}));
    const grant = (try okOf(try c.send("{{\"m\":\"grant\",\"ref\":{d},\"capability\":\"api\",\"ops\":\"all\"}}", .{2}))).object.get("grant").?.integer;
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\",\"trace\":true}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"ref\":{d},\"group\":\"g\",\"name\":\"s\",\"grants\":{{\"api\":{d}}},\"source\":\"script variable n = 57\\non go\\nreturn n\\nend go\\n\"}}", .{ 4, grant }));
    const reviewed = try okOf(try c.send("{{\"m\":\"preflight-reload\",\"group\":\"g\",\"ref\":{d},\"candidates\":[{{\"name\":\"s\",\"source\":\"script variable n = 150\\non go\\nreturn n + 1\\nend go\\n\"}}]}}", .{5}));
    try std.testing.expectEqualStrings("p1-1", reviewed.object.get("plan").?.string);
    const ready = try okOf(try c.send("{{\"m\":\"prepare-reload\",\"group\":\"g\",\"ref\":{d},\"plan\":\"p1-1\",\"attempt\":\"tx\"}}", .{6}));
    try std.testing.expectEqualStrings("h1-2", ready.object.get("handle").?.string);
    try std.testing.expectEqual(57, ready.object.get("carried").?.array.items[0].object.get("value").?.integer);
}

const batchPublish = "{\"m\":\"publish-reload\",\"group\":\"g\",\"handle\":\"h1-2\",\"ref\":9}";
const batchAck = "{\"m\":\"release-result\",\"group\":\"g\",\"ref\":9}";

test "Batch Reload exchanges decode decisions and release acknowledgements after session exhaustion" {
    const t = std.testing;
    for ([_]bool{ false, true }) |binary| {
        var failing = t.FailingAllocator.init(t.allocator, .{});
        const s = Session.init(failing.allocator()).?;
        defer s.deinit();
        var c = Client.init(s);
        defer c.deinit();
        s.callbacks = binary;
        try batchFixture(&c);
        var buffer: []u8 = &.{};
        s.takeInput(&buffer);
        defer s.gpa.free(buffer);
        const ack: []const u8 = if (binary) "NTB\x01\x01\x09\x06\x02\x03\x09\x12\x01g" else batchAck;
        failing.fail_index = failing.alloc_index;
        failing.resize_fail_index = failing.resize_index;
        for ([_][]const u8{ batchPublish, ack, batchPublish }, 0..) |frame, i| {
            @memcpy(buffer[0..frame.len], frame);
            const reply = message.transport(s, buffer[0..frame.len]);
            defer reply.release(s.gpa);
            try t.expect(reply.borrowed);
            if (i == 0) {
                try t.expect(if (binary) std.mem.startsWith(u8, reply.bytes, rp.prefix) else std.mem.indexOf(u8, reply.bytes, "\"need\"") != null);
            } else {
                try t.expect(std.mem.indexOf(u8, reply.bytes, "\"published\"") != null);
                try t.expectEqual(i == 1, std.mem.indexOf(u8, reply.bytes, "\"trace\"") != null);
            }
        }
        try t.expect(!failing.has_induced_failure);
    }
}

test "Batch Reload exchanges recover outcomes and progress another Group during release" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    try batchFixture(&c);
    const query = "{{\"m\":\"reload-attempt\",\"group\":\"g\",\"ref\":{d},\"attempt\":\"tx\"}}";
    const recovered = try okOf(try c.send(query, .{7}));
    try t.expectEqualStrings("h1-2", recovered.object.get("handle").?.string);
    const busy = try c.send("{{\"m\":\"save\",\"group\":\"g\",\"ref\":{d}}}", .{8});
    try t.expectEqualStrings("reload busy", busy.object.get("err").?.object.get("code").?.string);
    const need = try c.sendRef(9, "{s}", .{batchPublish});
    try t.expect(need.object.contains("need"));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"other\"}}", .{10}));
    _ = try okOf(try c.send("{{\"m\":\"pump\",\"group\":\"other\",\"ref\":{d},\"now\":\"2026-10-10T12:00:00Z\"}}", .{11}));
    try t.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"release-result\",\"group\":\"g\",\"ref\":{d}}}", .{12})));
    _ = try okOf(try c.sendRef(9, "{s}", .{batchAck}));
    const result = try okOf(try c.send(query, .{13}));
    try t.expectEqualStrings("published", result.object.get("status").?.string);
    try t.expect(!result.object.contains("trace"));
    _ = try okOf(try c.send("{{\"m\":\"release-reload-attempt\",\"group\":\"g\",\"ref\":{d},\"attempt\":\"tx\"}}", .{14}));
    _ = try okOf(try c.send("{{\"m\":\"release-reload-plan\",\"group\":\"g\",\"ref\":{d},\"plan\":\"p1-1\"}}", .{15}));
    try t.expectEqualStrings("host error", try errKind(try c.send(query, .{16})));
}

test "Batch Reload drop frees a prepared exchange and invalidates its handle" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    try batchFixture(&c);
    _ = try okOf(try c.send("{{\"m\":\"drop-group\",\"group\":\"g\",\"ref\":{d}}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"group\":\"g\",\"ref\":{d}}}", .{8}));
    try t.expectEqualStrings("host error", try errKind(try c.sendRef(9, "{s}", .{batchPublish})));
}

test "Batch Reload exchanges buffer an unrelated prompt through abort and retry" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\",\"batch-reload-v1\"]}}", .{0}));
    const need = try pausedFixture(&c, "suspending", "on go\n ask api to read and wait\n return it\nend go", false);
    _ = try okOf(try c.send("{{\"m\":\"op-result\",\"group\":\"g\",\"ref\":{d},\"started\":true}}", .{6}));
    _ = try okOf(try c.send("{{\"m\":\"load\",\"group\":\"g\",\"ref\":{d},\"name\":\"doors\",\"source\":\"\"}}", .{7}));
    _ = try okOf(try c.send("{{\"m\":\"preflight-reload\",\"group\":\"g\",\"ref\":{d},\"candidates\":[{{\"name\":\"doors\",\"source\":\"-- new\\n\"}}]}}", .{8}));
    const prepare = "{{\"m\":\"prepare-reload\",\"group\":\"g\",\"ref\":{d},\"plan\":\"p1-1\",\"attempt\":\"tx{d}\"}}";
    _ = try okOf(try c.send(prepare, .{ 9, 1 }));
    const answer = try okOf(try c.send("{{\"m\":\"answer\",\"ref\":{d},\"group\":\"g\",\"call\":\"{s}\",\"value\":37}}", .{ 10, need.object.get("call").?.string }));
    try t.expect(!answer.object.contains("trace"));
    const abort = try okOf(try c.send("{{\"m\":\"abort-reload\",\"ref\":{d},\"group\":\"g\",\"handle\":\"h1-2\"}}", .{11}));
    try t.expectEqualStrings("aborted", abort.object.get("status").?.string);
    _ = try okOf(try c.send(prepare, .{ 12, 2 }));
    const done = try okOf(try c.send("{{\"m\":\"publish-reload\",\"ref\":{d},\"group\":\"g\",\"handle\":\"h1-3\"}}", .{13}));
    try t.expectEqual(3, done.object.get("trace").?.array.items.len);
    const end = try runEnd(try c.send("{{\"m\":\"pump\",\"ref\":{d},\"group\":\"g\",\"now\":\"2026-10-10T12:00:00Z\"}}", .{14}));
    try t.expectEqual(37, end.object.get("result").?.integer);
}

test "Batch Reload exchanges require negotiation and reject invalid candidates" {
    const t = std.testing;
    const s = Session.init(t.allocator).?;
    defer s.deinit();
    var c = Client.init(s);
    defer c.deinit();
    const preflight = "{{\"m\":\"preflight-reload\",\"ref\":{d},\"group\":\"g\",\"candidates\":[{{\"name\":\"s\"}}]}}";
    try t.expectEqualStrings("protocol error", try errKind(try c.send(preflight, .{1})));
    try t.expectEqualStrings("protocol error", try errKind(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"batch-reload-v1\"]}}", .{2})));
    try t.expect(!s.batch_reload);
    _ = try okOf(try c.send("{{\"m\":\"hello\",\"ref\":{d},\"protocol\":1,\"features\":[\"group-exchanges-v1\",\"batch-reload-v1\"]}}", .{3}));
    _ = try okOf(try c.send("{{\"m\":\"new-group\",\"ref\":{d},\"group\":\"g\"}}", .{4}));
    try t.expectEqualStrings("host error", try errKind(try c.send(preflight, .{5})));
}
