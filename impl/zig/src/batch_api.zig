//! C Batch Reload views. Prepare all borrowed results before claiming an
//! attempt. A released handle keeps only its Group and retired id.
const std = @import("std");
const talk = @import("talk.zig");
const batch = @import("machine/batch_reload.zig");
const GroupAllocator = @import("machine/group_allocator.zig").GroupAllocator;
const allocator = @import("process_allocator.zig").allocator;
const Group = talk.Group;
const Code = talk.HostErrorCode;
const Attempts = batch.Attempts;
const Text = []const u8;

const Input = extern struct {
    data: ?[*]const u8,
    len: usize,

    fn read(in: Input) !Text {
        if (in.len == 0) return "";
        const text = (in.data orelse return error.InvalidValue)[0..in.len];
        if (!std.unicode.utf8ValidateSlice(text)) return error.InvalidValue;
        return text;
    }
};

const Candidate = extern struct { name: Input, source: Input };
const Binding = extern struct { script: talk.Id, variable: talk.Id, value: *const talk.Value };
const Status = enum(c_int) { prepared, published, aborted };
const View = extern struct {
    status: Status = .prepared,
    handle: ?*Handle = null,
    evidence: talk.Id = .{ .data = "", .len = 0 },
    carried: ?[*]const Binding = null,
    carried_len: usize = 0,
    reports: ?[*]const talk.Report = null,
    reports_len: usize = 0,
};

fn idView(s: Text) talk.Id {
    return .{ .data = s.ptr, .len = s.len };
}

fn evidence(a: std.mem.Allocator, r: *const batch.Review) ![]u8 {
    return std.json.Stringify.valueAlloc(a, .{ .findings = r.findings.items, .changes = r.changes.items }, .{ .emit_null_optional_fields = false });
}

pub const Handle = struct {
    group: *Group,
    id: Text = "",
    view: View = .{},
    reports: []const talk.Report = &.{},

    pub fn reserve(h: *Handle, stage: *batch.Stage, key: Text) !void {
        const a = stage.evidence.arena.allocator();
        var carried: std.ArrayList(Binding) = .empty;
        for (stage.changes.items, stage.evidence.changes.items) |change, diff| {
            for (diff.carried) |name| {
                for (change.fresh.variableNames(), change.fresh.variables) |n, v| {
                    if (std.mem.eql(u8, name, n)) {
                        try carried.append(a, .{ .script = idView(diff.script), .variable = idView(name), .value = v });
                        break;
                    }
                }
            }
        }
        h.id = key;
        h.view = .{ .handle = h, .evidence = idView(try evidence(a, &stage.evidence)), .carried = carried.items.ptr, .carried_len = carried.items.len };
        h.reports = try talk.viewReports(&stage.reports);
        if (stage.trace.written().len != 0) {
            stage.destination = &h.group.out;
            try h.group.out.ensureUnusedCapacity(stage.trace.written().len + stage.prefix.writer.buffer.len);
        }
    }
};

export fn talk_preflight_reload(g: *Group, input: ?[*]const Candidate, len: usize, plan: *?*batch.Plan, out: *talk.Buffer) Code {
    plan.* = null;
    out.* = .{};
    g.group.checkCodeChange() catch |e| return talk.status(e);
    if (g.memory.refused) return .out_of_memory;
    const given = if (len == 0) &.{} else (input orelse return .invalid_value)[0..len];
    const candidates = g.core.gpa.alloc(batch.Candidate, len) catch return .out_of_memory;
    defer g.core.gpa.free(candidates);
    for (given, candidates) |c, *x| x.* = .{ .name = c.name.read() catch return .invalid_value, .source = c.source.read() catch return .invalid_value };
    const previous = g.memory.beginStaging();
    defer GroupAllocator.endStaging(previous);
    var result = Attempts.preflight(&g.group, candidates) catch |e| return talk.status(e);
    defer result.evidence.deinit();
    const json = evidence(allocator, &result.evidence) catch {
        if (result.plan) |p| Attempts.discardPlan(&g.group, p) catch unreachable;
        return .out_of_memory;
    };
    plan.* = result.plan;
    out.* = .{ .data = json.ptr, .len = json.len };
    return .ok;
}

export fn talk_release_reload_plan(g: *Group, plan: ?*batch.Plan) Code {
    Attempts.discardPlan(&g.group, plan orelse return .invalid_value) catch |e| return talk.status(e);
    return .ok;
}

export fn talk_prepare_reload(g: *Group, plan: ?*batch.Plan, id: Input, out: *View, stale: *talk.Buffer) Code {
    out.* = .{};
    stale.* = .{};
    g.group.checkCodeChange() catch |e| return talk.status(e);
    if (g.memory.refused) return .out_of_memory;
    const p = plan orelse return .invalid_value;
    const name = id.read() catch return .invalid_value;
    const previous = g.memory.beginStaging();
    defer GroupAllocator.endStaging(previous);
    const a = g.group.gpa;
    tryPrepare(g, a, p, name, out, stale) catch |e| return talk.status(e);
    return .ok;
}

fn tryPrepare(g: *Group, a: std.mem.Allocator, p: *batch.Plan, name: Text, out: *View, stale: *talk.Buffer) !void {
    try g.reload_handles.ensureUnusedCapacity(a, 1);
    const handle = try a.create(Handle);
    handle.* = .{ .group = g };
    errdefer a.destroy(handle);
    if (try Attempts.prepareWith(&g.group, name, p, handle)) |changed| {
        var current = changed;
        defer current.deinit();
        const json = try evidence(allocator, &current);
        stale.* = .{ .data = json.ptr, .len = json.len };
        a.destroy(handle);
        return;
    }
    g.reload_handles.putAssumeCapacity(handle.id, handle);
    out.* = handle.view;
}

