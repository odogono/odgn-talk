//! A prepared exchange owns its reply buffer independently of the staged
//! compiler. The final frame is borrowed until the next exchange on this
//! attempt. Repeated decisions omit Trace but retain the stop Reports.
const std = @import("std");
const msg = @import("../message.zig");
const Releases = @import("batch_releases.zig").Releases;
const batch = @import("../machine/batch_reload.zig");
const machine = @import("../machine/machine.zig");
const Text = []const u8;
const Error = std.mem.Allocator.Error;
const ref_start = "{\"ref\":".len;
const ref_width = 22;

pub const Decision = struct {
    releases: Releases,
    out: msg.Out,
    limit: usize,
    traced: bool = true,
    tail: Text = "",
    reports_end: usize = 0,
    refusals_end: usize = 0,
    resolved: ?batch.Attempts.Decision = null,

    pub fn init(session: *msg.Session) Decision {
        return .{
            .releases = .{ .session = session },
            .out = msg.Out.init(session.gpa),
            .limit = if (session.chunked_wasi) msg.max_message else msg.max_frame,
        };
    }

    pub fn deinit(self: *Decision) void {
        self.clearTail();
        self.out.deinit();
    }

    fn clearTail(self: *Decision) void {
        if (self.tail.len > 2) self.releases.session.gpa.free(self.tail);
        self.tail = "";
    }

    // The caller keeps this object at a stable address through resolution.
    pub fn reserve(self: *Decision, stage: *batch.Stage, key: Text) !void {
        try self.releases.reserve(stage, key);
        const out = &self.out;
        try msg.beginOk(out, std.math.minInt(i64));
        try out.raw("\"status\":\"published\",\"changed\":[");
        for (stage.changes.items, 0..) |change, i| {
            if (i != 0) try out.raw(",");
            try out.text(change.live.name);
        }
        try out.raw("],");
        try msg.writeHeld(out, &stage.reports);
        self.reports_end = out.buf.written().len;
        if (!self.traced) {
            // Even an untraced Group has a diagnostic sink. Consume the
            // prefix in the Core without including source in the reply.
            stage.transport = .{ .context = self, .append = discard };
            self.tail = "}}";
            return self.room(0);
        }
        if (stage.trace.written().len == 0) {
            self.tail = "}}";
        } else {
            var suffix = msg.Out.init(stage.evidence.arena.allocator());
            try lines(&suffix, stage.trace.written());
            try suffix.raw("]}}");
            self.tail = try self.releases.session.gpa.dupe(u8, suffix.buf.written());
            try out.raw(",\"trace\":[");
            try lines(out, stage.prefix.written()[0..stage.refusal_bytes]);
            self.refusals_end = out.buf.written().len;
            try lines(out, stage.prefix.written()[stage.refusal_bytes..]);
            stage.transport = .{ .context = self, .append = append, .skipRefusals = skipRefusals };
        }
        // Accommodate queued withdrawals without touching the shared heap.
        try self.room(stage.withdrawal_bytes);
    }

    fn room(self: *Decision, extra: usize) Error!void {
        const n = self.out.buf.written().len;
        if (n > self.limit or self.tail.len > self.limit - n or extra > self.limit - n - self.tail.len) return error.OutOfMemory;
        try self.out.buf.ensureUnusedCapacity(self.tail.len + extra);
    }

    fn lines(out: *msg.Out, bytes: Text) Error!void {
        var it = std.mem.tokenizeScalar(u8, bytes, '\n');
        while (it.next()) |line| {
            try out.raw(",");
            try out.text(line);
        }
    }

    fn skipRefusals(ctx: *anyopaque) void {
        const self: *Decision = @ptrCast(@alignCast(ctx));
        const start = self.reports_end + ",\"trace\":[".len;
        const buf = &self.out.buf;
        const rest = buf.written()[self.refusals_end..];
        std.mem.copyForwards(u8, buf.writer.buffer[start..][0..rest.len], rest);
        buf.shrinkRetainingCapacity(start + rest.len);
    }

    fn discard(_: *anyopaque, _: Text, _: usize) Error!void {}

    fn append(ctx: *anyopaque, bytes: Text, spare: usize) Error!void {
        const self: *Decision = @ptrCast(@alignCast(ctx));
        const at = self.out.buf.written().len;
        errdefer self.out.buf.shrinkRetainingCapacity(at);
        try lines(&self.out, bytes);
        try self.room(spare);
    }

    pub fn decide(self: *Decision, ref: i64, choice: batch.Attempts.Decision) !Text {
        if (self.resolved) |prior| {
            if (prior != choice) return error.ConflictingDecision;
            return self.final(ref, choice, false);
        }
        switch (choice) {
            .publish => if (try self.releases.publish(ref)) |need| return need,
            .abort => {
                if (self.releases.waiting != null) return error.ConflictingDecision;
                const done = try batch.Attempts.resolve(self.releases.group, self.releases.id, .abort);
                std.debug.assert(done);
                self.releases.frames = &.{};
            },
        }
        return self.final(ref, choice, true);
    }

    pub fn acknowledge(self: *Decision, ref: i64) !Text {
        if (try self.releases.acknowledge(ref)) |need| return need;
        return self.final(ref, .publish, true);
    }

    fn final(self: *Decision, ref: i64, choice: batch.Attempts.Decision, first: bool) Text {
        self.resolved = choice;
        const out = &self.out;
        if (choice == .abort) {
            out.buf.shrinkRetainingCapacity(ref_start + ref_width);
            out.raw(",\"ok\":{\"status\":\"aborted\"}}") catch unreachable;
        } else if (first) {
            out.raw(self.tail) catch unreachable;
            if (self.tail.len > 2) {
                // Each line has a leading comma. JSON whitespace replaces
                // the first one, including when the prefix was empty.
                out.buf.writer.buffer[self.reports_end + ",\"trace\":[".len] = ' ';
            }
        } else {
            out.buf.shrinkRetainingCapacity(self.reports_end);
            out.raw("}}") catch unreachable;
        }
        self.clearTail();
        const slot = out.buf.writer.buffer[ref_start..][0..ref_width];
        @memset(slot, ' ');
        var writer = std.Io.Writer.fixed(slot);
        msg.writeInt(&writer, ref) catch unreachable;
        return out.buf.written();
    }
};