export fn talk_reload_attempt(g: *Group, id: Input, out: *View) Code {
    out.* = .{};
    g.group.checkWorker() catch |e| return talk.status(e);
    const handle = g.reload_handles.get(id.read() catch return .invalid_value) orelse return .invalid_value;
    if (handle.view.handle == null) return .invalid_value;
    out.* = handle.view;
    return .ok;
}

fn resolve(handle: ?*Handle, decision: Attempts.Decision, out: *View) Code {
    out.* = .{};
    const h = handle orelse return .invalid_value;
    const g = h.group;
    const first = h.view.status == .prepared;
    // Native release hooks are synchronous. A reactor exchange drives
    // the same worker directly and acknowledges its pauses separately.
    const done = Attempts.resolve(&g.group, h.id, decision) catch |e| return talk.status(e);
    std.debug.assert(done);
    if (decision == .abort) h.reports = &.{};
    h.view = switch (decision) {
        .abort => .{ .status = .aborted, .handle = h },
        .publish => .{ .status = .published, .handle = h, .reports = h.reports.ptr, .reports_len = h.reports.len },
    };
    out.* = h.view;
    if (first and decision == .publish and h.reports.len != 0) {
        g.group.worker_claimed = true;
        defer g.group.worker_claimed = false;
        g.flush();
    }
    return .ok;
}

export fn talk_publish_reload(handle: ?*Handle, out: *View) Code {
    return resolve(handle, .publish, out);
}

export fn talk_abort_reload(handle: ?*Handle, out: *View) Code {
    return resolve(handle, .abort, out);
}

export fn talk_release_reload_attempt(g: *Group, id: Input) Code {
    g.group.checkWorker() catch |e| return talk.status(e);
    const name = id.read() catch return .invalid_value;
    const h = g.reload_handles.get(name) orelse return .invalid_value;
    Attempts.release(&g.group, name) catch |e| return talk.status(e);
    h.view = .{};
    h.reports = &.{};
    return .ok;
}

test "Batch Reload C allocation refusals unwind and a traced decision uses reserved storage" {
    const t = std.testing;
    const Host = struct {
        inputs: usize = 0,
        fn trace(ctx: ?*anyopaque, line: [*]const u8, len: usize) callconv(.c) void {
            const h: *@This() = @ptrCast(@alignCast(ctx.?));
            if (std.mem.startsWith(u8, line[0..len], "> batch-reload ")) h.inputs += 1;
        }
    };
    var host: Host = .{};
    var core: talk.Core = .{ .gpa = t.allocator };
    var group: ?*Group = null;
    try t.expectEqual(Code.ok, talk.direct.newGroup(&core, &.{ .name = "g", .name_len = 1, .trace = Host.trace, .trace_context = &host }, &group));
    const g = group.?;
    defer talk.direct.groupRelease(g);
    const source = "on go x\nreturn x\nend go\n";
    _ = (try g.group.load("s", source, .{})).loaded;
    const payload = try @import("value.zig").text(g.group.gpa, "argument");
    var args = [_]*talk.Value{payload};
    _ = try g.group.deliver("s", "go", &args, true);
    const next = source ++ "-- replacement\n";
    const edits = [_]Candidate{.{ .name = .{ .data = "s", .len = 1 }, .source = .{ .data = next, .len = next.len } }};
    const cap = g.memory.cap;
    var plan: ?*batch.Plan = null;
    var json: talk.Buffer = .{};
    const id: Input = .{ .data = "txn", .len = 3 };
    var view: View = .{};
    g.memory.cap = g.memory.used;
    try t.expectEqual(Code.out_of_memory, talk_preflight_reload(g, &edits, 1, &plan, &json));
    try t.expect(!g.memory.refused and plan == null);
    g.memory.cap = cap;
    try t.expectEqual(Code.ok, talk_preflight_reload(g, &edits, 1, &plan, &json));
    talk.direct.ownedBytesRelease(&json);
    g.memory.cap = g.memory.used;
    try t.expectEqual(Code.out_of_memory, talk_prepare_reload(g, plan, id, &view, &json));
    try t.expect(!g.memory.refused);
    try t.expectEqual(Code.invalid_value, talk_reload_attempt(g, id, &view));
    g.memory.cap = cap;
    try t.expectEqual(Code.ok, talk_prepare_reload(g, plan, id, &view, &json));
    g.memory.cap = g.memory.used;
    var call: talk.Call = .{ .group = &g.group, .gpa = g.group.gpa, .id = "s/r1.c1", .script = "s", .grant = "api", .binding = null, .now = g.group.clock, .left = null };
    // Exceed even the space reclaimed by flushing the allocator caches.
    var code: [65536]u8 = undefined;
    @memset(&code, 'x');
    const failure: talk.ScriptError = .{ .code = &code, .code_len = code.len, .message = null, .message_len = 0, .data = null };
    try t.expectEqual(Code.out_of_memory, talk.direct.callFail(&call, &failure));
    try t.expect(!g.memory.refused);
    try t.expectEqual(Code.ok, talk_publish_reload(view.handle, &view));
    try t.expectEqual(@as(usize, 1), host.inputs);
    try t.expect(!g.memory.refused);
    try t.expectEqual(Code.ok, talk_release_reload_attempt(g, id));
    try t.expectEqual(Code.ok, talk_release_reload_plan(g, plan));
    // The same allocation refusal outside the reservation remains sticky.
    g.memory.cap = g.memory.used;
    try t.expectEqual(Code.out_of_memory, talk.direct.callFail(&call, &failure));
    try t.expect(g.memory.refused);
}