test "Batch Reload reactor retains Reports and sends Trace only once with a late input under exhaustion" {
    const t = std.testing;
    for ([_]batch.Attempts.Decision{ .publish, .abort }) |choice| for ([_]bool{ false, true }) |read_first| {
        var failing = t.FailingAllocator.init(t.allocator, .{});
        const a = failing.allocator();
        const s = msg.Session.init(a).?;
        defer s.deinit();
        var trace: [8192]u8 = undefined;
        var writer = std.Io.Writer.fixed(&trace);
        var g = machine.Group.init(a, &writer);
        defer g.deinit();
        const src = "on go\nreturn 1\nend go\n";
        _ = (try g.load("s", src, .{})).loaded;
        try t.expectError(error.UnknownCall, g.requestCharge("missing", 7));
        const id = try g.deliver("s", "go", &.{}, true);
        var review = try batch.Attempts.preflight(&g, &.{.{ .name = "s", .source = src ++ "-- new\n" }});
        defer review.evidence.deinit();
        var decision = Decision.init(s);
        defer decision.deinit();
        try t.expect(try batch.Attempts.prepareWith(&g, "tx", review.plan.?, &decision) == null);
        failing.fail_index = failing.alloc_index;
        failing.resize_fail_index = failing.resize_index;
        if (read_first) g.flushChargeRefusals();
        const before = writer.end;
        try g.cancelDeliveryInput(id);
        const first = try decision.decide(11, choice);
        const parsed = try std.json.parseFromSlice(std.json.Value, t.allocator, first, .{});
        defer parsed.deinit();
        try t.expectEqual(11, parsed.value.object.get("ref").?.integer);
        const ok = parsed.value.object.get("ok").?.object;
        if (choice == .publish) {
            try t.expectEqualStrings("published", ok.get("status").?.string);
            try t.expectEqual(1, ok.get("reports").?.array.items.len);
            const lines_out = ok.get("trace").?.array.items;
            if (!read_first) {
                try t.expectEqualStrings("> charge-request missing fuel=7", lines_out[0].string);
                try t.expectEqualStrings("refused code=\"unknown call\"", lines_out[1].string);
            }
            const records = if (read_first) lines_out else lines_out[2..];
            try t.expectEqual(4, records.len);
            try t.expect(std.mem.startsWith(u8, records[0].string, "> request "));
            try t.expect(std.mem.startsWith(u8, records[1].string, "> cancel-delivery "));
            try t.expect(std.mem.startsWith(u8, records[2].string, "> batch-reload "));
            try t.expectEqualStrings("stopped s reason=\"reload\"", records[3].string);
        } else {
            try t.expectEqualStrings("aborted", ok.get("status").?.string);
            try t.expect(!ok.contains("trace"));
        }
        try t.expectEqual(before, writer.end);
        const retry = try decision.decide(12, choice);
        const again = try std.json.parseFromSlice(std.json.Value, t.allocator, retry, .{});
        defer again.deinit();
        try t.expectEqual(12, again.value.object.get("ref").?.integer);
        const result = again.value.object.get("ok").?.object;
        try t.expect(!result.contains("trace"));
        try t.expectEqual(choice == .publish, result.contains("reports"));
        try t.expect(!failing.has_induced_failure);
    };
}

test "Batch Reload reactor reply refusal leaves the id free and a no-op keeps its prefix" {
    const t = std.testing;
    const s = msg.Session.init(t.allocator).?;
    defer s.deinit();
    var trace: [4096]u8 = undefined;
    var writer = std.Io.Writer.fixed(&trace);
    var g = machine.Group.init(t.allocator, &writer);
    defer g.deinit();
    const src = "on go\nreturn 1\nend go\n";
    _ = (try g.load("s", src, .{})).loaded;
    _ = try g.deliver("s", "go", &.{}, true);
    var review = try batch.Attempts.preflight(&g, &.{.{ .name = "s", .source = src }});
    defer review.evidence.deinit();
    var small = Decision.init(s);
    defer small.deinit();
    small.limit = 16;
    try t.expectError(error.OutOfMemory, batch.Attempts.prepareWith(&g, "tx", review.plan.?, &small));
    try t.expectError(error.UnknownAttempt, g.reload_attempts.query("tx"));
    var valid = Decision.init(s);
    defer valid.deinit();
    try t.expect(try batch.Attempts.prepareWith(&g, "tx", review.plan.?, &valid) == null);
    const first = try valid.decide(5, .publish);
    const parsed = try std.json.parseFromSlice(std.json.Value, t.allocator, first, .{});
    defer parsed.deinit();
    const result = parsed.value.object.get("ok").?.object;
    try t.expectEqual(0, result.get("reports").?.array.items.len);
    try t.expect(!result.contains("trace"));
    try t.expectEqual(0, g.traced_inputs);
    try t.expectError(error.ConflictingDecision, valid.decide(6, .abort));
}
